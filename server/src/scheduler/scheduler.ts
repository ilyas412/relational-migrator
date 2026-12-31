import { storableText } from "../core/serde.js"
import os from "node:os"
import { CronExpressionParser } from "cron-parser"
import { pool, withTransaction } from "../db/pool.js"
import { config } from "../config.js"
import { log } from "../logger.js"
import { JobRunner, type RunOutcome } from "../engine/runner.js"
import { jobLog } from "../engine/support.js"
import { jobSettings, type JobRow } from "../jobs/repo.js"
import { runValidation } from "../validation/validator.js"
import { refreshAppSettings, scheduleTimezone } from "../settings/app-settings.js"
import { emitEvent } from "../notifications/service.js"
import { messages, type JobRef } from "../notifications/messages.js"

/** Cron fields: minute hour day-of-month month day-of-week (5 fields; seconds are not used). */
function parseCron(expr: string, from: Date, tz: string) {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) throw new Error(`harus 5 bagian (menit jam tanggal bulan hari), ini ${fields.length}`)
  return CronExpressionParser.parse(expr, { currentDate: from, tz })
}

/** Next run time for a cron expression, read in the schedule time zone (Pengaturan → Notifikasi & jadwal). */
export function nextCronRun(expr: string, from = new Date(), tz = scheduleTimezone()): Date {
  return parseCron(expr, from, tz).next().toDate()
}

/** The next `count` run times (for the schedule preview). */
export function nextCronRuns(expr: string, count: number, from = new Date(), tz = scheduleTimezone()): Date[] {
  const it = parseCron(expr, from, tz)
  return Array.from({ length: count }, () => it.next().toDate())
}

export function cronProblem(expr: string): string | null {
  try {
    nextCronRun(expr)
    return null
  } catch (err) {
    return `Ekspresi cron tidak valid: ${(err as Error).message}`
  }
}

/** Backoff for transient failures: 10s, 30s, 1m, 2m, 5m … */
/** A run that stayed up this long resets the automatic retry counter. */
const RETRY_RESET_MS = 10 * 60_000

/** Saving a run's outcome is retried this often (metadata database briefly unavailable). */
const FINISH_ATTEMPTS = 12
const FINISH_RETRY_MS = 5_000

function backoffSeconds(retry: number): number {
  return [10, 30, 60, 120, 300][Math.min(retry, 4)]
}

/** A job that streams CDC from the start of its run: CDC only, or snapshot + CDC whose snapshot is already done. */
export function streamsFromStart(job: Pick<JobRow, "mode" | "snapshot_completed_at" | "restart_snapshot">): boolean {
  return job.mode === "cdc" || (job.mode === "snapshot_cdc" && Boolean(job.snapshot_completed_at) && !job.restart_snapshot)
}

/** SQL twin of streamsFromStart; `alias` is the jobs table alias ("" for none). */
export function streamingSql(alias = "j"): string {
  const a = alias ? `${alias}.` : ""
  return `(${a}mode = 'cdc' OR (${a}mode = 'snapshot_cdc' AND ${a}snapshot_completed_at IS NOT NULL AND NOT ${a}restart_snapshot))`
}

interface Capacity {
  /** a job that takes a snapshot first may be claimed */
  snapshot: boolean
  /** a job that streams from the start may be claimed */
  cdc: boolean
}

/**
 * Free capacity of one worker. Snapshot slots hold jobs that are not streaming yet; CDC slots hold streaming jobs,
 * which run until stopped and must not starve the queue. A job that finishes its snapshot moves to the CDC side
 * even when it is full, so the total is capped as well.
 */
export function freeCapacity(snapshotRunning: number, cdcRunning: number, slots: number, cdcSlots: number): Capacity {
  const total = snapshotRunning + cdcRunning < slots + cdcSlots
  return { snapshot: total && snapshotRunning < slots, cdc: total && cdcRunning < cdcSlots }
}

export class Scheduler {
  private readonly running = new Map<string, { runner: JobRunner; promise: Promise<void>; streamsFromStart: boolean }>()
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private stopping = false
  readonly workerId = config.worker.id

  async start() {
    await pool.query(
      `INSERT INTO workers(id, hostname, pid, slots, cdc_slots) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET hostname = EXCLUDED.hostname, pid = EXCLUDED.pid, slots = EXCLUDED.slots,
                                      cdc_slots = EXCLUDED.cdc_slots,
                                      started_at = now(), heartbeat_at = now()`,
      [this.workerId, os.hostname(), process.pid, config.worker.slots, config.worker.cdcSlots]
    )
    // jobs this worker id still "owns" from a previous process run are taken back immediately
    await pool.query(
      `UPDATE jobs SET status = 'queued', worker_id = NULL, lease_until = NULL, queued_at = now(), updated_at = now()
        WHERE status = 'running' AND worker_id = $1`,
      [this.workerId]
    )
    log.info("worker aktif", { worker: this.workerId, slots: config.worker.slots, cdcSlots: config.worker.cdcSlots })
    this.timer = setInterval(() => void this.tick(), config.worker.pollIntervalMs)
    void this.tick()
  }

  async stop() {
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    for (const { runner } of this.running.values()) runner.shutdown()
    await Promise.allSettled([...this.running.values()].map((r) => r.promise))
    await pool.query("DELETE FROM workers WHERE id = $1", [this.workerId]).catch(() => {})
  }

  get activeJobIds(): string[] {
    return [...this.running.keys()]
  }

  /** Running jobs of this process on each side (streaming CDC or not). */
  usage(): { snapshot: number; cdc: number } {
    let cdc = 0
    for (const r of this.running.values()) if (r.streamsFromStart || r.runner.metrics.phase === "cdc") cdc++
    return { snapshot: this.running.size - cdc, cdc }
  }

  private capacity(): Capacity {
    const u = this.usage()
    return freeCapacity(u.snapshot, u.cdc, config.worker.slots, config.worker.cdcSlots)
  }

  private async tick() {
    if (this.ticking || this.stopping) return
    this.ticking = true
    try {
      await this.heartbeat()
      await refreshAppSettings()
      await this.reapExpiredLeases()
      await this.enqueueScheduled()
      await this.applyQueuedCommands()
      while (!this.stopping) {
        const free = this.capacity()
        if (!free.snapshot && !free.cdc) break
        const job = await this.claim(free)
        if (!job) break
        this.launch(job)
      }
    } catch (err) {
      log.warn("scheduler tick gagal", err)
    } finally {
      this.ticking = false
    }
  }

  private async heartbeat() {
    await pool.query("UPDATE workers SET heartbeat_at = now() WHERE id = $1", [this.workerId])
    if (this.running.size) {
      // Only jobs with a live runner in this process. A job row can still say "running" for this worker after its
      // runner ended (e.g. the outcome could not be saved while the metadata database was down); renewing that
      // lease would keep the job "running" forever with nothing actually running it.
      await pool.query(
        `UPDATE jobs SET lease_until = now() + make_interval(secs => $2)
          WHERE worker_id = $1 AND status = 'running' AND id = ANY($3::uuid[])`,
        [this.workerId, config.worker.leaseSeconds, this.activeJobIds]
      )
    }
  }

  /**
   * A worker that disappeared (crash, network) loses its jobs after the lease expires. This worker's own jobs are
   * reaped too unless they are live in this process (an orphan: its runner ended but the outcome was never saved).
   */
  private async reapExpiredLeases() {
    const { rows } = await pool.query(
      `UPDATE jobs SET status = 'queued', worker_id = NULL, lease_until = NULL, queued_at = now(), updated_at = now()
        WHERE status = 'running' AND lease_until < now() AND NOT (worker_id IS NOT DISTINCT FROM $1 AND id = ANY($2::uuid[]))
        RETURNING id, worker_id`,
      [this.workerId, this.activeJobIds]
    )
    for (const r of rows) {
      await jobLog(
        r.id,
        "warn",
        r.worker_id === this.workerId
          ? "Hasil run sebelumnya tidak tersimpan (database metadata tidak bisa dihubungi); job dijadwalkan ulang dan dilanjutkan dari checkpoint"
          : "Worker sebelumnya tidak merespons; job dijadwalkan ulang dan dilanjutkan dari checkpoint"
      )
    }
    await pool.query("DELETE FROM workers WHERE heartbeat_at < now() - interval '5 minutes'")
  }

  /**
   * Cron schedules: queue jobs whose next run time has come. Each statement claims its rows atomically, so with
   * several workers a run is queued once. A job still busy when its time comes skips that run (and says so).
   */
  private async enqueueScheduled() {
    const { rows } = await pool.query<{ id: string; schedule_cron: string }>(
      `SELECT id, schedule_cron FROM jobs
        WHERE schedule_cron IS NOT NULL AND next_run_at <= now() AND status IN ('draft', 'completed', 'failed', 'cancelled')`
    )
    for (const r of rows) {
      const next = safeNext(r.schedule_cron)
      const { rows: queued } = await pool.query<JobRef>(
        `UPDATE jobs SET status = 'queued', queued_at = now(), next_run_at = $2, error = NULL, retry_count = 0,
                restart_snapshot = (mode = 'snapshot') OR restart_snapshot, updated_at = now()
          WHERE id = $1 AND schedule_cron IS NOT NULL AND next_run_at <= now() AND status IN ('draft', 'completed', 'failed', 'cancelled')
          RETURNING id, name, mode`,
        [r.id, next]
      )
      if (!queued[0]) continue // another worker took it, or it changed meanwhile
      await jobLog(r.id, "info", "Job dijalankan sesuai jadwal")
      if (!next) await jobLog(r.id, "warn", `Jadwal "${r.schedule_cron}" tidak bisa dihitung lagi; jadwal berikutnya kosong`)
    }
    // jobs that are busy when their time comes skip this run; the next time is set when they finish
    const { rows: skipped } = await pool.query<JobRef & { status: string; schedule_cron: string }>(
      `UPDATE jobs SET next_run_at = NULL
        WHERE schedule_cron IS NOT NULL AND next_run_at <= now() AND status IN ('queued', 'running', 'paused')
        RETURNING id, name, mode, status, schedule_cron`
    )
    for (const j of skipped) {
      await jobLog(j.id, "warn", `Waktu jadwal tiba saat job masih ${j.status === "paused" ? "dijeda" : j.status === "queued" ? "antre" : "berjalan"}; run ini dilewati, jadwal berikutnya dihitung setelah job selesai`)
      await emitEvent(messages.scheduleSkipped(j, j.status, j.schedule_cron))
    }
  }

  /** Pause/cancel requested for jobs that are not running yet. */
  private async applyQueuedCommands() {
    // 'restart' (Ulangi tabel) on a job that is already queued again: nothing left to stop, it just runs
    await pool.query(`UPDATE jobs SET desired_state = NULL, updated_at = now() WHERE status = 'queued' AND desired_state = 'restart'`)
    await pool.query(
      `UPDATE jobs SET status = CASE desired_state WHEN 'pause' THEN 'paused' ELSE 'cancelled' END,
              desired_state = NULL, finished_at = CASE WHEN desired_state = 'pause' THEN finished_at ELSE now() END, updated_at = now()
        WHERE status = 'queued' AND desired_state IS NOT NULL`
    )
  }

  private async claim(free: Capacity): Promise<JobRow | null> {
    return withTransaction(async (c) => {
      // one claimer at a time across all workers keeps quota counting exact
      await c.query("SELECT pg_advisory_xact_lock(727002)")
      const { rows: candidates } = await c.query<JobRow>(
        `SELECT * FROM jobs
          WHERE status = 'queued' AND desired_state IS NULL AND (not_before IS NULL OR not_before <= now())
            AND ${free.snapshot && free.cdc ? "true" : free.cdc ? streamingSql("") : `NOT ${streamingSql("")}`}
          ORDER BY priority DESC, queued_at ASC
          LIMIT 50`
      )
      for (const job of candidates) {
        // dependencies
        if (job.depends_on?.length) {
          const { rows: deps } = await c.query(
            `SELECT id, name, status, mode, snapshot_completed_at FROM jobs WHERE id = ANY($1::uuid[])`,
            [job.depends_on]
          )
          const broken = deps.find((d) => d.status === "failed" || d.status === "cancelled")
          // a dependency deleted meanwhile can never complete: waiting for it would keep the job queued forever
          const missing = new Set(job.depends_on).size - deps.length
          if (broken || missing > 0) {
            const error = broken
              ? `Job dependensi "${broken.name}" ${broken.status === "failed" ? "gagal" : "dibatalkan"}`
              : `${missing} job dependensi sudah dihapus. Ubah dependensi job ini di Pengaturan, lalu jalankan lagi.`
            await c.query(
              `UPDATE jobs SET status = 'failed', error = $2, finished_at = now(), updated_at = now() WHERE id = $1`,
              [job.id, error]
            )
            await emitEvent(messages.jobFailed(job, error, 0), c)
            continue
          }
          const ready =
            deps.every((d) => d.status === "completed" || (d.mode !== "snapshot" && d.snapshot_completed_at && d.status === "running"))
          if (!ready) continue
        }
        // quota per connection (as source or target)
        const { rows: quota } = await c.query(
          `SELECT c.id, c.name, c.max_concurrent_jobs,
                  (SELECT count(*) FROM jobs j WHERE j.status = 'running' AND (j.source_connection_id = c.id OR j.target_connection_id = c.id))::int AS used
             FROM connections c WHERE c.id IN ($1, $2)`,
          [job.source_connection_id, job.target_connection_id]
        )
        if (quota.some((q) => q.used >= q.max_concurrent_jobs)) continue
        const { rows } = await c.query<JobRow>(
          `UPDATE jobs SET status = 'running', worker_id = $2, lease_until = now() + make_interval(secs => $3),
                  started_at = now(), run_count = run_count + 1, error = NULL, not_before = NULL, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [job.id, this.workerId, config.worker.leaseSeconds]
        )
        await c.query(`INSERT INTO job_runs(job_id, run_number, worker_id, status) VALUES ($1, $2, $3, 'running')`, [
          job.id,
          rows[0].run_count,
          this.workerId,
        ])
        return rows[0]
      }
      return null
    })
  }

  private launch(job: JobRow) {
    const runner = new JobRunner(job, this.workerId)
    const fromStart = streamsFromStart(job)
    const promise = (async () => {
      let outcome: RunOutcome
      try {
        outcome = await runner.run()
      } catch (err) {
        outcome = { status: "failed", error: (err as Error).message, transient: false }
      }
      // The metadata database may itself be the thing that is down: keep trying for a while. If it stays down,
      // the job's lease runs out (no runner renews it any more) and reapExpiredLeases requeues it.
      for (let attempt = 1; ; attempt++) {
        try {
          await this.finish(job, outcome, runner)
          break
        } catch (err) {
          if (attempt >= FINISH_ATTEMPTS || this.stopping) {
            log.error("gagal menyimpan hasil job; job dijadwalkan ulang setelah masa sewa habis", { job: job.id, err: (err as Error).message })
            break
          }
          log.warn("gagal menyimpan hasil job, dicoba lagi", { job: job.id, attempt, err: (err as Error).message })
          await new Promise((r) => setTimeout(r, FINISH_RETRY_MS))
        }
      }
    })().finally(() => this.running.delete(job.id))
    this.running.set(job.id, { runner, promise, streamsFromStart: fromStart })
  }

  private async finish(job: JobRow, outcome: RunOutcome, runner: JobRunner) {
    const stats = runner.metrics.toJSON()
    const settings = jobSettings(job)
    let status: string
    let error: string | null = null
    let notBefore: string | null = null
    let retry = job.retry_count
    let notify: (() => Promise<unknown>) | null = null
    switch (outcome.status) {
      case "completed":
      case "paused":
      case "cancelled":
        status = outcome.status
        retry = 0
        break
      case "requeue":
        status = "queued"
        break
      case "failed": {
        // A run that stayed healthy for a while starts a new retry budget (GoldenGate AUTORESTART … RESETMINUTES),
        // so a continuous CDC job survives any number of separate outages.
        const ranMs = Date.now() - Date.parse(stats.startedAt)
        if (ranMs >= RETRY_RESET_MS) retry = 0
        if (outcome.transient && retry < settings.maxRetries) {
          status = "queued"
          const wait = backoffSeconds(retry)
          notBefore = new Date(Date.now() + wait * 1000).toISOString()
          retry++
          error = outcome.error
          await jobLog(
            job.id,
            "warn",
            `Koneksi terputus / gangguan sementara: ${outcome.error}. Dicoba lagi otomatis dalam ${wait} detik (percobaan ${retry}/${settings.maxRetries}) dan lanjut dari checkpoint terakhir`,
            { error: outcome.error, retry, maxRetries: settings.maxRetries, waitSeconds: wait }
          )
          // once per streak of failures, not on every attempt
          if (retry === 1) notify = () => emitEvent(messages.jobRetrying(job, outcome.error, retry, settings.maxRetries, wait))
        } else {
          status = "failed"
          error = outcome.error
          await jobLog(
            job.id,
            "error",
            outcome.transient
              ? `Percobaan ulang otomatis habis (${settings.maxRetries}x). Perbaiki koneksinya lalu klik "Lanjutkan": job melanjutkan dari checkpoint terakhir`
              : /Ulangi snapshot/.test(outcome.error ?? "")
                ? `Job berhenti karena error yang tidak akan hilang dengan dicoba ulang. Melanjutkan dari checkpoint tidak memulihkannya: klik "Ulangi snapshot"`
                : `Job berhenti karena error yang tidak akan hilang dengan dicoba ulang. Perbaiki penyebabnya lalu klik "Lanjutkan" (lanjut dari checkpoint terakhir)`,
            { error: outcome.error }
          )
          const used = retry
          notify = () => emitEvent(messages.jobFailed(job, outcome.error, used))
        }
        break
      }
    }
    const terminal = ["completed", "cancelled", "failed"].includes(status)
    const { rowCount: saved } = await pool.query(
      `UPDATE jobs SET status = $2, desired_state = NULL, worker_id = NULL, lease_until = NULL, error = $3,
              not_before = $4, retry_count = $5, finished_at = CASE WHEN $6 THEN now() ELSE finished_at END,
              queued_at = CASE WHEN $2 = 'queued' THEN now() ELSE queued_at END,
              next_run_at = CASE WHEN schedule_cron IS NOT NULL AND next_run_at IS NULL AND $6 THEN $7::timestamptz ELSE next_run_at END,
              updated_at = now()
        WHERE id = $1 AND worker_id = $8`,
      [
        job.id,
        status,
        error === null || error === undefined ? error : storableText(String(error)),
        notBefore,
        retry,
        terminal,
        job.schedule_cron ? safeNext(job.schedule_cron) : null,
        this.workerId,
      ]
    )
    await pool.query(
      `UPDATE job_runs SET status = $3, finished_at = now(), stats = $4, error = $5
        WHERE job_id = $1 AND run_number = $2`,
      [job.id, job.run_count, outcome.status, JSON.stringify(stats), error]
    )
    // only the worker that still owned the job reports it (a reaped job is reported by whoever runs it next)
    if (saved && status === "completed") notify = () => this.notifyCompleted(job, stats.startedAt)
    if (saved && notify) await notify()
    if (status === "completed" && job.mode === "snapshot") {
      const mode = settings.autoValidate
      if (mode !== "none") {
        runValidation(job.id, mode === "sample" ? "sample" : "count", 200, null).catch((err) =>
          log.warn("validasi otomatis gagal", { job: job.id, err: (err as Error).message })
        )
      }
    }
  }

  private async notifyCompleted(job: JobRow, startedAt: string) {
    let rows: { tables: number; written: string; errors: string }[] = []
    try {
      ;({ rows } = await pool.query<{ tables: number; written: string; errors: string }>(
        `SELECT count(*)::int AS tables, COALESCE(sum(rows_written), 0) AS written, COALESCE(sum(rows_error), 0) AS errors
           FROM job_tables WHERE job_id = $1`,
        [job.id]
      ))
    } catch (err) {
      log.warn("ringkasan job untuk notifikasi gagal dibaca", { job: job.id, err: (err as Error).message })
    }
    const started = Date.parse(startedAt)
    await emitEvent(
      messages.jobCompleted(job, {
        tables: rows[0]?.tables ?? 0,
        rowsWritten: Number(rows[0]?.written ?? 0),
        rowsError: Number(rows[0]?.errors ?? 0),
        durationMs: Number.isFinite(started) ? Date.now() - started : null,
      })
    )
  }
}

function safeNext(expr: string): string | null {
  try {
    return nextCronRun(expr).toISOString()
  } catch {
    return null
  }
}
