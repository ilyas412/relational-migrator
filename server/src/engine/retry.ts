import { pool } from "../db/pool.js"
import { compilePipeline } from "../core/compile.js"
import { transformEvents } from "../core/transform.js"
import { decodeStorable } from "../core/serde.js"
import { createConnector } from "../connectors/registry.js"
import type { ChangeEvent } from "../connectors/types.js"
import { getConnection, getSchemaFor, toConfig } from "../connections/repo.js"
import { getJob } from "../jobs/repo.js"
import { JobMetrics, PgKeyMap, jobLog } from "./support.js"

/**
 * Re-applies stored error records through the CURRENT job definition (fix the mapping or the
 * data first, then retry). Successful records are marked resolved.
 */
export async function retryErrorRecords(jobId: string, ids: number[] | "all"): Promise<{ retried: number; resolved: number; failed: number }> {
  const job = await getJob(jobId)
  const { rows } = await pool.query(
    ids === "all"
      ? "SELECT id, table_key, payload FROM error_records WHERE job_id = $1 AND status = 'open' ORDER BY id LIMIT 5000"
      : "SELECT id, table_key, payload FROM error_records WHERE job_id = $1 AND status = 'open' AND id = ANY($2::bigint[]) ORDER BY id",
    ids === "all" ? [jobId] : [jobId, ids]
  )
  if (!rows.length) return { retried: 0, resolved: 0, failed: 0 }
  const sourceRow = await getConnection(job.source_connection_id)
  const targetRow = await getConnection(job.target_connection_id)
  const target = createConnector(toConfig(targetRow))
  let resolved = 0
  let failed = 0
  try {
    const schema = (await getSchemaFor(job.source_connection_id, job.definition.tables.map((t) => t.source))).tables
    const compiled = compilePipeline(job.definition, schema, sourceRow.type, target)
    if (compiled.errors.length) throw new Error(`Pemetaan tidak valid: ${compiled.errors.map((e) => e.message).join("; ")}`)
    await target.ensureTables(compiled.plans)
    const metrics = new JobMetrics()
    const keyMap = new PgKeyMap(jobId)
    for (const r of rows) {
      const t = compiled.byKey.get(r.table_key)
      let error: string | null = null
      if (!t) error = "Tabel tidak lagi ada di pipeline"
      else {
        try {
          const event = decodeStorable(r.payload) as ChangeEvent
          const res = await transformEvents(t, [event], { phase: "cdc", metrics, keyMap })
          if (res.errors.length) error = res.errors[0].message
          else {
            await target.write(res.ops.map((o) => o.op))
            await keyMap.flush()
          }
        } catch (err) {
          error = (err as Error).message
        }
      }
      if (error) {
        failed++
        await pool.query("UPDATE error_records SET attempts = attempts + 1, error = $2, updated_at = now() WHERE id = $1", [r.id, error])
      } else {
        resolved++
        await pool.query("UPDATE error_records SET attempts = attempts + 1, status = 'resolved', updated_at = now() WHERE id = $1", [r.id])
      }
    }
    if (resolved) {
      await pool.query(
        `UPDATE job_tables jt SET rows_error = GREATEST(0, rows_error - x.n), rows_written = rows_written + x.n
           FROM (SELECT table_key, count(*) AS n FROM error_records WHERE job_id = $1 AND id = ANY($2::bigint[]) AND status = 'resolved' GROUP BY table_key) x
          WHERE jt.job_id = $1 AND jt.table_key = x.table_key`,
        [jobId, rows.map((r) => r.id)]
      )
    }
    await jobLog(jobId, "info", `Coba ulang error records: ${resolved} berhasil, ${failed} masih gagal`)
  } finally {
    await target.close().catch(() => {})
  }
  return { retried: rows.length, resolved, failed }
}
