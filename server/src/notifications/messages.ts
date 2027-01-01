/** What can be subscribed to, and how each event reads. Pure: no database, no network. */

export const SUBSCRIPTIONS = ["job.failed", "job.retrying", "job.completed", "cdc.lag", "validation.failed", "schedule.skipped", "table.new", "quality.violated"] as const
export type Subscription = (typeof SUBSCRIPTIONS)[number]

/** Event kinds; a recovery is sent to whoever subscribed to the problem it ends. */
export type EventKind = Subscription | "cdc.lag_recovered" | "test"
export type Severity = "info" | "success" | "warning" | "critical"

export const DEFAULT_SUBSCRIPTIONS: Subscription[] = ["job.failed", "job.retrying", "cdc.lag", "validation.failed", "table.new", "quality.violated"]

export function subscriptionOf(kind: EventKind): Subscription | null {
  if (kind === "cdc.lag_recovered") return "cdc.lag"
  if (kind === "test") return null
  return kind
}

export interface NotificationEvent {
  kind: EventKind
  severity: Severity
  jobId: string | null
  title: string
  body: string
  data?: Record<string, unknown>
}

/** A message as it goes out, with the link resolved. */
export interface OutgoingMessage {
  eventId: number | null
  kind: EventKind
  severity: Severity
  title: string
  body: string
  link: string | null
  jobId: string | null
  createdAt: string
  data: Record<string, unknown>
}

const ICON: Record<Severity, string> = { critical: "🔴", warning: "🟠", success: "🟢", info: "🔵" }
export const severityIcon = (s: Severity) => ICON[s]

/** Plain-text rendering used by Telegram, chat webhooks and the email's text part. */
export function renderText(m: OutgoingMessage): string {
  return [`${ICON[m.severity]} ${m.title}`, "", m.body, ...(m.link ? ["", m.link] : [])].join("\n")
}

export function jobLink(publicUrl: string | null, jobId: string | null): string | null {
  return publicUrl && jobId ? `${publicUrl}/jobs/${jobId}` : null
}

export function formatDurationId(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} detik`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m} menit ${s % 60} detik` : `${m} menit`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h} jam ${m % 60} menit` : `${h} jam`
}

const num = (n: number) => new Intl.NumberFormat("id-ID").format(n)
/** Error texts can be long (stack-like driver messages); messages stay readable. */
const clip = (s: string, max = 600) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

const MODE_LABEL: Record<string, string> = { snapshot: "Snapshot", snapshot_cdc: "Snapshot + CDC", cdc: "CDC" }

export interface JobRef {
  id: string
  name: string
  mode: string
}

const jobLine = (job: JobRef) => `Job: ${job.name} (${MODE_LABEL[job.mode] ?? job.mode})`

export const messages = {
  /** Tabel baru saat CDC: found, added automatically, waiting for a DBA, or not addable. */
  tableNew(job: JobRef, severity: Severity, title: string, lines: string[], data: Record<string, unknown>): NotificationEvent {
    return { kind: "table.new", severity, jobId: job.id, title: `Job "${job.name}": ${title}`, body: [jobLine(job), ...lines].join("\n"), data }
  },
  /** Aturan kualitas: ambang tercapai (sekali per aturan per run, maks sekali per jam). Tanpa nilai baris. */
  qualityViolated(job: JobRef, table: string, rule: { id: string; name: string; action: string }, evaluated: number, violated: number, paused: boolean): NotificationEvent {
    const pct = evaluated ? ((violated / evaluated) * 100).toFixed(violated / evaluated >= 0.1 ? 0 : 1) : "0"
    const what = rule.action === "log" ? "Baris tetap ditulis ke target." : "Baris yang melanggar masuk daftar Baris gagal."
    return {
      kind: "quality.violated",
      severity: paused ? "critical" : "warning",
      jobId: job.id,
      title: `Job "${job.name}": aturan kualitas "${rule.name}" dilanggar${paused ? ", job dijeda" : ""}`,
      body: [
        jobLine(job),
        `Tabel: ${table}`,
        `${num(violated)} dari ${num(evaluated)} baris (${pct}%) melanggar sejak job berjalan.`,
        what,
        paused ? 'Job dijeda. Perbaiki data atau aturannya, lalu klik "Lanjutkan".' : "",
      ]
        .filter(Boolean)
        .join("\n"),
      data: { table, rule: rule.id, ruleName: rule.name, action: rule.action, evaluated, violated },
    }
  },
  jobFailed(job: JobRef, error: string, retriesUsed: number): NotificationEvent {
    return {
      kind: "job.failed",
      severity: "critical",
      jobId: job.id,
      title: `Job "${job.name}" gagal`,
      body: [
        jobLine(job),
        `Error: ${clip(error)}`,
        retriesUsed > 0 ? `Sudah dicoba ulang otomatis ${retriesUsed}x.` : "",
        /Ulangi snapshot/.test(error)
          ? `Melanjutkan dari checkpoint tidak memulihkan keadaan ini; buka job lalu klik "Ulangi snapshot".`
          : `Perbaiki penyebabnya lalu klik "Lanjutkan"; job melanjutkan dari checkpoint terakhir.`,
      ]
        .filter(Boolean)
        .join("\n"),
      data: { error, retriesUsed },
    }
  },

  jobRetrying(job: JobRef, error: string, attempt: number, maxRetries: number, waitSeconds: number): NotificationEvent {
    return {
      kind: "job.retrying",
      severity: "warning",
      jobId: job.id,
      title: `Job "${job.name}" terputus, dicoba lagi otomatis`,
      body: [
        jobLine(job),
        `Gangguan: ${clip(error)}`,
        `Dicoba lagi dalam ${formatDurationId(waitSeconds * 1000)} (percobaan ${attempt}/${maxRetries}), lanjut dari checkpoint terakhir.`,
        `Pesan ini hanya dikirim sekali per rangkaian gangguan; kalau semua percobaan gagal, menyusul pesan "gagal".`,
      ].join("\n"),
      data: { error, attempt, maxRetries, waitSeconds },
    }
  },

  jobCompleted(job: JobRef, stats: { rowsWritten: number; rowsError: number; tables: number; durationMs: number | null }): NotificationEvent {
    return {
      kind: "job.completed",
      severity: stats.rowsError > 0 ? "warning" : "success",
      jobId: job.id,
      title: `Job "${job.name}" selesai`,
      body: [
        jobLine(job),
        `${num(stats.tables)} tabel, ${num(stats.rowsWritten)} baris ditulis${stats.rowsError ? `, ${num(stats.rowsError)} baris gagal (lihat tab Error)` : ""}.`,
        stats.durationMs !== null ? `Durasi run terakhir: ${formatDurationId(stats.durationMs)}.` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      data: stats,
    }
  },

  cdcLag(job: JobRef, lagMs: number, thresholdMs: number, sustainMinutes: number): NotificationEvent {
    return {
      kind: "cdc.lag",
      severity: "warning",
      jobId: job.id,
      title: `Lag CDC "${job.name}" tinggi: ${formatDurationId(lagMs)}`,
      body: [
        jobLine(job),
        `Lag sekarang ${formatDurationId(lagMs)}, batas ${formatDurationId(thresholdMs)}${sustainMinutes ? `, sudah bertahan lebih dari ${sustainMinutes} menit` : ""}.`,
        `Perubahan di sumber belum sampai ke target selama itu. Periksa beban target, koneksi, atau error di job.`,
        `Pesan "pulih" menyusul ketika lag kembali di bawah batas.`,
      ].join("\n"),
      data: { lagMs, thresholdMs, sustainMinutes },
    }
  },

  cdcLagRecovered(job: JobRef, lagMs: number, peakLagMs: number, durationMs: number): NotificationEvent {
    return {
      kind: "cdc.lag_recovered",
      severity: "success",
      jobId: job.id,
      title: `Lag CDC "${job.name}" pulih`,
      body: [
        jobLine(job),
        `Lag sekarang ${formatDurationId(lagMs)}. Puncaknya ${formatDurationId(peakLagMs)}, tinggi selama sekitar ${formatDurationId(durationMs)}.`,
      ].join("\n"),
      data: { lagMs, peakLagMs, durationMs },
    }
  },

  validationFailed(
    job: JobRef,
    v: {
      id: string
      mode: string
      status: "failed" | "error"
      error?: string | null
      summary?: { tables: number; failed: number; errored: number; mismatched: number } | null
      /** Tables whose row counts differ between source and target (the only thing "count" mode compares). */
      countDiffs?: number
    }
  ): NotificationEvent {
    const s = v.summary
    return {
      kind: "validation.failed",
      severity: "critical",
      jobId: job.id,
      title: v.status === "error" ? `Validasi "${job.name}" tidak bisa diselesaikan` : `Validasi "${job.name}" menemukan perbedaan`,
      body: [
        jobLine(job),
        `Mode validasi: ${v.mode}.`,
        s
          ? `${num(s.failed)} dari ${num(s.tables)} tabel berbeda${s.mismatched ? `, ${num(s.mismatched)} baris tidak cocok` : ""}${v.countDiffs ? `, ${num(v.countDiffs)} tabel jumlah barisnya tidak sama` : ""}${s.errored ? `, ${num(s.errored)} tabel error` : ""}.`
          : "",
        v.error ? `Error: ${clip(v.error)}` : "",
        `Detailnya ada di tab Validasi.`,
      ]
        .filter(Boolean)
        .join("\n"),
      data: { validationId: v.id, mode: v.mode, status: v.status, summary: s ?? null, countDiffs: v.countDiffs ?? 0 },
    }
  },

  scheduleSkipped(job: JobRef, status: string, cron: string): NotificationEvent {
    const state: Record<string, string> = { running: "masih berjalan", queued: "masih antre", paused: "sedang dijeda" }
    return {
      kind: "schedule.skipped",
      severity: "warning",
      jobId: job.id,
      title: `Jadwal "${job.name}" dilewati`,
      body: [
        jobLine(job),
        `Waktu jadwal (${cron}) tiba ketika job ${state[status] ?? status}, jadi run ini tidak dimulai.`,
        `Jadwal berikutnya dihitung setelah job selesai.`,
      ].join("\n"),
      data: { status, cron },
    }
  },

  test(channelName: string): NotificationEvent {
    return {
      kind: "test",
      severity: "info",
      jobId: null,
      title: "Uji notifikasi",
      body: `Kanal "${channelName}" tersambung. Notifikasi migrasi akan dikirim ke sini.`,
    }
  },
}
