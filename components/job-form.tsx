"use client"

import * as React from "react"
import useSWR from "swr"
import { ChevronDownIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import type {
  Connection,
  JobMode,
  JobSettings,
  JobSummary,
  Pipeline,
} from "@/lib/types"
import { MODE_HELP, MODE_LABEL, STATUS_LABEL } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Dialog, DialogBody, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Checkbox, Field, Input, Select } from "@/components/ui/form"
import { Alert, Spinner } from "@/components/ui/misc"
import { FlowLine } from "@/components/db"
import { SchedulePreview } from "@/components/schedule-preview"

export const DEFAULT_SETTINGS: JobSettings = {
  batchSize: 1000,
  tableParallelism: 2,
  readersPerTable: 4,
  cdcFlushMs: 500,
  maxRetries: 5,
  autoValidate: "count",
}

export const CRON_PRESETS = [
  { label: "Setiap jam", value: "0 * * * *" },
  { label: "Setiap hari 02:00", value: "0 2 * * *" },
  { label: "Senin–Jumat 06:00", value: "0 6 * * 1-5" },
  { label: "Setiap Minggu 03:00", value: "0 3 * * 0" },
]

type SettingsForm = Record<
  keyof Omit<JobSettings, "autoValidate" | "pgPublication" | "newTables">,
  string
> & {
  autoValidate: JobSettings["autoValidate"]
  pgPublication: string
  newTablesMode: NonNullable<JobSettings["newTables"]>["mode"]
  /** comma or newline separated patterns */
  newTablesPatterns: string
}

export function toSettingsForm(s: Partial<JobSettings> = {}): SettingsForm {
  const v = { ...DEFAULT_SETTINGS, ...s }
  return {
    batchSize: String(v.batchSize),
    tableParallelism: String(v.tableParallelism),
    readersPerTable: String(v.readersPerTable),
    cdcFlushMs: String(v.cdcFlushMs),
    maxRetries: String(v.maxRetries),
    autoValidate: v.autoValidate,
    pgPublication: v.pgPublication ?? "",
    newTablesMode: v.newTables?.mode ?? "ignore",
    newTablesPatterns: (v.newTables?.patterns ?? []).join(", "),
  }
}

const LIMITS: Record<string, [number, number]> = {
  batchSize: [1, 20000],
  tableParallelism: [1, 32],
  readersPerTable: [1, 64],
  cdcFlushMs: [50, 60000],
  maxRetries: [0, 100],
}

export function parseSettingsForm(
  f: SettingsForm,
  /** job mode: a CDC-only job shows and saves "auto" as "notify" (the API rejects auto there) */
  jobMode?: string,
): {
  settings: Partial<JobSettings> | null
  errors: Record<string, string>
} {
  const errors: Record<string, string> = {}
  const out: Partial<JobSettings> = { autoValidate: f.autoValidate }
  for (const k of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    const n = Number((f as Record<string, string>)[k])
    const [min, max] = LIMITS[k]
    if (!Number.isInteger(n) || n < min || n > max)
      errors[k] =
        `${min.toLocaleString("id-ID")}–${max.toLocaleString("id-ID")}`
    else (out as Record<string, number>)[k] = n
  }
  const pub = f.pgPublication.trim()
  // "" clears a stored publication: the API keeps settings that are not sent
  if (pub.length > 63) errors.pgPublication = "Maksimal 63 karakter"
  else out.pgPublication = pub
  const patterns = f.newTablesPatterns
    .split(/[,\n]/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (patterns.length > 50 || patterns.some((p) => p.length > 200))
    errors.newTablesPatterns = "Maksimal 50 pola, masing-masing 200 karakter"
  else
    out.newTables = {
      mode: jobMode === "cdc" && f.newTablesMode === "auto" ? "notify" : f.newTablesMode,
      patterns,
    }
  return { settings: Object.keys(errors).length ? null : out, errors }
}

export function SettingsFields({
  form,
  onChange,
  errors,
  mode,
  sourceType,
  disabled,
}: {
  form: SettingsForm
  onChange: (f: SettingsForm) => void
  errors: Record<string, string>
  mode: JobMode
  sourceType?: string
  disabled?: boolean
}) {
  const set = (k: keyof SettingsForm, v: string) =>
    onChange({ ...form, [k]: v } as SettingsForm)
  // a CDC-only job never copies new tables: stored/leftover "auto" is shown (and saved) as "notify"
  const shownNewTablesMode =
    mode === "cdc" && form.newTablesMode === "auto" ? "notify" : form.newTablesMode
  const num =
    (k: keyof SettingsForm) => (e: React.ChangeEvent<HTMLInputElement>) =>
      set(k, e.target.value.replace(/[^0-9]/g, ""))
  return (
    <fieldset
      disabled={disabled}
      className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
    >
      <Field
        label="Ukuran batch"
        htmlFor="s-batch"
        error={errors.batchSize}
        hint="Baris per tulis ke target"
      >
        <Input
          id="s-batch"
          inputMode="numeric"
          value={form.batchSize}
          onChange={num("batchSize")}
        />
      </Field>
      <Field
        label="Tabel paralel"
        htmlFor="s-tp"
        error={errors.tableParallelism}
        hint="Tabel yang disalin bersamaan di job ini"
      >
        <Input
          id="s-tp"
          inputMode="numeric"
          value={form.tableParallelism}
          onChange={num("tableParallelism")}
        />
      </Field>
      <Field
        label="Pembaca per tabel"
        htmlFor="s-rpt"
        error={errors.readersPerTable}
        hint="Dibatasi kuota koneksi sumber"
      >
        <Input
          id="s-rpt"
          inputMode="numeric"
          value={form.readersPerTable}
          onChange={num("readersPerTable")}
        />
      </Field>
      {mode !== "snapshot" && (
        <Field
          label="Interval flush CDC (ms)"
          htmlFor="s-flush"
          error={errors.cdcFlushMs}
          hint="Seberapa sering perubahan ditulis"
        >
          <Input
            id="s-flush"
            inputMode="numeric"
            value={form.cdcFlushMs}
            onChange={num("cdcFlushMs")}
          />
        </Field>
      )}
      <Field
        label="Maks percobaan ulang"
        htmlFor="s-retry"
        error={errors.maxRetries}
        hint="Untuk gangguan sementara (jaringan, dsb.)"
      >
        <Input
          id="s-retry"
          inputMode="numeric"
          value={form.maxRetries}
          onChange={num("maxRetries")}
        />
      </Field>
      {/* snapshot: validated when it completes; snapshot+CDC: rows are counted once, the first time CDC is in sync
          (lag 0) after the snapshot; CDC only has no snapshot to compare, so validation is started by hand */}
      {mode === "snapshot" && (
        <Field
          label="Validasi otomatis"
          htmlFor="s-val"
          hint="Dijalankan setelah snapshot selesai"
        >
          <Select
            id="s-val"
            value={form.autoValidate}
            onChange={(e) => set("autoValidate", e.target.value)}
          >
            <option value="count">Jumlah baris</option>
            <option value="sample">Sampel baris</option>
            <option value="none">Tidak ada</option>
          </Select>
        </Field>
      )}
      {mode === "snapshot_cdc" && (
        <Field
          label="Validasi otomatis"
          htmlFor="s-val"
          hint="Sekali, saat CDC pertama kali sinkron (lag 0) setelah snapshot"
        >
          <Select
            id="s-val"
            value={form.autoValidate === "none" ? "none" : "count"}
            onChange={(e) => set("autoValidate", e.target.value)}
          >
            <option value="count">Jumlah baris</option>
            <option value="none">Tidak ada</option>
          </Select>
        </Field>
      )}
      {mode !== "snapshot" && (
        <Field
          label="Tabel baru saat CDC"
          htmlFor="s-newt"
          hint={
            shownNewTablesMode === "auto"
              ? "Dibuat di target, disalin, lalu diikuti CDC"
              : shownNewTablesMode === "notify"
                ? "Log + notifikasi, tidak disalin"
                : "Tabel yang dibuat di sumber tidak diperiksa"
          }
        >
          <Select
            id="s-newt"
            value={shownNewTablesMode}
            onChange={(e) => set("newTablesMode", e.target.value)}
          >
            <option value="ignore">Abaikan</option>
            <option value="notify">Beri tahu</option>
            {/* CDC only never copies table contents: rows written before the table is followed would be missing */}
            {mode === "snapshot_cdc" && <option value="auto">Tambahkan otomatis</option>}
          </Select>
        </Field>
      )}
      {mode !== "snapshot" && form.newTablesMode !== "ignore" && (
        <Field
          label="Pola nama tabel baru"
          htmlFor="s-newt-pat"
          error={errors.newTablesPatterns}
          hint="Mis. order_*, public.log_2027_?; kosong = semua tabel di skema job"
        >
          <Input
            id="s-newt-pat"
            value={form.newTablesPatterns}
            onChange={(e) => set("newTablesPatterns", e.target.value)}
            className="font-mono text-[13px]"
          />
        </Field>
      )}
      {mode !== "snapshot" && sourceType === "postgresql" && (
        <Field
          label="Publication yang sudah ada (opsional)"
          htmlFor="s-pub"
          error={errors.pgPublication}
          hint="Kosong = dibuat otomatis untuk job ini"
        >
          <Input
            id="s-pub"
            value={form.pgPublication}
            onChange={(e) => set("pgPublication", e.target.value)}
            className="font-mono text-[13px]"
          />
        </Field>
      )}
    </fieldset>
  )
}

export function JobCreateDialog({
  open,
  onOpenChange,
  presetPipelineId,
  onCreated,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  presetPipelineId?: string | null
  onCreated: (job: JobSummary) => void
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      bare
      title="Job baru"
      description="Job menjalankan sebuah pipeline. Banyak job bisa berjalan bersamaan — kuota tiap koneksi menjaga beban database."
    >
      <JobCreateBody
        key={presetPipelineId ?? "-"}
        presetPipelineId={presetPipelineId}
        onCreated={onCreated}
        onClose={() => onOpenChange(false)}
      />
    </Dialog>
  )
}

function JobCreateBody({
  presetPipelineId,
  onCreated,
  onClose,
}: {
  presetPipelineId?: string | null
  onCreated: (job: JobSummary) => void
  onClose: () => void
}) {
  const { data: pipelines } = useSWR<{ pipelines: Pipeline[] }>(
    "/api/pipelines"
  )
  const { data: jobs } = useSWR<{ jobs: JobSummary[] }>("/api/jobs")
  const { data: conns } = useSWR<{ connections: Connection[] }>(
    "/api/connections"
  )
  const [name, setName] = React.useState("")
  const [pipelineId, setPipelineId] = React.useState(presetPipelineId ?? "")
  const [mode, setMode] = React.useState<JobMode>("snapshot_cdc")
  const [priority, setPriority] = React.useState("0")
  const [deps, setDeps] = React.useState<string[]>([])
  const [useCron, setUseCron] = React.useState(false)
  const [cron, setCron] = React.useState("0 2 * * *")
  const [start, setStart] = React.useState(true)
  const [showAdvanced, setShowAdvanced] = React.useState(false)
  const [settings, setSettings] = React.useState(toSettingsForm())
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)

  const pipeline = pipelines?.pipelines.find((p) => p.id === pipelineId)
  const sourceType = conns?.connections.find(
    (c) => c.id === pipeline?.sourceConnectionId
  )?.type

  const submit = async () => {
    const errs: Record<string, string> = {}
    const finalName = name.trim() || pipeline?.name || ""
    if (!finalName) errs.name = "Nama job wajib diisi"
    if (!pipelineId) errs.pipeline = "Pilih pipeline"
    const pr = Number(priority)
    if (!Number.isInteger(pr) || pr < -100 || pr > 100)
      errs.priority = "-100 sampai 100"
    if (useCron && mode === "snapshot" && !cron.trim())
      errs.cron = "Isi ekspresi cron"
    const parsed = parseSettingsForm(settings, mode)
    Object.assign(errs, parsed.errors)
    setErrors(errs)
    if (Object.keys(parsed.errors).length) setShowAdvanced(true)
    if (Object.keys(errs).length || !parsed.settings) return
    setBusy(true)
    setError(null)
    try {
      const res = await api<{ job: JobSummary; warnings?: string[] }>("/api/jobs", {
        body: {
          name: finalName,
          pipelineId,
          mode,
          priority: pr,
          dependsOn: deps,
          scheduleCron: useCron && mode === "snapshot" ? cron.trim() : null,
          settings: parsed.settings,
          start,
        },
      })
      // e.g. MySQL foreign-key cascades the job cannot apply: also kept in the job log
      if (res.warnings?.length) window.alert(`Job dibuat dengan peringatan:\n\n${res.warnings.join("\n\n")}`)
      // close first: closing may reset the URL, and onCreated usually navigates away
      onClose()
      onCreated(res.job)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const otherJobs = (jobs?.jobs ?? []).filter((j) => j.status !== "cancelled")

  return (
    <>
      <DialogBody>
        <div className="space-y-5">
          {error && (
            <Alert tone="danger" title="Job tidak bisa dibuat">
              {error}
            </Alert>
          )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Pipeline" htmlFor="j-pipe" error={errors.pipeline}>
              <Select
                id="j-pipe"
                value={pipelineId}
                onChange={(e) => setPipelineId(e.target.value)}
                aria-invalid={Boolean(errors.pipeline)}
              >
                <option value="">— pilih pipeline —</option>
                {pipelines?.pipelines.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} (v{p.version})
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="Nama job"
              htmlFor="j-name"
              error={errors.name}
              hint={pipeline ? "Kosong = pakai nama pipeline" : undefined}
            >
              <Input
                id="j-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={pipeline?.name}
                maxLength={120}
                aria-invalid={Boolean(errors.name)}
              />
            </Field>
          </div>
          {pipeline && (
            <FlowLine
              source={pipeline.source ?? null}
              target={pipeline.target ?? null}
              className="rounded-2xl border border-border/70 bg-muted/40 p-3"
            />
          )}

          <div>
            <p className="mb-2 text-sm font-medium">Mode</p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {(Object.keys(MODE_LABEL) as JobMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMode(m)}
                  aria-pressed={mode === m}
                  className={cn(
                    "rounded-2xl border p-3 text-left transition-colors duration-150",
                    mode === m
                      ? "border-primary bg-peach ring-2 ring-primary/20"
                      : "border-border hover:bg-accent"
                  )}
                >
                  <span className="block text-sm font-semibold">
                    {MODE_LABEL[m]}
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {MODE_HELP[m]}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
            <Field
              label="Prioritas"
              htmlFor="j-prio"
              error={errors.priority}
              hint="Lebih besar = dijalankan duluan"
            >
              <Input
                id="j-prio"
                inputMode="numeric"
                value={priority}
                onChange={(e) =>
                  setPriority(e.target.value.replace(/[^0-9-]/g, ""))
                }
              />
            </Field>
            {mode === "snapshot" ? (
              <div>
                <Checkbox
                  checked={useCron}
                  onChange={(e) => setUseCron(e.target.checked)}
                  label="Jadwalkan berulang (cron)"
                />
                {useCron && (
                  <div className="mt-2 space-y-2">
                    <Input
                      value={cron}
                      onChange={(e) => setCron(e.target.value)}
                      className="font-mono text-[13px]"
                      aria-label="Ekspresi cron"
                      aria-invalid={Boolean(errors.cron)}
                    />
                    <div className="flex flex-wrap gap-1.5">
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
                    <p className="text-xs text-muted-foreground">
                      Format: menit jam tanggal bulan hari. Zona waktu diatur
                      di Pengaturan → Notifikasi &amp; jadwal.{" "}
                      {errors.cron && (
                        <span className="text-danger">{errors.cron}</span>
                      )}
                    </p>
                    <SchedulePreview cron={cron} />
                  </div>
                )}
              </div>
            ) : (
              <p className="self-end pb-2 text-xs text-muted-foreground">
                Job dengan CDC berjalan terus-menerus, jadi tidak dijadwalkan.
              </p>
            )}
          </div>

          {otherJobs.length > 0 && (
            <div>
              <p className="mb-1 text-sm font-medium">
                Tunggu job lain dulu (opsional)
              </p>
              <p className="mb-2 text-xs text-muted-foreground">
                Job ini baru mulai setelah job yang dipilih selesai (atau
                snapshot-nya selesai untuk job CDC).
              </p>
              <div className="max-h-40 scrollbar-thin space-y-1 overflow-y-auto rounded-2xl border border-border/70 p-2">
                {otherJobs.map((j) => (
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
            </div>
          )}

          <div className="rounded-2xl border border-border/70">
            <button
              type="button"
              onClick={() => setShowAdvanced(!showAdvanced)}
              className="flex w-full items-center justify-between px-4 py-3 text-sm font-semibold"
              aria-expanded={showAdvanced}
            >
              Pengaturan lanjutan
              <ChevronDownIcon
                className={cn(
                  "size-4 transition-transform duration-150",
                  showAdvanced && "rotate-180"
                )}
              />
            </button>
            {showAdvanced && (
              <div className="border-t border-border/70 p-4">
                <SettingsFields
                  form={settings}
                  onChange={setSettings}
                  errors={errors}
                  mode={mode}
                  sourceType={sourceType}
                />
              </div>
            )}
          </div>
        </div>
      </DialogBody>
      <DialogFooter>
        <Checkbox
          checked={start}
          onChange={(e) => setStart(e.target.checked)}
          label={
            useCron && mode === "snapshot"
              ? "Jalankan juga sekarang"
              : "Langsung jalankan"
          }
        />
        <Button variant="ghost" className="ml-auto" onClick={onClose}>
          Batal
        </Button>
        <Button variant="ink" onClick={submit} disabled={busy}>
          {busy && <Spinner />}
          {start ? "Buat & jalankan" : "Buat job"}
        </Button>
      </DialogFooter>
    </>
  )
}
