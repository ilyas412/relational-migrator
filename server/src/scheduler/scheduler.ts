import os from "node:os"
import { CronExpressionParser } from "cron-parser"
import { pool, withTransaction } from "../db/pool.js"
import { config } from "../config.js"
import { log } from "../logger.js"
import { JobRunner, type RunOutcome } from "../engine/runner.js"
import { jobLog } from "../engine/support.js"
import { jobSettings, type JobRow } from "../jobs/repo.js"
import { runValidation } from "../validation/validator.js"

/** Next run time for a cron expression (server local time zone unless TZ is set). */
export function nextCronRun(expr: string, from = new Date()): Date {
  return CronExpressionParser.parse(expr, { currentDate: from, tz: process.env.SCHEDULE_TZ || undefined }).next().toDate()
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

export class Scheduler {
  private readonly running = new Map<string, { runner: JobRunner; promise: Promise<void> }>()
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private stopping = false
  readonly workerId = config.worker.id

  async start() {
    await pool.query(
      `INSERT INTO workers(id, hostname, pid, slots) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET hostname = EXCLUDED.hostname, pid = EXCLUDED.pid, slots = EXCLUDED.slots,
                                      started_at = now(), heartbeat_at = now()`,
      [this.workerId, os.hostname(), process.pid, config.worker.slots]
    )
    // jobs this worker id still "owns" from a previous process run are taken back immediately
    await pool.query(
      `UPDATE jobs SET status = 'queued', worker_id = NULL, lease_until = NULL, queued_at = now(), updated_at = now()
        WHERE status = 'running' AND worker_id = $1`,
      [this.workerId]
    )
    log.info("worker aktif", { worker: this.workerId, slots: config.worker.slots })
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

  private async tick() {
    if (this.ticking || this.stopping) return
    this.ticking = true
    try {
      await this.heartbeat()
      await this.reapExpiredLeases()
      await this.enqueueScheduled()
      await this.applyQueuedCommands()
      while (this.running.size < config.worker.slots && !this.stopping) {
        const job = await this.claim()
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

  /** Cron schedules: queue jobs whose next run time has come. */
  private async enqueueScheduled() {
    const { rows } = await pool.query<{ id: string; schedule_cron: string }>(
      `SELECT id, schedule_cron FROM jobs
        WHERE schedule_cron IS NOT NULL AND next_run_at <= now()
          AND status IN ('draft', 'completed', 'failed', 'cancelled')
        FOR UPDATE SKIP LOCKED`
    )
    for (const r of rows) {
      let next: Date | null = null
      try {
        next = nextCronRun(r.schedule_cron)
      } catch {
        next = null
      }
      await pool.query(
        `UPDATE jobs SET status = 'queued', queued_at = now(), next_run_at = $2, error = NULL, retry_count = 0,
                restart_snapshot = (mode = 'snapshot') OR restart_snapshot, updated_at = now()
          WHERE id = $1`,
        [r.id, next?.toISOString() ?? null]
      )
      await jobLog(r.id, "info", "Job dijalankan sesuai jadwal")
    }
    // jobs that are running/queued when their time comes just get the next time
    await pool.query(
      `UPDATE jobs SET next_run_at = NULL WHERE schedule_cron IS NOT NULL AND next_run_at <= now() AND status IN ('queued', 'running', 'paused')`
    )
  }

  /** Pause/cancel requested for jobs that are not running yet. */
  private async applyQueuedCommands() {
    await pool.query(
      `UPDATE jobs SET status = CASE desired_state WHEN 'pause' THEN 'paused' ELSE 'cancelled' END,
              desired_state = NULL, finished_at = CASE WHEN desired_state = 'pause' THEN finished_at ELSE now() END, updated_at = now()
        WHERE status = 'queued' AND desired_state IS NOT NULL`
    )
  }

  private async claim(): Promise<JobRow | null> {
    return withTransaction(async (c) => {
      // one claimer at a time across all workers keeps quota counting exact
      await c.query("SELECT pg_advisory_xact_lock(727002)")
      const { rows: candidates } = await c.query<JobRow>(
        `SELECT * FROM jobs
          WHERE status = 'queued' AND desired_state IS NULL AND (not_before IS NULL OR not_before <= now())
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
          if (broken) {
            await c.query(
              `UPDATE jobs SET status = 'failed', error = $2, finished_at = now(), updated_at = now() WHERE id = $1`,
              [job.id, `Job dependensi "${broken.name}" ${broken.status === "failed" ? "gagal" : "dibatalkan"}`]
            )
            continue
          }
          const ready =
            deps.length === job.depends_on.length &&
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
    this.running.set(job.id, { runner, promise })
  }

  private async finish(job: JobRow, outcome: RunOutcome, runner: JobRunner) {
    const stats = runner.metrics.toJSON()
    const settings = jobSettings(job)
    let status: string
    let error: string | null = null
    let notBefore: string | null = null
    let retry = job.retry_count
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
        } else {
          status = "failed"
          error = outcome.error
          await jobLog(
            job.id,
            "error",
            outcome.transient
              ? `Percobaan ulang otomatis habis (${settings.maxRetries}x). Perbaiki koneksinya lalu klik "Lanjutkan": job melanjutkan dari checkpoint terakhir`
              : `Job berhenti karena error yang tidak akan hilang dengan dicoba ulang. Perbaiki penyebabnya lalu klik "Lanjutkan" (lanjut dari checkpoint terakhir)`,
            { error: outcome.error }
          )
        }
        break
      }
    }
    const terminal = ["completed", "cancelled", "failed"].includes(status)
    await pool.query(
      `UPDATE jobs SET status = $2, desired_state = NULL, worker_id = NULL, lease_until = NULL, error = $3,
              not_before = $4, retry_count = $5, finished_at = CASE WHEN $6 THEN now() ELSE finished_at END,
              queued_at = CASE WHEN $2 = 'queued' THEN now() ELSE queued_at END,
              next_run_at = CASE WHEN schedule_cron IS NOT NULL AND next_run_at IS NULL AND $6 THEN $7::timestamptz ELSE next_run_at END,
              updated_at = now()
        WHERE id = $1 AND worker_id = $8`,
      [
        job.id,
        status,
        error,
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
    if (status === "completed" && job.mode === "snapshot") {
      const mode = settings.autoValidate
      if (mode !== "none") {
        runValidation(job.id, mode === "sample" ? "sample" : "count", 200, null).catch((err) =>
          log.warn("validasi otomatis gagal", { job: job.id, err: (err as Error).message })
        )
      }
    }
  }
}

function safeNext(expr: string): string | null {
  try {
    return nextCronRun(expr).toISOString()
  } catch {
    return null
  }
}
