"use client"

import * as React from "react"
import useSWR from "swr"
import { CopyIcon, EyeIcon, SendIcon, SparklesIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import type { DbType } from "@/lib/types"
import { DB_LABEL } from "@/lib/format"
import { Button } from "@/components/ui/button"
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox, Field, Select, Textarea } from "@/components/ui/form"
import { Alert, Spinner } from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"

interface SqlObject {
  id: string
  kind: "view" | "materialized_view" | "procedure" | "function" | "package"
  namespace: string
  name: string
}
interface Preview {
  payload: { model: string; system: string; user: string }
  hash: string
  objects: number
  tables: string[]
  bytes: number
  keySet: boolean
}
interface Result {
  draft: string
  model: string
  truncated: boolean
  inputTokens: number
  outputTokens: number
}

const KIND: Record<SqlObject["kind"], string> = {
  view: "View",
  materialized_view: "Materialized view",
  procedure: "Prosedur",
  function: "Fungsi",
  package: "Package",
}
const TARGETS: DbType[] = ["postgresql", "mysql", "oracle", "sqlserver"]

/**
 * Konversi view, prosedur, dan query ke dialek target dengan Claude (docs/rancangan/konversi-sql-ai.md). Pengguna
 * melihat persis teks yang akan dikirim lalu menyetujuinya; hasilnya draf yang tidak dijalankan Portage.
 */
export function AiConvertCard({ connectionId, sourceType }: { connectionId: string; sourceType: DbType }) {
  const toast = useToast()
  const { data: status } = useSWR<{ enabled: boolean; keySet: boolean; model: string }>("/api/ai/status")
  const [objects, setObjects] = React.useState<SqlObject[] | null>(null)
  const [picked, setPicked] = React.useState<Set<string>>(new Set())
  const [target, setTarget] = React.useState<DbType>(sourceType === "postgresql" ? "sqlserver" : "postgresql")
  const [query, setQuery] = React.useState("")
  const [preview, setPreview] = React.useState<Preview | null>(null)
  const [agree, setAgree] = React.useState(false)
  const [result, setResult] = React.useState<Result | null>(null)
  const [busy, setBusy] = React.useState<"list" | "preview" | "send" | null>(null)
  const [err, setErr] = React.useState<string | null>(null)

  // any change invalidates what was approved
  const reset = () => {
    setPreview(null)
    setAgree(false)
  }
  const body = () => ({ sourceConnectionId: connectionId, targetType: target, objectIds: [...picked], ...(query.trim() ? { query } : {}) })
  const run = async <T,>(kind: "list" | "preview" | "send", fn: () => Promise<T>) => {
    setErr(null)
    setBusy(kind)
    try {
      return await fn()
    } catch (e) {
      setErr(errorMessage(e))
      return null
    } finally {
      setBusy(null)
    }
  }

  if (!status) return null
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle className="inline-flex items-center gap-2">
            <SparklesIcon className="size-4" />
            Konversi SQL dengan AI
          </CardTitle>
          <CardDescription>
            Ubah view, prosedur, fungsi, atau query ke dialek lain dengan Claude. Yang dikirim hanya definisi SQL dan
            skema tabel (nama kolom dan tipe), tidak pernah isi baris. Hasilnya draf untuk diperiksa; Portage tidak
            menjalankannya.
          </CardDescription>
        </div>
      </CardHeader>
      {!status.enabled ? (
        <p className="text-sm text-muted-foreground">Fitur ini mati. Admin bisa menyalakannya di Pengaturan → AI.</p>
      ) : (
        <div className="space-y-4">
          {err && <Alert tone="danger">{err}</Alert>}
          {!status.keySet && <Alert tone="warning">Kunci API belum diisi admin: pratinjau bisa, pengiriman belum.</Alert>}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Dialek target" htmlFor="ai-target">
              <Select
                id="ai-target"
                value={target}
                onChange={(e) => {
                  setTarget(e.target.value as DbType)
                  reset()
                }}
              >
                {TARGETS.filter((t) => t !== sourceType).map((t) => (
                  <option key={t} value={t}>
                    {DB_LABEL[t]}
                  </option>
                ))}
              </Select>
            </Field>
            <div className="flex items-end">
              <Button
                variant="outline"
                disabled={busy !== null}
                onClick={() =>
                  void run("list", async () => {
                    const r = await api<{ objects: SqlObject[] }>(`/api/ai/objects?connectionId=${connectionId}`)
                    setObjects(r.objects)
                  })
                }
              >
                {busy === "list" && <Spinner />}
                {objects ? "Muat ulang objek" : "Muat view & prosedur"}
              </Button>
            </div>
          </div>
          {objects && (
            <div className="max-h-64 space-y-1.5 overflow-y-auto rounded-md border p-3">
              {objects.length === 0 && <p className="text-sm text-muted-foreground">Tidak ada view, prosedur, atau fungsi.</p>}
              {objects.map((o) => (
                <Checkbox
                  key={o.id}
                  checked={picked.has(o.id)}
                  disabled={!picked.has(o.id) && picked.size >= 20}
                  onChange={(e) => {
                    const next = new Set(picked)
                    if (e.target.checked) next.add(o.id)
                    else next.delete(o.id)
                    setPicked(next)
                    reset()
                  }}
                  label={
                    <span className="text-sm">
                      <span className="text-muted-foreground">{KIND[o.kind]}</span>{" "}
                      <span className="font-mono text-[13px]">
                        {o.namespace}.{o.name}
                      </span>
                    </span>
                  }
                />
              ))}
            </div>
          )}
          <Field label="Query (opsional)" htmlFor="ai-query" hint="Maks. 20 objek per kiriman.">
            <Textarea
              id="ai-query"
              rows={4}
              className="font-mono text-[13px]"
              value={query}
              placeholder="SELECT …"
              onChange={(e) => {
                setQuery(e.target.value)
                reset()
              }}
            />
          </Field>
          <Button
            variant="soft"
            disabled={busy !== null || (!picked.size && !query.trim())}
            onClick={() =>
              void run("preview", async () => {
                setResult(null)
                setAgree(false)
                setPreview(await api<Preview>("/api/ai/preview", { method: "POST", body: body() }))
              })
            }
          >
            {busy === "preview" ? <Spinner /> : <EyeIcon />}
            Lihat yang akan dikirim
          </Button>

          {preview && (
            <div className="space-y-3">
              <p className="text-sm">
                Ke layanan Claude (Anthropic), model <span className="font-mono">{preview.payload.model}</span>:{" "}
                {preview.objects} objek, skema {preview.tables.length} tabel, {preview.bytes.toLocaleString("id-ID")} byte.
              </p>
              <pre className="max-h-96 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap">
                {`[instruksi sistem]\n${preview.payload.system}\n\n[pesan]\n${preview.payload.user}`}
              </pre>
              <Checkbox
                checked={agree}
                onChange={(e) => setAgree(e.target.checked)}
                label="Saya sudah memeriksa teks di atas dan setuju mengirimnya."
              />
              <Button
                disabled={!agree || !preview.keySet || busy !== null}
                onClick={() =>
                  void run("send", async () => {
                    setResult(await api<Result>("/api/ai/convert", { method: "POST", body: { ...body(), approvedHash: preview.hash } }))
                    setAgree(false)
                  })
                }
              >
                {busy === "send" ? <Spinner /> : <SendIcon />}
                Kirim dan buat draf
              </Button>
            </div>
          )}

          {result && (
            <div className="space-y-2">
              <Alert tone="warning" title="Draf, belum diuji">
                Periksa setiap pernyataan dan catatannya sebelum dijalankan di target. Portage tidak menjalankan hasil ini.
                {result.truncated && " Jawaban terpotong karena terlalu panjang: kirim objek lebih sedikit."}
              </Alert>
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {result.model} · {result.inputTokens.toLocaleString("id-ID")} token masuk, {result.outputTokens.toLocaleString("id-ID")} keluar
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void navigator.clipboard.writeText(result.draft).then(() => toast({ tone: "success", title: "Draf disalin" }))
                  }}
                >
                  <CopyIcon />
                  Salin
                </Button>
              </div>
              <pre className="max-h-[32rem] overflow-auto rounded-md border p-3 font-mono text-xs whitespace-pre-wrap">{result.draft}</pre>
            </div>
          )}
        </div>
      )}
    </Card>
  )
}
