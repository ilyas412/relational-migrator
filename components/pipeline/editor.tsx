"use client"

import * as React from "react"
import Link from "next/link"
import useSWR from "swr"
import {
  AlertTriangleIcon,
  ClipboardCheckIcon,
  GitBranchIcon,
  HistoryIcon,
  PlusIcon,
  SaveIcon,
  SparklesIcon,
  Trash2Icon,
  WandSparklesIcon,
  ZapIcon,
} from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import { useCan } from "@/lib/auth"
import type {
  Connection,
  PipelineDefinition,
  PlanResult,
  TableMapping,
  TableSchema,
} from "@/lib/types"
import {
  DB_LABEL,
  STRATEGY_LABEL,
  formatDateTime,
  formatNumber,
} from "@/lib/format"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Dialog } from "@/components/ui/dialog"
import { Field, Input, Switch, Textarea } from "@/components/ui/form"
import { Alert, Skeleton, Spinner, Tabs } from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"
import { FlowLine } from "@/components/db"
import { TablePicker } from "./table-picker"
import {
  ArrayTablesEditor,
  ColumnGrid,
  TargetSettings,
  columnPaths,
  findColumn,
} from "./mapping"
import { IdentityEditor } from "./identity"
import { ProcessorCanvas } from "./processors"
import { PreviewPanel } from "./preview"
import { ProfilePanel, type ProfileSnapshot } from "./profile"
import { QualityEditor } from "./quality"
import { HistoryEditor } from "./history"
import { PlanView } from "./plan"
import { BulkRulesDialog, ruleCount } from "./bulk-rules"
import {
  processorOutputs,
  processorProblems,
  PROCESSOR_META,
} from "./processor-meta"

export interface PipelineDraft {
  name: string
  description: string
  sourceConnectionId: string
  targetConnectionId: string
  definition: PipelineDefinition
}

export interface EmbedSuggestion {
  child: string
  parent: string
  foreignKey: { child: string; parent: string }[]
  field: string
}

type Tab = "mapping" | "identity" | "processors" | "quality" | "history" | "arrays" | "preview" | "profile"

/** Problems the server's schema validation would reject (so saving would fail). */
function mappingProblems(m: TableMapping): string[] {
  const out: string[] = []
  if (m.mode !== "embed" && !m.target.name.trim())
    out.push("Nama target kosong")
  if (m.mode === "embed") {
    if (!m.embed?.parent) out.push("Pilih tabel induk untuk embed")
    if (!m.embed?.field.trim()) out.push("Nama field embed kosong")
    if (!m.embed?.foreignKey.length)
      out.push("Hubungkan kolom anak ke kunci induk")
  }
  m.columns.forEach((c) => {
    if (!c.target.trim()) out.push(`Kolom ${c.source}: nama target kosong`)
  })
  m.processors.forEach((p, i) => {
    for (const msg of processorProblems(p))
      out.push(
        `Processor ${i + 1} (${p.label || PROCESSOR_META[p.kind].label}): ${msg}`
      )
  })
  m.arrayTables.forEach((a) => {
    if (!a.table.trim() || !a.parentKeyColumn.trim() || !a.indexColumn.trim())
      out.push(`Array ${a.field}: nama tabel/kolom kosong`)
    if (!a.columns.length) out.push(`Array ${a.field}: tidak ada kolom`)
  })
  if (m.identity.strategy === "customKey" && !m.identity.columns.length)
    out.push("Pilih kolom untuk kunci kustom")
  return out
}

/** Identity columns as the compiler resolves them (needed for key markers and embed). */
function identityColumnsOf(
  m: TableMapping,
  schema: TableSchema | undefined,
  sourceIsMongo: boolean
): string[] {
  if (sourceIsMongo) return ["_id"]
  const s = m.identity.strategy
  if (s === "rowHash" || s === "appendOnly") return []
  if (s === "fullRefresh")
    return m.identity.columns.length
      ? m.identity.columns
      : (schema?.primaryKey ?? [])
  return m.identity.columns
}

export function PipelineEditor({
  initial,
  pipelineId,
  version,
  jobCount,
  embedSuggestions: initialSuggestions = [],
  onSave,
}: {
  initial: PipelineDraft
  pipelineId?: string
  version?: number
  jobCount?: number
  embedSuggestions?: EmbedSuggestion[]
  onSave: (draft: PipelineDraft) => Promise<void>
}) {
  const toast = useToast()
  const canEdit = useCan("operator")
  const [draft, setDraft] = React.useState<PipelineDraft>(initial)
  const [dirty, setDirty] = React.useState(!pipelineId)
  const [saving, setSaving] = React.useState(false)
  const [selected, setSelected] = React.useState<string>(
    initial.definition.tables[0]?.source ?? ""
  )
  const [tab, setTab] = React.useState<Tab>("mapping")
  // hasil profil per tabel sumber: bertahan saat pindah tab, jadi peringatan basi bisa tampil
  const [profiles, setProfiles] = React.useState<Record<string, ProfileSnapshot>>({})
  const [suggestions, setSuggestions] =
    React.useState<EmbedSuggestion[]>(initialSuggestions)
  const [planOpen, setPlanOpen] = React.useState(false)
  const [planCdc, setPlanCdc] = React.useState(true)
  const [plan, setPlan] = React.useState<PlanResult | null>(null)
  const [planBusy, setPlanBusy] = React.useState(false)
  const [planError, setPlanError] = React.useState<string | null>(null)
  const [addOpen, setAddOpen] = React.useState(false)
  const [addKeys, setAddKeys] = React.useState<string[]>([])
  const [addBusy, setAddBusy] = React.useState(false)
  const [versionsOpen, setVersionsOpen] = React.useState(false)
  const [rulesOpen, setRulesOpen] = React.useState(false)

  const { data: conns } = useSWR<{ connections: Connection[] }>(
    "/api/connections"
  )
  // Schemas of the pipeline's own tables only (reading a whole MongoDB database is slow and loads a shared source).
  // The list goes in a POST body: with ~1,000+ tables a query string exceeds the HTTP header limit (431).
  const pipelineSources = draft.definition.tables.map((t) => t.source)
  const schemaUrl = `/api/connections/${draft.sourceConnectionId}/schema`
  const { data: schemaData, error: schemaError } = useSWR<{
    tables: TableSchema[]
    refreshedAt: string
  }>(
    pipelineSources.length
      ? [schemaUrl, pipelineSources.join("\n")]
      : schemaUrl,
    (key: string | [string, string]) =>
      typeof key === "string"
        ? api(key)
        : api(key[0], { method: "POST", body: { tables: key[1].split("\n") } }),
    { revalidateOnFocus: false, keepPreviousData: true }
  )
  // The full list of source tables is only needed when adding tables
  const { data: catalog, error: catalogError } = useSWR<{
    tables: TableSchema[]
    refreshedAt: string
  }>(addOpen ? `/api/connections/${draft.sourceConnectionId}/schema` : null, {
    revalidateOnFocus: false,
  })
  const { data: versions } = useSWR<{
    versions: {
      version: number
      created_at: string
      created_by: string | null
    }[]
  }>(
    versionsOpen && pipelineId ? `/api/pipelines/${pipelineId}/versions` : null
  )

  const source = conns?.connections.find(
    (c) => c.id === draft.sourceConnectionId
  )
  const target = conns?.connections.find(
    (c) => c.id === draft.targetConnectionId
  )
  const schema = React.useMemo(() => schemaData?.tables ?? [], [schemaData])
  const tables = draft.definition.tables
  const mapping = tables.find((t) => t.source === selected) ?? tables[0]
  const table = mapping
    ? schema.find((s) => s.key === mapping.source)
    : undefined

  React.useEffect(() => {
    if (!dirty) return
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault()
    }
    window.addEventListener("beforeunload", handler)
    return () => window.removeEventListener("beforeunload", handler)
  }, [dirty])

  const setDefinition = (fn: (tables: TableMapping[]) => TableMapping[]) => {
    setDraft((d) => ({
      ...d,
      definition: { ...d.definition, tables: fn(d.definition.tables) },
    }))
    setDirty(true)
    setPlan(null)
  }
  const updateMapping = (source: string, patch: Partial<TableMapping>) =>
    setDefinition((ts) =>
      ts.map((t) => (t.source === source ? { ...t, ...patch } : t))
    )

  if (!conns || (!schemaData && !schemaError))
    return <Skeleton className="h-[32rem]" />
  if (!source || !target)
    return (
      <Alert tone="danger" title="Koneksi pipeline tidak ditemukan">
        Koneksi sumber atau target sudah dihapus.
      </Alert>
    )
  if (schemaError)
    return (
      <Alert tone="danger" title="Skema sumber tidak bisa dibaca">
        {schemaError.message}
      </Alert>
    )

  const sourceIsMongo = source.type === "mongodb"
  const targetIsMongo = target.type === "mongodb"
  const allProblems = tables
    .filter((t) => t.enabled)
    .flatMap((t) =>
      mappingProblems(t).map((p) => ({ table: t.source, message: p }))
    )
  const problemTables = new Set(allProblems.map((p) => p.table))
  const enabledCount = tables.filter((t) => t.enabled).length

  const save = async () => {
    if (!draft.name.trim()) {
      toast({ tone: "error", title: "Nama pipeline wajib diisi" })
      return
    }
    if (enabledCount === 0) {
      toast({ tone: "error", title: "Aktifkan minimal satu tabel" })
      return
    }
    if (allProblems.length) {
      setSelected(allProblems[0].table)
      toast({
        tone: "error",
        title: `${allProblems.length} isian belum lengkap`,
        description: `${allProblems[0].table}: ${allProblems[0].message}`,
      })
      return
    }
    setSaving(true)
    try {
      await onSave(draft)
      setDirty(false)
    } catch (err) {
      toast({
        tone: "error",
        title: "Gagal menyimpan pipeline",
        description: errorMessage(err),
      })
    } finally {
      setSaving(false)
    }
  }

  const runPlan = async (cdc = planCdc) => {
    setPlanOpen(true)
    if (allProblems.length) {
      setPlan(null)
      setPlanError(
        `Lengkapi dulu isian yang kosong: ${allProblems[0].table} — ${allProblems[0].message}`
      )
      return
    }
    setPlanBusy(true)
    setPlanError(null)
    try {
      const res = await api<PlanResult>("/api/pipelines/plan", {
        body: {
          sourceConnectionId: draft.sourceConnectionId,
          targetConnectionId: draft.targetConnectionId,
          definition: draft.definition,
          cdc,
        },
      })
      setPlan(res)
    } catch (err) {
      setPlan(null)
      setPlanError(errorMessage(err))
    } finally {
      setPlanBusy(false)
    }
  }

  const addTables = async () => {
    if (!addKeys.length) return
    setAddBusy(true)
    try {
      const res = await api<{
        definition: PipelineDefinition
        embedSuggestions: EmbedSuggestion[]
      }>("/api/pipelines/draft", {
        body: {
          sourceConnectionId: draft.sourceConnectionId,
          targetConnectionId: draft.targetConnectionId,
          tables: [...new Set([...addKeys, ...tables.map((t) => t.source)])],
          targetNamespace: tables.find((t) => t.target.namespace)?.target
            .namespace,
        },
      })
      const existing = new Set(tables.map((t) => t.source))
      const fresh = res.definition.tables.filter((t) => !existing.has(t.source))
      setDefinition((ts) => [...ts, ...fresh])
      setSuggestions(
        res.embedSuggestions.filter(
          (s) =>
            fresh.some((f) => f.source === s.child) ||
            fresh.some((f) => f.source === s.parent)
        )
      )
      setSelected(fresh[0]?.source ?? selected)
      setAddOpen(false)
      setAddKeys([])
      toast({ tone: "success", title: `${fresh.length} tabel ditambahkan` })
    } catch (err) {
      toast({
        tone: "error",
        title: "Gagal menambah tabel",
        description: errorMessage(err),
      })
    } finally {
      setAddBusy(false)
    }
  }

  const applySuggestion = (s: EmbedSuggestion) => {
    updateMapping(s.child, {
      mode: "embed",
      embed: {
        parent: s.parent,
        field: s.field,
        kind: "array",
        foreignKey: s.foreignKey,
      },
      targetAction: "create",
    })
    setSuggestions((all) => all.filter((x) => x !== s))
    setSelected(s.child)
  }

  const visibleSuggestions = suggestions.filter((s) => {
    const child = tables.find((t) => t.source === s.child)
    const parent = tables.find((t) => t.source === s.parent)
    return (
      child &&
      parent &&
      child.mode !== "embed" &&
      parent.mode === "collection" &&
      child.enabled &&
      parent.enabled
    )
  })

  // ---- selected table helpers
  const keyColumns = mapping
    ? identityColumnsOf(mapping, table, sourceIsMongo)
    : []
  const outputs = mapping
    ? [
        ...new Set(
          mapping.processors
            .filter((p) => p.enabled !== false)
            .flatMap(processorOutputs)
        ),
      ]
    : []
  const unmappedOutputs = mapping
    ? outputs.filter(
        (o) =>
          !mapping.columns.some((c) => c.source === o) &&
          !(table && findColumn(table, o))
      )
    : []
  const convertHints =
    mapping?.processors
      .filter(
        (p) => p.enabled !== false && p.kind === "convert" && p.field && p.to
      )
      .filter((p) => {
        const col = mapping.columns.find(
          (c) => c.source === p.field && c.include
        )
        return (
          col &&
          (col.type ??
            (table ? findColumn(table, p.field!)?.type : undefined)) !== p.to
        )
      }) ?? []
  const parents = tables.filter(
    (t) => t.source !== mapping?.source && t.enabled && t.mode === "collection"
  )
  const parentMapping = mapping?.embed
    ? tables.find((t) => t.source === mapping.embed!.parent)
    : undefined
  const parentKeyColumns = parentMapping
    ? identityColumnsOf(
        parentMapping,
        schema.find((s) => s.key === parentMapping.source),
        sourceIsMongo
      )
    : []
  const fieldsBefore = table
    ? sourceIsMongo
      ? columnPaths(table.columns)
      : table.columns.map((c) => c.name)
    : []
  const showArrays = sourceIsMongo && !targetIsMongo
  const tableProblems = mapping ? mappingProblems(mapping) : []

  const tabItems: { value: Tab; label: string; count?: number }[] = [
    { value: "mapping", label: "Pemetaan" },
    { value: "identity", label: "Identitas baris" },
    {
      value: "processors",
      label: "Processor",
      count: mapping?.processors.length,
    },
    { value: "quality", label: "Kualitas", count: mapping?.quality?.length },
    ...(mapping?.mode !== "embed" ? [{ value: "history" as Tab, label: "Riwayat" }] : []),
    ...(showArrays
      ? [
          {
            value: "arrays" as Tab,
            label: "Array → tabel",
            count: mapping?.arrayTables.length,
          },
        ]
      : []),
    // viewer tidak boleh melihat isi baris (API menjawab 403); tab pratinjau disembunyikan
    ...(canEdit ? [{ value: "preview" as Tab, label: "Pratinjau" }] : []),
    // viewer boleh: API membuang nilai (min/maks, contoh) untuk viewer
    { value: "profile", label: "Profil data" },
  ]

  return (
    <div className="space-y-4">
      {/* header */}
      <Card>
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_auto]">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Nama pipeline" htmlFor="pl-name">
              <Input
                id="pl-name"
                value={draft.name}
                disabled={!canEdit}
                onChange={(e) => {
                  setDraft((d) => ({ ...d, name: e.target.value }))
                  setDirty(true)
                }}
                aria-invalid={!draft.name.trim()}
                maxLength={120}
              />
            </Field>
            <Field label="Deskripsi" htmlFor="pl-desc">
              <Textarea
                id="pl-desc"
                value={draft.description}
                disabled={!canEdit}
                onChange={(e) => {
                  setDraft((d) => ({ ...d, description: e.target.value }))
                  setDirty(true)
                }}
                className="min-h-10 py-2"
                rows={2}
                maxLength={2000}
              />
            </Field>
          </div>
          <div className="flex flex-col justify-between gap-3 lg:items-end">
            <FlowLine
              source={source}
              target={target}
              className="w-full lg:w-80"
            />
            <div className="flex flex-wrap gap-2 lg:justify-end">
              {pipelineId && (
                <Button variant="ghost" onClick={() => setVersionsOpen(true)}>
                  <HistoryIcon />v{version}
                </Button>
              )}
              <Button variant="outline" onClick={() => setRulesOpen(true)}>
                <WandSparklesIcon />
                Aturan massal
                {ruleCount(draft.definition.rules) > 0 &&
                  ` (${ruleCount(draft.definition.rules)})`}
              </Button>
              <Button
                variant="outline"
                onClick={() => runPlan()}
                disabled={planBusy}
              >
                {planBusy ? <Spinner /> : <ClipboardCheckIcon />}
                Cek rencana
              </Button>
              {canEdit && (
                <Button
                  variant="ink"
                  onClick={save}
                  disabled={saving || (!dirty && Boolean(pipelineId))}
                >
                  {saving ? <Spinner /> : <SaveIcon />}
                  {pipelineId
                    ? dirty
                      ? "Simpan versi baru"
                      : "Tersimpan"
                    : "Simpan pipeline"}
                </Button>
              )}
            </div>
          </div>
        </div>
        <p className="mt-4 text-xs text-muted-foreground">
          Pipeline menyalin baris dan kunci utama saja. Indeks, unik, foreign
          key, default, check, dan sequence/identity tidak ikut; job menyediakan
          skrip SQL-nya di tab &quot;Siap pindah&quot;.
        </p>
        {pipelineId && dirty && (jobCount ?? 0) > 0 && (
          <p className="mt-4 text-xs text-muted-foreground">
            {jobCount} job memakai pipeline ini. Job lama tetap memakai versinya
            sendiri sampai Anda memilih &quot;Pakai versi pipeline terbaru&quot;
            di detail job.
          </p>
        )}
      </Card>

      {visibleSuggestions.length > 0 && canEdit && (
        <Alert
          tone="info"
          title="Saran: sisipkan tabel anak ke dokumen induk"
          action={
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setSuggestions([])}
            >
              Abaikan
            </Button>
          }
        >
          <ul className="mt-1 space-y-1.5">
            {visibleSuggestions.map((s) => (
              <li
                key={`${s.child}-${s.parent}`}
                className="flex flex-wrap items-center gap-2"
              >
                <SparklesIcon className="size-4 text-info" />
                <span>
                  <b className="font-mono">{s.child}</b> → array{" "}
                  <b className="font-mono">
                    {tables.find((t) => t.source === s.parent)?.target.name}.
                    {s.field}
                  </b>{" "}
                  (lewat {s.foreignKey.map((f) => f.child).join(", ")})
                </span>
                <Button
                  variant="soft"
                  size="sm"
                  onClick={() => applySuggestion(s)}
                >
                  Terapkan
                </Button>
              </li>
            ))}
          </ul>
        </Alert>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
        {/* table list */}
        <Card padding="sm" className="lg:sticky lg:top-6 lg:self-start">
          <div className="flex items-center justify-between px-1 pb-3">
            <p className="text-sm font-semibold">
              Tabel{" "}
              <span className="font-normal text-muted-foreground">
                ({enabledCount} aktif)
              </span>
            </p>
            {canEdit && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setAddOpen(true)}
              >
                <PlusIcon /> Tambah
              </Button>
            )}
          </div>
          <ul className="max-h-[60vh] scrollbar-thin space-y-1 overflow-y-auto lg:max-h-[calc(100dvh-12rem)]">
            {tables.map((t) => {
              const active = t.source === mapping?.source
              const missing = !schema.some((s) => s.key === t.source)
              return (
                <li key={t.source}>
                  <div
                    className={cn(
                      "flex items-center gap-2 rounded-2xl border px-2.5 py-2 transition-colors duration-150",
                      active
                        ? "border-foreground bg-foreground text-background"
                        : "border-transparent hover:bg-accent",
                      !t.enabled && !active && "opacity-60"
                    )}
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-left"
                      onClick={() => setSelected(t.source)}
                    >
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium">
                          {t.source}
                        </span>
                        {(problemTables.has(t.source) || missing) && (
                          <AlertTriangleIcon
                            className={cn(
                              "size-3.5 shrink-0",
                              active ? "text-highlight" : "text-danger"
                            )}
                            aria-label="Perlu diperbaiki"
                          />
                        )}
                      </span>
                      <span
                        className={cn(
                          "block truncate text-xs",
                          active
                            ? "text-background/70"
                            : "text-muted-foreground"
                        )}
                      >
                        {t.mode === "embed" && t.embed
                          ? `↳ ${tables.find((x) => x.source === t.embed!.parent)?.target.name ?? "?"}.${t.embed.field}`
                          : `→ ${t.target.namespace ? `${t.target.namespace}.` : ""}${t.target.name}`}
                        {" · "}
                        {sourceIsMongo
                          ? "_id"
                          : STRATEGY_LABEL[t.identity.strategy]}
                      </span>
                    </button>
                    {canEdit && (
                      <Switch
                        checked={t.enabled}
                        aria-label={`Sertakan ${t.source} di pipeline`}
                        onCheckedChange={(v) =>
                          updateMapping(t.source, { enabled: v })
                        }
                      />
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        </Card>

        {/* selected table */}
        {mapping && (
          <Card className="min-w-0">
            <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="truncate text-lg font-semibold tracking-tight">
                  {mapping.source}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {table
                    ? `${table.columns.length} kolom · ~${formatNumber(table.estimatedRows)} baris`
                    : "Tidak ada di skema sumber"}
                  {" · "}
                  {DB_LABEL[source.type]} → {DB_LABEL[target.type]}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {!mapping.enabled && <Badge variant="outline">Nonaktif</Badge>}
                {canEdit && tables.length > 1 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      const next = tables.filter(
                        (t) => t.source !== mapping.source
                      )
                      setDefinition(() => next)
                      setSelected(next[0]?.source ?? "")
                    }}
                  >
                    <Trash2Icon className="text-danger" />
                    Keluarkan dari pipeline
                  </Button>
                )}
              </div>
            </div>

            {!table ? (
              <Alert tone="danger" title="Tabel sumber tidak ditemukan">
                Tabel ini tidak ada di skema tersimpan koneksi {source.name}.
                Baca ulang skema di halaman{" "}
                <Link
                  className="font-semibold underline"
                  href={`/connections/${source.id}`}
                >
                  koneksi
                </Link>{" "}
                atau keluarkan tabel ini dari pipeline.
              </Alert>
            ) : (
              <>
                <Tabs
                  value={tab}
                  onChange={setTab}
                  items={tabItems}
                  className="mb-5"
                />
                {tableProblems.length > 0 && tab !== "preview" && (
                  <Alert
                    tone="danger"
                    title="Lengkapi isian berikut"
                    className="mb-4"
                  >
                    <ul className="list-disc pl-5">
                      {tableProblems.slice(0, 6).map((p) => (
                        <li key={p}>{p}</li>
                      ))}
                    </ul>
                  </Alert>
                )}

                {tab === "mapping" && (
                  <div className="space-y-6">
                    <TargetSettings
                      mapping={mapping}
                      targetType={target.type}
                      sourceType={source.type}
                      parents={parents}
                      parentKeyColumns={parentKeyColumns}
                      table={table}
                      onChange={(patch) => updateMapping(mapping.source, patch)}
                      disabled={!canEdit}
                    />
                    {(unmappedOutputs.length > 0 || convertHints.length > 0) &&
                      canEdit && (
                        <div className="space-y-2">
                          {unmappedOutputs.length > 0 && (
                            <Alert
                              tone="info"
                              title="Field dari processor belum dipetakan"
                              action={
                                <Button
                                  variant="soft"
                                  size="sm"
                                  onClick={() =>
                                    updateMapping(mapping.source, {
                                      columns: [
                                        ...mapping.columns,
                                        ...unmappedOutputs.map((o) => ({
                                          source: o,
                                          target: o.replace(/\./g, "_"),
                                          include: true,
                                        })),
                                      ],
                                    })
                                  }
                                >
                                  Tambahkan
                                </Button>
                              }
                            >
                              <span className="font-mono">
                                {unmappedOutputs.join(", ")}
                              </span>{" "}
                              dibuat processor tapi belum ada di daftar kolom,
                              jadi tidak ikut ke target.
                            </Alert>
                          )}
                          {convertHints.map((p) => (
                            <Alert
                              key={p.id}
                              tone="warning"
                              title={`Processor mengubah ${p.field} ke ${p.to}`}
                              action={
                                <Button
                                  variant="soft"
                                  size="sm"
                                  onClick={() =>
                                    updateMapping(mapping.source, {
                                      columns: mapping.columns.map((c) =>
                                        c.source === p.field
                                          ? { ...c, type: p.to }
                                          : c
                                      ),
                                    })
                                  }
                                >
                                  Samakan
                                </Button>
                              }
                            >
                              Tipe kolom target {p.field} masih berbeda. Samakan
                              supaya nilai hasil konversi tidak diubah kembali
                              saat ditulis.
                            </Alert>
                          ))}
                        </div>
                      )}
                    <div>
                      <p className="mb-2 text-sm font-semibold">Kolom</p>
                      <ColumnGrid
                        mapping={mapping}
                        table={table}
                        sourceType={source.type}
                        targetType={target.type}
                        keyColumns={keyColumns}
                        extraFields={outputs}
                        onChange={(columns) =>
                          updateMapping(mapping.source, { columns })
                        }
                        disabled={!canEdit}
                      />
                    </div>
                  </div>
                )}

                {tab === "identity" && (
                  <IdentityEditor
                    mapping={mapping}
                    table={table}
                    sourceType={source.type}
                    sourceConnectionId={source.id}
                    embedded={
                      mapping.mode === "embed" ||
                      tables.some(
                        (t) =>
                          t.mode === "embed" &&
                          t.embed?.parent === mapping.source
                      )
                    }
                    disabled={!canEdit}
                    onChange={(identity) => {
                      // key columns must be mapped: include them automatically
                      const cols = mapping.columns.map((c) =>
                        identity.columns.includes(c.source)
                          ? { ...c, include: true }
                          : c
                      )
                      updateMapping(mapping.source, { identity, columns: cols })
                    }}
                  />
                )}

                {tab === "processors" && (
                  <ProcessorCanvas
                    processors={mapping.processors}
                    onChange={(processors) =>
                      updateMapping(mapping.source, { processors })
                    }
                    fields={fieldsBefore}
                    sourceLabel={mapping.source}
                    sourceRows={table.estimatedRows}
                    targetLabel={
                      mapping.mode === "embed" && mapping.embed
                        ? `${parentMapping?.target.name ?? "?"}.${mapping.embed.field}`
                        : `${target.name} · ${mapping.target.name}`
                    }
                    mappedColumns={
                      mapping.columns.filter((c) => c.include).length
                    }
                    disabled={!canEdit}
                  />
                )}

                {tab === "arrays" && showArrays && (
                  <ArrayTablesEditor
                    mapping={mapping}
                    table={table}
                    onChange={(arrayTables) =>
                      updateMapping(mapping.source, { arrayTables })
                    }
                    disabled={!canEdit}
                  />
                )}

                {tab === "quality" && (
                  <QualityEditor
                    tableName={mapping.source}
                    rules={mapping.quality ?? []}
                    onChange={(quality) =>
                      updateMapping(mapping.source, { quality })
                    }
                    disabled={!canEdit}
                  />
                )}

                {tab === "history" && mapping.mode !== "embed" && (
                  <HistoryEditor
                    mapping={mapping}
                    sourceType={source.type}
                    onChange={(history) =>
                      updateMapping(mapping.source, { history })
                    }
                    disabled={!canEdit}
                  />
                )}

                {tab === "profile" && (
                  <ProfilePanel
                    key={mapping.source}
                    sourceConnectionId={draft.sourceConnectionId}
                    targetConnectionId={draft.targetConnectionId}
                    definition={draft.definition}
                    table={mapping.source}
                    saved={profiles[mapping.source]}
                    onSaved={(snap) =>
                      setProfiles((p) => ({ ...p, [mapping.source]: snap }))
                    }
                    disabledReason={
                      !mapping.enabled
                        ? "Tabel ini nonaktif. Aktifkan untuk membuat profil."
                        : allProblems.length
                          ? `Lengkapi dulu isian yang kosong: ${allProblems[0].table} — ${allProblems[0].message}`
                          : null
                    }
                  />
                )}

                {tab === "preview" && canEdit && (
                  <PreviewPanel
                    key={mapping.source}
                    sourceConnectionId={draft.sourceConnectionId}
                    targetConnectionId={draft.targetConnectionId}
                    definition={draft.definition}
                    table={mapping.source}
                    disabledReason={
                      !mapping.enabled
                        ? "Tabel ini nonaktif. Aktifkan untuk melihat pratinjau."
                        : allProblems.length
                          ? `Lengkapi dulu isian yang kosong: ${allProblems[0].table} — ${allProblems[0].message}`
                          : null
                    }
                  />
                )}
              </>
            )}
          </Card>
        )}
      </div>

      {pipelineId && canEdit && !dirty && (
        <div className="flex justify-end">
          <Button asChild variant="soft">
            <Link href={`/jobs?new=1&pipeline=${pipelineId}`}>
              <ZapIcon /> Buat job dari pipeline ini
            </Link>
          </Button>
        </div>
      )}

      <BulkRulesDialog
        key={rulesOpen ? "terbuka" : "tertutup"}
        open={rulesOpen}
        onOpenChange={setRulesOpen}
        definition={draft.definition}
        sourceConnectionId={draft.sourceConnectionId}
        targetConnectionId={draft.targetConnectionId}
        canEdit={canEdit}
        onApply={(rules) => {
          setDraft((d) => ({ ...d, definition: { ...d.definition, rules } }))
          setDirty(true)
          setPlan(null)
        }}
      />

      <Dialog
        open={planOpen}
        onOpenChange={setPlanOpen}
        size="lg"
        title="Rencana migrasi"
        description="Validasi pemetaan, tipe kolom di target, perintah DDL yang akan dijalankan, dan prasyarat sumber."
        footer={
          <>
            <Switch
              checked={planCdc}
              onCheckedChange={(v) => {
                setPlanCdc(v)
                void runPlan(v)
              }}
              label="Periksa prasyarat CDC"
            />
            <Button
              variant="outline"
              className="ml-auto"
              onClick={() => runPlan()}
              disabled={planBusy}
            >
              {planBusy && <Spinner />}
              Periksa ulang
            </Button>
          </>
        }
      >
        {planBusy && !plan && <Skeleton className="h-48" />}
        {planError && <Alert tone="danger">{planError}</Alert>}
        {plan && (
          <PlanView
            plan={plan}
            onSelectTable={(k) => {
              if (tables.some((t) => t.source === k)) {
                setSelected(k)
                setPlanOpen(false)
              }
            }}
          />
        )}
      </Dialog>

      <Dialog
        open={addOpen}
        onOpenChange={setAddOpen}
        size="lg"
        title="Tambah tabel ke pipeline"
        description={`Dari koneksi ${source.name}. Pemetaan awal dibuat otomatis dan bisa diubah.`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setAddOpen(false)}>
              Batal
            </Button>
            <Button
              variant="ink"
              onClick={addTables}
              disabled={addBusy || addKeys.length === 0}
            >
              {addBusy && <Spinner />}
              Tambahkan {addKeys.length || ""} tabel
            </Button>
          </>
        }
      >
        {catalogError ? (
          <Alert tone="danger" title="Daftar tabel tidak bisa dibaca">
            {catalogError.message}
          </Alert>
        ) : catalog ? (
          <TablePicker
            tables={catalog.tables}
            sourceType={source.type}
            selected={addKeys}
            onChange={setAddKeys}
            disabledKeys={tables.map((t) => t.source)}
            className="h-[55vh]"
          />
        ) : (
          <Skeleton className="h-[55vh]" />
        )}
      </Dialog>

      <Dialog
        open={versionsOpen}
        onOpenChange={setVersionsOpen}
        title="Riwayat versi"
        description="Setiap simpan membuat versi baru. Job menyimpan salinan definisi versi yang dipakainya."
        size="sm"
      >
        {!versions ? (
          <Skeleton className="h-24" />
        ) : (
          <ul className="space-y-2">
            {versions.versions.map((v) => (
              <li
                key={v.version}
                className="flex items-center gap-3 rounded-2xl border border-border/70 p-3 text-sm"
              >
                <GitBranchIcon className="size-4 text-muted-foreground" />
                <span className="font-semibold">v{v.version}</span>
                <span className="text-muted-foreground">
                  {formatDateTime(v.created_at)}
                </span>
                <span className="ml-auto truncate text-xs text-muted-foreground">
                  {v.created_by ?? "—"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Dialog>
    </div>
  )
}
