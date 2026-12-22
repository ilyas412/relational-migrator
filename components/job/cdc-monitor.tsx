"use client"

import * as React from "react"
import {
  ActivityIcon,
  ArrowDownToLineIcon,
  ArrowUpFromLineIcon,
  DatabaseIcon,
  TriangleAlertIcon,
} from "lucide-react"
import type { CdcMetrics, CdcState, JobDetail } from "@/lib/types"
import { useNow } from "@/lib/hooks"
import { DB_LABEL, formatDuration, formatNumber, formatTime } from "@/lib/format"
import { cn } from "@/lib/utils"
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  IconBlob,
} from "@/components/ui/card"
import { StatusDot } from "@/components/ui/badge"
import { Alert } from "@/components/ui/misc"

/** Process state shown to the user; "stopped"/"abended" when the job is not running. */
type ShownState = CdcState | "stopped" | "abended" | "waiting" | "snapshot"

const STATE: Record<
  ShownState,
  { label: string; tone: "success" | "warning" | "danger" | "info" | "muted"; pulse?: boolean; help: string }
> = {
  connecting: { label: "Menyambung", tone: "info", pulse: true, help: "Membuka stream perubahan di sumber." },
  streaming: { label: "Berjalan", tone: "success", pulse: true, help: "Perubahan mengalir dan diterapkan ke target." },
  idle: { label: "Idle · sinkron", tone: "success", help: "Tidak ada perubahan baru di sumber; target sudah sama dengan sumber." },
  reading: {
    label: "Menunggu decode",
    tone: "warning",
    pulse: true,
    help: "Log sumber berisi perubahan yang belum terbaca: sumber masih men-decode atau mengirim transaksi (mis. transaksi besar di PostgreSQL). Target belum sinkron.",
  },
  catching_up: { label: "Mengejar", tone: "warning", pulse: true, help: "Ada perubahan menumpuk; job sedang mengejar ketertinggalan." },
  stalled: {
    label: "Macet",
    tone: "danger",
    help: "Sumber punya perubahan baru tetapi tidak ada yang terbaca lebih dari 1 menit.",
  },
  waiting: { label: "Menunggu", tone: "warning", help: "Job menunggu dicoba lagi atau menunggu giliran." },
  snapshot: {
    label: "Menunggu snapshot",
    tone: "info",
    help: "CDC mulai setelah snapshot selesai; perubahan selama snapshot tetap tercatat dan diterapkan sesudahnya.",
  },
  stopped: { label: "Berhenti", tone: "muted", help: "Job tidak berjalan; posisi terakhir tersimpan dan CDC lanjut dari sana." },
  abended: { label: "Gagal (abend)", tone: "danger", help: "Job berhenti karena error. Baca pesan merah di atas: biasanya Lanjutkan (meneruskan dari checkpoint), kecuali pesan meminta Ulangi snapshot." },
}

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "–"
  if (n < 1024) return `${n} B`
  const units = ["KB", "MB", "GB", "TB"]
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toLocaleString("id-ID", { maximumFractionDigits: 1 })} ${units[i]}`
}

export function lagTone(ms: number | null | undefined): "ok" | "warn" | "bad" | null {
  if (ms === null || ms === undefined) return null
  return ms <= 10_000 ? "ok" : ms <= 60_000 ? "warn" : "bad"
}

export function shownCdcState(detail: JobDetail): ShownState {
  const { job, metrics } = detail
  if (job.status === "failed") return "abended"
  if (job.status === "queued") return "waiting"
  if (job.status !== "running") return "stopped"
  if (job.mode !== "cdc" && !job.snapshotCompletedAt) return "snapshot"
  return metrics?.cdc?.state ?? "streaming"
}

function since(now: number, iso: string | null | undefined): string {
  if (!iso || !now) return "–"
  return formatDuration(Math.max(0, now - Date.parse(iso)))
}

function Field({
  label,
  value,
  hint,
  tone,
  mono,
}: {
  label: string
  value: React.ReactNode
  hint?: React.ReactNode
  tone?: "ok" | "warn" | "bad" | null
  mono?: boolean
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "tabular mt-0.5 truncate font-semibold",
          mono && "font-mono text-[13px] font-medium",
          tone === "warn" && "text-warning",
          tone === "bad" && "text-danger"
        )}
        title={typeof value === "string" ? value : undefined}
      >
        {value}
      </dd>
      {hint && <dd className="text-xs text-muted-foreground">{hint}</dd>}
    </div>
  )
}

/** Big live lag + state, for the overview. */
export function CdcLagCard({ detail, className }: { detail: JobDetail; className?: string }) {
  const { job, metrics } = detail
  const now = useNow()
  const cdc = metrics?.cdc
  const state = shownCdcState(detail)
  const meta = STATE[state]
  const running = job.status === "running" && (job.mode === "cdc" || Boolean(job.snapshotCompletedAt))
  const lag = running ? (cdc?.lagMs ?? null) : null
  const tone = lagTone(lag)
  const stale =
    running && detail.metricsUpdatedAt && now && now - Date.parse(detail.metricsUpdatedAt) > 15_000

  if (job.mode === "snapshot") {
    return (
      <Card className={className}>
        <CardHeader>
          <div>
            <CardTitle>CDC</CardTitle>
            <CardDescription>Job snapshot tidak mengikuti perubahan.</CardDescription>
          </div>
          <IconBlob tone="sky">
            <ActivityIcon />
          </IconBlob>
        </CardHeader>
      </Card>
    )
  }

  // commit times are stamped by the source's clock; shift them onto the worker's clock before comparing with "now"
  const clockOffset = cdc?.sourceClockOffsetMs ?? 0
  const commitLocal = cdc?.lastCommitAt
    ? new Date(Date.parse(cdc.lastCommitAt) - clockOffset).toISOString()
    : null

  return (
    <Card tone="sky" className={className}>
      <CardHeader>
        <div>
          <CardTitle>Lag CDC</CardTitle>
          <CardDescription className="text-sky-foreground/70">
            Jarak waktu antara perubahan di sumber dan saat diterapkan ke target.
          </CardDescription>
        </div>
        <IconBlob tone="sky">
          <ActivityIcon />
        </IconBlob>
      </CardHeader>
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <p
          className={cn(
            "tabular text-5xl font-bold tracking-tight",
            tone === "warn" && "text-warning",
            tone === "bad" && "text-danger"
          )}
          aria-label="Lag saat ini"
        >
          {lag === null ? "–" : lag === 0 ? "0 dtk" : formatDuration(lag)}
        </p>
        <p className="inline-flex items-center gap-2 rounded-full bg-card/70 px-3 py-1 text-sm font-semibold">
          <StatusDot tone={meta.tone} pulse={meta.pulse} />
          {meta.label}
        </p>
      </div>
      <p className="mt-1 text-xs text-sky-foreground/70">{meta.help}</p>
      {state !== "snapshot" && (
      <dl className="mt-4 grid grid-cols-2 gap-4 text-sm">
        <Field
          label="Lag di checkpoint"
          value={formatDuration(cdc?.writer?.checkpointLagMs ?? null)}
          tone={lagTone(cdc?.writer?.checkpointLagMs)}
          hint="commit sumber → tertulis"
        />
        <Field
          label="Sejak checkpoint"
          value={since(now, cdc?.writer?.lastCheckpointAt)}
          hint={cdc?.writer?.lastCheckpointAt ? `pukul ${formatTime(cdc.writer.lastCheckpointAt)}` : undefined}
        />
        <Field
          label="Belum diterapkan"
          value={cdc?.backlog?.bytes === null || cdc?.backlog?.bytes === undefined ? "–" : formatBytes(cdc.backlog.bytes)}
          hint={cdc?.writer?.pendingEvents ? `${formatNumber(cdc.writer.pendingEvents)} perubahan di antrean` : "log sumber di depan checkpoint"}
        />
        <Field
          label="Commit terakhir diterapkan"
          value={cdc?.lastCommitAt ? formatTime(cdc.lastCommitAt) : "–"}
          hint={commitLocal ? `${since(now, commitLocal)} yang lalu` : undefined}
        />
      </dl>
      )}
      {clockOffset !== 0 && Math.abs(clockOffset) >= 2000 && (
        <p className="mt-3 text-xs font-medium text-warning">
          Jam server sumber {clockOffset < 0 ? "tertinggal" : "lebih cepat"} {formatDuration(Math.abs(clockOffset))} dari
          jam worker; lag sudah dikoreksi. Sinkronkan jam (NTP) di server sumber.
        </p>
      )}
      {stale && (
        <p className="mt-3 text-xs font-medium text-warning">
          Metrik belum diperbarui sejak {since(now, detail.metricsUpdatedAt)}; worker mungkin sibuk atau terputus.
        </p>
      )}
    </Card>
  )
}

function ProcessCard({
  title,
  subtitle,
  icon,
  state,
  fields,
}: {
  title: string
  subtitle: string
  icon: React.ReactNode
  state: { label: string; tone: "success" | "warning" | "danger" | "info" | "muted"; pulse?: boolean }
  fields: React.ReactNode
}) {
  return (
    <div className="rounded-2xl border border-border/70 bg-card p-4">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground [&_svg]:size-4.5">
            {icon}
          </span>
          <div className="min-w-0">
            <p className="truncate font-semibold">{title}</p>
            <p className="truncate text-xs text-muted-foreground">{subtitle}</p>
          </div>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs font-semibold">
          <StatusDot tone={state.tone} pulse={state.pulse} />
          {state.label}
        </span>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">{fields}</dl>
    </div>
  )
}

/**
 * GoldenGate "INFO ALL"-style view: the reader (Extract) and the writer (Replicat) with their state,
 * lag at checkpoint, time since checkpoint and positions, plus the source backlog.
 */
export function CdcProcesses({ detail }: { detail: JobDetail }) {
  const { job, metrics } = detail
  const now = useNow()
  const cdc: CdcMetrics | undefined = metrics?.cdc
  const shown = shownCdcState(detail)
  const running = job.status === "running" && shown !== "waiting" && shown !== "snapshot"
  const reader = cdc?.reader
  const writer = cdc?.writer
  const backlog = cdc?.backlog
  const position = writer?.positionLabel ?? "–"

  const readerState = !running
    ? STATE[shown]
    : shown === "connecting"
      ? STATE.connecting
      : shown === "stalled"
        ? STATE.stalled
        : shown === "idle"
          ? { label: "Idle", tone: "success" as const }
          : shown === "reading"
            ? { label: "Menunggu decode", tone: "warning" as const, pulse: true }
          : { label: "Membaca", tone: "success" as const, pulse: true }
  const writerState = !running
    ? STATE[shown]
    : writer?.applying
      ? { label: "Menulis", tone: "success" as const, pulse: true }
      : (writer?.pendingEvents ?? 0) > 0
        ? { label: "Menunggu batch", tone: "info" as const }
        : { label: "Idle", tone: "success" as const }

  if (shown === "snapshot") {
    return (
      <Card padding="sm" className="p-4">
        <div className="flex items-center gap-3 text-sm">
          <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground [&_svg]:size-4.5">
            <DatabaseIcon />
          </span>
          <p className="min-w-0">
            <span className="font-semibold">Proses CDC</span>
            <span className="text-muted-foreground">
              {" "}
              · pembaca (Extract) dan penulis (Replicat) mulai setelah snapshot selesai. Posisi awal CDC dicatat
              sebelum snapshot, jadi perubahan selama snapshot tidak ada yang terlewat.
            </span>
          </p>
        </div>
      </Card>
    )
  }

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>Proses CDC</CardTitle>
          <CardDescription>
            Pembaca mengambil perubahan dari log sumber; penulis menerapkannya ke target lalu mencatat posisi terakhir
            (checkpoint) agar job bisa melanjutkan dari sana bila terputus. Istilah GoldenGate: Extract dan Replicat.
          </CardDescription>
        </div>
        <IconBlob tone="cream">
          <DatabaseIcon />
        </IconBlob>
      </CardHeader>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <ProcessCard
          title="Pembaca (Extract)"
          subtitle={`${job.source?.name ?? "sumber"} · ${job.source ? DB_LABEL[job.source.type] : ""}`}
          icon={<ArrowDownToLineIcon />}
          state={readerState}
          fields={
            <>
              <Field
                label="Lag baca"
                value={formatDuration(reader?.readLagMs ?? null)}
                tone={lagTone(reader?.readLagMs)}
                hint="commit sumber → terbaca"
              />
              <Field label="Terakhir membaca" value={since(now, reader?.lastReadAt)} hint={reader?.lastReadAt ? "yang lalu" : undefined} />
              <Field label="Posisi baca" value={reader?.positionLabel ?? "–"} mono />
              <Field
                label="Dibaca run ini"
                value={formatNumber(reader?.events ?? 0)}
                hint={`${formatNumber(reader?.transactions ?? 0)} transaksi`}
              />
            </>
          }
        />
        <ProcessCard
          title="Penulis (Replicat)"
          subtitle={`${job.target?.name ?? "target"} · ${job.target ? DB_LABEL[job.target.type] : ""}`}
          icon={<ArrowUpFromLineIcon />}
          state={writerState}
          fields={
            <>
              <Field
                label="Lag di checkpoint"
                value={formatDuration(writer?.checkpointLagMs ?? null)}
                tone={lagTone(writer?.checkpointLagMs)}
                hint="commit sumber → tertulis"
              />
              <Field label="Sejak checkpoint" value={since(now, writer?.lastCheckpointAt)} hint={writer?.lastCheckpointAt ? "yang lalu" : undefined} />
              <Field label="Checkpoint" value={position} mono hint="CDC lanjut dari sini bila terputus" />
              <Field
                label="Diterapkan run ini"
                value={formatNumber(writer?.events ?? 0)}
                hint={writer?.pendingEvents ? `${formatNumber(writer.pendingEvents)} di antrean` : "antrean kosong"}
              />
            </>
          }
        />
      </div>
      <div className="mt-3 rounded-2xl border border-dashed border-border px-4 py-3">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Ujung log sumber" value={backlog?.head ?? "–"} mono hint={backlog?.checkedAt ? `dicek ${since(now, backlog.checkedAt)} lalu` : undefined} />
          <Field
            label="Belum diterapkan"
            value={backlog?.bytes === null || backlog?.bytes === undefined ? "–" : formatBytes(backlog.bytes)}
            hint={job.source?.type === "mongodb" ? "MongoDB tidak memberi ukuran oplog per job" : "log sumber setelah checkpoint"}
          />
          {backlog?.retainedBytes !== undefined && (
            <Field label="WAL ditahan slot" value={formatBytes(backlog.retainedBytes)} hint="dibebaskan setelah diterapkan" />
          )}
          {backlog?.retentionSeconds !== undefined && (
            <Field
              label="Jendela oplog"
              value={backlog.retentionSeconds === null ? "–" : formatDuration(backlog.retentionSeconds * 1000)}
              hint="job harus kembali dalam rentang ini"
            />
          )}
          <Field label="Mulai stream" value={cdc?.connectedAt ? formatTime(cdc.connectedAt) : "–"} hint={cdc?.connectedAt ? `${since(now, cdc.connectedAt)} lalu` : undefined} />
        </dl>
      </div>
      {backlog?.warning && (
        <Alert tone="danger" className="mt-3" title="Perlu tindakan">
          <span className="inline-flex items-start gap-1.5">
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" /> {backlog.warning}
          </span>
        </Alert>
      )}
      {backlog?.error && !backlog.warning && (
        <p className="mt-3 text-xs text-muted-foreground">Backlog sumber tidak bisa dibaca: {backlog.error}</p>
      )}
      <p className="mt-3 text-xs text-muted-foreground">
        Waktu commit dicatat dengan jam server sumber; selisih jam sumber dan worker diukur berkala dan lag dikoreksi
        otomatis.
      </p>
    </Card>
  )
}
