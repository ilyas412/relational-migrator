import { cutoverForJob } from "../engine/cutover-job.js"
import { jobLog } from "../engine/support.js"
import { cascadeWarnings } from "../engine/cascade.js"
import { allowedConnectionIds, assertJobAccess, assertPipelineAccess, scopeCondition, visibleJobIds } from "../auth/access.js"
import type { SessionUser } from "../auth/sessions.js"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { longQuery, pool, withTransaction } from "../db/pool.js"
import { parseBody, requireUser, uuidParam } from "../http/context.js"
import { badRequest, conflict, notFound } from "../http/errors.js"
import { audit } from "../audit.js"
import { jobSettingsPatchSchema, jobSettingsSchema, newTablesProblem, type PipelineDefinition } from "../core/definition.js"
import { parseSettingsPatch } from "./settings-patch.js"
import { applyBulkRules } from "../core/bulk-rules.js"
import type { DbType } from "../connectors/types.js"
import { decodeStorable, toDisplay } from "../core/serde.js"
import { getCheckpoint, getJob, type JobRow } from "./repo.js"
import { cronProblem, nextCronRun, streamingSql, streamsFromStart } from "../scheduler/scheduler.js"
import { refreshAppSettings, scheduleTimezone } from "../settings/app-settings.js"
import { compileFor } from "../pipelines/service.js"
import { retryErrorRecords } from "../engine/retry.js"
import { runValidation } from "../validation/validator.js"
import { describeCdcPosition, withConnector } from "../connectors/registry.js"
import { getConnectionConfig } from "../connections/repo.js"
import { canSeeRowValues, maskRowValues, redactErrorRecord, redactLog, redactValidationResults } from "../security/row-values.js"
import { conflictsForConnections, sameTableMessage } from "../engine/same-table.js"

const createSchema = z.object({
  name: z.string().trim().min(1, "Nama job wajib diisi").max(120),
  pipelineId: z.string().uuid(),
  mode: z.enum(["snapshot", "snapshot_cdc", "cdc"]),
  priority: z.number().int().min(-100).max(100).default(0),
  dependsOn: z.array(z.string().uuid()).default([]).transform((ids) => [...new Set(ids)]),
  scheduleCron: z.string().trim().max(100).nullable().optional(),
  settings: jobSettingsSchema.partial().default({}),
  start: z.boolean().default(false),
})

const STATUS_LABEL: Record<string, string> = {
  draft: "Draft",
  queued: "Antre",
  running: "Berjalan",
  paused: "Dijeda",
  completed: "Selesai",
  failed: "Gagal",
  cancelled: "Dibatalkan",
}

/**
 * Dependencies must exist and be jobs the user may open. Scope is checked first: for a limited user a job
 * outside their scope and a job that does not exist both answer 404 "Job tidak ditemukan", so the answer does
 * not tell whether some job id exists.
 */
async function checkDependencies(user: SessionUser, ids: string[]) {
  if (!ids.length) return
  for (const dep of ids) await assertJobAccess(user, dep)
  const { rows } = await pool.query("SELECT id FROM jobs WHERE id = ANY($1::uuid[])", [ids])
  if (rows.length !== ids.length) throw badRequest("Job dependensi tidak ditemukan")
}

async function summarize(jobs: JobRow[], user: SessionUser) {
  if (!jobs.length) return []
  const seeValues = canSeeRowValues(user)
  const ids = jobs.map((j) => j.id)
  const [tables, metrics, errors, names] = await Promise.all([
    pool.query(
      `SELECT job_id, count(*)::int AS tables,
              sum(estimated_rows)::text AS estimated, sum(rows_written)::text AS written, sum(rows_error)::text AS errors,
              count(*) FILTER (WHERE phase IN ('snapshotted', 'streaming'))::int AS done_tables
         FROM job_tables WHERE job_id = ANY($1::uuid[]) GROUP BY job_id`,
      [ids]
    ),
    pool.query("SELECT job_id, metrics FROM job_metrics WHERE job_id = ANY($1::uuid[])", [ids]),
    pool.query(
      "SELECT job_id, count(*)::int AS n FROM error_records WHERE job_id = ANY($1::uuid[]) AND status = 'open' GROUP BY job_id",
      [ids]
    ),
    pool.query(
      `SELECT p.id, p.name, s.name AS source_name, s.type AS source_type, t.name AS target_name, t.type AS target_type
         FROM pipelines p JOIN connections s ON s.id = p.source_connection_id JOIN connections t ON t.id = p.target_connection_id
        WHERE p.id = ANY($1::uuid[])`,
      [jobs.map((j) => j.pipeline_id)]
    ),
  ])
  const byJob = <T extends { job_id: string }>(rows: T[]) => new Map(rows.map((r) => [r.job_id, r]))
  const t = byJob(tables.rows)
  const m = byJob(metrics.rows)
  const e = byJob(errors.rows)
  const p = new Map(names.rows.map((r) => [r.id, r]))
  const depNames = new Map<string, string>()
  const allDeps = [...new Set(jobs.flatMap((j) => j.depends_on ?? []))]
  // a limited user only gets the dependencies they could open themselves; the others are only counted
  const visibleDeps = await visibleJobIds(user, allDeps)
  const canSee = (id: string) => visibleDeps === null || visibleDeps.has(id)
  if (allDeps.length) {
    const { rows } = await pool.query("SELECT id, name, status FROM jobs WHERE id = ANY($1::uuid[])", [allDeps])
    for (const r of rows) depNames.set(r.id, `${r.name} (${STATUS_LABEL[r.status] ?? r.status})`)
  }
  return jobs.map((j) => {
    const tt = t.get(j.id)
    const estimated = Number(tt?.estimated ?? 0)
    const written = Number(tt?.written ?? 0)
    const metricsData = (m.get(j.id)?.metrics ?? null) as { phase?: string; cdc?: { lagMs?: number | null; lastCommitAt?: string | null; state?: string } } | null
    const pipeline = p.get(j.pipeline_id)
    return {
      id: j.id,
      seq: Number(j.seq),
      name: j.name,
      pipelineId: j.pipeline_id,
      pipelineName: pipeline?.name ?? null,
      pipelineVersion: j.pipeline_version,
      source: pipeline ? { name: pipeline.source_name, type: pipeline.source_type } : null,
      target: pipeline ? { name: pipeline.target_name, type: pipeline.target_type } : null,
      mode: j.mode,
      status: j.status,
      statusLabel: STATUS_LABEL[j.status] ?? j.status,
      desiredState: j.desired_state,
      resnapshotTables: j.resnapshot_tables ?? [],
      priority: j.priority,
      dependsOn: (j.depends_on ?? []).filter(canSee).map((id) => ({ id, name: depNames.get(id) ?? id })),
      hiddenDependencies: (j.depends_on ?? []).filter((id) => !canSee(id)).length,
      scheduleCron: j.schedule_cron,
      nextRunAt: j.next_run_at,
      // the zone the cron is read in, so the next run is shown at the time the schedule names
      scheduleTimezone: j.schedule_cron ? scheduleTimezone() : null,
      workerId: j.worker_id,
      queuedAt: j.queued_at,
      startedAt: j.started_at,
      finishedAt: j.finished_at,
      notBefore: j.not_before,
      snapshotCompletedAt: j.snapshot_completed_at,
      runCount: j.run_count,
      retryCount: j.retry_count,
      error: seeValues ? j.error : maskRowValues(j.error),
      tables: tt?.tables ?? 0,
      doneTables: tt?.done_tables ?? 0,
      estimatedRows: estimated,
      rowsWritten: written,
      rowsError: Number(tt?.errors ?? 0),
      openErrors: e.get(j.id)?.n ?? 0,
      // a finished snapshot is 100% even when the source estimate is off or a filter dropped rows (it read 83%);
      // a snapshot-only job that runs again keeps the previous run's timestamp, so it counts only when idle
      progress:
        j.snapshot_completed_at && (j.mode !== "snapshot" || !["running", "queued"].includes(j.status))
          ? 1
          : estimated > 0
            ? Math.min(1, written / estimated)
            : 0,
      phase: metricsData?.phase ?? null,
      lagMs: metricsData?.cdc?.lagMs ?? null,
      cdcState: metricsData?.cdc?.state ?? null,
      lastCommitAt: metricsData?.cdc?.lastCommitAt ?? null,
      createdAt: j.created_at,
      updatedAt: j.updated_at,
    }
  })
}

export async function jobRoutes(app: FastifyInstance) {
  app.get("/api/jobs", async (req) => {
    const user = requireUser(req)
    const q = parseBody(z.object({ status: z.string().optional(), pipelineId: z.string().uuid().optional() }), req.query)
    const where: string[] = []
    const values: unknown[] = []
    const allowed = await allowedConnectionIds(user)
    if (allowed) where.push(scopeCondition(allowed, ["source_connection_id", "target_connection_id"], values))
    if (q.status) {
      values.push(q.status.split(","))
      where.push(`status = ANY($${values.length})`)
    }
    if (q.pipelineId) {
      values.push(q.pipelineId)
      where.push(`pipeline_id = $${values.length}`)
    }
    const { rows } = await pool.query<JobRow>(
      `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END, updated_at DESC`,
      values
    )
    return { jobs: await summarize(rows, user) }
  })

  app.post("/api/jobs", async (req) => {
    const user = requireUser(req, "operator")
    const body = parseBody(createSchema, req.body)
    if (body.scheduleCron) {
      await refreshAppSettings()
      const problem = cronProblem(body.scheduleCron)
      if (problem) throw badRequest(problem)
      if (body.mode !== "snapshot") throw badRequest("Jadwal hanya untuk job snapshot; job CDC berjalan terus-menerus")
    }
    const newTablesError = newTablesProblem(body.mode, body.settings.newTables)
    if (newTablesError) throw badRequest(newTablesError)
    await assertPipelineAccess(user, body.pipelineId)
    const { rows: prow } = await pool.query("SELECT * FROM pipelines WHERE id = $1", [body.pipelineId])
    const pipeline = prow[0]
    if (!pipeline) throw notFound("Pipeline tidak ditemukan")
    // validate mapping now so the user sees problems before the job runs
    const { compiled, sourceType, targetType } = await compileFor(pipeline.definition as PipelineDefinition, pipeline.source_connection_id, pipeline.target_connection_id)
    if (compiled.errors.length) {
      throw badRequest(`Pipeline belum valid: ${compiled.errors.slice(0, 5).map((e) => `${e.table ?? ""} ${e.message}`).join("; ")}`, compiled.errors)
    }
    // a target that is physically one of the source tables would be truncated/overwritten: refuse it now
    const same = await conflictsForConnections(pipeline.source_connection_id, pipeline.target_connection_id, compiled)
    if (same.length) throw badRequest(sameTableMessage(same))
    await checkDependencies(user, body.dependsOn)
    if (body.mode !== "snapshot") {
      // a source that can never stream changes (SQL Server Express) is refused now, not after the snapshot
      const reason = await withConnector(await getConnectionConfig(pipeline.source_connection_id), async (c) => (c.cdcUnavailable ? c.cdcUnavailable() : null)).catch(() => null)
      if (reason) throw badRequest(reason)
    }
    // QA Q3: foreign-key cascades MySQL does not log
    const warnings =
      body.mode === "snapshot"
        ? []
        : await withConnector(await getConnectionConfig(pipeline.source_connection_id), async (c) =>
            c.cascadeRules ? cascadeWarnings(await c.cascadeRules(compiled.tables.map((t) => t.source)), compiled.byKey) : []
          ).catch(() => [] as string[])
    // QA Q10: existing target tables whose key collation merges different source keys
    warnings.push(
      ...(await withConnector(await getConnectionConfig(pipeline.target_connection_id), async (c) =>
        c.keyCollationIssues ? c.keyCollationIssues(compiled.plans) : []
      ).catch(() => [] as string[]))
    )
    // QA Q15: another job writing the same target table (the two overwrite each other)
    warnings.push(...(await sharedTargetWarnings(pipeline.target_connection_id, pipeline.definition as PipelineDefinition, { sourceType, targetType })))
    const settings = jobSettingsSchema.parse(body.settings)
    const { rows } = await pool.query<JobRow>(
      `INSERT INTO jobs(name, pipeline_id, pipeline_version, source_connection_id, target_connection_id, definition, mode,
                        status, priority, depends_on, schedule_cron, next_run_at, settings, queued_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
      [
        body.name,
        pipeline.id,
        pipeline.version,
        pipeline.source_connection_id,
        pipeline.target_connection_id,
        JSON.stringify(pipeline.definition),
        body.mode,
        body.start ? "queued" : "draft",
        body.priority,
        body.dependsOn,
        body.scheduleCron || null,
        body.scheduleCron ? nextCronRun(body.scheduleCron).toISOString() : null,
        JSON.stringify(settings),
        body.start ? new Date().toISOString() : null,
        user.id,
      ]
    )
    await audit(user, "create_job", "job", rows[0].id, { name: body.name, mode: body.mode, start: body.start })
    for (const w of warnings) await jobLog(rows[0].id, "warn", w)
    return { job: (await summarize(rows, user))[0], warnings }
  })

  app.get("/api/jobs/:id", async (req) => {
    const user = requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    const job = await getJob(id)
    const [summary] = await summarize([job], user)
    const { rows: tables } = await pool.query(
      `SELECT table_key, phase, snapshot_attempt, estimated_rows::text, rows_read::text, rows_written::text, rows_error::text,
              chunks, last_refresh_at, error, updated_at, resnapshot
         FROM job_tables WHERE job_id = $1 ORDER BY table_key`,
      [id]
    )
    const { rows: m } = await pool.query("SELECT metrics, updated_at FROM job_metrics WHERE job_id = $1", [id])
    const checkpoint = await getCheckpoint(id)
    const { rows: runs } = await pool.query(
      "SELECT run_number, worker_id, status, started_at, finished_at, error FROM job_runs WHERE job_id = $1 ORDER BY started_at DESC LIMIT 20",
      [id]
    )
    // why a queued job is waiting
    let waitingReason: string | null = null
    if (job.status === "queued") {
      if (job.not_before && new Date(job.not_before) > new Date()) waitingReason = "Menunggu jeda sebelum dicoba lagi"
      else if (job.depends_on?.length) {
        const { rows } = await pool.query("SELECT id, name, status, mode, snapshot_completed_at FROM jobs WHERE id = ANY($1::uuid[])", [job.depends_on])
        const pending = rows.filter((d) => !(d.status === "completed" || (d.mode !== "snapshot" && d.snapshot_completed_at && d.status === "running")))
        // names only of jobs the user may open
        const visible = await visibleJobIds(user, pending.map((d) => d.id))
        const shown = pending.filter((d) => visible === null || visible.has(d.id)).map((d) => d.name)
        const hidden = pending.length - shown.length
        const missing = new Set(job.depends_on).size - rows.length
        if (missing > 0) waitingReason = `${missing} job dependensi sudah dihapus: job ini akan dihentikan. Ubah dependensinya di Pengaturan.`
        else if (pending.length) waitingReason = `Menunggu job: ${[...shown, ...(hidden ? [`${hidden} job lain di luar akses Anda`] : [])].join(", ")}`
      }
      if (!waitingReason) {
        const { rows } = await pool.query(
          `SELECT c.name, c.max_concurrent_jobs,
                  (SELECT count(*) FROM jobs j WHERE j.status = 'running' AND (j.source_connection_id = c.id OR j.target_connection_id = c.id))::int AS used
             FROM connections c WHERE c.id IN ($1, $2)`,
          [job.source_connection_id, job.target_connection_id]
        )
        const full = rows.find((r) => r.used >= r.max_concurrent_jobs)
        if (full) waitingReason = `Kuota koneksi ${full.name} penuh (${full.used}/${full.max_concurrent_jobs} job berjalan)`
        else waitingReason = await slotWaitingReason(job)
      }
    }
    return {
      job: {
        ...summary,
        settings: jobSettingsSchema.parse(job.settings ?? {}),
        definition: job.definition,
        waitingReason,
      },
      tables: tables.map((t) => ({
        tableKey: t.table_key,
        phase: t.phase,
        attempt: t.snapshot_attempt,
        estimatedRows: Number(t.estimated_rows),
        rowsRead: Number(t.rows_read),
        rowsWritten: Number(t.rows_written),
        rowsError: Number(t.rows_error),
        chunks: (decodeStorable(t.chunks) as { id: string; done: boolean; rowsRead: number }[]).map((c) => ({
          id: c.id,
          done: c.done,
          rowsRead: c.rowsRead,
        })),
        lastRefreshAt: t.last_refresh_at,
        resnapshot: Boolean(t.resnapshot),
        error: canSeeRowValues(user) ? t.error : maskRowValues(t.error),
        updatedAt: t.updated_at,
      })),
      metrics: m[0] ? toDisplay(decodeStorable(m[0].metrics)) : null,
      metricsUpdatedAt: m[0]?.updated_at ?? null,
      cdc: {
        start: checkpoint.cdc_start,
        position: checkpoint.cdc_position,
        resources: checkpoint.resources,
        positionLabel: summary.source ? describeCdcPosition(summary.source.type, checkpoint.cdc_position ?? checkpoint.cdc_start) : null,
      },
      runs: canSeeRowValues(user) ? runs : runs.map((r) => ({ ...r, error: maskRowValues(r.error) })),
    }
  })

  app.patch("/api/jobs/:id", async (req) => {
    const user = requireUser(req, "operator")
    const { id } = parseBody(uuidParam, req.params)
    const body = parseBody(
      z.object({
        name: z.string().trim().min(1).max(120).optional(),
        priority: z.number().int().min(-100).max(100).optional(),
        dependsOn: z.array(z.string().uuid()).optional().transform((ids) => (ids ? [...new Set(ids)] : ids)),
        scheduleCron: z.string().trim().max(100).nullable().optional(),
        settings: jobSettingsPatchSchema.optional(),
      }),
      req.body
    )
    const job = await getJob(id)
    if (body.dependsOn?.includes(id)) throw badRequest("Job tidak bisa bergantung pada dirinya sendiri")
    await checkDependencies(user, body.dependsOn ?? [])
    // dependencies outside the user's scope are not shown to them, so a form that sends back what it shows must not
    // drop them: they stay as they are
    let dependsOn = body.dependsOn
    if (dependsOn !== undefined && job.depends_on?.length) {
      const visible = await visibleJobIds(user, job.depends_on)
      if (visible) dependsOn = [...new Set([...dependsOn, ...job.depends_on.filter((d) => !visible.has(d))])]
    }
    if (body.scheduleCron) {
      await refreshAppSettings()
      const problem = cronProblem(body.scheduleCron)
      if (problem) throw badRequest(problem)
      if (job.mode !== "snapshot") throw badRequest("Jadwal hanya untuk job snapshot")
    }
    if (body.settings && job.status === "running") throw conflict("Pengaturan tidak bisa diubah saat job berjalan; jeda dulu")
    const settings = body.settings ? parseSettingsPatch(job.settings, body.settings) : null
    // only when newTables is being changed, so a job saved earlier with auto keeps its other settings editable
    const newTablesError = settings && body.settings && "newTables" in body.settings ? newTablesProblem(job.mode, settings.newTables) : null
    if (newTablesError) throw badRequest(newTablesError)
    const { rows } = await pool.query<JobRow>(
      `UPDATE jobs SET name = coalesce($2, name), priority = coalesce($3, priority), depends_on = coalesce($4, depends_on),
              schedule_cron = CASE WHEN $5::boolean THEN $6 ELSE schedule_cron END,
              next_run_at = CASE WHEN $5::boolean THEN $7::timestamptz ELSE next_run_at END,
              settings = coalesce($8, settings), updated_at = now()
        WHERE id = $1 RETURNING *`,
      [
        id,
        body.name ?? null,
        body.priority ?? null,
        dependsOn ?? null,
        body.scheduleCron !== undefined,
        body.scheduleCron || null,
        body.scheduleCron ? nextCronRun(body.scheduleCron).toISOString() : null,
        settings ? JSON.stringify(settings) : null,
      ]
    )
    await audit(user, "update_job", "job", id, body as Record<string, unknown>)
    return { job: (await summarize(rows, user))[0] }
  })

  const transition = async (
    req: import("fastify").FastifyRequest,
    action: "start" | "pause" | "resume" | "cancel" | "stop" | "restart-snapshot" | "use-latest-pipeline"
  ) => {
    const user = requireUser(req, "operator")
    const { id } = parseBody(uuidParam, req.params)
    const result = await withTransaction(async (c) => {
      const { rows } = await c.query<JobRow>("SELECT * FROM jobs WHERE id = $1 FOR UPDATE", [id])
      const job = rows[0]
      if (!job) throw notFound("Job tidak ditemukan")
      const s = job.status
      const set = async (sql: string, values: unknown[] = []) => {
        const res = await c.query<JobRow>(`UPDATE jobs SET ${sql}, updated_at = now() WHERE id = $1 RETURNING *`, [id, ...values])
        return res.rows[0]
      }
      switch (action) {
        case "start":
          if (["running", "queued"].includes(s)) throw conflict("Job sudah berjalan atau antre")
          if (s === "paused") return set("status = 'queued', queued_at = now(), desired_state = NULL, retry_count = 0, not_before = NULL")
          // a finished snapshot job, or a cancelled job, starts over
          return set(
            `status = 'queued', queued_at = now(), desired_state = NULL, error = NULL, retry_count = 0, not_before = NULL,
             restart_snapshot = (status IN ('cancelled', 'completed') OR restart_snapshot)`
          )
        case "resume":
          // a job waiting out its retry delay can be retried right away (keeps its retry count)
          if (s === "queued" && job.not_before && new Date(job.not_before) > new Date()) return set("not_before = NULL")
          if (s !== "paused" && s !== "failed") throw conflict("Hanya job yang dijeda, gagal, atau menunggu dicoba lagi yang bisa dilanjutkan")
          return set("status = 'queued', queued_at = now(), desired_state = NULL, retry_count = 0, not_before = NULL, error = NULL")
        case "pause":
          if (s === "running") return set("desired_state = 'pause'")
          if (s === "queued") return set("status = 'paused', desired_state = NULL")
          throw conflict("Hanya job yang berjalan atau antre yang bisa dijeda")
        case "cancel":
          if (s === "running") return set("desired_state = 'cancel'")
          if (["queued", "paused", "draft", "failed"].includes(s)) return set("status = 'cancelled', desired_state = NULL, finished_at = now()")
          throw conflict("Job ini sudah selesai atau dibatalkan")
        case "stop":
          if (job.mode === "snapshot") throw badRequest("Selesaikan CDC hanya untuk job CDC")
          if (s === "running") return set("desired_state = 'stop'")
          if (["queued", "paused", "failed"].includes(s)) return set("status = 'completed', desired_state = NULL, finished_at = now()")
          throw conflict("Job tidak sedang aktif")
        case "restart-snapshot":
          if (s === "running" || s === "queued") throw conflict("Jeda atau batalkan job dulu sebelum mengulang snapshot")
          if (job.mode === "cdc") throw badRequest("Job mode CDC saja tidak punya snapshot")
          return set("restart_snapshot = true, status = 'queued', queued_at = now(), error = NULL, retry_count = 0, not_before = NULL, desired_state = NULL")
        case "use-latest-pipeline": {
          if (s === "running" || s === "queued") throw conflict("Jeda job dulu sebelum memakai versi pipeline terbaru")
          const { rows: p } = await c.query("SELECT definition, version FROM pipelines WHERE id = $1", [job.pipeline_id])
          if (!p[0]) throw notFound("Pipeline tidak ditemukan")
          return set("definition = $2, pipeline_version = $3, restart_snapshot = (mode <> 'cdc')", [JSON.stringify(p[0].definition), p[0].version])
        }
      }
    })
    // resources of jobs cancelled/stopped while not running are cleaned here
    if ((action === "cancel" || action === "stop") && result.status !== "running") await cleanupJobResources(id)
    // CDC-only job on a new pipeline version: prepare CDC again (publication gets the new tables)
    // but keep the stream position so no change is lost.
    if (action === "use-latest-pipeline" && result.mode === "cdc") {
      await pool.query("UPDATE job_checkpoints SET cdc_start = NULL WHERE job_id = $1", [id])
    }
    await audit(user, `job_${action}`, "job", id)
    return { job: (await summarize([result], user))[0] }
  }

  app.post("/api/jobs/:id/start", (req) => transition(req, "start"))
  app.post("/api/jobs/:id/pause", (req) => transition(req, "pause"))
  app.post("/api/jobs/:id/resume", (req) => transition(req, "resume"))
  app.post("/api/jobs/:id/cancel", (req) => transition(req, "cancel"))
  app.post("/api/jobs/:id/stop", (req) => transition(req, "stop"))
  app.post("/api/jobs/:id/restart-snapshot", (req) => transition(req, "restart-snapshot"))
  app.post("/api/jobs/:id/use-latest-pipeline", (req) => transition(req, "use-latest-pipeline"))

  // Ulangi snapshot tabel terpilih (docs/rancangan/ulangi-tabel.md): the runner resets them at its next start; a running
  // job is stopped and queued again right away, any other job is queued.
  app.post("/api/jobs/:id/resnapshot-tables", async (req) => {
    const user = requireUser(req, "operator")
    const { id } = parseBody(uuidParam, req.params)
    const body = parseBody(z.object({ tables: z.array(z.string().min(1).max(500)).min(1, "Pilih minimal satu tabel").max(2000) }), req.body)
    const tables = [...new Set(body.tables)]
    const result = await withTransaction(async (c) => {
      const { rows } = await c.query<JobRow>("SELECT * FROM jobs WHERE id = $1 FOR UPDATE", [id])
      const job = rows[0]
      if (!job) throw notFound("Job tidak ditemukan")
      if (job.mode === "cdc") throw badRequest("Job mode CDC saja tidak punya snapshot untuk diulang")
      if (job.status === "draft") throw conflict("Job belum pernah dijalankan; jalankan job untuk menyalin semua tabel")
      // their CDC slot/stream is gone: continuing from the old checkpoint would lose changes
      if (job.status === "cancelled" || (job.status === "completed" && job.mode !== "snapshot"))
        throw conflict("Job ini sudah dibatalkan atau CDC-nya diselesaikan; sumber daya CDC di sumber sudah dihapus. Pakai \"Mulai\" untuk menyalin ulang semua tabel")
      const known = new Set(job.definition.tables.map((t) => t.source))
      const unknown = tables.filter((t) => !known.has(t))
      if (unknown.length) throw badRequest(`Tabel tidak ada di job ini: ${unknown.join(", ")}`)
      const queue =
        job.status === "running"
          ? "desired_state = CASE WHEN desired_state IS NULL THEN 'restart' ELSE desired_state END"
          : job.status === "queued"
            ? "desired_state = desired_state"
            : "status = 'queued', queued_at = now(), desired_state = NULL, error = NULL, retry_count = 0, not_before = NULL"
      const res = await c.query<JobRow>(
        `UPDATE jobs SET resnapshot_tables = ARRAY(SELECT DISTINCT unnest(resnapshot_tables || $2::text[])), ${queue}, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [id, tables]
      )
      return res.rows[0]
    })
    await jobLog(id, "info", `Ulangi snapshot diminta untuk ${tables.join(", ")}`, { tables, by: user.email })
    await audit(user, "job_resnapshot_tables", "job", id, { tables })
    return { job: (await summarize([result], user))[0] }
  })

  app.delete("/api/jobs/:id", async (req) => {
    const user = requireUser(req, "operator")
    const { id } = parseBody(uuidParam, req.params)
    const job = await getJob(id)
    if (job.status === "running" || job.status === "queued") throw conflict("Batalkan job dulu sebelum menghapus")
    const { rows } = await pool.query("SELECT id, name FROM jobs WHERE $1 = ANY(depends_on) AND status IN ('queued', 'running', 'paused', 'draft')", [id])
    if (rows.length) {
      // names only of the jobs this user may open
      const visible = await visibleJobIds(user, rows.map((r) => r.id))
      const shown = rows.filter((r) => visible === null || visible.has(r.id)).map((r) => r.name)
      const hidden = rows.length - shown.length
      throw conflict(`Job lain bergantung pada job ini: ${[...shown, ...(hidden ? [`${hidden} job lain di luar akses Anda`] : [])].join(", ")}`)
    }
    await cleanupJobResources(id)
    // jobs that waited for this one earlier (now finished) must not wait for a job that no longer exists when run again
    await pool.query("UPDATE jobs SET depends_on = array_remove(depends_on, $1::uuid), updated_at = now() WHERE $1::uuid = ANY(depends_on)", [id])
    await pool.query(longQuery("DELETE FROM jobs WHERE id = $1", [id]))
    await audit(user, "delete_job", "job", id, { name: job.name })
    return { ok: true }
  })

  app.get("/api/jobs/:id/logs", async (req) => {
    const user = requireUser(req)
    const seeValues = canSeeRowValues(user)
    const { id } = parseBody(uuidParam, req.params)
    const q = parseBody(
      z.object({ after: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(1000).default(200), level: z.string().optional(), search: z.string().max(200).optional() }),
      req.query
    )
    const values: unknown[] = [id, q.limit]
    let cond = ""
    if (q.after !== undefined) {
      values.push(q.after)
      cond += ` AND id > $${values.length}`
    }
    if (q.level) {
      values.push(q.level.split(","))
      cond += ` AND level = ANY($${values.length})`
    }
    // viewer: cari di pesan yang sudah disamarkan, supaya pencarian tidak bisa dipakai menebak nilai
    // operator/admin: juga di details; details::text adalah JSON, jadi kata juga dicari dalam bentuk JSON-nya (kutip, \)
    if (q.search?.trim() && seeValues) {
      const like = (t: string) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
      values.push(like(q.search.trim()), like(JSON.stringify(q.search.trim()).slice(1, -1)))
      cond += ` AND (message ILIKE $${values.length - 1} OR details::text ILIKE $${values.length})`
    }
    if (q.search?.trim() && !seeValues) values[1] = 1000
    const { rows } = await pool.query(
      `SELECT id, ts, level, message, details FROM job_logs WHERE job_id = $1${cond} ORDER BY id DESC LIMIT $2`,
      values
    )
    const logs = rows.map((r) => ({ ...r, id: Number(r.id), details: r.details ? toDisplay(decodeStorable(r.details)) : null }))
    if (seeValues) return { logs }
    const needle = q.search?.trim().toLowerCase()
    const masked = logs.map(redactLog)
    return { logs: needle ? masked.filter((l) => l.message.toLowerCase().includes(needle)).slice(0, q.limit) : masked, valuesHidden: true }
  })

  app.get("/api/jobs/:id/errors", async (req) => {
    const user = requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    const q = parseBody(
      z.object({
        status: z.enum(["open", "resolved", "ignored"]).default("open"),
        table: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
        offset: z.coerce.number().int().min(0).default(0),
      }),
      req.query
    )
    const values: unknown[] = [id, q.status, q.limit, q.offset]
    let cond = ""
    if (q.table) {
      values.push(q.table)
      cond = ` AND table_key = $${values.length}`
    }
    const { rows } = await pool.query(
      `SELECT id, table_key, stage, op, payload, error, attempts, status, created_at, updated_at
         FROM error_records WHERE job_id = $1 AND status = $2${cond} ORDER BY id LIMIT $3 OFFSET $4`,
      values
    )
    const { rows: count } = await pool.query(
      `SELECT count(*)::int AS n FROM error_records WHERE job_id = $1 AND status = $2${q.table ? " AND table_key = $3" : ""}`,
      q.table ? [id, q.status, q.table] : [id, q.status]
    )
    return {
      total: count[0].n,
      errors: rows.map((r) => {
        const rec = { ...r, id: Number(r.id), payload: toDisplay(decodeStorable(r.payload)) }
        return canSeeRowValues(user) ? rec : redactErrorRecord(rec)
      }),
    }
  })

  // QA Q11: target SQL for cutover (indexes, constraints, defaults, sequences), generated, never run by the app
  app.get("/api/jobs/:id/cutover", async (req) => {
    const user = requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    await assertJobAccess(user, id)
    return cutoverForJob(id)
  })

  app.post("/api/jobs/:id/errors/retry", async (req) => {
    const user = requireUser(req, "operator")
    const { id } = parseBody(uuidParam, req.params)
    const body = parseBody(z.object({ ids: z.union([z.array(z.number().int()), z.literal("all")]).default("all") }), req.body)
    const result = await retryErrorRecords(id, body.ids)
    await audit(user, "retry_errors", "job", id, result)
    return result
  })

  app.post("/api/jobs/:id/errors/ignore", async (req) => {
    const user = requireUser(req, "operator")
    const { id } = parseBody(uuidParam, req.params)
    const body = parseBody(z.object({ ids: z.union([z.array(z.number().int()), z.literal("all")]) }), req.body)
    const res =
      body.ids === "all"
        ? await pool.query("UPDATE error_records SET status = 'ignored', updated_at = now() WHERE job_id = $1 AND status = 'open'", [id])
        : await pool.query(
            "UPDATE error_records SET status = 'ignored', updated_at = now() WHERE job_id = $1 AND status = 'open' AND id = ANY($2::bigint[])",
            [id, body.ids]
          )
    await audit(user, "ignore_errors", "job", id, { count: res.rowCount })
    return { ignored: res.rowCount }
  })

  app.get("/api/jobs/:id/throughput", async (req) => {
    requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    const q = parseBody(z.object({ hours: z.coerce.number().int().min(1).max(24 * 30).default(24) }), req.query)
    const { rows } = await pool.query(
      `SELECT minute, rows_written::text AS written, rows_error::text AS errors, cdc_events::text AS cdc_events,
              lag_ms_max::text AS lag_ms_max, backlog_bytes_max::text AS backlog_bytes_max
         FROM job_throughput
        WHERE job_id = $1 AND minute > now() - make_interval(hours => $2) ORDER BY minute`,
      [id, q.hours]
    )
    return {
      points: rows.map((r) => ({
        minute: r.minute,
        written: Number(r.written),
        errors: Number(r.errors),
        cdcEvents: Number(r.cdc_events ?? 0),
        lagMs: r.lag_ms_max === null ? null : Number(r.lag_ms_max),
        backlogBytes: r.backlog_bytes_max === null ? null : Number(r.backlog_bytes_max),
      })),
    }
  })

  app.get("/api/jobs/:id/validations", async (req) => {
    const user = requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    const { rows } = await pool.query(
      `SELECT v.id, v.mode, v.status, v.sample_size, v.started_at, v.finished_at, v.summary, v.error, u.email AS created_by
         FROM validations v LEFT JOIN users u ON u.id = v.created_by WHERE v.job_id = $1 ORDER BY v.started_at DESC LIMIT 50`,
      [id]
    )
    return { validations: canSeeRowValues(user) ? rows : rows.map((v) => ({ ...v, error: maskRowValues(v.error) })) }
  })

  app.post("/api/jobs/:id/validations", async (req) => {
    const user = requireUser(req, "operator")
    const { id } = parseBody(uuidParam, req.params)
    const body = parseBody(
      z.object({ mode: z.enum(["count", "sample", "full"]).default("sample"), sampleSize: z.number().int().min(1).max(1000).default(200) }),
      req.body
    )
    await getJob(id)
    const { rows } = await pool.query("SELECT 1 FROM validations WHERE job_id = $1 AND status = 'running'", [id])
    if (rows.length) throw conflict("Validasi lain untuk job ini masih berjalan")
    const validationId = await runValidation(id, body.mode, body.sampleSize, user.id)
    await audit(user, "run_validation", "job", id, { mode: body.mode })
    return { id: validationId }
  })

  app.get("/api/validations/:id", async (req) => {
    const user = requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    const { rows } = await pool.query("SELECT * FROM validations WHERE id = $1", [id])
    if (!rows[0]) throw notFound("Validasi tidak ditemukan")
    if (canSeeRowValues(user)) return { validation: rows[0] }
    const v = rows[0]
    return { validation: { ...v, error: maskRowValues(v.error), results: redactValidationResults(v.results), valuesHidden: true } }
  })
}

/** Drops CDC resources (slot/publication) of a job that is not running. Best effort. */
export async function cleanupJobResources(jobId: string) {
  const { rows } = await pool.query("SELECT j.source_connection_id, c.resources FROM jobs j JOIN job_checkpoints c ON c.job_id = j.id WHERE j.id = $1", [jobId])
  const r = rows[0]
  if (!r || !r.resources || !Object.keys(r.resources).length) return
  try {
    const cfg = await getConnectionConfig(r.source_connection_id)
    await withConnector(cfg, (c) => c.cleanupCdc(r.resources))
    await pool.query("UPDATE job_checkpoints SET resources = '{}'::jsonb, cdc_start = NULL, cdc_position = NULL WHERE job_id = $1", [jobId])
  } catch {
    // the source may be unreachable; resources stay recorded so cleanup can be retried
  }
}

/**
 * Why a queued job waits for a worker: snapshot slots and CDC slots are separate (a streaming CDC job does not hold a
 * snapshot slot), so say which side is full across the live workers.
 */
async function slotWaitingReason(job: JobRow): Promise<string> {
  const { rows } = await pool.query<{ workers: number; slots: number; cdc_slots: number; running: number; running_cdc: number }>(
    `SELECT count(*)::int AS workers, COALESCE(sum(w.slots), 0)::int AS slots, COALESCE(sum(w.cdc_slots), 0)::int AS cdc_slots,
            (SELECT count(*) FROM jobs j JOIN workers w2 ON w2.id = j.worker_id
              WHERE j.status = 'running' AND w2.heartbeat_at > now() - interval '1 minute')::int AS running,
            (SELECT count(*) FROM jobs j JOIN workers w2 ON w2.id = j.worker_id
              WHERE j.status = 'running' AND w2.heartbeat_at > now() - interval '1 minute' AND ${streamingSql("j")})::int AS running_cdc
       FROM workers w WHERE w.heartbeat_at > now() - interval '1 minute'`
  )
  const r = rows[0]
  if (!r || r.workers === 0) return "Menunggu worker aktif (tidak ada worker yang berjalan)"
  const snapshotRunning = r.running - r.running_cdc
  if (r.running >= r.slots + r.cdc_slots) {
    return `Menunggu worker kosong (${r.running} job berjalan, batas ${r.slots} snapshot + ${r.cdc_slots} CDC)`
  }
  if (streamsFromStart(job)) {
    return `Menunggu slot CDC kosong (${r.running_cdc}/${r.cdc_slots} job CDC berjalan; naikkan WORKER_CDC_SLOTS bila perlu)`
  }
  return (
    `Menunggu slot snapshot kosong (${snapshotRunning}/${r.slots} job sedang snapshot` +
    (r.running_cdc ? `; ${r.running_cdc} job CDC berjalan di slot CDC terpisah` : "") +
    ")"
  )
}

/**
 * QA Q15: jobs on the same target database (same connection, or another connection to the same host, port and
 * database) that write a table of the same name. Two jobs writing one table overwrite each other's rows.
 */
export async function sharedTargetWarnings(
  targetConnectionId: string,
  def: PipelineDefinition,
  types: { sourceType: DbType; targetType: DbType },
  excludeJobId?: string
): Promise<string[]> {
  // target names after the bulk rules (table names need no source schema)
  const names = (raw: PipelineDefinition, t: { sourceType: DbType; targetType: DbType }) =>
    new Map(
      applyBulkRules(raw, t).definition.tables
        .filter((t) => t.enabled !== false && t.mode !== "embed")
        .map((t) => [`${(t.target.namespace ?? "").toLowerCase()}.${t.target.name.toLowerCase()}`, t.target.namespace ? `${t.target.namespace}.${t.target.name}` : t.target.name])
    )
  const mine = names(def, types)
  const { rows } = await pool.query<{ id: string; name: string; status: string; definition: PipelineDefinition; source_type: DbType; target_type: DbType }>(
    `SELECT j.id, j.name, j.status, j.definition, s.type AS source_type, c.type AS target_type FROM jobs j
       JOIN connections c ON c.id = j.target_connection_id
       JOIN connections s ON s.id = j.source_connection_id
       JOIN connections me ON me.id = $1
      WHERE (c.id = me.id OR (lower(c.host) = lower(me.host) AND c.port = me.port AND c.database = me.database AND c.type = me.type))
        AND j.status <> 'cancelled' AND ($2::uuid IS NULL OR j.id <> $2::uuid)`,
    [targetConnectionId, excludeJobId ?? null]
  )
  const out: string[] = []
  for (const j of rows) {
    const theirs = names(j.definition, { sourceType: j.source_type, targetType: j.target_type })
    const shared = [...mine.keys()].filter((k) => theirs.has(k)).map((k) => mine.get(k)!)
    if (shared.length)
      out.push(
        `Job "${j.name}" (${j.status}) juga menulis tabel target ${shared.join(", ")}. Dua job yang menulis tabel yang sama saling menimpa baris dan menghapus data milik job lain; pakai nama tabel target lain atau hentikan job itu.`
      )
  }
  return out
}
