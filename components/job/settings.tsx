"use client"

import * as React from "react"
import useSWR from "swr"
import { SaveIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import type { JobDetail, JobSummary } from "@/lib/types"
import { STATUS_LABEL, formatDateTime } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Checkbox, Field, Input } from "@/components/ui/form"
import { Alert, CodeBlock, DataTable, Spinner } from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"
import {
  CRON_PRESETS,
  SettingsFields,
  parseSettingsForm,
  toSettingsForm,
} from "@/components/job-form"
import { SchedulePreview } from "@/components/schedule-preview"

export function JobSettingsPanel({
  detail,
  canOperate,
  sourceType,
  onSaved,
}: {
  detail: JobDetail
  canOperate: boolean
  sourceType?: string
  onSaved: () => void
}) {
  const toast = useToast()
  const job = detail.job
  const { data: jobs } = useSWR<{ jobs: JobSummary[] }>("/api/jobs")
  const [name, setName] = React.useState(job.name)
  const [priority, setPriority] = React.useState(String(job.priority))
  const [deps, setDeps] = React.useState(job.dependsOn.map((d) => d.id))
  const [cron, setCron] = React.useState(job.scheduleCron ?? "")
  const [settings, setSettings] = React.useState(toSettingsForm(job.settings))
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const [busy, setBusy] = React.useState(false)
  const running = job.status === "running"

  const save = async () => {
    const errs: Record<string, string> = {}
    if (!name.trim()) errs.name = "Nama wajib diisi"
    const pr = Number(priority)
    if (!Number.isInteger(pr) || pr < -100 || pr > 100)
      errs.priority = "-100 sampai 100"
    const parsed = parseSettingsForm(settings, job.mode)
    Object.assign(errs, parsed.errors)
    setErrors(errs)
    if (Object.keys(errs).length || !parsed.settings) return
    const body: Record<string, unknown> = {
      name: name.trim(),
      priority: pr,
      dependsOn: deps,
    }
    if (job.mode === "snapshot") body.scheduleCron = cron.trim() || null
    if (!running) body.settings = parsed.settings
    setBusy(true)
    try {
      await api(`/api/jobs/${job.id}`, { method: "PATCH", body })
      toast({ tone: "success", title: "Pengaturan job disimpan" })
      onSaved()
    } catch (err) {
      toast({
        tone: "error",
        title: "Gagal menyimpan",
        description: errorMessage(err),
      })
    } finally {
      setBusy(false)
    }
  }

  const others = (jobs?.jobs ?? []).filter(
    (j) => j.id !== job.id && j.status !== "cancelled"
  )
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>Umum</CardTitle>
            <CardDescription>Bisa diubah kapan saja.</CardDescription>
          </div>
        </CardHeader>
        <fieldset disabled={!canOperate} className="space-y-4">
          <Field label="Nama job" htmlFor="js-name" error={errors.name}>
            <Input
              id="js-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
            />
          </Field>
          <Field
            label="Prioritas"
            htmlFor="js-prio"
            error={errors.priority}
            hint="Lebih besar = lebih dulu diambil worker"
            className="max-w-40"
          >
            <Input
              id="js-prio"
              inputMode="numeric"
              value={priority}
              onChange={(e) =>
                setPriority(e.target.value.replace(/[^0-9-]/g, ""))
              }
            />
          </Field>
          {job.mode === "snapshot" && (
            <Field
              label="Jadwal cron"
              htmlFor="js-cron"
              hint="Kosong = tanpa jadwal. Zona waktu diatur di Pengaturan → Notifikasi & jadwal."
              error={errors.cron}
            >
              <Input
                id="js-cron"
                value={cron}
                onChange={(e) => setCron(e.target.value)}
                className="font-mono text-[13px]"
                placeholder="0 2 * * *"
              />
              <div className="mt-2 flex flex-wrap gap-1.5">
                {CRON_PRESETS.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    onClick={() => setCron(p.value)}
                    className={cn(
                      "rounded-full border px-2.5 py-0.5 text-xs",
                      cron === p.value
                        ? "border-primary bg-peach"
                        : "border-border hover:bg-accent"
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              {cron.trim() ? (
                <SchedulePreview cron={cron} className="mt-2" />
              ) : null}
              {job.nextRunAt && cron.trim() === (job.scheduleCron ?? "") && (
                <p className="mt-1.5 text-xs text-muted-foreground">
                  Run terjadwal berikutnya: {formatDateTime(job.nextRunAt)}
                </p>
              )}
            </Field>
          )}
          <div>
            <p className="mb-2 text-sm font-medium">Tunggu job lain</p>
            {job.hiddenDependencies > 0 && (
              <p className="mb-2 text-xs text-muted-foreground">
                Juga menunggu {job.hiddenDependencies} job lain di luar akses
                Anda. Dependensi itu tetap dipertahankan saat Anda menyimpan.
              </p>
            )}
            {others.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Tidak ada job lain.
              </p>
            ) : (
              <div className="max-h-48 scrollbar-thin space-y-1 overflow-y-auto rounded-2xl border border-border/70 p-2">
                {others.map((j) => (
                  <label
                    key={j.id}
                    className="flex cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5 text-sm hover:bg-accent"
                  >
                    <Checkbox
                      checked={deps.includes(j.id)}
                      onChange={(e) =>
                        setDeps(
                          e.target.checked
                            ? [...deps, j.id]
                            : deps.filter((d) => d !== j.id)
                        )
                      }
                      aria-label={j.name}
                    />
                    <span className="truncate">{j.name}</span>
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                      {STATUS_LABEL[j.status]}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
        </fieldset>
      </Card>
      <Card>
        <CardHeader>
          <div>
            <CardTitle>Performa & keandalan</CardTitle>
            <CardDescription>
              {running
                ? "Jeda job dulu untuk mengubah bagian ini."
                : "Berlaku saat job dijalankan berikutnya."}
            </CardDescription>
          </div>
        </CardHeader>
        <SettingsFields
          form={settings}
          onChange={setSettings}
          errors={errors}
          mode={job.mode}
          sourceType={sourceType}
          disabled={!canOperate || running}
        />
      </Card>
      {canOperate && (
        <div className="flex justify-end lg:col-span-2">
          <Button variant="ink" onClick={save} disabled={busy}>
            {busy ? <Spinner /> : <SaveIcon />}
            Simpan pengaturan
          </Button>
        </div>
      )}
    </div>
  )
}

export function JobHistory({ detail }: { detail: JobDetail }) {
  const { runs, cdc } = detail
  const hasResources = cdc.resources && Object.keys(cdc.resources).length > 0
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>Riwayat run</CardTitle>
            <CardDescription>
              Setiap kali worker mengambil job ini (termasuk setelah jeda,
              gangguan, atau worker mati).
            </CardDescription>
          </div>
        </CardHeader>
        {runs.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Belum pernah dijalankan.
          </p>
        ) : (
          <DataTable>
            <thead>
              <tr>
                <th>Run</th>
                <th>Status</th>
                <th>Mulai</th>
                <th>Selesai</th>
                <th>Worker</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={`${r.run_number}-${r.started_at}`}>
                  <td className="tabular">#{r.run_number}</td>
                  <td>
                    {STATUS_LABEL[r.status as keyof typeof STATUS_LABEL] ??
                      r.status}
                    {r.error && (
                      <span className="mt-0.5 block max-w-sm text-xs break-words text-danger">
                        {r.error}
                      </span>
                    )}
                  </td>
                  <td className="text-xs whitespace-nowrap">
                    {formatDateTime(r.started_at)}
                  </td>
                  <td className="text-xs whitespace-nowrap">
                    {formatDateTime(r.finished_at)}
                  </td>
                  <td
                    className="max-w-40 truncate text-xs text-muted-foreground"
                    title={r.worker_id}
                  >
                    {r.worker_id}
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </Card>
      <Card>
        <CardHeader>
          <div>
            <CardTitle>Checkpoint CDC</CardTitle>
            <CardDescription>
              Posisi yang disimpan untuk melanjutkan tanpa kehilangan atau
              menduplikasi perubahan.
            </CardDescription>
          </div>
        </CardHeader>
        {!cdc.start && !cdc.position && !hasResources ? (
          <p className="text-sm text-muted-foreground">
            Belum ada checkpoint CDC.
          </p>
        ) : (
          <div className="space-y-3">
            {cdc.position && (
              <div>
                <p className="mb-1 text-xs font-semibold text-muted-foreground">
                  Posisi terakhir yang sudah ditulis
                </p>
                <CodeBlock code={JSON.stringify(cdc.position, null, 2)} />
              </div>
            )}
            {cdc.start && (
              <div>
                <p className="mb-1 text-xs font-semibold text-muted-foreground">
                  Posisi awal
                </p>
                <CodeBlock code={JSON.stringify(cdc.start, null, 2)} />
              </div>
            )}
            {hasResources && (
              <div>
                <p className="mb-1 text-xs font-semibold text-muted-foreground">
                  Resource di sumber
                </p>
                <CodeBlock code={JSON.stringify(cdc.resources, null, 2)} />
                <Alert tone="info" className="mt-2">
                  Resource ini (slot replikasi / publication) dihapus otomatis
                  saat job dibatalkan, diselesaikan, atau dihapus. Slot yang
                  tertinggal membuat WAL menumpuk di PostgreSQL.
                </Alert>
              </div>
            )}
          </div>
        )}
      </Card>
    </div>
  )
}
