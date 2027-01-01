"use client"

import * as React from "react"
import { useParams } from "next/navigation"
import useSWR from "swr"
import {
  KeyRoundIcon,
  ListChecksIcon,
  PencilIcon,
  PlugZapIcon,
  RefreshCwIcon,
  SearchIcon,
  TableIcon,
} from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import { useCan } from "@/lib/auth"
import type {
  ColumnDef,
  Connection,
  Prerequisite,
  TableSchema,
} from "@/lib/types"
import {
  DB_LABEL,
  formatNumber,
  formatRelative,
  TYPE_LABEL,
} from "@/lib/format"
import { cn } from "@/lib/utils"
import { PageHeader } from "@/components/app-shell"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/form"
import {
  Alert,
  DataTable,
  EmptyState,
  Skeleton,
  Spinner,
  Tabs,
  ValueCell,
} from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"
import { DbIcon } from "@/components/db"
import { ConnectionFormDialog } from "@/components/connection-form"
import { PrerequisiteList } from "@/components/prerequisites"
import { AiConvertCard } from "@/components/connection/ai-convert"

function flatten(
  cols: ColumnDef[],
  depth = 0,
  prefix = ""
): { col: ColumnDef; depth: number; path: string }[] {
  const out: { col: ColumnDef; depth: number; path: string }[] = []
  for (const c of cols) {
    const path = prefix ? `${prefix}.${c.name}` : c.name
    out.push({ col: c, depth, path })
    if (c.children?.length) out.push(...flatten(c.children, depth + 1, path))
    if (c.elementChildren?.length)
      out.push(...flatten(c.elementChildren, depth + 1, `${path}[]`))
  }
  return out
}

export default function ConnectionDetailPage() {
  const { id } = useParams<{ id: string }>()
  const toast = useToast()
  const canEdit = useCan("operator")
  const {
    data: connData,
    error: connError,
    mutate: mutateConn,
  } = useSWR<{ connection: Connection }>(`/api/connections/${id}`)
  const {
    data: schema,
    error: schemaError,
    isLoading: schemaLoading,
    mutate: mutateSchema,
  } = useSWR<{ tables: TableSchema[]; refreshedAt: string }>(
    `/api/connections/${id}/schema`,
    { revalidateOnFocus: false }
  )
  const [refreshing, setRefreshing] = React.useState(false)
  const [testing, setTesting] = React.useState(false)
  const [editOpen, setEditOpen] = React.useState(false)
  const [query, setQuery] = React.useState("")
  const [selected, setSelected] = React.useState<string | null>(null)
  const [tab, setTab] = React.useState<"columns" | "keys" | "sample">("columns")
  const [sample, setSample] = React.useState<{
    table: string
    columns: string[]
    rows: Record<string, unknown>[]
  } | null>(null)
  const [sampleBusy, setSampleBusy] = React.useState(false)
  const [sampleError, setSampleError] = React.useState<string | null>(null)
  const [checks, setChecks] = React.useState<Prerequisite[] | null>(null)
  const [checkBusy, setCheckBusy] = React.useState(false)
  const [checkError, setCheckError] = React.useState<string | null>(null)

  const conn = connData?.connection
  const tables = React.useMemo(() => schema?.tables ?? [], [schema])
  const filtered = tables.filter((t) =>
    t.key.toLowerCase().includes(query.trim().toLowerCase())
  )
  const currentKey = selected ?? tables[0]?.key ?? null
  const listed = tables.find((t) => t.key === currentKey) ?? null
  // MongoDB lists collections without reading columns; the columns of the open collection are read on demand
  const { data: detail, error: detailError } = useSWR<{
    tables: TableSchema[]
  }>(
    listed?.light
      ? `/api/connections/${id}/schema?tables=${encodeURIComponent(listed.key)}`
      : null,
    { revalidateOnFocus: false }
  )
  const table =
    (listed?.light ? detail?.tables.find((t) => t.key === listed.key) : null) ??
    listed
  const columnsPending = Boolean(table?.light)

  const refresh = async () => {
    setRefreshing(true)
    try {
      const res = await api<{ tables: TableSchema[]; refreshedAt: string }>(
        `/api/connections/${id}/schema?refresh=1`
      )
      await mutateSchema(res, { revalidate: false })
      toast({
        tone: "success",
        title: "Skema diperbarui",
        description: `${formatNumber(res.tables.length)} tabel/koleksi`,
      })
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

  const test = async () => {
    setTesting(true)
    try {
      const res = await api<
        | { ok: true; version: string; latencyMs: number }
        | { ok: false; error: string }
      >(`/api/connections/${id}/test`, { body: {} })
      if (res.ok)
        toast({
          tone: "success",
          title: "Terhubung",
          description: `${res.version} · ${res.latencyMs} ms`,
        })
      else
        toast({
          tone: "error",
          title: "Gagal terhubung",
          description: res.error,
        })
    } catch (err) {
      toast({
        tone: "error",
        title: "Tes koneksi tidak dijalankan",
        description: errorMessage(err),
      })
    } finally {
      setTesting(false)
    }
  }

  const loadSample = async (t: TableSchema) => {
    setSampleBusy(true)
    setSampleError(null)
    try {
      const res = await api<{
        columns: string[]
        rows: Record<string, unknown>[]
      }>(
        `/api/connections/${id}/tables/${encodeURIComponent(t.key)}/sample?limit=20`
      )
      setSample({ table: t.key, ...res })
    } catch (err) {
      setSampleError(errorMessage(err))
    } finally {
      setSampleBusy(false)
    }
  }

  const runChecks = async () => {
    setCheckBusy(true)
    setCheckError(null)
    try {
      const res = await api<{ checks: Prerequisite[] }>(
        `/api/connections/${id}/prerequisites`,
        { body: { tables: tables.map((t) => t.key), cdc: true } }
      )
      setChecks(res.checks)
    } catch (err) {
      setCheckError(errorMessage(err))
    } finally {
      setCheckBusy(false)
    }
  }

  if (connError)
    return (
      <Alert tone="danger" title="Koneksi tidak bisa dimuat">
        {connError.message}
      </Alert>
    )
  if (!conn) return <Skeleton className="h-64" />

  const sampleRows =
    sample && table && sample.table === table.key ? sample : null
  const sampleColumns = sampleRows
    ? [
        ...new Set([
          ...sampleRows.columns,
          ...sampleRows.rows.flatMap((r) => Object.keys(r)),
        ]),
      ]
    : []

  return (
    <>
      <PageHeader
        back={{ href: "/connections", label: "Koneksi" }}
        title={
          <span className="inline-flex items-center gap-3">
            <DbIcon type={conn.type} size="lg" />
            {conn.name}
          </span>
        }
        description={`${DB_LABEL[conn.type]} · ${conn.options.uri ? "connection string" : `${conn.host}:${conn.port}`} / ${conn.database}`}
        actions={
          <>
            <Button variant="outline" onClick={test} disabled={testing}>
              {testing ? <Spinner /> : <PlugZapIcon />}
              Tes
            </Button>
            <Button variant="outline" onClick={refresh} disabled={refreshing}>
              <RefreshCwIcon className={cn(refreshing && "animate-spin")} />
              Baca ulang skema
            </Button>
            {canEdit && (
              <Button variant="ink" onClick={() => setEditOpen(true)}>
                <PencilIcon />
                Ubah
              </Button>
            )}
          </>
        }
      />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
        <Card
          padding="sm"
          className="lg:sticky lg:top-6 lg:max-h-[calc(100dvh-3rem)] lg:self-start lg:overflow-hidden"
        >
          <div className="flex items-center justify-between px-1 pb-3">
            <p className="text-sm font-semibold">
              {conn.type === "mongodb" ? "Koleksi" : "Tabel"}
            </p>
            <span className="text-xs text-muted-foreground">
              {schema ? `dibaca ${formatRelative(schema.refreshedAt)}` : ""}
            </span>
          </div>
          <div className="relative mb-3">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Cari tabel…"
              className="pl-9"
              aria-label="Cari tabel"
            />
          </div>
          {schemaLoading && (
            <div className="space-y-2">
              <p className="px-1 text-xs text-muted-foreground">
                Membaca skema dari database…
              </p>
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-10" />
              ))}
            </div>
          )}
          {schemaError && <Alert tone="danger">{schemaError.message}</Alert>}
          {schema && (
            <ul className="-mx-1 max-h-[60vh] scrollbar-thin space-y-0.5 overflow-y-auto px-1 lg:max-h-[calc(100dvh-14rem)]">
              {filtered.map((t) => {
                const hasKey =
                  conn.type === "mongodb" ||
                  t.primaryKey.length > 0 ||
                  t.uniqueKeys.some((u) => !u.nullable)
                return (
                  <li key={t.key}>
                    <button
                      type="button"
                      onClick={() => {
                        setSelected(t.key)
                        setSampleError(null)
                      }}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm transition-colors duration-150",
                        currentKey === t.key
                          ? "bg-foreground text-background"
                          : "hover:bg-accent"
                      )}
                    >
                      <span className="min-w-0">
                        <span className="block truncate font-medium">
                          {t.name}
                        </span>
                        <span
                          className={cn(
                            "block truncate text-xs",
                            currentKey === t.key
                              ? "text-background/70"
                              : "text-muted-foreground"
                          )}
                        >
                          {t.namespace}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {!hasKey && (
                          <span
                            title="Tidak punya primary key / unique key"
                            className={cn(
                              "rounded-full px-1.5 text-[10px] font-bold",
                              currentKey === t.key
                                ? "bg-highlight text-highlight-foreground"
                                : "bg-[color-mix(in_oklab,var(--warning),transparent_80%)] text-warning"
                            )}
                          >
                            tanpa PK
                          </span>
                        )}
                        <span
                          className={cn(
                            "tabular text-xs",
                            currentKey === t.key
                              ? "text-background/70"
                              : "text-muted-foreground"
                          )}
                        >
                          ~{formatNumber(t.estimatedRows)}
                        </span>
                      </span>
                    </button>
                  </li>
                )
              })}
              {filtered.length === 0 && (
                <li className="px-3 py-6 text-center text-sm text-muted-foreground">
                  Tidak ada tabel yang cocok
                </li>
              )}
            </ul>
          )}
        </Card>

        <div className="min-w-0 space-y-4">
          {schema && tables.length === 0 && (
            <EmptyState
              icon={<TableIcon />}
              title="Database kosong"
              description="Tidak ada tabel atau koleksi yang terbaca. Periksa nama database, schema, dan hak akses user."
            />
          )}
          {table && (
            <Card>
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle className="text-lg">{table.key}</CardTitle>
                  <CardDescription>
                    {table.kind === "collection" ? "Koleksi" : "Tabel"} · ~
                    {formatNumber(table.estimatedRows)} baris ·{" "}
                    {columnsPending
                      ? "membaca kolom…"
                      : `${table.columns.length} kolom`}
                    {table.replicaIdentity
                      ? ` · replica identity ${table.replicaIdentity}`
                      : ""}
                  </CardDescription>
                </div>
                <Tabs
                  value={tab}
                  onChange={(v) => {
                    setTab(v)
                    if (
                      v === "sample" &&
                      (!sample || sample.table !== table.key)
                    )
                      loadSample(table)
                  }}
                  items={[
                    { value: "columns", label: "Kolom" },
                    { value: "keys", label: "Kunci" },
                    ...(canEdit
                      ? [{ value: "sample" as const, label: "Contoh data" }]
                      : []),
                  ]}
                />
              </CardHeader>

              {columnsPending && tab !== "sample" && (
                <p className="px-6 pb-6 text-sm text-muted-foreground">
                  {detailError
                    ? `Gagal membaca skema koleksi: ${detailError.message}`
                    : "Membaca skema koleksi (hanya koleksi ini, bukan seluruh database)…"}
                </p>
              )}
              {tab === "columns" && !columnsPending && (
                <DataTable>
                  <thead>
                    <tr>
                      <th>Kolom</th>
                      <th>Tipe asli</th>
                      <th>Tipe kanonik</th>
                      <th>Null</th>
                      {table.kind === "collection" && <th>Muncul</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {flatten(table.columns).map(({ col, depth, path }) => (
                      <tr key={path}>
                        <td>
                          <span
                            className="inline-flex items-center gap-1.5"
                            style={{ paddingLeft: depth * 16 }}
                          >
                            {depth > 0 && (
                              <span className="text-muted-foreground">└</span>
                            )}
                            <span className="font-mono text-[13px]">
                              {col.name}
                            </span>
                            {table.primaryKey.includes(col.name) &&
                              depth === 0 && (
                                <KeyRoundIcon
                                  className="size-3.5 text-primary"
                                  aria-label="Primary key"
                                />
                              )}
                            {col.autoIncrement && (
                              <Badge variant="outline">auto</Badge>
                            )}
                          </span>
                        </td>
                        <td className="font-mono text-xs text-muted-foreground">
                          {col.sourceType}
                        </td>
                        <td>
                          <span title={TYPE_LABEL[col.type]}>
                            {col.type}
                            {col.elementType ? `<${col.elementType}>` : ""}
                            {col.precision !== undefined
                              ? `(${col.precision}${col.scale !== undefined ? `,${col.scale}` : ""})`
                              : col.length
                                ? `(${col.length})`
                                : ""}
                          </span>
                          {col.mixedTypes && col.mixedTypes.length > 1 && (
                            <span className="mt-0.5 block text-xs text-warning">
                              campuran: {col.mixedTypes.join(", ")}
                            </span>
                          )}
                        </td>
                        <td>
                          {col.nullable ? (
                            "ya"
                          ) : (
                            <span className="font-semibold">tidak</span>
                          )}
                        </td>
                        {table.kind === "collection" && (
                          <td className="tabular">
                            {col.presence !== undefined
                              ? `${Math.round(col.presence * 100)}%`
                              : "–"}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </DataTable>
              )}

              {tab === "keys" && !columnsPending && (
                <div className="space-y-4 text-sm">
                  <div>
                    <p className="mb-1.5 font-semibold">Primary key</p>
                    {table.primaryKey.length ? (
                      <p className="font-mono text-[13px]">
                        {table.primaryKey.join(", ")}
                      </p>
                    ) : (
                      <Alert
                        tone="warning"
                        title="Tabel ini tidak punya primary key"
                      >
                        Saat membuat pipeline, pilih strategi identitas: unique
                        index (jika ada yang NOT NULL), kunci kustom, hash
                        baris, append-only, atau full refresh.
                      </Alert>
                    )}
                  </div>
                  <div>
                    <p className="mb-1.5 font-semibold">Unique index</p>
                    {table.uniqueKeys.length ? (
                      <ul className="space-y-1">
                        {table.uniqueKeys.map((u) => (
                          <li
                            key={u.name}
                            className="flex flex-wrap items-center gap-2"
                          >
                            <span className="font-mono text-[13px]">
                              {u.name}
                            </span>
                            <span className="text-muted-foreground">
                              ({u.columns.join(", ")})
                            </span>
                            {u.nullable && (
                              <Badge variant="warning">
                                ada kolom nullable
                              </Badge>
                            )}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-muted-foreground">Tidak ada</p>
                    )}
                  </div>
                  <div>
                    <p className="mb-1.5 font-semibold">Foreign key</p>
                    {table.foreignKeys?.length ? (
                      <ul className="space-y-1">
                        {table.foreignKeys.map((f) => (
                          <li key={f.name} className="font-mono text-[13px]">
                            ({f.columns.join(", ")}) → {f.refTable} (
                            {f.refColumns.join(", ")})
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-muted-foreground">Tidak ada</p>
                    )}
                  </div>
                </div>
              )}

              {tab === "sample" && (
                <div>
                  <div className="mb-3 flex items-center justify-between">
                    <p className="text-sm text-muted-foreground">
                      20 baris pertama, dibaca langsung dari database.
                    </p>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => loadSample(table)}
                      disabled={sampleBusy}
                    >
                      <RefreshCwIcon
                        className={cn(sampleBusy && "animate-spin")}
                      />
                      Muat ulang
                    </Button>
                  </div>
                  {sampleError && <Alert tone="danger">{sampleError}</Alert>}
                  {sampleBusy && !sampleRows && <Skeleton className="h-40" />}
                  {sampleRows &&
                    (sampleRows.rows.length === 0 ? (
                      <p className="py-8 text-center text-sm text-muted-foreground">
                        Tabel kosong
                      </p>
                    ) : (
                      <DataTable className="max-h-[28rem]">
                        <thead className="sticky top-0">
                          <tr>
                            {sampleColumns.map((c) => (
                              <th key={c} className="font-mono normal-case">
                                {c}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {sampleRows.rows.map((r, i) => (
                            <tr key={i}>
                              {sampleColumns.map((c) => (
                                <td key={c} className="max-w-72">
                                  <ValueCell value={r[c]} />
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </DataTable>
                    ))}
                </div>
              )}
            </Card>
          )}

          <Card>
            <CardHeader>
              <div>
                <CardTitle>Prasyarat CDC</CardTitle>
                <CardDescription>
                  {conn.type === "postgresql"
                    ? "wal_level=logical, hak REPLICATION, slot tersedia, dan replica identity untuk tabel tanpa PK."
                    : conn.type === "mysql"
                      ? "binlog aktif dengan format ROW dan binlog_row_image=FULL, serta hak REPLICATION SLAVE/CLIENT."
                      : conn.type === "oracle"
                        ? "ARCHIVELOG, supplemental logging (minimal dan per tabel), hak LogMiner untuk user umum C##…, dan FLASHBACK untuk membaca baris AS OF SCN."
                        : conn.type === "sqlserver"
                          ? "Edisi dengan CDC (bukan Express), SQL Server Agent berjalan, CDC aktif di database dan per tabel (sp_cdc_enable_db/table), snapshot isolation, serta hak baca skema cdc."
                          : "MongoDB harus berupa replica set atau sharded cluster agar change streams bisa dipakai."}
                </CardDescription>
              </div>
              <Button
                variant="soft"
                onClick={runChecks}
                disabled={checkBusy || !schema}
              >
                {checkBusy ? <Spinner /> : <ListChecksIcon />}
                Periksa
              </Button>
            </CardHeader>
            {checkError && <Alert tone="danger">{checkError}</Alert>}
            {checks ? (
              <PrerequisiteList checks={checks} />
            ) : (
              !checkError && (
                <p className="text-sm text-muted-foreground">
                  Klik Periksa untuk mengecek semua tabel di koneksi ini.
                </p>
              )
            )}
          </Card>
          {canEdit && conn.type !== "mongodb" && <AiConvertCard connectionId={conn.id} sourceType={conn.type} />}
        </div>
      </div>

      <ConnectionFormDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        connection={conn}
        onSaved={() => {
          toast({ tone: "success", title: "Koneksi diperbarui" })
          mutateConn()
          mutateSchema()
        }}
      />
    </>
  )
}
