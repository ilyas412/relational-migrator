"use client"

import * as React from "react"
import Link from "next/link"
import useSWR from "swr"
import {
  BellRingIcon,
  HistoryIcon,
  MailIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SendIcon,
  Trash2Icon,
  WebhookIcon,
} from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import type {
  AppSettingsView,
  ChannelType,
  JobSummary,
  NotificationChannel,
  NotificationEventItem,
  NotificationSubscription,
} from "@/lib/types"
import { formatDateTime, formatRelative } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge, StatusDot } from "@/components/ui/badge"
import { ConfirmDialog, Dialog, DialogBody, DialogFooter } from "@/components/ui/dialog"
import { Checkbox, Field, Input, Select, Switch } from "@/components/ui/form"
import { Alert, EmptyState, Skeleton, Spinner } from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"

// ---------------------------------------------------------------------------------------------------------------
// Labels

export const EVENT_META: Record<NotificationSubscription, { label: string; help: string }> = {
  "job.failed": { label: "Job gagal", help: "Job berhenti dan butuh tindakan, setelah percobaan ulang otomatis habis." },
  "job.retrying": { label: "Koneksi terputus", help: "Job mencoba ulang otomatis. Dikirim sekali per rangkaian gangguan." },
  "cdc.lag": { label: "Lag CDC tinggi", help: "Lag melewati batas di bawah; satu pesan lagi saat pulih." },
  "validation.failed": { label: "Validasi gagal", help: "Isi sumber dan target berbeda, atau validasi tidak bisa selesai." },
  "job.completed": { label: "Job selesai", help: "Snapshot selesai, atau CDC dihentikan dengan \"Selesaikan\"." },
  "schedule.skipped": { label: "Jadwal dilewati", help: "Waktu jadwal tiba saat job masih berjalan." },
  "table.new": { label: "Tabel baru di sumber", help: "Job yang memilih \"beri tahu\" atau \"tambahkan otomatis\" menemukan tabel baru, termasuk perintah yang perlu dijalankan DBA." },
  "quality.violated": { label: "Aturan kualitas dilanggar", help: "Ambang aturan kualitas data tercapai (sekali per aturan per run, paling sering sekali per jam), termasuk job yang dijeda oleh aturan." },
}
const EVENT_ORDER = Object.keys(EVENT_META) as NotificationSubscription[]
const DEFAULT_EVENTS: NotificationSubscription[] = ["job.failed", "job.retrying", "cdc.lag", "validation.failed", "table.new", "quality.violated"]

const TYPE_META: Record<ChannelType, { label: string; icon: React.ReactNode; help: string }> = {
  telegram: { label: "Telegram", icon: <SendIcon />, help: "Pesan ke grup, kanal, atau chat pribadi lewat bot." },
  email: { label: "Email", icon: <MailIcon />, help: "Lewat server SMTP kantor (atau Gmail, Office 365…)." },
  webhook: { label: "Webhook", icon: <WebhookIcon />, help: "POST JSON ke Slack, Teams, Discord, atau sistem lain." },
}

const KIND_LABEL: Record<NotificationEventItem["kind"], string> = {
  ...Object.fromEntries(EVENT_ORDER.map((k) => [k, EVENT_META[k].label])),
  "cdc.lag_recovered": "Lag CDC pulih",
} as Record<NotificationEventItem["kind"], string>

const SEVERITY_TONE = { critical: "danger", warning: "warning", success: "success", info: "info" } as const

const TIMEZONES = [
  { value: "Asia/Jakarta", label: "WIB · Asia/Jakarta" },
  { value: "Asia/Makassar", label: "WITA · Asia/Makassar" },
  { value: "Asia/Jayapura", label: "WIT · Asia/Jayapura" },
  { value: "UTC", label: "UTC" },
]

function humanSeconds(s: number) {
  if (!Number.isFinite(s) || s <= 0) return ""
  if (s < 60) return `${s} detik`
  const m = Math.floor(s / 60)
  const r = s % 60
  if (m < 60) return r ? `${m} menit ${r} detik` : `${m} menit`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h} jam ${m % 60} menit` : `${h} jam`
}

function channelTarget(c: Pick<NotificationChannel, "type" | "config">) {
  const cfg = c.config as Record<string, unknown>
  if (c.type === "telegram") return `chat ${String(cfg.chatId ?? "")}`
  if (c.type === "email") {
    const to = (cfg.to as string[] | undefined) ?? []
    return to.length > 2 ? `${to.slice(0, 2).join(", ")} +${to.length - 2}` : to.join(", ")
  }
  try {
    return new URL(String(cfg.url)).host
  } catch {
    return String(cfg.url ?? "")
  }
}

// ---------------------------------------------------------------------------------------------------------------

export function NotificationsTab() {
  return (
    <div className="space-y-5">
      <GeneralSettingsCard />
      <ChannelsCard />
      <HistoryCard />
    </div>
  )
}

function GeneralSettingsCard() {
  const { data, error, mutate } = useSWR<AppSettingsView>("/api/settings/app")
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>Pengaturan umum</CardTitle>
          <CardDescription>Berlaku untuk semua kanal notifikasi dan semua jadwal job.</CardDescription>
        </div>
      </CardHeader>
      {error && <Alert tone="danger">{error.message}</Alert>}
      {!data && !error && <Skeleton className="h-40" />}
      {data && <GeneralSettingsForm key={data.settings.scheduleTimezone ?? ""} view={data} onSaved={(v) => void mutate(v, { revalidate: false })} />}
    </Card>
  )
}

function GeneralSettingsForm({ view, onSaved }: { view: AppSettingsView; onSaved: (v: AppSettingsView) => void }) {
  const toast = useToast()
  const [form, setForm] = React.useState(() => ({
    publicUrl: view.settings.publicUrl ?? "",
    lag: String(view.settings.lagThresholdSeconds),
    sustain: String(view.settings.lagSustainMinutes),
    tz: view.settings.scheduleTimezone ?? "",
  }))
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState<string | null>(null)

  const save = async () => {
    setSaveError(null)
    const lag = Number(form.lag)
    const sustain = Number(form.sustain)
    if (!Number.isInteger(lag) || lag < 10) return setSaveError("Batas lag minimal 10 detik")
    if (!Number.isInteger(sustain) || sustain < 0) return setSaveError("Lama bertahan berupa angka menit (0 atau lebih)")
    setBusy(true)
    try {
      const next = await api<AppSettingsView>("/api/settings/app", {
        method: "PUT",
        body: {
          publicUrl: form.publicUrl.trim() || null,
          lagThresholdSeconds: lag,
          lagSustainMinutes: sustain,
          scheduleTimezone: form.tz || null,
        },
      })
      setForm({
        publicUrl: next.settings.publicUrl ?? "",
        lag: String(next.settings.lagThresholdSeconds),
        sustain: String(next.settings.lagSustainMinutes),
        tz: next.settings.scheduleTimezone ?? "",
      })
      onSaved(next)
      toast({ tone: "success", title: "Pengaturan disimpan" })
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const tzOptions =
    form.tz && !TIMEZONES.some((t) => t.value === form.tz) ? [...TIMEZONES, { value: form.tz, label: form.tz }] : TIMEZONES
  const serverTz = view.effective.envTimezone ?? view.effective.systemTimezone

  return (
    <div className="space-y-4">
      {saveError && <Alert tone="danger">{saveError}</Alert>}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Field
          label="Alamat aplikasi"
          htmlFor="ns-url"
          hint="Dipakai untuk tautan “buka job” di setiap notifikasi. Kosong = tanpa tautan."
        >
          <Input
            id="ns-url"
            inputMode="url"
            placeholder="http://192.168.0.62:3000"
            value={form.publicUrl}
            onChange={(e) => setForm({ ...form, publicUrl: e.target.value })}
          />
        </Field>
        <Field
          label="Zona waktu jadwal"
          htmlFor="ns-tz"
          hint="Jam di ekspresi cron dibaca dalam zona ini. Jadwal yang sudah ada dihitung ulang saat diganti."
        >
          <Select id="ns-tz" value={form.tz} onChange={(e) => setForm({ ...form, tz: e.target.value })}>
            <option value="">Bawaan server ({serverTz})</option>
            {tzOptions.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Batas lag CDC (detik)"
          htmlFor="ns-lag"
          hint={humanSeconds(Number(form.lag)) ? `= ${humanSeconds(Number(form.lag))}. Lag di atas ini dikabarkan.` : "Minimal 10 detik."}
        >
          <Input
            id="ns-lag"
            inputMode="numeric"
            value={form.lag}
            onChange={(e) => setForm({ ...form, lag: e.target.value.replace(/\D/g, "") })}
          />
        </Field>
        <Field
          label="Harus bertahan (menit)"
          htmlFor="ns-sustain"
          hint="Lag harus di atas batas selama ini sebelum dikabarkan, supaya lonjakan sesaat tidak mengirim pesan. 0 = langsung."
        >
          <Input
            id="ns-sustain"
            inputMode="numeric"
            value={form.sustain}
            onChange={(e) => setForm({ ...form, sustain: e.target.value.replace(/\D/g, "") })}
          />
        </Field>
      </div>
      <div className="flex justify-end">
        <Button variant="ink" onClick={save} disabled={busy}>
          {busy && <Spinner />}
          Simpan pengaturan
        </Button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------------------------------------------

function ChannelsCard() {
  const toast = useToast()
  const { data, error, mutate } = useSWR<{ channels: NotificationChannel[] }>("/api/notifications/channels", {
    refreshInterval: 15_000,
  })
  const [editing, setEditing] = React.useState<NotificationChannel | null>(null)
  const [open, setOpen] = React.useState(false)
  const [removing, setRemoving] = React.useState<NotificationChannel | null>(null)
  const [busy, setBusy] = React.useState(false)

  const toggle = async (c: NotificationChannel, enabled: boolean) => {
    try {
      await api(`/api/notifications/channels/${c.id}`, {
        method: "PATCH",
        body: { name: c.name, config: c.config, events: c.events, jobIds: c.jobIds, enabled },
      })
      await mutate()
    } catch (err) {
      toast({ tone: "error", title: "Gagal mengubah kanal", description: errorMessage(err) })
    }
  }

  const remove = async () => {
    if (!removing) return
    setBusy(true)
    try {
      await api(`/api/notifications/channels/${removing.id}`, { method: "DELETE" })
      toast({ tone: "success", title: `Kanal "${removing.name}" dihapus` })
      setRemoving(null)
      await mutate()
    } catch (err) {
      toast({ tone: "error", title: "Gagal menghapus kanal", description: errorMessage(err) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>Kanal notifikasi</CardTitle>
          <CardDescription>Ke mana kabar dikirim, dan kejadian apa saja.</CardDescription>
        </div>
        <Button
          variant="ink"
          onClick={() => {
            setEditing(null)
            setOpen(true)
          }}
        >
          <PlusIcon /> Kanal baru
        </Button>
      </CardHeader>
      {error && <Alert tone="danger">{error.message}</Alert>}
      {!data && !error && <Skeleton className="h-32" />}
      {data && data.channels.length === 0 && (
        <EmptyState
          icon={<BellRingIcon />}
          title="Belum ada kanal"
          description="Tambahkan Telegram, email, atau webhook supaya tahu saat job gagal atau lag CDC tinggi, tanpa harus membuka aplikasi."
        />
      )}
      {data && data.channels.length > 0 && (
        <ul className="divide-y divide-border/70">
          {data.channels.map((c) => (
            <li key={c.id} className="flex flex-wrap items-start gap-3 py-3.5 first:pt-0 last:pb-0">
              <span
                aria-hidden
                className={cn(
                  "mt-0.5 grid size-9 shrink-0 place-items-center rounded-xl [&_svg]:size-4.5",
                  c.enabled ? "bg-soft text-soft-foreground" : "bg-muted text-muted-foreground"
                )}
              >
                {TYPE_META[c.type].icon}
              </span>
              <div className="w-[calc(100%-3rem)] min-w-0 sm:w-auto sm:flex-1">
                <p className="flex flex-wrap items-center gap-2 font-medium">
                  {c.name}
                  <Badge variant="outline">{TYPE_META[c.type].label}</Badge>
                  {!c.enabled && <Badge variant="neutral">nonaktif</Badge>}
                </p>
                <p className="truncate text-sm text-muted-foreground">
                  {channelTarget(c)} · {c.jobIds.length ? `${c.jobIds.length} job tertentu` : "semua job"}
                </p>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {EVENT_ORDER.filter((e) => c.events.includes(e)).map((e) => (
                    <Badge key={e} variant="sage">
                      {EVENT_META[e].label}
                    </Badge>
                  ))}
                </div>
                {c.secretError && (
                  <p className="mt-1.5 text-xs text-danger">
                    Rahasia kanal tidak bisa dibuka ({c.secretError}). Buka “Ubah” dan isi ulang token/password.
                  </p>
                )}
                {c.lastDelivery && (
                  <p className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                    <StatusDot
                      tone={c.lastDelivery.status === "sent" ? "success" : c.lastDelivery.status === "failed" ? "danger" : "warning"}
                    />
                    {c.lastDelivery.status === "sent"
                      ? `Terakhir terkirim ${formatRelative(c.lastDelivery.at)}`
                      : c.lastDelivery.status === "failed"
                        ? `Pengiriman terakhir gagal: ${c.lastDelivery.error ?? "–"}`
                        : `Menunggu dikirim ulang: ${c.lastDelivery.error ?? "–"}`}
                  </p>
                )}
              </div>
              <div className="ml-12 flex items-center gap-1 sm:ml-0">
                <Switch
                  checked={c.enabled}
                  onCheckedChange={(v) => void toggle(c, v)}
                  label={<span className="sr-only">Aktifkan {c.name}</span>}
                />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Ubah ${c.name}`}
                  onClick={() => {
                    setEditing(c)
                    setOpen(true)
                  }}
                >
                  <PencilIcon />
                </Button>
                <Button variant="ghost" size="icon-sm" aria-label={`Hapus ${c.name}`} onClick={() => setRemoving(c)}>
                  <Trash2Icon />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <Dialog open={open} onOpenChange={setOpen} title={editing ? `Ubah ${editing.name}` : "Kanal baru"} size="lg" bare>
        <ChannelForm key={editing?.id ?? "new"} channel={editing} onSaved={() => mutate()} onClose={() => setOpen(false)} />
      </Dialog>
      <ConfirmDialog
        open={Boolean(removing)}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Hapus kanal "${removing?.name ?? ""}"?`}
        description="Kabar tidak lagi dikirim ke kanal ini. Riwayat pengirimannya ikut terhapus."
        confirmLabel="Hapus"
        destructive
        busy={busy}
        onConfirm={() => void remove()}
      />
    </Card>
  )
}

// ---------------------------------------------------------------------------------------------------------------

interface FormState {
  name: string
  type: ChannelType
  enabled: boolean
  events: NotificationSubscription[]
  allJobs: boolean
  jobIds: string[]
  chatId: string
  botToken: string
  host: string
  port: string
  security: "tls" | "starttls" | "none"
  username: string
  password: string
  from: string
  to: string
  url: string
  format: "json" | "slack" | "teams" | "discord"
  signingKey: string
}

function initialForm(c: NotificationChannel | null): FormState {
  const cfg = (c?.config ?? {}) as Record<string, unknown>
  return {
    name: c?.name ?? "",
    type: c?.type ?? "telegram",
    enabled: c?.enabled ?? true,
    events: c?.events ?? DEFAULT_EVENTS,
    allJobs: !c || c.jobIds.length === 0,
    jobIds: c?.jobIds ?? [],
    chatId: String(cfg.chatId ?? ""),
    botToken: "",
    host: String(cfg.host ?? ""),
    port: cfg.port ? String(cfg.port) : "587",
    security: (cfg.security as FormState["security"]) ?? "starttls",
    username: String(cfg.username ?? ""),
    password: "",
    from: String(cfg.from ?? ""),
    to: ((cfg.to as string[] | undefined) ?? []).join(", "),
    url: String(cfg.url ?? ""),
    format: (cfg.format as FormState["format"]) ?? "json",
    signingKey: "",
  }
}

function buildSpec(f: FormState) {
  if (f.type === "telegram") return { config: { chatId: f.chatId.trim() }, secret: { botToken: f.botToken.trim() } }
  if (f.type === "email")
    return {
      config: {
        host: f.host.trim(),
        port: Number(f.port),
        security: f.security,
        username: f.username.trim(),
        from: f.from.trim(),
        to: f.to
          .split(/[,;\s]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      },
      secret: { password: f.password },
    }
  return { config: { url: f.url.trim(), format: f.format }, secret: { signingKey: f.signingKey } }
}

function ChannelForm({
  channel,
  onSaved,
  onClose,
}: {
  channel: NotificationChannel | null
  onSaved: () => void
  onClose: () => void
}) {
  const toast = useToast()
  const [f, setF] = React.useState<FormState>(() => initialForm(channel))
  const [error, setError] = React.useState<string | null>(null)
  const [testResult, setTestResult] = React.useState<{ ok: boolean; message: string } | null>(null)
  const [busy, setBusy] = React.useState<"save" | "test" | null>(null)
  const { data: jobs } = useSWR<{ jobs: JobSummary[] }>(f.allJobs ? null : "/api/jobs")
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((prev) => ({ ...prev, [k]: v }))
  const stored = channel?.secretSet ?? {}
  const keepHint = (field: string) => (stored[field] ? "Tersimpan. Kosongkan untuk tetap memakai yang lama." : undefined)

  const test = async () => {
    setTestResult(null)
    setBusy("test")
    try {
      const spec = buildSpec(f)
      await api("/api/notifications/test", {
        body: { channelId: channel?.id, name: f.name.trim() || "Uji", type: f.type, ...spec },
      })
      setTestResult({ ok: true, message: "Pesan uji terkirim. Periksa tujuannya." })
    } catch (err) {
      setTestResult({ ok: false, message: errorMessage(err) })
    } finally {
      setBusy(null)
    }
  }

  const save = async () => {
    setError(null)
    if (!f.name.trim()) return setError("Nama kanal wajib diisi")
    if (!f.events.length) return setError("Pilih minimal satu kejadian")
    if (!f.allJobs && !f.jobIds.length) return setError("Pilih job, atau pilih “Semua job”")
    setBusy("save")
    try {
      const spec = buildSpec(f)
      const body = {
        name: f.name.trim(),
        ...spec,
        events: f.events,
        jobIds: f.allJobs ? [] : f.jobIds,
        enabled: f.enabled,
      }
      if (channel) await api(`/api/notifications/channels/${channel.id}`, { method: "PATCH", body })
      else await api("/api/notifications/channels", { body: { ...body, type: f.type } })
      toast({ tone: "success", title: channel ? "Kanal disimpan" : "Kanal dibuat" })
      onSaved()
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <DialogBody>
        <div className="space-y-5">
          {error && <Alert tone="danger">{error}</Alert>}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_auto] sm:items-end">
            <Field label="Nama kanal" htmlFor="ch-name">
              <Input
                id="ch-name"
                value={f.name}
                maxLength={100}
                placeholder="mis. Grup DBA, Email tim migrasi"
                onChange={(e) => set("name", e.target.value)}
              />
            </Field>
            <div className="pb-2">
              <Switch checked={f.enabled} onCheckedChange={(v) => set("enabled", v)} label="Aktif" />
            </div>
          </div>

          <fieldset>
            <legend className="mb-2 text-sm font-medium">Jenis</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {(Object.keys(TYPE_META) as ChannelType[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  disabled={Boolean(channel) && channel?.type !== t}
                  aria-pressed={f.type === t}
                  onClick={() => {
                    set("type", t)
                    setTestResult(null)
                  }}
                  className={cn(
                    "rounded-2xl border p-3 text-left transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-40",
                    f.type === t ? "border-primary bg-peach/60" : "border-border hover:bg-accent"
                  )}
                >
                  <span className="flex items-center gap-2 text-sm font-semibold [&_svg]:size-4">
                    {TYPE_META[t].icon}
                    {TYPE_META[t].label}
                  </span>
                  <span className="mt-1 block text-xs text-muted-foreground">{TYPE_META[t].help}</span>
                </button>
              ))}
            </div>
            {channel && <p className="mt-1.5 text-xs text-muted-foreground">Jenis kanal tidak bisa diubah; buat kanal baru bila perlu.</p>}
          </fieldset>

          {f.type === "telegram" && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field
                label="Token bot"
                htmlFor="ch-token"
                hint={keepHint("botToken") ?? "Dari @BotFather, bentuknya 123456789:AA…"}
              >
                <Input
                  id="ch-token"
                  type="password"
                  autoComplete="off"
                  value={f.botToken}
                  onChange={(e) => set("botToken", e.target.value)}
                />
              </Field>
              <Field
                label="Chat ID"
                htmlFor="ch-chat"
                hint="Grup: angka diawali -100…; kanal publik: @nama. Tambahkan bot ke grup dulu."
              >
                <Input id="ch-chat" value={f.chatId} onChange={(e) => set("chatId", e.target.value)} placeholder="-1001234567890" />
              </Field>
            </div>
          )}

          {f.type === "email" && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-6">
              <Field label="Server SMTP" htmlFor="ch-host" className="sm:col-span-3">
                <Input id="ch-host" value={f.host} onChange={(e) => set("host", e.target.value)} placeholder="smtp.kantor.co.id" />
              </Field>
              <Field label="Port" htmlFor="ch-port" className="sm:col-span-1">
                <Input id="ch-port" inputMode="numeric" value={f.port} onChange={(e) => set("port", e.target.value.replace(/\D/g, ""))} />
              </Field>
              <Field label="Keamanan" htmlFor="ch-sec" className="sm:col-span-2">
                <Select
                  id="ch-sec"
                  value={f.security}
                  onChange={(e) => {
                    const v = e.target.value as FormState["security"]
                    setF((p) => ({ ...p, security: v, port: p.port === "587" || p.port === "465" || p.port === "25" ? (v === "tls" ? "465" : v === "starttls" ? "587" : "25") : p.port }))
                  }}
                >
                  <option value="starttls">STARTTLS (587)</option>
                  <option value="tls">TLS (465)</option>
                  <option value="none">Tanpa enkripsi (25)</option>
                </Select>
              </Field>
              <Field label="Username" htmlFor="ch-user" className="sm:col-span-3" hint="Kosong bila server tidak minta login.">
                <Input id="ch-user" autoComplete="off" value={f.username} onChange={(e) => set("username", e.target.value)} />
              </Field>
              <Field label="Password" htmlFor="ch-pass" className="sm:col-span-3" hint={keepHint("password")}>
                <Input
                  id="ch-pass"
                  type="password"
                  autoComplete="new-password"
                  value={f.password}
                  onChange={(e) => set("password", e.target.value)}
                />
              </Field>
              <Field label="Pengirim" htmlFor="ch-from" className="sm:col-span-3">
                <Input id="ch-from" type="email" value={f.from} onChange={(e) => set("from", e.target.value)} placeholder="migrator@kantor.co.id" />
              </Field>
              <Field label="Penerima" htmlFor="ch-to" className="sm:col-span-3" hint="Pisahkan dengan koma. Maksimal 20.">
                <Input id="ch-to" value={f.to} onChange={(e) => set("to", e.target.value)} placeholder="dba@kantor.co.id, ops@kantor.co.id" />
              </Field>
            </div>
          )}

          {f.type === "webhook" && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Field label="URL" htmlFor="ch-url" className="sm:col-span-2">
                <Input id="ch-url" inputMode="url" value={f.url} onChange={(e) => set("url", e.target.value)} placeholder="https://hooks.slack.com/services/…" />
              </Field>
              <Field label="Format" htmlFor="ch-format">
                <Select id="ch-format" value={f.format} onChange={(e) => set("format", e.target.value as FormState["format"])}>
                  <option value="json">JSON lengkap</option>
                  <option value="slack">Slack / Mattermost</option>
                  <option value="teams">Microsoft Teams (Workflows)</option>
                  <option value="discord">Discord</option>
                </Select>
              </Field>
              <Field
                label="Kunci tanda tangan (opsional)"
                htmlFor="ch-key"
                className="sm:col-span-3"
                hint={
                  keepHint("signingKey") ??
                  "Bila diisi, setiap request membawa header X-RM-Signature (HMAC-SHA256 atas “timestamp.body”) dan X-RM-Timestamp."
                }
              >
                <Input
                  id="ch-key"
                  type="password"
                  autoComplete="off"
                  value={f.signingKey}
                  onChange={(e) => set("signingKey", e.target.value)}
                />
              </Field>
            </div>
          )}

          <fieldset>
            <legend className="mb-2 text-sm font-medium">Kabari saat</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {EVENT_ORDER.map((e) => {
                const checked = f.events.includes(e)
                return (
                  <label
                    key={e}
                    className={cn(
                      "flex cursor-pointer gap-2.5 rounded-xl border p-2.5 transition-colors duration-150",
                      checked ? "border-primary/60 bg-peach/40" : "border-border hover:bg-accent"
                    )}
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 accent-[var(--primary)]"
                      checked={checked}
                      onChange={(ev) =>
                        set("events", ev.target.checked ? [...f.events, e] : f.events.filter((x) => x !== e))
                      }
                    />
                    <span>
                      <span className="block text-sm font-medium">{EVENT_META[e].label}</span>
                      <span className="block text-xs text-muted-foreground">{EVENT_META[e].help}</span>
                    </span>
                  </label>
                )
              })}
            </div>
          </fieldset>

          <fieldset>
            <legend className="mb-2 text-sm font-medium">Untuk job</legend>
            <div className="flex flex-wrap gap-4">
              <label className="inline-flex items-center gap-2 text-sm">
                <input type="radio" className="accent-[var(--primary)]" checked={f.allJobs} onChange={() => set("allJobs", true)} />
                Semua job, termasuk yang dibuat nanti
              </label>
              <label className="inline-flex items-center gap-2 text-sm">
                <input type="radio" className="accent-[var(--primary)]" checked={!f.allJobs} onChange={() => set("allJobs", false)} />
                Job tertentu
              </label>
            </div>
            {!f.allJobs && (
              <div className="mt-2 max-h-48 overflow-y-auto rounded-xl border border-border p-2">
                {!jobs && <Skeleton className="h-16" />}
                {jobs && jobs.jobs.length === 0 && <p className="p-2 text-sm text-muted-foreground">Belum ada job.</p>}
                {jobs?.jobs.map((j) => (
                  <div key={j.id} className="px-1 py-1">
                    <Checkbox
                      checked={f.jobIds.includes(j.id)}
                      onChange={(ev) =>
                        set("jobIds", ev.target.checked ? [...f.jobIds, j.id] : f.jobIds.filter((x) => x !== j.id))
                      }
                      label={
                        <>
                          {j.name} <span className="text-xs text-muted-foreground">· {j.statusLabel}</span>
                        </>
                      }
                    />
                  </div>
                ))}
              </div>
            )}
          </fieldset>

          {testResult && <Alert tone={testResult.ok ? "success" : "danger"}>{testResult.message}</Alert>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={() => void test()} disabled={busy !== null} className="mr-auto">
          {busy === "test" ? <Spinner /> : <SendIcon />}
          Kirim uji
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Batal
        </Button>
        <Button variant="ink" onClick={() => void save()} disabled={busy !== null}>
          {busy === "save" && <Spinner />}
          {channel ? "Simpan" : "Buat kanal"}
        </Button>
      </DialogFooter>
    </>
  )
}

// ---------------------------------------------------------------------------------------------------------------

function HistoryCard() {
  const toast = useToast()
  const { data, error, mutate, isValidating } = useSWR<{ events: NotificationEventItem[] }>(
    "/api/notifications/history?limit=100",
    { refreshInterval: 10_000 }
  )
  const [retrying, setRetrying] = React.useState<number | null>(null)

  const retry = async (id: number) => {
    setRetrying(id)
    try {
      await api(`/api/notifications/deliveries/${id}/retry`, { body: {} })
      toast({ tone: "success", title: "Dikirim ulang" })
      await mutate()
    } catch (err) {
      toast({ tone: "error", title: "Gagal mengirim ulang", description: errorMessage(err) })
    } finally {
      setRetrying(null)
    }
  }

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>Riwayat notifikasi</CardTitle>
          <CardDescription>100 kejadian terakhir dan status pengirimannya ke tiap kanal.</CardDescription>
        </div>
        <Button variant="ghost" size="sm" onClick={() => void mutate()} disabled={isValidating}>
          <RefreshCwIcon className={cn(isValidating && "animate-spin")} /> Muat ulang
        </Button>
      </CardHeader>
      {error && <Alert tone="danger">{error.message}</Alert>}
      {!data && !error && <Skeleton className="h-32" />}
      {data && data.events.length === 0 && (
        <EmptyState icon={<HistoryIcon />} title="Belum ada kejadian" description="Kejadian muncul di sini begitu ada job yang gagal, selesai, atau lag-nya tinggi." />
      )}
      {data && data.events.length > 0 && (
        <ul className="divide-y divide-border/70">
          {data.events.map((e) => (
            <li key={e.id} className="py-3 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                <p className="flex min-w-0 items-center gap-2 font-medium">
                  <StatusDot tone={SEVERITY_TONE[e.severity]} />
                  <span className="min-w-0 break-words">{e.title}</span>
                </p>
                <span className="text-xs text-muted-foreground" title={formatDateTime(e.createdAt)}>
                  {formatRelative(e.createdAt)}
                </span>
              </div>
              <p className="mt-0.5 pl-4 text-xs text-muted-foreground">
                {KIND_LABEL[e.kind] ?? e.kind}
                {e.jobId && e.jobName && (
                  <>
                    {" · "}
                    <Link href={`/jobs/${e.jobId}`} className="underline-offset-2 hover:underline">
                      {e.jobName}
                    </Link>
                  </>
                )}
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1.5 pl-4">
                {e.deliveries.length === 0 && <span className="text-xs text-muted-foreground">Tidak ada kanal yang berlangganan.</span>}
                {e.deliveries.map((d) => (
                  <span key={d.id} className="inline-flex max-w-full flex-wrap items-center gap-1.5">
                    <Badge
                      className="max-w-full whitespace-normal"
                      variant={d.status === "sent" ? "success" : d.status === "failed" ? "danger" : "warning"}
                      title={d.lastError ?? undefined}
                    >
                      {d.channelName} ·{" "}
                      {d.status === "sent"
                        ? "terkirim"
                        : d.status === "failed"
                          ? "gagal"
                          : d.status === "sending"
                            ? "mengirim"
                            : d.attempts
                              ? `coba lagi ${formatRelative(d.nextAttemptAt)}`
                              : "antre"}
                    </Badge>
                    {(d.status === "failed" || (d.status === "pending" && d.attempts > 0)) && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-xs"
                        disabled={retrying === d.id}
                        onClick={() => void retry(d.id)}
                      >
                        {retrying === d.id ? <Spinner /> : <RefreshCwIcon />}
                        Kirim ulang
                      </Button>
                    )}
                  </span>
                ))}
              </div>
              {e.deliveries
                .filter((d) => d.lastError && d.status !== "sent")
                .map((d) => (
                  <p key={d.id} className="mt-1 pl-4 text-xs break-words text-danger">
                    {d.channelName}: {d.lastError}
                  </p>
                ))}
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}
