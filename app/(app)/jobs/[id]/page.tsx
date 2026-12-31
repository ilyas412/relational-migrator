"use client"

import * as React from "react"
import Link from "next/link"
import { useParams, useRouter, useSearchParams } from "next/navigation"
import useSWR from "swr"
import {
  ClockIcon,
  GitPullRequestArrowIcon,
  PlayIcon,
  PlugZapIcon,
  RotateCcwIcon,
  RotateCwIcon,
} from "lucide-react"
import { useCan } from "@/lib/auth"
import type { JobDetail, Pipeline } from "@/lib/types"
import { MODE_LABEL, formatDuration } from "@/lib/format"
import { useNow } from "@/lib/hooks"
import { Button } from "@/components/ui/button"
import { PageHeader } from "@/components/app-shell"
import { Alert, Skeleton, Tabs } from "@/components/ui/misc"
import { FlowLine } from "@/components/db"
import { JobStatusBadge } from "@/components/status"
import {
  JobActionButtons,
  availableActions,
  useJobAction,
} from "@/components/job-actions"
import { JobOverview } from "@/components/job/overview"
import { JobStages, JobTables } from "@/components/job/tables"
import { JobLogs } from "@/components/job/logs"
import { JobErrors } from "@/components/job/errors"
import { JobValidations } from "@/components/job/validations"
import { JobHistory, JobSettingsPanel } from "@/components/job/settings"
import { JobCutover } from "@/components/job/cutover"

type Tab =
  | "overview"
  | "tables"
  | "stages"
  | "logs"
  | "errors"
  | "validation"
  | "cutover"
  | "settings"
  | "history"
const TABS: Tab[] = [
  "overview",
  "tables",
  "stages",
  "logs",
  "errors",
  "validation",
  "cutover",
  "settings",
  "history",
]

// Module-level so its identity is stable: SWR restarts the polling timer whenever refreshInterval
// changes, and this page re-renders every second (retry countdown).
const detailRefresh = (d?: JobDetail) =>
  !d || ["running", "queued"].includes(d.job.status) ? 2000 : 10000

function JobDetailInner() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const params = useSearchParams()
  const canOperate = useCan("operator")
  const initialTab = params.get("tab") as Tab | null
  const [tab, setTab] = React.useState<Tab>(
    initialTab && TABS.includes(initialTab) ? initialTab : "overview"
  )
  const { data, error, mutate } = useSWR<JobDetail>(`/api/jobs/${id}`, {
    refreshInterval: detailRefresh,
  })
  const pipelineId = data?.job.pipelineId
  const { data: pipeline } = useSWR<{ pipeline: Pipeline }>(
    pipelineId ? `/api/pipelines/${pipelineId}` : null,
    { refreshInterval: 30000 }
  )
  const now = useNow()
  const { run, busy, dialog } = useJobAction((action) => {
    if (action === "delete") router.replace("/jobs")
    else void mutate()
  })

  const changeTab = (t: Tab) => {
    setTab(t)
    const url = new URL(window.location.href)
    if (t === "overview") url.searchParams.delete("tab")
    else url.searchParams.set("tab", t)
    window.history.replaceState(null, "", url.toString())
  }

  if (error && !data) {
    return (
      <>
        <PageHeader back={{ href: "/jobs", label: "Job" }} title="Job" />
        <Alert tone="danger" title="Job tidak bisa dimuat">
          {error.message}
        </Alert>
      </>
    )
  }
  if (!data) return <Skeleton className="h-[32rem]" />

  const job = data.job
  const latestVersion = pipeline?.pipeline.version
  const actions = availableActions(job, latestVersion, job.pipelineVersion)
  const sourceType = job.source?.type
  const retrying =
    job.status === "queued" && job.retryCount > 0 && Boolean(job.error)
  const retryIn = job.notBefore && now ? Date.parse(job.notBefore) - now : null
  const metricsLabel = data.metrics?.cdc?.writer?.positionLabel
  const cdcCheckpoint =
    data.cdc.positionLabel ??
    (metricsLabel && metricsLabel !== "–" ? metricsLabel : null)
  const snapshotTables = data.tables.filter(
    (t) => t.phase === "snapshotting" || t.phase === "failed"
  )
  // the server's message names the remedy when resuming cannot help (target table dropped, binlog/WAL/oplog gone…)
  const needsResnapshot =
    job.status === "failed" && /Ulangi snapshot/.test(job.error ?? "")
  const resumeFrom =
    job.mode !== "snapshot" &&
    job.snapshotCompletedAt &&
    cdcCheckpoint &&
    cdcCheckpoint !== "–"
      ? `CDC ${cdcCheckpoint}`
      : snapshotTables.length
        ? `snapshot ${snapshotTables
            .map(
              (t) =>
                `${t.tableKey} ${t.chunks.filter((c) => c.done).length}/${t.chunks.length} bagian`
            )
            .join(", ")}`
        : job.mode === "cdc" && cdcCheckpoint && cdcCheckpoint !== "–"
          ? `CDC ${cdcCheckpoint}`
          : null

  return (
    <>
      <PageHeader
        back={{ href: "/jobs", label: "Job" }}
        eyebrow={
          <span className="inline-flex flex-wrap items-center gap-2">
            <JobStatusBadge
              status={job.status}
              desiredState={job.desiredState}
              openErrors={job.openErrors}
            />
            <span>
              #{job.seq} · {MODE_LABEL[job.mode]} ·{" "}
              <Link
                href={`/pipelines/${job.pipelineId}`}
                className="font-medium hover:text-primary"
              >
                {job.pipelineName} v{job.pipelineVersion}
              </Link>
            </span>
          </span>
        }
        title={job.name}
        actions={
          canOperate && (
            <JobActionButtons
              job={job}
              actions={actions}
              run={run}
              busy={busy}
            />
          )
        }
      />

      <div className="mb-4 space-y-3">
        <FlowLine
          source={job.source}
          target={job.target}
          active={job.status === "running"}
          className="max-w-xl"
        />
        {retrying ? (
          <Alert
            tone="warning"
            title={
              retryIn !== null && retryIn > 0
                ? `Koneksi terputus — dicoba lagi otomatis dalam ${formatDuration(retryIn)}`
                : "Koneksi terputus — menyambung kembali…"
            }
            action={
              canOperate && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={Boolean(busy)}
                  onClick={() => run("resume", job)}
                >
                  <RotateCwIcon /> Coba sekarang
                </Button>
              )
            }
          >
            <span className="flex items-start gap-1.5 break-words">
              <PlugZapIcon className="mt-0.5 size-4 shrink-0" />
              <span>
                {job.error}
                <span className="mt-1 block text-muted-foreground">
                  Percobaan {job.retryCount}/{job.settings.maxRetries}. Job
                  lanjut dari checkpoint terakhir
                  {resumeFrom ? ` (${resumeFrom})` : ""}; data yang sudah
                  tersalin tidak diulang.
                </span>
              </span>
            </span>
          </Alert>
        ) : (
          job.status === "queued" &&
          job.waitingReason && (
            <Alert tone="info" title="Menunggu giliran">
              <span className="inline-flex items-center gap-1.5">
                <ClockIcon className="size-4" /> {job.waitingReason}
              </span>
            </Alert>
          )
        )}
        {job.status === "failed" && (
          <Alert
            tone="danger"
            title="Job berhenti"
            action={
              canOperate &&
              (needsResnapshot ? (
                <Button
                  size="sm"
                  variant="ink"
                  disabled={Boolean(busy)}
                  onClick={() => run("restart-snapshot", job)}
                >
                  <RotateCcwIcon /> Ulangi snapshot
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="ink"
                  disabled={Boolean(busy)}
                  onClick={() => run("resume", job)}
                >
                  <PlayIcon /> Lanjutkan dari checkpoint
                </Button>
              ))
            }
          >
            <span className="block break-words">
              {job.error ?? "Penyebab tidak diketahui; lihat tab Log."}
            </span>
            <span className="mt-1 block text-muted-foreground">
              {needsResnapshot
                ? "Melanjutkan dari checkpoint tidak memulihkan keadaan ini. Pilih “Ulangi snapshot”: semua tabel disalin ulang, lalu CDC diteruskan."
                : `Perbaiki penyebabnya, lalu lanjutkan: job meneruskan dari checkpoint terakhir${resumeFrom ? ` (${resumeFrom})` : ""} tanpa menyalin ulang data yang sudah ada.`}
            </span>
          </Alert>
        )}
        {latestVersion !== undefined && latestVersion > job.pipelineVersion && (
          <Alert
            tone="warning"
            title={`Pipeline sudah ada versi ${latestVersion}`}
          >
            <span className="inline-flex items-center gap-1.5">
              <GitPullRequestArrowIcon className="size-4" />
              Job ini masih memakai versi {job.pipelineVersion}.{" "}
              {["running", "queued"].includes(job.status)
                ? "Jeda job dulu, lalu pilih “Pakai versi pipeline terbaru”."
                : "Pilih “Pakai versi pipeline terbaru” untuk memakainya."}
            </span>
          </Alert>
        )}
      </div>

      <Tabs
        value={tab}
        onChange={changeTab}
        className="mb-5"
        items={[
          { value: "overview", label: "Ringkasan" },
          { value: "tables", label: "Tabel", count: data.tables.length },
          { value: "stages", label: "Metrik tahap" },
          { value: "logs", label: "Log" },
          {
            value: "errors",
            label: "Baris gagal",
            count: job.openErrors || undefined,
          },
          { value: "validation", label: "Validasi" },
          { value: "cutover", label: "Siap pindah" },
          { value: "settings", label: "Pengaturan" },
          { value: "history", label: "Riwayat & CDC" },
        ]}
      />

      {tab === "overview" && <JobOverview detail={data} onGoTo={changeTab} />}
      {tab === "tables" && (
        <JobTables
          detail={data}
          canOperate={canOperate}
          onChanged={() => void mutate()}
        />
      )}
      {tab === "stages" && <JobStages detail={data} />}
      {tab === "logs" && (
        <JobLogs jobId={job.id} live={job.status === "running"} />
      )}
      {tab === "errors" && (
        <JobErrors
          detail={data}
          canOperate={canOperate}
          onChanged={() => void mutate()}
        />
      )}
      {tab === "validation" && (
        <JobValidations
          jobId={job.id}
          canOperate={canOperate}
          cdc={
            job.mode === "snapshot"
              ? null
              : { status: job.status, lagMs: data.metrics?.cdc?.lagMs ?? null }
          }
        />
      )}
      {tab === "settings" && (
        <JobSettingsPanel
          key={job.id}
          detail={data}
          canOperate={canOperate}
          sourceType={sourceType}
          onSaved={() => void mutate()}
        />
      )}
      {tab === "cutover" && <JobCutover jobId={job.id} />}
      {tab === "history" && <JobHistory detail={data} />}
      {dialog}
    </>
  )
}

export default function JobDetailPage() {
  return (
    <React.Suspense fallback={<Skeleton className="h-[32rem]" />}>
      <JobDetailInner />
    </React.Suspense>
  )
}
