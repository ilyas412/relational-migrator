"use client"

import * as React from "react"
import useSWR from "swr"
import {
  AlertOctagonIcon,
  ClockIcon,
  GaugeIcon,
  TableIcon,
} from "lucide-react"
import type { JobDetail, ThroughputPoint } from "@/lib/types"
import { useNow } from "@/lib/hooks"
import {
  MODE_LABEL,
  PHASE_LABEL,
  formatDateTime,
  formatDuration,
  formatNumber,
  formatPercent,
  formatRelative,
} from "@/lib/format"
import { cn } from "@/lib/utils"
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  IconBlob,
} from "@/components/ui/card"
import { CountUp, Progress, Tabs } from "@/components/ui/misc"
import { TimeSeries } from "@/components/charts"
import { CdcLagCard, CdcProcesses, formatBytes } from "@/components/job/cdc-monitor"

const BUCKET = {
  "1": { ms: 60_000, label: "per menit" },
  "6": { ms: 60_000, label: "per menit" },
  "24": { ms: 5 * 60_000, label: "per 5 menit" },
  "168": { ms: 3_600_000, label: "per jam" },
} as const

function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string
  value: React.ReactNode
  hint?: React.ReactNode
  tone?: "danger" | "warning"
}) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p
        className={cn(
          "tabular mt-0.5 truncate text-lg font-semibold",
          tone === "danger" && "text-danger",
          tone === "warning" && "text-warning"
        )}
      >
        {value}
      </p>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

export function JobOverview({
  detail,
  onGoTo,
}: {
  detail: JobDetail
  onGoTo: (tab: "errors" | "tables" | "cutover") => void
}) {
  const { job, tables, metrics } = detail
  const [hours, setHours] = React.useState<"1" | "6" | "24" | "168">("1")
  const [metric, setMetric] = React.useState<"rows" | "lag" | "backlog">("rows")
  const live = job.status === "running"
  const now = useNow()
  const hasCdc = job.mode !== "snapshot"
  const shownMetric = hasCdc ? metric : "rows"
  const { data: tp } = useSWR<{ points: ThroughputPoint[] }>(
    `/api/jobs/${job.id}/throughput?hours=${hours}`,
    { refreshInterval: live ? 5000 : 30000 }
  )
  // Fixed-size buckets so the line never bridges a gap: rows are zero-filled (nothing written),
  // lag and backlog keep a gap (no measurement while the job was not streaming).
  const bucket = BUCKET[hours]
  const nowBucket = Math.floor(now / bucket.ms) * bucket.ms
  const points = React.useMemo(() => {
    const raw = tp?.points ?? []
    if (!raw.length || !nowBucket) return []
    const sums = new Map<
      number,
      { written: number; errors: number; lag: number | null; backlog: number | null }
    >()
    for (const p of raw) {
      const b = Math.floor(new Date(p.minute).getTime() / bucket.ms) * bucket.ms
      const cur = sums.get(b) ?? { written: 0, errors: 0, lag: null, backlog: null }
      cur.written += p.written
      cur.errors += p.errors
      if (p.lagMs !== null && p.lagMs !== undefined) cur.lag = Math.max(cur.lag ?? 0, p.lagMs)
      if (p.backlogBytes !== null && p.backlogBytes !== undefined)
        cur.backlog = Math.max(cur.backlog ?? 0, p.backlogBytes)
      sums.set(b, cur)
    }
    const first = Math.min(...sums.keys())
    const last = nowBucket
    const out: { t: number; value: number | null; detail?: string }[] = []
    for (let t = first; t <= last; t += bucket.ms) {
      const v = sums.get(t)
      if (shownMetric === "rows") {
        out.push({
          t,
          value: v?.written ?? 0,
          detail: v?.errors ? `${formatNumber(v.errors)} gagal` : undefined,
        })
      } else if (shownMetric === "lag") {
        out.push({ t, value: v?.lag === null || v?.lag === undefined ? null : v.lag / 1000 })
      } else {
        out.push({ t, value: v?.backlog ?? null })
      }
    }
    return out
  }, [tp, bucket, nowBucket, shownMetric])

  // simple ETA from the last 5 minutes of throughput
  const recent = (tp?.points ?? []).filter(
    (p) => new Date(p.minute).getTime() > now - 6 * 60_000
  )
  const perMinute = recent.length
    ? recent.reduce((a, p) => a + p.written, 0) / Math.max(1, recent.length)
    : 0
  const remaining = Math.max(0, job.estimatedRows - job.rowsWritten)
  const snapshotPhase = !job.snapshotCompletedAt && job.mode !== "cdc"
  // tables being copied right now, with their own speed and ETA
  const active = live
    ? Object.entries(metrics?.tables ?? {})
        .filter(([, t]) => t.startedAt && !t.finishedAt)
        .map(([key, t]) => {
          const rate = t.ratePerSec ?? 0
          const left = Math.max(0, t.estimated - t.written)
          return {
            key,
            written: t.written,
            estimated: t.estimated,
            rate,
            progress: t.estimated > 0 ? Math.min(1, t.written / t.estimated) : 0,
            eta: rate > 0 && left > 0 ? (left / rate) * 1000 : null,
          }
        })
    : []
  const totalRate = active.reduce((a, t) => a + t.rate, 0)
  const eta =
    live && snapshotPhase && remaining > 0
      ? totalRate > 0
        ? (remaining / totalRate) * 1000
        : perMinute > 0
          ? (remaining / perMinute) * 60_000
          : null
      : null

  const dropped = Object.values(metrics?.tables ?? {}).reduce(
    (a, t) => a + (t.dropped ?? 0),
    0
  )
  const failedTables = tables.filter((t) => t.phase === "failed").length

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-12">
      {job.snapshotCompletedAt && (
        <p className="text-xs text-muted-foreground lg:col-span-12">
          Yang disalin hanya baris dan kunci utama. Indeks, unik, foreign key, default, check, dan
          sequence/identity tidak dibuat di target; ambil skripnya di tab{" "}
          <button type="button" className="underline" onClick={() => onGoTo("cutover")}>
            Siap pindah
          </button>{" "}
          sebelum aplikasi dialihkan.
        </p>
      )}
      {/* progress */}
      <Card
        tone={job.status === "failed" && !job.snapshotCompletedAt ? "default" : "cream"}
        className="lg:col-span-7"
      >
        <CardHeader>
          <div>
            <CardTitle>
              {job.mode === "cdc" ? "Penyiapan" : "Snapshot"}
            </CardTitle>
            <CardDescription className="text-cream-foreground/70">
              {job.mode === "cdc"
                ? "Mode CDC saja tidak menyalin data lama."
                : job.snapshotCompletedAt
                  ? `Selesai ${formatRelative(job.snapshotCompletedAt)}`
                  : job.phase === "snapshot" && job.status === "running"
                    ? "Sedang menyalin data yang sudah ada"
                    : job.phase
                      ? (PHASE_LABEL[job.phase] ?? job.phase)
                      : "Belum dimulai"}
            </CardDescription>
          </div>
          <IconBlob tone="peach">
            <TableIcon />
          </IconBlob>
        </CardHeader>
        <div className="flex items-end justify-between gap-4">
          <p className="tabular text-5xl font-bold tracking-tight">
            {formatPercent(job.progress)}
          </p>
          <div className="text-right text-sm">
            <p className="tabular font-semibold">
              <CountUp value={job.rowsWritten} />{" "}
              <span className="font-normal text-muted-foreground">
                / {formatNumber(job.estimatedRows)} baris
              </span>
            </p>
            <p className="text-muted-foreground">
              {job.doneTables}/{job.tables} tabel selesai
              {eta !== null && ` · ≈ ${formatDuration(eta)} lagi`}
            </p>
          </div>
        </div>
        <Progress
          value={job.progress}
          className="mt-4 h-3"
          tone={
            job.snapshotCompletedAt
              ? "sage"
              : job.status === "failed"
                ? "danger"
                : "primary"
          }
          label="Progres snapshot"
        />
        {active.length > 0 && (
          <div className="mt-4 space-y-3 rounded-2xl bg-card/60 p-3">
            <p className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-muted-foreground">
              <span>Sedang disalin</span>
              {totalRate > 0 && (
                <span className="tabular">{formatNumber(Math.round(totalRate))} baris/dtk total</span>
              )}
            </p>
            {active.map((t) => (
              <div key={t.key} className="min-w-0">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                  <span className="truncate font-mono text-[13px] font-medium">{t.key}</span>
                  <span className="tabular text-xs text-muted-foreground">
                    {formatNumber(t.written)} / ~{formatNumber(t.estimated)} ·{" "}
                    {formatNumber(Math.round(t.rate))} baris/dtk
                    {t.eta !== null && ` · ≈ ${formatDuration(t.eta)} lagi`}
                  </span>
                </div>
                <Progress value={t.progress} className="mt-1.5 h-1.5" label={`Progres ${t.key}`} />
              </div>
            ))}
          </div>
        )}
        <p className="mt-2 text-xs text-muted-foreground">
          {job.snapshotCompletedAt && job.progress >= 1
            ? "Semua tabel sudah disalin. Angka di sumber adalah perkiraan statistik database, jadi bisa berbeda sedikit dari jumlah yang ditulis."
            : "Jumlah baris di sumber adalah perkiraan statistik database, jadi persentase bisa sedikit meleset."}
          {dropped > 0 &&
            ` ${formatNumber(dropped)} baris sengaja tidak disalin karena dibuang filter di pipeline.`}
        </p>
      </Card>

      {/* cdc lag */}
      <CdcLagCard detail={detail} className="lg:col-span-5" />

      {hasCdc && (
        <div className="lg:col-span-12">
          <CdcProcesses detail={detail} />
        </div>
      )}

      {/* throughput */}
      <Card className="lg:col-span-8">
        <CardHeader>
          <div>
            <CardTitle>
              {shownMetric === "rows" ? "Throughput" : shownMetric === "lag" ? "Riwayat lag" : "Riwayat backlog"}
            </CardTitle>
            <CardDescription>
              {shownMetric === "rows"
                ? `Baris yang ditulis ke target ${bucket.label}.`
                : shownMetric === "lag"
                  ? `Lag CDC tertinggi ${bucket.label}; celah berarti CDC tidak berjalan.${
                      job.mode === "snapshot_cdc"
                        ? " Puncak di awal CDC berasal dari perubahan selama snapshot, yang baru diterapkan setelah snapshot selesai."
                        : ""
                    }`
                  : `Log sumber yang belum diterapkan (tertinggi ${bucket.label}).`}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
          {hasCdc && (
            <Tabs
              value={shownMetric}
              onChange={setMetric}
              items={[
                { value: "rows", label: "Baris" },
                { value: "lag", label: "Lag" },
                { value: "backlog", label: "Backlog" },
              ]}
            />
          )}
          <Tabs
            value={hours}
            onChange={setHours}
            items={[
              { value: "1", label: "1 jam" },
              { value: "6", label: "6 jam" },
              { value: "24", label: "24 jam" },
              { value: "168", label: "7 hari" },
            ]}
          />
          </div>
        </CardHeader>
        <TimeSeries
          points={points}
          label={
            shownMetric === "rows"
              ? `Baris ditulis ${bucket.label}`
              : shownMetric === "lag"
                ? `Lag CDC ${bucket.label}`
                : `Backlog ${bucket.label}`
          }
          unit={`baris ${bucket.label}`}
          color={shownMetric === "lag" ? "var(--chart-3)" : shownMetric === "backlog" ? "var(--chart-2)" : undefined}
          formatValue={
            shownMetric === "lag"
              ? (v) => (v === 0 ? "0" : formatDuration(v * 1000))
              : shownMetric === "backlog"
                ? (v) => formatBytes(v)
                : undefined
          }
          emptyText={
            shownMetric === "rows"
              ? "Belum ada data throughput"
              : shownMetric === "lag"
                ? "Belum ada riwayat lag (muncul setelah CDC berjalan)"
                : "Belum ada riwayat backlog (PostgreSQL dan MySQL saja)"
          }
          formatX={(t) =>
            new Date(t).toLocaleString(
              "id-ID",
              hours === "168"
                ? {
                    day: "numeric",
                    month: "short",
                    hour: "2-digit",
                    minute: "2-digit",
                  }
                : { hour: "2-digit", minute: "2-digit" }
            )
          }
        />
      </Card>

      {/* health */}
      <div className="grid grid-cols-1 gap-4 lg:col-span-4">
        <button
          type="button"
          onClick={() => onGoTo("errors")}
          className="text-left"
        >
          <Card
            interactive
            className={cn(
              job.openErrors > 0 &&
                "border-[color-mix(in_oklab,var(--danger),transparent_55%)]"
            )}
          >
            <div className="flex items-start justify-between">
              <div>
                <p className="text-sm font-semibold">Baris gagal terbuka</p>
                <p
                  className={cn(
                    "tabular mt-1 text-3xl font-bold",
                    job.openErrors > 0 && "text-danger"
                  )}
                >
                  {formatNumber(job.openErrors)}
                </p>
                <p className="text-xs text-muted-foreground">
                  {job.openErrors
                    ? "Klik untuk coba ulang atau abaikan"
                    : "Semua baris berhasil ditulis"}
                </p>
              </div>
              <IconBlob tone={job.openErrors ? "peach" : "sage"}>
                <AlertOctagonIcon />
              </IconBlob>
            </div>
          </Card>
        </button>
        <Card>
          <div className="grid grid-cols-2 gap-4">
            <Stat label="Dibuang filter" value={formatNumber(dropped)} />
            <Stat
              label="Tabel gagal"
              value={formatNumber(failedTables)}
              tone={failedTables ? "danger" : undefined}
            />
            <Stat
              label="Percobaan ulang otomatis"
              value={`${job.retryCount}/${job.settings.maxRetries}`}
              tone={job.retryCount ? "warning" : undefined}
              hint="direset setelah 10 mnt lancar"
            />
            <Stat label="Run ke-" value={formatNumber(job.runCount)} />
          </div>
        </Card>
      </div>

      {/* info */}
      <Card className="lg:col-span-12">
        <CardHeader className="mb-3">
          <CardTitle>Detail</CardTitle>
          <IconBlob tone="cream">
            <GaugeIcon />
          </IconBlob>
        </CardHeader>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
          {[
            ["Mode", MODE_LABEL[job.mode]],
            [
              "Pipeline",
              `${job.pipelineName ?? "—"} (v${job.pipelineVersion})`,
            ],
            ["Prioritas", String(job.priority)],
            ["Worker", job.workerId ?? "—"],
            ["Masuk antrean", formatDateTime(job.queuedAt)],
            ["Mulai", formatDateTime(job.startedAt)],
            ["Selesai", ["running", "queued", "paused"].includes(job.status) ? "–" : formatDateTime(job.finishedAt)],
            [
              "Metrik diperbarui",
              detail.metricsUpdatedAt
                ? formatRelative(detail.metricsUpdatedAt)
                : "—",
            ],
            [
              "Jadwal",
              job.scheduleCron
                ? `${job.scheduleCron}${job.nextRunAt ? ` · berikutnya ${formatDateTime(job.nextRunAt)}` : ""}`
                : "—",
            ],
            [
              "Menunggu job",
              job.dependsOn.length + job.hiddenDependencies
                ? [
                    ...job.dependsOn.map((d) => d.name),
                    ...(job.hiddenDependencies
                      ? [`${job.hiddenDependencies} job lain di luar akses Anda`]
                      : []),
                  ].join(", ")
                : "—",
            ],
            ["Ukuran batch", formatNumber(job.settings.batchSize)],
            [
              "Paralel",
              `${job.settings.tableParallelism} tabel × ${job.settings.readersPerTable} pembaca`,
            ],
          ].map(([k, v]) => (
            <div key={k} className="min-w-0">
              <dt className="text-xs text-muted-foreground">{k}</dt>
              <dd className="mt-0.5 break-words">{v}</dd>
            </div>
          ))}
        </dl>
        {job.retryCount > 0 && job.notBefore && (
          <p className="mt-4 inline-flex items-center gap-1.5 text-sm text-warning">
            <ClockIcon className="size-4" /> Dicoba lagi{" "}
            {formatRelative(job.notBefore)}
          </p>
        )}
      </Card>
    </div>
  )
}
