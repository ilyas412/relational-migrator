"use client"

import * as React from "react"
import { ArrowRightIcon, RotateCcwIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import type { JobDetail, StageCounter } from "@/lib/types"
import {
  PHASE_LABEL,
  formatDuration,
  formatNumber,
  formatPercent,
  formatRelative,
} from "@/lib/format"
import { cn } from "@/lib/utils"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/dialog"
import { Checkbox } from "@/components/ui/form"
import { useToast } from "@/components/ui/toast"
import { DataTable, EmptyState, Progress } from "@/components/ui/misc"
import { PROCESSOR_META } from "@/components/pipeline/processor-meta"

const PHASE_VARIANT: Record<
  string,
  "neutral" | "info" | "success" | "sage" | "danger" | "outline"
> = {
  pending: "neutral",
  snapshotting: "info",
  snapshotted: "sage",
  streaming: "success",
  skipped: "outline",
  failed: "danger",
}

// Once a job has ended, no table is following changes any more: "streaming" there means CDC ran until the end.
const ENDED = new Set(["completed", "cancelled", "failed"])

/** "Ulangi tabel" (docs/rancangan/ulangi-tabel.md): jobs whose CDC resources still exist, or finished snapshot jobs. */
function canResnapshot(job: JobDetail["job"]) {
  if (
    job.mode === "cdc" ||
    job.status === "draft" ||
    job.status === "cancelled"
  )
    return false
  return !(job.status === "completed" && job.mode !== "snapshot")
}

export function JobTables({
  detail,
  canOperate = false,
  onChanged,
}: {
  detail: JobDetail
  canOperate?: boolean
  onChanged?: () => void
}) {
  const { tables, metrics, job } = detail
  const ended = ENDED.has(job.status)
  const toast = useToast()
  const [selected, setSelected] = React.useState<string[]>([])
  const [confirm, setConfirm] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const selectable = canOperate && canResnapshot(job)
  const waiting = new Set([
    ...(job.resnapshotTables ?? []),
    ...tables.filter((t) => t.resnapshot).map((t) => t.tableKey),
  ])
  const toggle = (key: string, on: boolean) =>
    setSelected((cur) =>
      on ? [...new Set([...cur, key])] : cur.filter((k) => k !== key)
    )
  const resnapshot = async () => {
    setBusy(true)
    try {
      await api(`/api/jobs/${job.id}/resnapshot-tables`, {
        body: { tables: selected },
      })
      toast({
        tone: "success",
        title: `${selected.length} tabel akan disalin ulang`,
        description:
          job.status === "running"
            ? "Job berhenti sebentar lalu langsung antre lagi."
            : "Job sudah diantrekan.",
      })
      setSelected([])
      setConfirm(false)
      onChanged?.()
    } catch (err) {
      toast({
        tone: "error",
        title: "Tidak bisa mengulang tabel",
        description: errorMessage(err),
      })
    } finally {
      setBusy(false)
    }
  }
  if (!tables.length)
    return (
      <EmptyState
        title="Belum ada data tabel"
        description="Status per tabel muncul setelah job pertama kali berjalan."
      />
    )
  return (
    <>
      {selectable && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            Pilih tabel untuk disalin ulang tanpa menyalin tabel lain
            {job.mode === "snapshot_cdc"
              ? "; tabel lain melanjutkan CDC dari checkpoint."
              : "."}
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={!selected.length || busy}
            onClick={() => setConfirm(true)}
          >
            <RotateCcwIcon />
            Ulangi tabel terpilih
            {selected.length ? ` (${selected.length})` : ""}
          </Button>
        </div>
      )}
      <DataTable>
        <thead>
          <tr>
            {selectable && (
              <th className="w-8">
                <Checkbox
                  aria-label="Pilih semua tabel"
                  checked={selected.length === tables.length}
                  onChange={(e) =>
                    setSelected(
                      e.currentTarget.checked
                        ? tables.map((t) => t.tableKey)
                        : []
                    )
                  }
                />
              </th>
            )}
            <th>Tabel</th>
            <th>Fase</th>
            <th className="min-w-48">Progres</th>
            <th className="text-right">Dibaca</th>
            <th className="text-right">Ditulis</th>
            <th className="text-right">Gagal</th>
            <th className="text-right">CDC</th>
            <th>Chunk</th>
          </tr>
        </thead>
        <tbody>
          {tables.map((t) => {
            const m = metrics?.tables[t.tableKey]
            const progress =
              t.estimatedRows > 0
                ? Math.min(1, t.rowsWritten / t.estimatedRows)
                : t.phase === "snapshotted" || t.phase === "streaming"
                  ? 1
                  : 0
            const doneChunks = t.chunks.filter((c) => c.done).length
            return (
              <tr key={t.tableKey}>
                {selectable && (
                  <td>
                    <Checkbox
                      aria-label={`Pilih ${t.tableKey}`}
                      checked={selected.includes(t.tableKey)}
                      onChange={(e) =>
                        toggle(t.tableKey, e.currentTarget.checked)
                      }
                    />
                  </td>
                )}
                <td>
                  <span className="font-mono text-[13px] font-medium">
                    {t.tableKey}
                  </span>
                  {waiting.has(t.tableKey) && (
                    <span className="block text-xs text-info">
                      menunggu disalin ulang
                    </span>
                  )}
                  {t.attempt > 1 && (
                    <span className="block text-xs text-muted-foreground">
                      percobaan snapshot ke-{t.attempt}
                    </span>
                  )}
                  {t.lastRefreshAt && (
                    <span className="block text-xs text-muted-foreground">
                      full refresh {formatRelative(t.lastRefreshAt)}
                    </span>
                  )}
                  {t.error && (
                    <span className="mt-1 block max-w-md text-xs break-words text-danger">
                      {t.error}
                    </span>
                  )}
                </td>
                <td>
                  {ended && t.phase === "streaming" ? (
                    <Badge variant="sage">CDC selesai</Badge>
                  ) : (
                    <Badge variant={PHASE_VARIANT[t.phase] ?? "neutral"}>
                      {PHASE_LABEL[t.phase] ?? t.phase}
                    </Badge>
                  )}
                </td>
                <td>
                  <div className="flex items-center gap-2">
                    <Progress
                      value={progress}
                      className="h-1.5"
                      tone={
                        t.phase === "failed"
                          ? "danger"
                          : t.phase === "snapshotted" || t.phase === "streaming"
                            ? "sage"
                            : "primary"
                      }
                      label={`Progres ${t.tableKey}`}
                    />
                    <span className="tabular w-10 shrink-0 text-right text-xs">
                      {formatPercent(progress)}
                    </span>
                  </div>
                  <span className="tabular text-xs text-muted-foreground">
                    dari ~{formatNumber(t.estimatedRows)}
                  </span>
                </td>
                <td className="tabular text-right">
                  {formatNumber(t.rowsRead)}
                </td>
                <td className="tabular text-right">
                  {formatNumber(t.rowsWritten)}
                </td>
                <td
                  className={cn(
                    "tabular text-right",
                    t.rowsError > 0 && "font-semibold text-danger"
                  )}
                >
                  {formatNumber(t.rowsError)}
                </td>
                <td className="tabular text-right">
                  {formatNumber(m?.cdcEvents ?? 0)}
                </td>
                <td className="tabular text-xs">
                  {t.chunks.length ? `${doneChunks}/${t.chunks.length}` : "–"}
                </td>
              </tr>
            )
          })}
        </tbody>
      </DataTable>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Ulangi snapshot ${selected.length} tabel?`}
        description={
          <span className="space-y-2">
            <span className="block font-mono text-xs">
              {selected.join(", ")}
            </span>
            <span className="block">
              Hanya tabel ini yang disalin ulang dari sumber. Tabel berkunci
              ditimpa dengan data terbaru lalu baris yang sudah tidak ada di
              sumber dihapus; tabel tanpa kunci, target MongoDB, atau tabel
              dengan prosesor filter/flatten/lookup dikosongkan dulu. Tabel yang
              disematkan (embed) ke tabel terpilih ikut diulang.
            </span>
            {job.mode === "snapshot_cdc" && (
              <span className="block">
                Selama penyalinan, CDC semua tabel menunggu, lalu melanjutkan
                dari checkpoint: perubahan tidak hilang dan tidak ganda.{" "}
                {job.status === "running"
                  ? "Job berhenti sebentar lalu langsung antre lagi."
                  : "Job diantrekan."}
              </span>
            )}
          </span>
        }
        confirmLabel="Ulangi tabel"
        busy={busy}
        onConfirm={() => void resnapshot()}
      />
    </>
  )
}

function StageBox({
  title,
  subtitle,
  counter,
  highlight,
  facts,
}: {
  title: string
  subtitle?: string
  counter?: StageCounter
  highlight?: "source" | "target"
  /** extra label/value rows (e.g. rows read, CDC events) */
  facts?: [string, number][]
}) {
  return (
    <div
      className={cn(
        "w-44 shrink-0 rounded-2xl border p-3",
        highlight === "source"
          ? "border-[color-mix(in_oklab,var(--sky),black_8%)] bg-sky"
          : highlight === "target"
            ? "border-[color-mix(in_oklab,var(--sage),black_8%)] bg-sage"
            : "border-border bg-card"
      )}
    >
      <p className="truncate text-sm font-semibold" title={title}>
        {title}
      </p>
      {subtitle && (
        <p className="truncate text-xs text-muted-foreground">{subtitle}</p>
      )}
      {facts && facts.length > 0 && (
        <dl className="tabular mt-2 grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-xs">
          {facts.map(([label, value]) => (
            <React.Fragment key={label}>
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="text-right font-medium">{formatNumber(value)}</dd>
            </React.Fragment>
          ))}
        </dl>
      )}
      {counter && (
        <dl className="tabular mt-2 grid grid-cols-2 gap-x-2 gap-y-1 text-xs">
          <dt className="text-muted-foreground">masuk</dt>
          <dd className="text-right font-medium">{formatNumber(counter.in)}</dd>
          <dt className="text-muted-foreground">keluar</dt>
          <dd className="text-right font-medium">
            {formatNumber(counter.out)}
          </dd>
          {counter.dropped > 0 && (
            <>
              <dt className="text-muted-foreground">dibuang</dt>
              <dd className="text-right font-medium text-warning">
                {formatNumber(counter.dropped)}
              </dd>
            </>
          )}
          {counter.errors > 0 && (
            <>
              <dt className="text-muted-foreground">error</dt>
              <dd className="text-right font-medium text-danger">
                {formatNumber(counter.errors)}
              </dd>
            </>
          )}
          <dt className="text-muted-foreground">waktu</dt>
          <dd className="text-right font-medium">
            {formatDuration(counter.ms)}
          </dd>
        </dl>
      )}
    </div>
  )
}

const QUALITY_ACTION_LABEL = { log: "catat saja", reject: "Baris gagal", pause: "jeda job" } as const

/** Per-stage counters: source → processors → quality rules → mapping → writer. */
export function JobStages({ detail }: { detail: JobDetail }) {
  const { metrics, job } = detail
  if (!metrics)
    return (
      <EmptyState
        title="Belum ada metrik"
        description="Metrik per tahap muncul setelah job berjalan (diperbarui setiap 2 detik)."
      />
    )
  const mappings = job.definition.tables.filter((t) => t.enabled)
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Hitungan per tahap sejak run ini dimulai (
        {formatRelative(metrics.startedAt)}). Angka &quot;keluar&quot; yang
        lebih kecil dari &quot;masuk&quot; berarti baris dibuang filter atau
        gagal.
      </p>
      {mappings.map((m) => {
        const stages = metrics.stages[m.source] ?? {}
        const tc = metrics.tables[m.source]
        return (
          <Card key={m.source} padding="sm" className="p-4">
            <p className="mb-3 font-mono text-sm font-semibold">{m.source}</p>
            <div className="flex scrollbar-thin items-stretch gap-2 overflow-x-auto pb-1">
              <StageBox
                title="Sumber"
                highlight="source"
                facts={[
                  ["dibaca", tc?.read ?? 0],
                  ["event CDC", tc?.cdcEvents ?? 0],
                  ...((tc?.skipped ?? 0) > 0
                    ? ([["dilewati", tc?.skipped ?? 0]] as [string, number][])
                    : []),
                ]}
              />
              {m.processors
                .filter((p) => p.enabled !== false)
                .map((p) => (
                  <React.Fragment key={p.id}>
                    <ArrowRightIcon className="size-4 shrink-0 self-center text-muted-foreground" />
                    <StageBox
                      title={p.label || PROCESSOR_META[p.kind].label}
                      subtitle={PROCESSOR_META[p.kind].label}
                      counter={stages[p.id]}
                    />
                  </React.Fragment>
                ))}
              {(m.quality ?? []).map((q) => (
                <React.Fragment key={q.id}>
                  <ArrowRightIcon className="size-4 shrink-0 self-center text-muted-foreground" />
                  <StageBox
                    title={q.name}
                    subtitle={`Kualitas · ${QUALITY_ACTION_LABEL[q.action]}`}
                    facts={[
                      ["dinilai", stages[`kualitas:${q.id}`]?.in ?? 0],
                      ["melanggar", stages[`kualitas:${q.id}`]?.errors ?? 0],
                    ]}
                  />
                </React.Fragment>
              ))}
              <ArrowRightIcon className="size-4 shrink-0 self-center text-muted-foreground" />
              <StageBox title="Pemetaan" counter={stages.mapping} />
              <ArrowRightIcon className="size-4 shrink-0 self-center text-muted-foreground" />
              <StageBox
                title="Penulis"
                counter={stages.writer}
                highlight="target"
                facts={[["ditulis", tc?.written ?? 0]]}
              />
            </div>
            {tc && (tc.ignored > 0 || tc.skipped > 0) && (
              <p className="mt-2 text-xs text-muted-foreground">
                {tc.skipped > 0 &&
                  `${formatNumber(tc.skipped)} event CDC dilewati karena sudah termasuk snapshot. `}
                {tc.ignored > 0 &&
                  `${formatNumber(tc.ignored)} event diabaikan (tabel full refresh).`}
              </p>
            )}
          </Card>
        )
      })}
    </div>
  )
}
