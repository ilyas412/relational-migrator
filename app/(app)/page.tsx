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
  ShieldAlertIcon,
  ShieldCheckIcon,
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
import { Button } from "@/components/ui/button"
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  IconBlob,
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
        <Skeleton className="h-44 lg:col-span-8" />
        <Skeleton className="h-44 lg:col-span-4" />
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
      {/* greeting */}
      <Card tone="cream" className="overflow-hidden lg:col-span-8">
        <div
          aria-hidden
          className="pointer-events-none absolute -top-16 -right-10 size-56 rounded-full bg-highlight/50 blur-2xl"
        />
        <div className="relative">
          <p className="text-sm font-medium text-cream-foreground/70">
            {now
              ? now.toLocaleDateString("id-ID", {
                  weekday: "long",
                  day: "numeric",
                  month: "long",
                  year: "numeric",
                })
              : " "}
          </p>
          <h1 className="mt-1 text-[1.75rem] leading-tight font-bold tracking-tight sm:text-3xl">
            {now ? greeting(now) : "Halo"}, {firstName}
          </h1>
          <p className="mt-2 max-w-xl text-sm text-cream-foreground/80">
            {running > 0
              ? `${running} job sedang berjalan${queued ? ` dan ${queued} menunggu giliran` : ""}.`
              : queued > 0
                ? `${queued} job menunggu giliran.`
                : totalJobs > 0
                  ? "Tidak ada job yang berjalan saat ini."
                  : "Mulai dengan menambahkan koneksi database sumber dan target."}
          </p>
          {canOperate && (
            <div className="mt-5 flex flex-wrap gap-2">
              {data.counts.connections < 2 ? (
                // nothing can run without a source and a target: the first step is the main button
                <Button asChild variant="ink">
                  <Link href="/connections?new=1">
                    <PlusIcon />
                    Tambah koneksi
                  </Link>
                </Button>
              ) : (
                <>
                  <Button asChild variant="ink">
                    <Link href="/jobs?new=1">
                      <ZapIcon />
                      Job baru
                    </Link>
                  </Button>
                  <Button asChild variant="outline">
                    <Link href="/pipelines/new">
                      <WorkflowIcon />
                      Pipeline baru
                    </Link>
                  </Button>
                  <Button asChild variant="ghost">
                    <Link href="/connections?new=1">
                      <PlusIcon />
                      Koneksi
                    </Link>
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
      </Card>

      {/* today */}
      <Card tone="ink" className="flex flex-col lg:col-span-4">
        <p className="text-sm font-medium text-background/70">
          Baris ditulis hari ini
        </p>
        <p className="mt-2 text-4xl font-bold tracking-tight sm:text-5xl">
          <CountUp value={data.today.written} />
        </p>
        <div className="mt-auto flex flex-wrap items-center gap-x-5 gap-y-2 pt-6 text-sm">
          <span className="inline-flex items-center gap-2">
            <StatusDot tone={data.today.errors ? "danger" : "success"} />
            {formatNumber(data.today.errors)} baris gagal
          </span>
          <span className="inline-flex items-center gap-2">
            <StatusDot
              tone={running ? "success" : "muted"}
              pulse={running > 0}
            />
            {running} berjalan
          </span>
        </div>
      </Card>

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
                      ? "border-transparent bg-sage"
                      : "border-border bg-background/60 hover:bg-accent"
                  )}
                >
                  <span
                    className={cn(
                      "inline-flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-bold",
                      s.done
                        ? "bg-success text-white"
                        : "bg-highlight text-highlight-foreground"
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
              Berjalan, antre, dan dijeda — diperbarui otomatis.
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
          <ul className="space-y-2.5">
            {data.activeJobs.map((j) => (
              <li key={j.id}>
                <Link
                  href={`/jobs/${j.id}`}
                  className="block rounded-2xl border border-border/70 bg-background/50 p-3.5 transition-colors duration-150 hover:bg-accent/60"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="truncate font-semibold">{j.name}</span>
                      <JobStatusBadge status={j.status} />
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {MODE_LABEL[j.mode]}
                      {j.phase ? ` · ${PHASE_LABEL[j.phase] ?? j.phase}` : ""}
                    </span>
                  </div>
                  <div className="mt-3 grid grid-cols-1 items-center gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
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
      <Card tone="peach" className="lg:col-span-4">
        <CardHeader>
          <div>
            <CardTitle>Status job</CardTitle>
            <CardDescription className="text-peach-foreground/70">
              {formatNumber(totalJobs)} job tercatat
            </CardDescription>
          </div>
          <IconBlob tone="ink">
            <ZapIcon />
          </IconBlob>
        </CardHeader>
        <ul className="space-y-1">
          {STATUS_ORDER.map((s) => {
            const n = data.jobsByStatus[s] ?? 0
            return (
              <li key={s}>
                <Link
                  href={`/jobs?status=${s}`}
                  className="flex items-center justify-between rounded-xl px-2.5 py-2 text-sm transition-colors duration-150 hover:bg-[color-mix(in_oklab,var(--peach),black_5%)]"
                >
                  <span className="inline-flex items-center gap-2.5">
                    <StatusDot tone={STATUS_TONE[s]} />
                    {STATUS_LABEL[s]}
                  </span>
                  <span
                    className={cn(
                      "tabular font-semibold",
                      n === 0 && "text-peach-foreground/50"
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
      <Card className="lg:col-span-6">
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

      {/* errors */}
      <Card
        tone={data.counts.openErrors ? "default" : "sage"}
        className={cn(
          "flex flex-col lg:col-span-3",
          data.counts.openErrors > 0 &&
            "border-[color-mix(in_oklab,var(--danger),transparent_60%)]"
        )}
      >
        <CardHeader>
          <CardTitle>Baris gagal</CardTitle>
          <IconBlob tone={data.counts.openErrors ? "peach" : "sage"}>
            {data.counts.openErrors ? <ShieldAlertIcon /> : <ShieldCheckIcon />}
          </IconBlob>
        </CardHeader>
        <p
          className={cn(
            "tabular text-4xl font-bold tracking-tight",
            data.counts.openErrors > 0 && "text-danger"
          )}
        >
          {formatNumber(data.counts.openErrors)}
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          {data.counts.openErrors
            ? "Baris yang gagal ditulis dan menunggu ditangani (coba ulang atau abaikan di detail job)."
            : "Tidak ada baris gagal yang menunggu."}
        </p>
      </Card>

      {/* workers */}
      <Card tone="sky" className="flex flex-col lg:col-span-3">
        <CardHeader>
          <div>
            <CardTitle>Worker</CardTitle>
            <CardDescription className="text-sky-foreground/80">
              Proses yang menjalankan job: job berjalan / kapasitas.
            </CardDescription>
          </div>
          <IconBlob tone="sky">
            <CpuIcon />
          </IconBlob>
        </CardHeader>
        {data.workers.length === 0 ? (
          <p className="text-sm text-sky-foreground/80">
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

      {/* validations */}
      <Card className="lg:col-span-6">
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

      {/* resources */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 lg:col-span-6">
        {[
          {
            href: "/connections",
            label: "Koneksi",
            n: data.counts.connections,
            icon: CableIcon,
            tone: "sage" as const,
          },
          {
            href: "/pipelines",
            label: "Pipeline",
            n: data.counts.pipelines,
            icon: WorkflowIcon,
            tone: "peach" as const,
          },
          {
            href: "/jobs",
            label: "Job",
            n: data.counts.jobs,
            icon: ZapIcon,
            tone: "cream" as const,
          },
        ].map((r) => (
          <Link key={r.href} href={r.href} className="block">
            <Card interactive className="h-full">
              <IconBlob tone={r.tone}>
                <r.icon />
              </IconBlob>
              <p className="tabular mt-4 text-3xl font-bold tracking-tight">
                {formatNumber(r.n)}
              </p>
              <p className="mt-0.5 flex items-center justify-between text-sm text-muted-foreground">
                {r.label} <ArrowRightIcon className="size-4" />
              </p>
            </Card>
          </Link>
        ))}
      </div>
    </div>
  )
}
