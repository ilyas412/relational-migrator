"use client"

import * as React from "react"
import Link from "next/link"
import useSWR from "swr"
import {
  ArrowRightIcon,
  CableIcon,
  CheckIcon,
  CpuIcon,
  PlusIcon,
  WorkflowIcon,
  ZapIcon,
} from "lucide-react"
import { useCan, useUser } from "@/lib/auth"
import { useNow } from "@/lib/hooks"
import type { DashboardData, JobStatus } from "@/lib/types"
import {
  formatDuration,
  formatNumber,
  formatPercent,
  formatRelative,
  greeting,
  MODE_LABEL,
  PHASE_LABEL,
  STATUS_LABEL,
} from "@/lib/format"
import { PageHeader } from "@/components/app-shell"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  CardIcon,
} from "@/components/ui/card"
import {
  Alert,
  CountUp,
  EmptyState,
  Progress,
  Skeleton,
} from "@/components/ui/misc"
import { StatusDot } from "@/components/ui/badge"
import { BarChart } from "@/components/charts"
import { FlowLine } from "@/components/db"
import { JobStatusBadge, ValidationBadge } from "@/components/status"
import { cn } from "@/lib/utils"

const STATUS_ORDER: JobStatus[] = [
  "running",
  "queued",
  "paused",
  "failed",
  "completed",
  "draft",
  "cancelled",
]
const STATUS_TONE: Record<
  JobStatus,
  "success" | "info" | "warning" | "danger" | "muted"
> = {
  running: "success",
  queued: "info",
  paused: "warning",
  failed: "danger",
  completed: "success",
  draft: "muted",
  cancelled: "muted",
}

function dayLabel(iso: string) {
  const d = new Date(`${iso}T00:00:00`)
  return d.toLocaleDateString("id-ID", { weekday: "short" })
}

function Figure({
  label,
  value,
  note,
  danger,
}: {
  label: string
  value: React.ReactNode
  note: string
  danger?: boolean
}) {
  return (
    <div className="min-w-0 px-5 py-5 sm:px-6">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "tabular mt-2 text-[1.75rem] leading-none font-semibold tracking-tight",
          danger && "text-danger"
        )}
      >
        {value}
      </dd>
      <dd className="mt-2 text-xs text-muted-foreground">{note}</dd>
    </div>
  )
}

export default function DashboardPage() {
  const user = useUser()
  const canOperate = useCan("operator")
  const { data, error, isLoading } = useSWR<DashboardData>("/api/dashboard", {
    refreshInterval: 3000,
  })
  const nowMs = useNow()
  const now = nowMs ? new Date(nowMs) : null

  if (error && !data)
    return (
      <Alert tone="danger" title="Gagal memuat beranda">
        {error.message}
      </Alert>
    )
  if (isLoading || !data) {
    return (
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <Skeleton className="h-48 lg:col-span-12" />
        <Skeleton className="h-72 lg:col-span-8" />
        <Skeleton className="h-72 lg:col-span-4" />
      </div>
    )
  }

  const firstName = user.name.split(/\s+/)[0]
  const totalJobs = data.counts.jobs
  const running = data.jobsByStatus.running ?? 0
  const queued = data.jobsByStatus.queued ?? 0
  const onboarding =
    data.counts.connections < 2 ||
    data.counts.pipelines === 0 ||
    data.counts.jobs === 0

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      <div className="lg:col-span-12">
        <PageHeader
          eyebrow={
            now
              ? now.toLocaleDateString("id-ID", {
                  weekday: "long",
                  day: "numeric",
                  month: "long",
                  year: "numeric",
                })
              : "\u00a0"
          }
          title={`${now ? greeting(now) : "Halo"}, ${firstName}`}
          description={
            running > 0
              ? `${running} job sedang berjalan${queued ? ` dan ${queued} menunggu giliran` : ""}.`
              : queued > 0
                ? `${queued} job menunggu giliran.`
                : totalJobs > 0
                  ? "Tidak ada job yang berjalan saat ini."
                  : "Mulai dengan menambahkan koneksi database sumber dan target."
          }
          actions={
            canOperate &&
            (data.counts.connections < 2 ? (
              // nothing can run without a source and a target: the first step is the main button
              <Button asChild variant="ink">
                <Link href="/connections?new=1">
                  <PlusIcon />
                  Tambah koneksi
                </Link>
              </Button>
            ) : (
              <>
                <Button asChild variant="outline">
                  <Link href="/connections?new=1">Koneksi baru</Link>
                </Button>
                <Button asChild variant="outline">
                  <Link href="/pipelines/new">Pipeline baru</Link>
                </Button>
                <Button asChild variant="ink">
                  <Link href="/jobs?new=1">
                    <PlusIcon />
                    Job baru
                  </Link>
                </Button>
              </>
            ))
          }
        />
        {/* key figures */}
        <Card padding="none">
          <dl className="grid grid-cols-2 lg:grid-cols-4 [&>*]:border-border [&>*:nth-child(even)]:border-l [&>*:nth-child(n+3)]:border-t lg:[&>*:nth-child(n+2)]:border-l lg:[&>*:nth-child(n+3)]:border-t-0">
            <Figure
              label="Baris ditulis hari ini"
              value={<CountUp value={data.today.written} />}
              note={`${formatNumber(data.today.errors)} gagal hari ini`}
            />
            <Figure
              label="Job berjalan"
              value={formatNumber(running)}
              note={`${formatNumber(queued)} menunggu giliran`}
            />
            <Figure
              label="Baris gagal terbuka"
              value={formatNumber(data.counts.openErrors)}
              note={
                data.counts.openErrors
                  ? "Coba ulang atau abaikan di detail job"
                  : "Tidak ada yang perlu ditangani"
              }
              danger={data.counts.openErrors > 0}
            />
            <Figure
              label="Worker aktif"
              value={formatNumber(data.workers.length)}
              note={
                data.workers.length
                  ? `${formatNumber(data.workers.reduce((n, w) => n + w.slots, 0))} slot snapshot, ${formatNumber(data.workers.reduce((n, w) => n + w.cdc_slots, 0))} slot CDC`
                  : "Job tidak akan berjalan"
              }
              danger={data.workers.length === 0}
            />
          </dl>
        </Card>
      </div>

      {onboarding && canOperate && (
        <Card className="lg:col-span-12">
          <CardHeader className="mb-3">
            <div>
              <CardTitle>Mulai dalam 3 langkah</CardTitle>
              <CardDescription>
                Ikuti urutan ini untuk migrasi pertama Anda.
              </CardDescription>
            </div>
          </CardHeader>
          <ol className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {[
              {
                done: data.counts.connections >= 2,
                title: "Tambah koneksi",
                text: "Daftarkan database sumber dan target (minimal 2 koneksi).",
                href: "/connections?new=1",
              },
              {
                done: data.counts.pipelines > 0,
                title: "Buat pipeline",
                text: "Pilih tabel, atur pemetaan kolom, kunci baris, dan processor.",
                href: "/pipelines/new",
              },
              {
                done: data.counts.jobs > 0,
                title: "Jalankan job",
                text: "Snapshot sekali, snapshot + CDC, atau CDC saja.",
                href: "/jobs?new=1",
              },
            ].map((s, i) => (
              <li key={s.title}>
                <Link
                  href={s.href}
                  className={cn(
                    "flex h-full items-start gap-3 rounded-2xl border p-4 transition-colors duration-150",
                    s.done
                      ? "border-border bg-sage"
                      : "border-border hover:bg-accent"
                  )}
                >
                  <span
                    className={cn(
                      "inline-flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
                      s.done
                        ? "bg-success text-white"
                        : "bg-foreground text-background"
                    )}
                  >
                    {s.done ? <CheckIcon className="size-4" /> : i + 1}
                  </span>
                  <span>
                    <span className="block text-sm font-semibold">
                      {s.title}
                    </span>
                    <span className="mt-0.5 block text-sm text-muted-foreground">
                      {s.text}
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ol>
        </Card>
      )}

      {/* active jobs */}
      <Card className="lg:col-span-8">
        <CardHeader>
          <div>
            <CardTitle>Job aktif</CardTitle>
            <CardDescription>
              Berjalan, antre, dan dijeda. Diperbarui otomatis.
            </CardDescription>
          </div>
          <Button asChild variant="ghost" size="sm">
            <Link href="/jobs">
              Semua job <ArrowRightIcon />
            </Link>
          </Button>
        </CardHeader>
        {data.activeJobs.length === 0 ? (
          <EmptyState
            icon={<ZapIcon />}
            title="Tidak ada job aktif"
            description="Job yang berjalan, antre, atau dijeda akan muncul di sini."
            className="py-10"
          />
        ) : (
          <ul className="-mx-5 -mb-5 divide-y divide-border border-t border-border sm:-mx-6 sm:-mb-6">
            {data.activeJobs.map((j) => (
              <li key={j.id}>
                <Link
                  href={`/jobs/${j.id}`}
                  className="block px-5 py-4 transition-colors duration-150 hover:bg-accent/50 sm:px-6"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="truncate font-medium">{j.name}</span>
                      <JobStatusBadge status={j.status} />
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {MODE_LABEL[j.mode]}
                      {j.phase ? ` · ${PHASE_LABEL[j.phase] ?? j.phase}` : ""}
                    </span>
                  </div>
                  <div className="mt-3 grid grid-cols-1 items-center gap-3 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] sm:gap-8">
                    <FlowLine
                      source={j.source}
                      target={j.target}
                      active={j.status === "running"}
                    />
                    <div>
                      {j.snapshotDone && j.mode !== "snapshot" ? (
                        <p className="text-sm">
                          <span className="font-medium">CDC</span>
                          <span className="text-muted-foreground"> · lag </span>
                          <span
                            className={cn(
                              "tabular font-semibold",
                              (j.lagMs ?? 0) > 60_000
                                ? "text-warning"
                                : "text-foreground"
                            )}
                          >
                            {j.lagMs === null ? "–" : formatDuration(j.lagMs)}
                          </span>
                        </p>
                      ) : (
                        <>
                          <div className="tabular mb-1 flex justify-between text-xs text-muted-foreground">
                            <span>
                              {formatNumber(j.rowsWritten)} /{" "}
                              {formatNumber(j.estimatedRows)} baris
                            </span>
                            <span className="font-semibold text-foreground">
                              {formatPercent(j.progress)}
                            </span>
                          </div>
                          <Progress
                            value={j.progress}
                            label={`Progres ${j.name}`}
                          />
                        </>
                      )}
                    </div>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* jobs by status */}
      <Card className="lg:col-span-4">
        <CardHeader>
          <div>
            <CardTitle>Status job</CardTitle>
            <CardDescription>
              {formatNumber(totalJobs)} job tercatat
            </CardDescription>
          </div>
        </CardHeader>
        <ul className="-mx-2">
          {STATUS_ORDER.map((s) => {
            const n = data.jobsByStatus[s] ?? 0
            return (
              <li key={s}>
                <Link
                  href={`/jobs?status=${s}`}
                  className="flex items-center justify-between rounded-md px-2 py-[0.4rem] text-sm transition-colors duration-150 hover:bg-accent"
                >
                  <span className="inline-flex items-center gap-2.5">
                    <StatusDot tone={STATUS_TONE[s]} />
                    {STATUS_LABEL[s]}
                  </span>
                  <span
                    className={cn(
                      "tabular font-medium",
                      n === 0 && "text-muted-foreground"
                    )}
                  >
                    {formatNumber(n)}
                  </span>
                </Link>
              </li>
            )
          })}
        </ul>
      </Card>

      {/* 7 days */}
      <Card className="lg:col-span-7">
        <CardHeader>
          <div>
            <CardTitle>Baris ditulis, 7 hari terakhir</CardTitle>
            <CardDescription>Total semua job per hari.</CardDescription>
          </div>
        </CardHeader>
        <BarChart
          label="Baris ditulis per hari"
          data={data.days.map((d) => ({
            label: dayLabel(d.day),
            value: d.written,
            detail: d.errors
              ? `${formatNumber(d.errors)} baris gagal`
              : undefined,
          }))}
        />
      </Card>

      {/* validations */}
      <Card className="lg:col-span-5">
        <CardHeader>
          <div>
            <CardTitle>Validasi terbaru</CardTitle>
            <CardDescription>
              Perbandingan data sumber dan target.
            </CardDescription>
          </div>
        </CardHeader>
        {data.validations.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Belum ada validasi. Job Snapshot sekali memvalidasi jumlah baris
            otomatis setelah selesai; untuk job dengan CDC, jalankan dari tab
            Validasi di halaman job.
          </p>
        ) : (
          <ul className="divide-y divide-border/70">
            {data.validations.map((v) => (
              <li key={v.id}>
                <Link
                  href={`/jobs/${v.job_id}?tab=validation`}
                  className="flex items-center justify-between gap-3 py-2.5 text-sm hover:text-primary"
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium">
                      {v.job_name}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {
                        {
                          count: "Jumlah baris",
                          sample: "Sampel",
                          full: "Penuh",
                        }[v.mode]
                      }{" "}
                      ·{" "}
                      {v.finished_at
                        ? formatRelative(v.finished_at)
                        : "sedang berjalan"}
                      {v.summary
                        ? ` · ${v.summary.passed}/${v.summary.tables} tabel lolos`
                        : ""}
                    </span>
                  </span>
                  <ValidationBadge status={v.status} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* workers */}
      <Card className="lg:col-span-7">
        <CardHeader>
          <div>
            <CardTitle>Worker</CardTitle>
            <CardDescription>
              Proses yang menjalankan job: job berjalan / kapasitas.
            </CardDescription>
          </div>
          <CardIcon>
            <CpuIcon />
          </CardIcon>
        </CardHeader>
        {data.workers.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Tidak ada worker aktif. Job tidak akan berjalan sampai backend
            dengan worker dinyalakan.
          </p>
        ) : (
          <ul className="space-y-2">
            {data.workers.map((w) => (
              <li key={w.id} className="text-sm">
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <StatusDot tone="success" />
                    <span className="truncate font-medium">{w.hostname}</span>
                  </span>
                  <span className="tabular shrink-0 text-xs" title="Job snapshot / slot snapshot · job CDC / slot CDC">
                    {w.running - w.running_cdc}/{w.slots} snapshot · {w.running_cdc}/{w.cdc_slots} CDC
                  </span>
                </div>
                <Progress
                  value={w.slots ? Math.min(1, (w.running - w.running_cdc) / w.slots) : 0}
                  tone="info"
                  className="mt-1.5 h-1.5"
                  label={`Slot terpakai ${w.hostname}`}
                />
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* resources */}
      <Card className="lg:col-span-5">
        <CardHeader className="mb-2">
          <CardTitle>Sumber daya</CardTitle>
        </CardHeader>
        <ul className="-mx-2">
          {[
            {
              href: "/connections",
              label: "Koneksi",
              n: data.counts.connections,
              icon: CableIcon,
            },
            {
              href: "/pipelines",
              label: "Pipeline",
              n: data.counts.pipelines,
              icon: WorkflowIcon,
            },
            { href: "/jobs", label: "Job", n: data.counts.jobs, icon: ZapIcon },
          ].map((r) => (
            <li key={r.href}>
              <Link
                href={r.href}
                className="flex items-center gap-3 rounded-md px-2 py-2 text-sm transition-colors duration-150 hover:bg-accent"
              >
                <r.icon className="size-4 stroke-[1.75] text-muted-foreground" />
                {r.label}
                <span className="tabular ml-auto font-medium">
                  {formatNumber(r.n)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  )
}
