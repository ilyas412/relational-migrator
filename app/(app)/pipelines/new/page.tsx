"use client"

import * as React from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import useSWR from "swr"
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CableIcon,
  RefreshCwIcon,
} from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import { useCan } from "@/lib/auth"
import type {
  Connection,
  Pipeline,
  PipelineDefinition,
  TableSchema,
} from "@/lib/types"
import { DB_LABEL } from "@/lib/format"
import { cn } from "@/lib/utils"
import { PageHeader } from "@/components/app-shell"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Field, Input, Select, Textarea } from "@/components/ui/form"
import { Alert, EmptyState, Skeleton, Spinner } from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"
import { DbIcon, FlowLine } from "@/components/db"
import { TablePicker } from "@/components/pipeline/table-picker"
import {
  PipelineEditor,
  type EmbedSuggestion,
  type PipelineDraft,
} from "@/components/pipeline/editor"

function Steps({ step }: { step: 1 | 2 | 3 }) {
  const items = ["Sumber & target", "Pilih tabel", "Atur pemetaan"]
  return (
    <ol className="mb-6 flex flex-wrap items-center gap-2 text-sm">
      {items.map((label, i) => {
        const n = (i + 1) as 1 | 2 | 3
        return (
          <li key={label} className="flex items-center gap-2">
            {i > 0 && <span className="h-px w-6 bg-border" aria-hidden />}
            <span
              className={cn(
                "inline-flex items-center gap-2 rounded-full px-3 py-1 font-medium",
                n === step
                  ? "bg-foreground text-background"
                  : n < step
                    ? "bg-soft text-soft-foreground"
                    : "bg-muted text-muted-foreground"
              )}
              aria-current={n === step ? "step" : undefined}
            >
              <span className="tabular">{n}</span> {label}
            </span>
          </li>
        )
      })}
    </ol>
  )
}

export default function NewPipelinePage() {
  const router = useRouter()
  const toast = useToast()
  const canEdit = useCan("operator")
  const { data: conns, error: connError } = useSWR<{
    connections: Connection[]
  }>("/api/connections")
  const [step, setStep] = React.useState<1 | 2 | 3>(1)
  const [name, setName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [sourceId, setSourceId] = React.useState("")
  const [targetId, setTargetId] = React.useState("")
  const [namespace, setNamespace] = React.useState("")
  const [selected, setSelected] = React.useState<string[]>([])
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [draft, setDraft] = React.useState<{
    definition: PipelineDefinition
    embedSuggestions: EmbedSuggestion[]
  } | null>(null)
  const [refreshing, setRefreshing] = React.useState(false)

  const {
    data: schema,
    error: schemaError,
    mutate: mutateSchema,
  } = useSWR<{ tables: TableSchema[]; refreshedAt: string }>(
    step >= 2 && sourceId ? `/api/connections/${sourceId}/schema` : null,
    { revalidateOnFocus: false }
  )

  const connections = conns?.connections ?? []
  const source = connections.find((c) => c.id === sourceId)
  const target = connections.find((c) => c.id === targetId)

  if (!canEdit)
    return (
      <Alert tone="warning" title="Akses terbatas">
        Peran Viewer tidak bisa membuat pipeline.
      </Alert>
    )
  if (connError) return <Alert tone="danger">{connError.message}</Alert>
  if (!conns) return <Skeleton className="h-96" />

  if (connections.length < 1) {
    return (
      <>
        <PageHeader
          back={{ href: "/pipelines", label: "Pipeline" }}
          title="Pipeline baru"
        />
        <EmptyState
          icon={<CableIcon />}
          title="Tambahkan koneksi dulu"
          description="Pipeline butuh koneksi sumber dan target."
          action={
            <Button asChild variant="ink">
              <Link href="/connections?new=1">Koneksi baru</Link>
            </Button>
          }
        />
      </>
    )
  }

  const next1 = () => {
    setError(null)
    if (!name.trim()) return setError("Nama pipeline wajib diisi")
    if (!sourceId || !targetId)
      return setError("Pilih koneksi sumber dan target")
    setSelected([])
    setStep(2)
  }

  const next2 = async () => {
    setError(null)
    if (!selected.length) return setError("Pilih minimal satu tabel")
    setBusy(true)
    try {
      const res = await api<{
        definition: PipelineDefinition
        embedSuggestions: EmbedSuggestion[]
      }>("/api/pipelines/draft", {
        body: {
          sourceConnectionId: sourceId,
          targetConnectionId: targetId,
          tables: selected,
          targetNamespace: namespace.trim() || undefined,
        },
      })
      setDraft(res)
      setStep(3)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const refreshSchema = async () => {
    setRefreshing(true)
    try {
      const res = await api<{ tables: TableSchema[]; refreshedAt: string }>(
        `/api/connections/${sourceId}/schema?refresh=1`
      )
      await mutateSchema(res, { revalidate: false })
    } catch (err) {
      toast({
        tone: "error",
        title: "Gagal membaca skema",
        description: errorMessage(err),
      })
    } finally {
      setRefreshing(false)
    }
  }

  const save = async (d: PipelineDraft) => {
    const res = await api<{ pipeline: Pipeline }>("/api/pipelines", { body: d })
    toast({
      tone: "success",
      title: "Pipeline dibuat",
      description: res.pipeline.name,
    })
    router.replace(`/pipelines/${res.pipeline.id}`)
  }

  return (
    <>
      <PageHeader
        back={{ href: "/pipelines", label: "Pipeline" }}
        title="Pipeline baru"
        description="Tentukan dari mana ke mana, pilih tabel, lalu sesuaikan pemetaannya."
      />
      <Steps step={step} />

      {step === 1 && (
        <Card className="max-w-3xl">
          <div className="space-y-5">
            {error && <Alert tone="danger">{error}</Alert>}
            <Field label="Nama pipeline" htmlFor="np-name">
              <Input
                id="np-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="mis. Penjualan Postgres → MongoDB"
                maxLength={120}
                autoFocus
              />
            </Field>
            <Field label="Deskripsi (opsional)" htmlFor="np-desc">
              <Textarea
                id="np-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={2000}
                className="min-h-16"
              />
            </Field>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Koneksi sumber" htmlFor="np-src">
                <Select
                  id="np-src"
                  value={sourceId}
                  onChange={(e) => setSourceId(e.target.value)}
                >
                  <option value="">— pilih sumber —</option>
                  {connections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({DB_LABEL[c.type]})
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Koneksi target" htmlFor="np-tgt">
                <Select
                  id="np-tgt"
                  value={targetId}
                  onChange={(e) => setTargetId(e.target.value)}
                >
                  <option value="">— pilih target —</option>
                  {connections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({DB_LABEL[c.type]})
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            {source && target && (
              <div className="rounded-2xl border border-border/70 bg-muted/40 p-4">
                <FlowLine source={source} target={target} />
                {source.id === target.id && (
                  <p className="mt-3 text-sm text-warning">
                    Sumber dan target koneksi yang sama. Pastikan tabel target
                    berbeda (mis. schema atau nama lain) supaya data sumber
                    tidak tertimpa.
                  </p>
                )}
              </div>
            )}
            {target && target.type !== "mongodb" && (
              <Field
                label={
                  target.type === "mysql"
                    ? "Database target (opsional)"
                    : "Schema target (opsional)"
                }
                htmlFor="np-ns"
                hint={
                  target.type === "postgresql"
                    ? "Kosong = public. Schema dibuat otomatis jika belum ada."
                    : target.type === "sqlserver"
                      ? "Kosong = dbo. Schema dibuat otomatis jika belum ada."
                      : target.type === "oracle"
                        ? "Kosong = schema user koneksi target."
                        : "Kosong = database di koneksi target."
                }
              >
                <Input
                  id="np-ns"
                  value={namespace}
                  onChange={(e) => setNamespace(e.target.value)}
                  className="max-w-xs font-mono text-[13px]"
                />
              </Field>
            )}
            <div className="flex justify-end">
              <Button variant="ink" onClick={next1}>
                Lanjut pilih tabel <ArrowRightIcon />
              </Button>
            </div>
          </div>
        </Card>
      )}

      {step === 2 && source && (
        <Card>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <DbIcon type={source.type} />
              <div>
                <p className="font-semibold">{source.name}</p>
                <p className="text-xs text-muted-foreground">
                  Pilih tabel/koleksi yang akan dimigrasi
                </p>
              </div>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={refreshSchema}
              disabled={refreshing}
            >
              <RefreshCwIcon className={cn(refreshing && "animate-spin")} />{" "}
              Baca ulang skema
            </Button>
          </div>
          {error && (
            <Alert tone="danger" className="mb-4">
              {error}
            </Alert>
          )}
          {schemaError && (
            <Alert tone="danger" title="Skema tidak bisa dibaca">
              {schemaError.message}
            </Alert>
          )}
          {!schema && !schemaError && (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">
                Membaca skema dari database…
              </p>
              <Skeleton className="h-64" />
            </div>
          )}
          {schema && (
            <TablePicker
              tables={schema.tables}
              sourceType={source.type}
              selected={selected}
              onChange={setSelected}
              className="h-[55vh]"
            />
          )}
          <div className="mt-5 flex justify-between gap-2">
            <Button variant="ghost" onClick={() => setStep(1)}>
              <ArrowLeftIcon /> Kembali
            </Button>
            <Button
              variant="ink"
              onClick={next2}
              disabled={busy || !selected.length}
            >
              {busy ? <Spinner /> : <ArrowRightIcon />}
              Buat pemetaan awal
            </Button>
          </div>
        </Card>
      )}

      {step === 3 && draft && (
        <>
          <div className="mb-4">
            <Button variant="ghost" size="sm" onClick={() => setStep(2)}>
              <ArrowLeftIcon /> Ubah pilihan tabel
            </Button>
          </div>
          <PipelineEditor
            initial={{
              name: name.trim(),
              description,
              sourceConnectionId: sourceId,
              targetConnectionId: targetId,
              definition: draft.definition,
            }}
            embedSuggestions={draft.embedSuggestions}
            onSave={save}
          />
        </>
      )}
    </>
  )
}
