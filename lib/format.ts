import type { CanonicalType, DbType, JobMode, JobStatus } from "./types"

const nf = new Intl.NumberFormat("id-ID")
const compact = new Intl.NumberFormat("id-ID", {
  notation: "compact",
  maximumFractionDigits: 1,
})

export const formatNumber = (n: number | null | undefined) =>
  n === null || n === undefined ? "–" : nf.format(n)
export const formatCompact = (n: number | null | undefined) =>
  n === null || n === undefined ? "–" : compact.format(n)

export function formatPercent(fraction: number) {
  const p = Math.max(0, Math.min(1, fraction)) * 100
  return `${p >= 10 || p === 0 ? Math.round(p) : p.toFixed(1)}%`
}

export function formatDateTime(iso: string | null | undefined) {
  if (!iso) return "–"
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString("id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })
}

export function formatTime(iso: string | null | undefined) {
  if (!iso) return "–"
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleTimeString("id-ID", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })
}

/** "28 Nov 22.33.49": compact timestamp for log lines */
export function formatLogTime(iso: string | null | undefined) {
  if (!iso) return "–"
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.toLocaleDateString("id-ID", { day: "numeric", month: "short" })} ${d.toLocaleTimeString("id-ID", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })}`
}

const rtf = new Intl.RelativeTimeFormat("id-ID", { numeric: "auto" })

export function formatRelative(
  iso: string | null | undefined,
  now = Date.now()
) {
  if (!iso) return "–"
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return iso
  const diff = Math.round((t - now) / 1000)
  const abs = Math.abs(diff)
  if (abs < 45) return rtf.format(diff, "second")
  if (abs < 2700) return rtf.format(Math.round(diff / 60), "minute")
  if (abs < 64800) return rtf.format(Math.round(diff / 3600), "hour")
  return rtf.format(Math.round(diff / 86400), "day")
}

export function formatDuration(ms: number | null | undefined) {
  if (ms === null || ms === undefined) return "–"
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = ms / 1000
  if (s < 60)
    return `${s.toLocaleString("id-ID", { maximumFractionDigits: s < 10 ? 1 : 0, minimumFractionDigits: s < 10 ? 1 : 0 })} dtk`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} mnt ${Math.round(s % 60)} dtk`
  const h = Math.floor(m / 60)
  return `${h} jam ${m % 60} mnt`
}

export const DB_LABEL: Record<DbType, string> = {
  postgresql: "PostgreSQL",
  mysql: "MySQL",
  mongodb: "MongoDB",
  oracle: "Oracle",
  sqlserver: "SQL Server",
}

export const MODE_LABEL: Record<JobMode, string> = {
  snapshot: "Snapshot sekali",
  snapshot_cdc: "Snapshot + CDC",
  cdc: "CDC saja",
}

export const MODE_HELP: Record<JobMode, string> = {
  snapshot:
    "Salin semua data sekali lalu selesai. Bisa dijadwalkan ulang (cron).",
  snapshot_cdc:
    "Salin data lama, lalu terus ikuti perubahan di sumber sampai Anda menyelesaikannya.",
  cdc: "Hanya ikuti perubahan mulai sekarang (data lama tidak disalin).",
}

export const STATUS_LABEL: Record<JobStatus, string> = {
  draft: "Draft",
  queued: "Antre",
  running: "Berjalan",
  paused: "Dijeda",
  completed: "Selesai",
  failed: "Gagal",
  cancelled: "Dibatalkan",
}

/** QA Q20: status text of a job; a completed job with open error rows is not plainly "Selesai". */
export function jobStatusText(status: JobStatus, openErrors = 0): string {
  if (status === "completed" && openErrors > 0) return `${STATUS_LABEL.completed} dengan ${openErrors.toLocaleString("id-ID")} baris gagal`
  return STATUS_LABEL[status]
}

/** QA Q20: the note under a finished snapshot's progress; error rows are not a statistics estimate. */
export function snapshotDoneNote(openErrors: number): string {
  return openErrors > 0
    ? `Semua tabel sudah dibaca, tetapi ${openErrors.toLocaleString("id-ID")} baris gagal ditulis ke target dan menunggu di tab Baris gagal. Selisih itu bukan karena perkiraan statistik.`
    : "Semua tabel sudah disalin. Angka di sumber adalah perkiraan statistik database, jadi bisa berbeda sedikit dari jumlah yang ditulis."
}

export const PHASE_LABEL: Record<string, string> = {
  starting: "Memulai",
  introspecting: "Membaca skema",
  preparing_target: "Menyiapkan target",
  preparing_cdc: "Menyiapkan CDC",
  snapshot: "Snapshot",
  cdc: "CDC berjalan",
  paused: "Dijeda",
  completed: "Selesai",
  cancelled: "Dibatalkan",
  pending: "Menunggu",
  snapshotting: "Menyalin",
  snapshotted: "Tersalin",
  streaming: "Mengikuti perubahan",
  skipped: "Dilewati",
  failed: "Gagal",
}

export const TYPE_LABEL: Record<CanonicalType, string> = {
  int16: "Bilangan bulat 16-bit",
  int32: "Bilangan bulat 32-bit",
  int64: "Bilangan bulat 64-bit",
  decimal: "Desimal presisi",
  float32: "Float 32-bit",
  float64: "Float 64-bit",
  boolean: "Boolean",
  string: "Teks (berbatas)",
  text: "Teks panjang",
  date: "Tanggal",
  time: "Jam",
  timestamp: "Waktu tanpa zona",
  timestamptz: "Waktu dengan zona",
  binary: "Biner",
  json: "JSON",
  uuid: "UUID",
  objectid: "ObjectId",
  array: "Array",
  document: "Dokumen",
}

export const STRATEGY_LABEL: Record<string, string> = {
  primaryKey: "Primary key",
  uniqueKey: "Unique index",
  customKey: "Kunci kustom",
  rowHash: "Hash baris",
  appendOnly: "Append-only",
  fullRefresh: "Full refresh",
}

export const STRATEGY_HELP: Record<string, string> = {
  primaryKey: "Baris dikenali dari primary key tabel sumber.",
  uniqueKey: "Baris dikenali dari unique index yang semua kolomnya NOT NULL.",
  customKey:
    "Anda memilih kolom yang unik (cek dulu dengan tombol Cek keunikan).",
  rowHash:
    "Untuk tabel tanpa kunci: baris dikenali dari hash semua kolom + nomor kemunculan.",
  appendOnly:
    "Untuk tabel log yang hanya INSERT: baris baru langsung ditambahkan.",
  fullRefresh:
    "Untuk tabel kecil: disalin ulang utuh ke tabel bayangan lalu ditukar. Perubahan CDC diabaikan.",
}

export function greeting(date = new Date()) {
  const h = date.getHours()
  if (h < 11) return "Selamat pagi"
  if (h < 15) return "Selamat siang"
  if (h < 18) return "Selamat sore"
  return "Selamat malam"
}

/** A run time shown in the schedule's own time zone (the zone the server reads cron in), not the browser's. */
export function formatInZone(iso: string, timeZone: string) {
  try {
    return new Date(iso).toLocaleString("id-ID", {
      timeZone,
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    })
  } catch {
    return new Date(iso).toLocaleString("id-ID")
  }
}

const DAY_NAMES = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"]

/**
 * A cron expression in plain words ("Setiap hari 02.00", "Senin–Jumat 06.00"), or null when it is not one of the
 * common shapes; the caller then shows the expression itself.
 */
export function describeCron(expr: string): string | null {
  const f = expr.trim().split(/\s+/)
  if (f.length !== 5) return null
  const [m, h, dom, mon, dow] = f
  const num = (s: string, max: number) => (/^\d+$/.test(s) && Number(s) <= max ? Number(s) : null)
  const step = (s: string) => /^\*\/(\d+)$/.exec(s)?.[1]
  if (mon !== "*") return null
  const minute = num(m, 59)
  const hour = num(h, 23)
  if (dom === "*" && dow === "*") {
    if (m === "*" && h === "*") return "Setiap menit"
    if (step(m) && h === "*") return `Setiap ${Number(step(m))} menit`
    if (minute !== null && h === "*") return minute === 0 ? "Setiap jam" : `Setiap jam, menit ke-${minute}`
    if (minute === 0 && step(h)) return `Setiap ${Number(step(h))} jam`
  }
  if (minute === null || hour === null) return null
  const at = `${String(hour).padStart(2, "0")}.${String(minute).padStart(2, "0")}`
  if (dom === "*" && dow === "*") return `Setiap hari ${at}`
  if (dow === "*") {
    const day = num(dom, 31)
    return day && day >= 1 ? `Setiap tanggal ${day} ${at}` : null
  }
  if (dom !== "*") return null
  // day-of-week: single days, lists and ranges of 0–7 (0 and 7 are both Sunday)
  const days = new Set<number>()
  for (const part of dow.split(",")) {
    const r = /^(\d)(?:-(\d))?$/.exec(part)
    if (!r) return null
    const a = Number(r[1]), b = Number(r[2] ?? r[1])
    if (a > 7 || b > 7 || a > b) return null
    for (let d = a; d <= b; d++) days.add(d % 7)
  }
  const sorted = [...days].sort((x, y) => ((x + 6) % 7) - ((y + 6) % 7)) // Monday first
  const key = sorted.join(",")
  if (key === "1,2,3,4,5,6,0") return `Setiap hari ${at}`
  if (key === "1,2,3,4,5") return `Senin–Jumat ${at}`
  if (key === "6,0") return `Sabtu dan Minggu ${at}`
  const names = sorted.map((d) => DAY_NAMES[d])
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} dan ${names.at(-1)}` : names[0]
  return `Setiap ${list} ${at}`
}

/** A job's schedule for lists and summaries: plain words when possible, then the next run in the schedule's zone. */
export function scheduleText(cron: string, nextRunAt: string | null, timeZone: string | null) {
  const when = describeCron(cron) ?? cron
  if (!nextRunAt) return when
  return `${when} · berikutnya ${timeZone ? formatInZone(nextRunAt, timeZone) : formatDateTime(nextRunAt)}`
}

/**
 * Why a validation of a CDC job may report differences that are not errors: changes captured at the source but not
 * yet written to the target count as differences (QA panduan: a paused job with 25 new orders reported "25 tidak ada
 * di target").
 */
export function cdcNote(cdc: { status: JobStatus; lagMs: number | null } | null): string | null {
  if (!cdc) return null
  if (cdc.status === "paused")
    return "Job dijeda: perubahan di sumber sejak jeda belum diterapkan ke target dan akan terhitung sebagai selisih. Lanjutkan job, tunggu lag 0, lalu jalankan validasi."
  if (cdc.status !== "running") return null
  if (cdc.lagMs !== null && cdc.lagMs > 0)
    return `Lag CDC ${formatDuration(cdc.lagMs)}: perubahan yang belum diterapkan ke target akan terhitung sebagai selisih. Untuk hasil yang pasti, jalankan validasi saat lag 0.`
  return "CDC sedang berjalan: baris yang berubah selama validasi bisa muncul sebagai selisih kecil. Hasil paling pasti saat lag 0 dan sumber sedang sepi."
}
