"use client"

import * as React from "react"
import {
  CircleStopIcon,
  GitPullRequestArrowIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  Trash2Icon,
  FlagIcon,
} from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import type { JobSummary } from "@/lib/types"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/dialog"
import { useToast } from "@/components/ui/toast"
import { Spinner } from "@/components/ui/misc"

export type JobAction =
  | "start"
  | "pause"
  | "resume"
  | "cancel"
  | "stop"
  | "restart-snapshot"
  | "use-latest-pipeline"
  | "delete"

const CONFIRM: Partial<
  Record<
    JobAction,
    { title: string; text: string; label: string; destructive?: boolean }
  >
> = {
  cancel: {
    title: "Batalkan job?",
    text: "Job dihentikan dan statusnya menjadi Dibatalkan. Untuk job dengan CDC, replication slot/publication di sumber dihapus sehingga perubahan berikutnya tidak lagi diikuti. Data yang sudah tersalin di target tetap ada.",
    label: "Batalkan job",
    destructive: true,
  },
  stop: {
    title: "Selesaikan CDC?",
    text: "Perubahan yang sudah diterima ditulis dulu, lalu job berhenti dengan status Selesai. Resource CDC di sumber (slot/publication) dihapus.",
    label: "Selesaikan CDC",
  },
  "restart-snapshot": {
    title: "Ulangi snapshot dari awal?",
    text: "Semua tabel disalin ulang. Tabel berkunci ditulis dengan upsert (tidak dobel); tabel tanpa kunci dikosongkan dulu di target. Untuk job CDC, perubahan selama snapshot tetap diikuti.",
    label: "Ulangi snapshot",
  },
  "use-latest-pipeline": {
    title: "Pakai versi pipeline terbaru?",
    text: "Job akan memakai definisi pipeline terbaru. Snapshot diulang agar target sesuai pemetaan baru (job CDC saja hanya menyiapkan ulang CDC tanpa kehilangan posisi). Jalankan job lagi setelahnya.",
    label: "Pakai versi terbaru",
  },
  delete: {
    title: "Hapus job?",
    text: "Job beserta log, metrik, daftar baris gagal, dan riwayat validasinya dihapus. Data di database target tidak disentuh.",
    label: "Hapus job",
    destructive: true,
  },
}

export function availableActions(
  job: Pick<JobSummary, "status" | "mode" | "desiredState"> &
    Partial<Pick<JobSummary, "retryCount" | "notBefore">>,
  latestPipelineVersion?: number,
  pipelineVersion?: number
): JobAction[] {
  const s = job.status
  const out: JobAction[] = []
  const busy = s === "running" || s === "queued"
  if (s === "draft" || s === "completed" || s === "cancelled") out.push("start")
  if ((s === "running" && !job.desiredState) || s === "queued")
    out.push("pause")
  // a job waiting out its automatic retry delay can be retried now
  if (s === "paused" || s === "failed" || (s === "queued" && (job.retryCount ?? 0) > 0 && job.notBefore))
    out.push("resume")
  if (
    job.mode !== "snapshot" &&
    (["queued", "paused", "failed"].includes(s) ||
      (s === "running" && !job.desiredState))
  )
    out.push("stop")
  if (
    job.mode !== "cdc" &&
    ["paused", "failed", "completed", "cancelled"].includes(s)
  )
    out.push("restart-snapshot")
  if (
    !busy &&
    latestPipelineVersion !== undefined &&
    pipelineVersion !== undefined &&
    latestPipelineVersion > pipelineVersion
  )
    out.push("use-latest-pipeline")
  if (
    ["running", "queued", "paused", "draft", "failed"].includes(s) &&
    !(s === "running" && job.desiredState)
  )
    out.push("cancel")
  if (!busy) out.push("delete")
  return out
}

const META: Record<
  JobAction,
  {
    label: (job: Pick<JobSummary, "status">) => string
    icon: React.ComponentType<{ className?: string }>
    variant: "ink" | "outline" | "ghost" | "soft"
  }
> = {
  start: {
    label: (j) => (j.status === "draft" ? "Mulai" : "Jalankan lagi"),
    icon: PlayIcon,
    variant: "ink",
  },
  pause: { label: () => "Jeda", icon: PauseIcon, variant: "outline" },
  resume: {
    label: (j) => (j.status === "queued" ? "Coba sekarang" : "Lanjutkan"),
    icon: PlayIcon,
    variant: "ink",
  },
  stop: { label: () => "Selesaikan CDC", icon: FlagIcon, variant: "outline" },
  "restart-snapshot": {
    label: () => "Ulangi snapshot",
    icon: RotateCcwIcon,
    variant: "outline",
  },
  "use-latest-pipeline": {
    label: () => "Pakai versi pipeline terbaru",
    icon: GitPullRequestArrowIcon,
    variant: "outline",
  },
  cancel: { label: () => "Batalkan", icon: CircleStopIcon, variant: "ghost" },
  delete: { label: () => "Hapus", icon: Trash2Icon, variant: "ghost" },
}

export function useJobAction(
  onDone: (action: JobAction, job: JobSummary | null) => void
) {
  const toast = useToast()
  const [pending, setPending] = React.useState<{
    action: JobAction
    job: Pick<JobSummary, "id" | "name">
  } | null>(null)
  const [busy, setBusy] = React.useState<string | null>(null)

  const execute = async (
    action: JobAction,
    job: Pick<JobSummary, "id" | "name">
  ) => {
    setBusy(`${job.id}:${action}`)
    try {
      if (action === "delete") {
        await api(`/api/jobs/${job.id}`, { method: "DELETE" })
        toast({ tone: "success", title: `Job ${job.name} dihapus` })
        onDone(action, null)
      } else {
        const res = await api<{ job: JobSummary }>(
          `/api/jobs/${job.id}/${action}`,
          { body: {} }
        )
        const text: Record<string, string> = {
          start: "Job masuk antrean",
          pause: res.job.status === "paused" ? "Job dijeda" : "Menjeda job…",
          resume: "Job dilanjutkan dari checkpoint terakhir",
          cancel:
            res.job.status === "cancelled"
              ? "Job dibatalkan"
              : "Membatalkan job…",
          stop:
            res.job.status === "completed"
              ? "CDC diselesaikan"
              : "Menyelesaikan CDC…",
          "restart-snapshot": "Snapshot akan diulang",
          "use-latest-pipeline": "Job memakai versi pipeline terbaru",
        }
        toast({
          tone: "success",
          title: text[action] ?? "Berhasil",
          description: job.name,
        })
        onDone(action, res.job)
      }
      setPending(null)
    } catch (err) {
      toast({
        tone: "error",
        title: "Aksi gagal",
        description: errorMessage(err),
      })
    } finally {
      setBusy(null)
    }
  }

  const run = (action: JobAction, job: Pick<JobSummary, "id" | "name">) => {
    if (CONFIRM[action]) setPending({ action, job })
    else void execute(action, job)
  }

  const confirm = pending ? CONFIRM[pending.action] : undefined
  const dialog = (
    <ConfirmDialog
      open={Boolean(pending)}
      onOpenChange={(o) => !o && setPending(null)}
      title={confirm?.title ?? ""}
      description={
        <>
          <b className="text-foreground">{pending?.job.name}</b> —{" "}
          {confirm?.text}
        </>
      }
      confirmLabel={confirm?.label ?? "OK"}
      destructive={confirm?.destructive}
      busy={Boolean(busy)}
      onConfirm={() => pending && execute(pending.action, pending.job)}
    />
  )
  return { run, busy, dialog }
}

export function JobActionButtons({
  job,
  actions,
  run,
  busy,
  size = "default",
  only,
}: {
  job: JobSummary
  actions: JobAction[]
  run: (a: JobAction, j: JobSummary) => void
  busy: string | null
  size?: "sm" | "default"
  only?: JobAction[]
}) {
  const list = only ? actions.filter((a) => only.includes(a)) : actions
  return (
    <>
      {list.map((a) => {
        const m = META[a]
        const isBusy = busy === `${job.id}:${a}`
        return (
          <Button
            key={a}
            variant={size === "sm" && m.variant === "ink" ? "outline" : m.variant}
            size={size}
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              run(a, job)
            }}
            disabled={Boolean(busy)}
            className={
              a === "delete" || a === "cancel"
                ? "text-danger hover:text-danger"
                : undefined
            }
          >
            {isBusy ? <Spinner /> : <m.icon />}
            {m.label(job)}
          </Button>
        )
      })}
    </>
  )
}
