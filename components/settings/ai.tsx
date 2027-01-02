"use client"

import * as React from "react"
import useSWR from "swr"
import { api, errorMessage } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, Input, Select, Switch } from "@/components/ui/form"
import { Alert, Skeleton, Spinner } from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"

interface AiSettings {
  enabled: boolean
  model: string
  keySet: boolean
}

const MODELS = [
  { value: "claude-opus-5-5", label: "Claude Opus 5.5 (bawaan)" },
  { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 (lebih murah)" },
  { value: "claude-fable-5-2", label: "Claude Fable 5.2 (paling mampu, paling mahal)" },
]

/** Konversi SQL dengan AI: bawaannya mati. Kunci disimpan terenkripsi dan tidak pernah dikirim balik ke browser. */
export function AiSettingsTab() {
  const { data, error, mutate } = useSWR<{ settings: AiSettings }>("/api/settings/ai")
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>Konversi SQL dengan AI</CardTitle>
          <CardDescription>
            Operator bisa mengirim definisi view, prosedur, dan query (tanpa isi baris) ke Claude (Anthropic) untuk
            dibuatkan draf di dialek target, dari halaman koneksi. Setiap kiriman dipratinjau dan disetujui lebih dulu,
            dan tercatat di Audit log. Biaya dari kunci API Anda.
          </CardDescription>
        </div>
      </CardHeader>
      {error && <Alert tone="danger">{error.message}</Alert>}
      {!data && !error && <Skeleton className="h-40" />}
      {data && <AiForm key={`${data.settings.model}:${data.settings.keySet}`} s={data.settings} onSaved={(s) => void mutate({ settings: s }, { revalidate: false })} />}
    </Card>
  )
}

function AiForm({ s, onSaved }: { s: AiSettings; onSaved: (s: AiSettings) => void }) {
  const toast = useToast()
  const [enabled, setEnabled] = React.useState(s.enabled)
  const [model, setModel] = React.useState(s.model)
  const [key, setKey] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [err, setErr] = React.useState<string | null>(null)
  const save = async (extra: { clearKey?: boolean } = {}) => {
    setErr(null)
    setBusy(true)
    try {
      const r = await api<{ settings: AiSettings }>("/api/settings/ai", {
        method: "PUT",
        body: { enabled, model, ...(key.trim() ? { apiKey: key.trim() } : {}), ...extra },
      })
      setKey("")
      onSaved(r.settings)
      toast({ tone: "success", title: "Pengaturan AI disimpan" })
    } catch (e) {
      setErr(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  const models = MODELS.some((m) => m.value === model) ? MODELS : [...MODELS, { value: model, label: model }]
  return (
    <div className="space-y-4">
      {err && <Alert tone="danger">{err}</Alert>}
      <Switch checked={enabled} onCheckedChange={setEnabled} label="Nyalakan konversi SQL dengan AI" />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Field label="Model" htmlFor="ai-model">
          <Select id="ai-model" value={model} onChange={(e) => setModel(e.target.value)}>
            {models.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Kunci API Anthropic"
          htmlFor="ai-key"
          hint={s.keySet ? "Tersimpan (terenkripsi). Isi hanya untuk mengganti." : "Belum diisi. Buat di Claude Console → API keys."}
        >
          <Input
            id="ai-key"
            type="password"
            autoComplete="off"
            placeholder={s.keySet ? "••••••••" : "sk-ant-…"}
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
        </Field>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => void save()} disabled={busy}>
          {busy && <Spinner />}
          Simpan
        </Button>
        {s.keySet && (
          <Button variant="outline" onClick={() => void save({ clearKey: true })} disabled={busy}>
            Hapus kunci
          </Button>
        )}
      </div>
    </div>
  )
}
