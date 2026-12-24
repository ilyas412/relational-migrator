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
