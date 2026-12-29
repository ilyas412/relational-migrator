"use client"

import * as React from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import useSWR from "swr"
import {
  CalendarClockIcon,
  GitForkIcon,
  PlusIcon,
  SearchIcon,
  ZapIcon,
} from "lucide-react"
import { useCan } from "@/lib/auth"
import type { JobStatus, JobSummary, Pipeline } from "@/lib/types"
import {
  MODE_LABEL,
  PHASE_LABEL,
  STATUS_LABEL,
  formatDuration,
  formatNumber,
  formatPercent,
  scheduleText,
} from "@/lib/format"
import { cn } from "@/lib/utils"
import { PageHeader } from "@/components/app-shell"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/form"
import {
  Alert,
  EmptyState,
  Progress,
  Skeleton,
  Tabs,
} from "@/components/ui/misc"
import { FlowLine } from "@/components/db"
import { JobStatusBadge } from "@/components/status"
import { JobCreateDialog } from "@/components/job-form"
import {
  JobActionButtons,
  availableActions,
  useJobAction,
} from "@/components/job-actions"

type Filter = "all" | JobStatus

const CDC_STATE_LABEL: Record<NonNullable<JobSummary["cdcState"]>, string> = {
  connecting: "menyambung",
  streaming: "berjalan",
  idle: "idle",
  reading: "menunggu decode",
  catching_up: "mengejar",
  stalled: "macet",
}

function JobRow({
  job,
  latestVersion,
  canOperate,
  run,
  busy,
}: {
  job: JobSummary
  latestVersion?: number
  canOperate: boolean
  run: ReturnType<typeof useJobAction>["run"]
  busy: string | null
}) {
  const actions = availableActions(job, latestVersion, job.pipelineVersion)
  const cdcLive =
    job.mode !== "snapshot" &&
    job.snapshotCompletedAt &&
    job.status === "running"
  return (
    <li className="relative grid grid-cols-1 items-center gap-x-6 gap-y-3 px-5 py-4 transition-colors duration-150 first:rounded-t-2xl last:rounded-b-2xl focus-within:bg-accent/50 hover:bg-accent/50 md:grid-cols-[minmax(0,1.5fr)_minmax(0,0.6fr)_minmax(0,1fr)_8.5rem]">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          {/* stretched link: the whole row is clickable, action buttons stay separate controls */}
          <Link
            href={`/jobs/${job.id}`}
            className="truncate font-semibold outline-none after:absolute after:inset-0 after:content-['']"
          >
            {job.name}
          </Link>
          <JobStatusBadge status={job.status} desiredState={job.desiredState} openErrors={job.openErrors} />
        </div>
        <p className="mt-1 truncate text-xs text-muted-foreground">
          #{job.seq} · {job.pipelineName ?? "pipeline terhapus"} v
          {job.pipelineVersion}
          {latestVersion && latestVersion > job.pipelineVersion ? (
            <span className="ml-1 font-semibold text-warning">
              (ada v{latestVersion})
            </span>
          ) : null}{" "}
          · {MODE_LABEL[job.mode]}
        </p>
        <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {job.priority !== 0 && (
            <span>
              prioritas {job.priority > 0 ? `+${job.priority}` : job.priority}
            </span>
          )}
          {job.dependsOn.length + job.hiddenDependencies > 0 && (
            <span
              className="inline-flex items-center gap-1"
              title={[
                ...job.dependsOn.map((d) => d.name),
                ...(job.hiddenDependencies
                  ? [`${job.hiddenDependencies} job lain di luar akses Anda`]
                  : []),
              ].join(", ")}
            >
              <GitForkIcon className="size-3" /> menunggu{" "}
              {job.dependsOn.length + job.hiddenDependencies} job
            </span>
          )}
          {job.scheduleCron && (
            <span className="inline-flex items-center gap-1">
              <CalendarClockIcon className="size-3" />{" "}
              <span title={`cron: ${job.scheduleCron}`}>
                {scheduleText(job.scheduleCron, job.nextRunAt, job.scheduleTimezone)}
              </span>
            </span>
          )}
        </div>
      </div>
      <FlowLine
        source={job.source}
        target={job.target}
        active={job.status === "running"}
        compact
      />
      <div className="min-w-0">
        {job.status === "queued" && job.retryCount > 0 && job.error ? (
          <p className="text-sm">
            <span className="font-semibold text-warning">Koneksi terputus</span>
            <span className="block truncate text-xs text-muted-foreground" title={job.error}>
              dicoba lagi otomatis ({job.retryCount}/…), lanjut dari checkpoint
            </span>
          </p>
        ) : cdcLive ? (
          <p className="text-sm">
            <span className="font-medium">CDC</span>
            {job.cdcState && (
              <span className="text-muted-foreground"> · {CDC_STATE_LABEL[job.cdcState]}</span>
            )}
            <span className="text-muted-foreground"> · lag </span>
            <span
              className={cn(
                "tabular font-semibold",
                (job.lagMs ?? 0) > 10_000 && "text-warning",
                (job.lagMs ?? 0) > 60_000 && "text-danger"
              )}
            >
              {job.lagMs === null ? "–" : job.lagMs === 0 ? "0 dtk" : formatDuration(job.lagMs)}
            </span>
            <span className="tabular block text-xs text-muted-foreground">
              {formatNumber(job.rowsWritten)} baris tertulis
            </span>
          </p>
        ) : (
          <>
            <div className="tabular mb-1 flex justify-between gap-2 text-xs text-muted-foreground">
              <span className="truncate">
                {job.phase && job.status === "running"
                  ? `${PHASE_LABEL[job.phase] ?? job.phase} · `
                  : ""}
                {job.doneTables}/{job.tables} tabel
              </span>
              <span className="font-semibold text-foreground">
                {formatPercent(job.progress)}
              </span>
            </div>
            <Progress
              value={job.progress}
              tone={
                job.status === "failed"
                  ? "danger"
                  : job.status === "completed"
                    ? "sage"
                    : "primary"
              }
              label={`Progres ${job.name}`}
            />
            <p className="tabular mt-1 text-xs text-muted-foreground">
              {formatNumber(job.rowsWritten)} /{" "}
              {formatNumber(job.estimatedRows)} baris
              {job.openErrors > 0 && (
                <span className="ml-2 font-semibold text-danger">
                  {formatNumber(job.openErrors)} error
                </span>
              )}
            </p>
          </>
        )}
      </div>
      <div className="relative z-[1] flex flex-wrap items-center justify-end gap-1.5">
        {canOperate && (
          <JobActionButtons
            job={job}
            actions={actions}
            run={run}
            busy={busy}
            size="sm"
            only={["start", "pause", "resume"]}
          />
        )}
      </div>
    </li>
  )
}

function JobsInner() {
  const router = useRouter()
  const params = useSearchParams()
  const canOperate = useCan("operator")
  const initialStatus = params.get("status") as Filter | null
  const [filter, setFilter] = React.useState<Filter>(
    initialStatus && (initialStatus === "all" || initialStatus in STATUS_LABEL)
      ? initialStatus
      : "all"
  )
  const [query, setQuery] = React.useState("")
  const [createOpen, setCreateOpen] = React.useState(false)
  const [presetPipeline, setPresetPipeline] = React.useState<string | null>(
    null
  )
  const { data, error, isLoading, mutate } = useSWR<{ jobs: JobSummary[] }>(
    "/api/jobs",
    { refreshInterval: 3000 }
  )
  const { data: pipelines } = useSWR<{ pipelines: Pipeline[] }>(
    "/api/pipelines",
    { refreshInterval: 30000 }
  )
  const { run, busy, dialog } = useJobAction(() => mutate())

  // /jobs?new=1&pipeline=<id> opens the create dialog (links from pipelines and the dashboard)
  const urlNew = params.get("new") === "1" && canOperate
  const dialogOpen = createOpen || urlNew
  const dialogPipeline =
    urlNew && !createOpen ? params.get("pipeline") : presetPipeline
  const setDialogOpen = (o: boolean) => {
    setCreateOpen(o)
    if (!o && urlNew) window.history.replaceState(null, "", "/jobs")
  }

  const jobs = data?.jobs ?? []
  const counts = jobs.reduce<Record<string, number>>(
    (acc, j) => ({ ...acc, [j.status]: (acc[j.status] ?? 0) + 1 }),
    {}
  )
  const latest = new Map(
    (pipelines?.pipelines ?? []).map((p) => [p.id, p.version])
  )
  const q = query.trim().toLowerCase()
  const visible = jobs.filter(
    (j) =>
      (filter === "all" || j.status === filter) &&
      (!q ||
        j.name.toLowerCase().includes(q) ||
        (j.pipelineName ?? "").toLowerCase().includes(q))
  )
  const order: JobStatus[] = [
    "running",
    "queued",
    "paused",
    "failed",
    "completed",
    "draft",
    "cancelled",
  ]

  return (
    <>
      <PageHeader
        title="Job"
        description="Banyak job bisa berjalan paralel. Antrean memperhatikan prioritas, dependensi, dan kuota setiap koneksi."
        actions={
          canOperate && (
            <Button
              variant="ink"
              onClick={() => {
                setPresetPipeline(null)
                setCreateOpen(true)
              }}
            >
              <PlusIcon /> Job baru
            </Button>
          )
        }
      />
      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <Tabs
          value={filter}
          onChange={setFilter}
          items={[
            { value: "all" as Filter, label: "Semua", count: jobs.length },
            ...order
              .filter((s) => counts[s])
              .map((s) => ({
                value: s as Filter,
                label: STATUS_LABEL[s],
                count: counts[s],
              })),
          ]}
        />
        <div className="relative w-full lg:w-72">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Cari job atau pipeline…"
            className="pl-9"
            aria-label="Cari job"
          />
        </div>
      </div>
      {error && !data && (
        <Alert tone="danger" title="Gagal memuat job">
          {error.message}
        </Alert>
      )}
      {isLoading && (
        <div className="space-y-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-24" />
          ))}
        </div>
      )}
      {data && jobs.length === 0 && (
        <EmptyState
          icon={<ZapIcon />}
          title="Belum ada job"
          description="Buat job dari pipeline untuk mulai memindahkan data."
          action={
            canOperate && (
              <Button variant="ink" onClick={() => setCreateOpen(true)}>
                <PlusIcon /> Job baru
              </Button>
            )
          }
        />
      )}
      {data && jobs.length > 0 && visible.length === 0 && (
        <p className="py-10 text-center text-sm text-muted-foreground">
          Tidak ada job yang cocok dengan filter.
        </p>
      )}
      {visible.length > 0 && (
        <Card padding="none">
          <ul className="divide-y divide-border">
            {visible.map((j) => (
              <JobRow
                key={j.id}
                job={j}
                latestVersion={latest.get(j.pipelineId)}
                canOperate={canOperate}
                run={run}
                busy={busy}
              />
            ))}
          </ul>
        </Card>
      )}
      <JobCreateDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        presetPipelineId={dialogPipeline}
        onCreated={(job) => {
          mutate()
          router.push(`/jobs/${job.id}`)
        }}
      />
      {dialog}
    </>
  )
}

export default function JobsPage() {
  return (
    <React.Suspense fallback={<Skeleton className="h-64" />}>
      <JobsInner />
    </React.Suspense>
  )
}
