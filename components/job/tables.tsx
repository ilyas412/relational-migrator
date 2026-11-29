"use client"

import * as React from "react"
import { ArrowRightIcon } from "lucide-react"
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

export function JobTables({ detail }: { detail: JobDetail }) {
  const { tables, metrics } = detail
  const ended = ENDED.has(detail.job.status)
  if (!tables.length)
    return (
      <EmptyState
        title="Belum ada data tabel"
        description="Status per tabel muncul setelah job pertama kali berjalan."
      />
    )
  return (
    <DataTable>
      <thead>
        <tr>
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
              <td>
                <span className="font-mono text-[13px] font-medium">
                  {t.tableKey}
                </span>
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
              <td className="tabular text-right">{formatNumber(t.rowsRead)}</td>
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

/** Per-stage counters: source → processors → mapping → writer. */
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
