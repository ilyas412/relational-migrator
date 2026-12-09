import type { FastifyInstance } from "fastify"
import { pool } from "../db/pool.js"
import { requireUser } from "../http/context.js"
import { streamingSql } from "../scheduler/scheduler.js"

export async function dashboardRoutes(app: FastifyInstance) {
  app.get("/api/dashboard", async (req) => {
    requireUser(req)
    const [counts, jobsByStatus, today, days, errors, validations, workers, active] = await Promise.all([
      pool.query(
        `SELECT (SELECT count(*) FROM connections)::int AS connections,
                (SELECT count(*) FROM pipelines)::int AS pipelines,
                (SELECT count(*) FROM jobs)::int AS jobs`
      ),
      pool.query(`SELECT status, count(*)::int AS n FROM jobs GROUP BY status`),
      pool.query(
        `SELECT coalesce(sum(rows_written), 0)::text AS written, coalesce(sum(rows_error), 0)::text AS errors
           FROM job_throughput WHERE minute >= date_trunc('day', now())`
      ),
      pool.query(
        `SELECT to_char(d, 'YYYY-MM-DD') AS day,
                coalesce(sum(t.rows_written), 0)::text AS written, coalesce(sum(t.rows_error), 0)::text AS errors
           FROM generate_series(date_trunc('day', now()) - interval '6 days', date_trunc('day', now()), interval '1 day') d
           LEFT JOIN job_throughput t ON t.minute >= d AND t.minute < d + interval '1 day'
          GROUP BY d ORDER BY d`
      ),
      pool.query(`SELECT count(*)::int AS n FROM error_records WHERE status = 'open'`),
      pool.query(
        `SELECT v.id, v.job_id, j.name AS job_name, v.mode, v.status, v.finished_at, v.summary
           FROM validations v JOIN jobs j ON j.id = v.job_id ORDER BY v.started_at DESC LIMIT 5`
      ),
      pool.query(
        `SELECT w.id, w.hostname, w.slots, w.cdc_slots, w.heartbeat_at,
                (SELECT count(*) FROM jobs j WHERE j.worker_id = w.id AND j.status = 'running')::int AS running,
                (SELECT count(*) FROM jobs j WHERE j.worker_id = w.id AND j.status = 'running' AND ${streamingSql("j")})::int AS running_cdc
           FROM workers w WHERE w.heartbeat_at > now() - interval '1 minute' ORDER BY w.id`
      ),
      pool.query(
        `SELECT j.id, j.name, j.mode, j.status, j.snapshot_completed_at,
                s.name AS source_name, s.type AS source_type, t.name AS target_name, t.type AS target_type,
                coalesce(sum(jt.estimated_rows), 0)::text AS estimated, coalesce(sum(jt.rows_written), 0)::text AS written,
                m.metrics->>'phase' AS phase, (m.metrics->'cdc'->>'lagMs') AS lag_ms
           FROM jobs j
           JOIN connections s ON s.id = j.source_connection_id
           JOIN connections t ON t.id = j.target_connection_id
           LEFT JOIN job_tables jt ON jt.job_id = j.id
           LEFT JOIN job_metrics m ON m.job_id = j.id
          WHERE j.status IN ('running', 'queued', 'paused')
          GROUP BY j.id, s.name, s.type, t.name, t.type, m.metrics
          ORDER BY CASE j.status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, j.updated_at DESC
          LIMIT 12`
      ),
    ])
    const status = Object.fromEntries(jobsByStatus.rows.map((r) => [r.status, r.n]))
    return {
      counts: { ...counts.rows[0], openErrors: errors.rows[0].n },
      jobsByStatus: status,
      today: { written: Number(today.rows[0].written), errors: Number(today.rows[0].errors) },
      days: days.rows.map((r) => ({ day: r.day, written: Number(r.written), errors: Number(r.errors) })),
      validations: validations.rows,
      workers: workers.rows,
      activeJobs: active.rows.map((r) => {
        const estimated = Number(r.estimated)
        const written = Number(r.written)
        return {
          id: r.id,
          name: r.name,
          mode: r.mode,
          status: r.status,
          phase: r.phase,
          source: { name: r.source_name, type: r.source_type },
          target: { name: r.target_name, type: r.target_type },
          rowsWritten: written,
          estimatedRows: estimated,
          progress: estimated > 0 ? Math.min(1, written / estimated) : r.snapshot_completed_at ? 1 : 0,
          lagMs: r.lag_ms === null || r.lag_ms === undefined ? null : Number(r.lag_ms),
          snapshotDone: Boolean(r.snapshot_completed_at),
        }
      }),
    }
  })

  app.get("/api/workers", async (req) => {
    requireUser(req)
    const { rows } = await pool.query(
      `SELECT w.*, (SELECT count(*) FROM jobs j WHERE j.worker_id = w.id AND j.status = 'running')::int AS running,
              (SELECT count(*) FROM jobs j WHERE j.worker_id = w.id AND j.status = 'running' AND ${streamingSql("j")})::int AS running_cdc
         FROM workers w ORDER BY w.id`
    )
    return { workers: rows }
  })
}
