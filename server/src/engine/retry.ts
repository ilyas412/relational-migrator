import { pool } from "../db/pool.js"
import { compilePipeline, type CompiledTable } from "../core/compile.js"
import { normalizeForCompare, type Row } from "../core/canonical.js"
import { sourceKeyOf, transformEvents } from "../core/transform.js"
import { decodeStorable } from "../core/serde.js"
import { createConnector } from "../connectors/registry.js"
import type { ChangeEvent } from "../connectors/types.js"
import { getConnection, getSchemaFor, toConfig } from "../connections/repo.js"
import { getJob } from "../jobs/repo.js"
import { JobMetrics, PgKeyMap, jobLog } from "./support.js"

/** Key of a row as a stable string. */
const keyString = (cols: string[], row: Row) => JSON.stringify(cols.map((c) => normalizeForCompare(row[c])))

/**
 * Re-applies stored error records through the CURRENT job definition (fix the mapping or the data first, then retry).
 *
 * QA Q5: the stored event is a past state; replaying it overwrote newer changes CDC had applied meanwhile and revived
 * rows deleted since. A table with a key now gets the row's CURRENT state from the source (deleted in the target when
 * it is gone at the source), once per key however many errors that key has; the state is read again after writing
 * until it is stable, so a change CDC applies at the same moment is not overwritten. A table without a key replays
 * the stored change only while it still holds at the source (the row still exists for an insert, is gone for a delete).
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
  const source = createConnector(toConfig(sourceRow))
  const target = createConnector(toConfig(targetRow))
  let resolved = 0
  let failed = 0
  const outcome = new Map<number, string | null>() // record id → error (null = resolved)
  try {
    const schema = (await getSchemaFor(job.source_connection_id, job.definition.tables.map((t) => t.source))).tables
    const compiled = compilePipeline(job.definition, schema, sourceRow.type, target)
    if (compiled.errors.length) throw new Error(`Pemetaan tidak valid: ${compiled.errors.map((e) => e.message).join("; ")}`)
    await target.ensureTables(compiled.plans)
    const metrics = new JobMetrics()
    const keyMap = new PgKeyMap(jobId)
    const apply = async (t: CompiledTable, events: ChangeEvent[]) => {
      const res = await transformEvents(t, events, { phase: "cdc", metrics, keyMap })
      if (res.errors.length) throw new Error(res.errors[0].message)
      await target.write(res.ops.map((o) => o.op))
      await keyMap.flush()
    }

    // records grouped per table and key: one current state settles every error of that key
    const groups = new Map<string, { t: CompiledTable | undefined; tableKey: string; keys: Row[]; ids: number[]; event: ChangeEvent | null; error?: string }>()
    for (const r of rows) {
      const t = compiled.byKey.get(r.table_key)
      let event: ChangeEvent | null = null
      try {
        event = decodeStorable(r.payload) as ChangeEvent
      } catch (err) {
        outcome.set(r.id, `Data baris gagal tidak bisa dibaca: ${(err as Error).message}`)
        continue
      }
      if (!t) {
        outcome.set(r.id, "Tabel tidak lagi ada di pipeline")
        continue
      }
      if (!t.hasKey || !t.identityColumns.length) {
        groups.set(`id:${r.id}`, { t, tableKey: r.table_key, keys: [], ids: [r.id], event })
        continue
      }
      // an update that changed the key concerns the old and the new key
      const keys: Row[] = []
      const old = sourceKeyOf(t, { ...event, after: undefined })
      const now = event.after ? sourceKeyOf(t, { ...event, key: undefined, before: undefined }) : null
      for (const k of [old, now]) if (k && !keys.some((x) => keyString(t.identityColumns, x) === keyString(t.identityColumns, k))) keys.push(k)
      if (!keys.length) {
        outcome.set(r.id, "Kunci baris tidak diketahui; tidak bisa dibaca ulang dari sumber")
        continue
      }
      for (const k of keys) {
        const g = `${r.table_key}\u0000${keyString(t.identityColumns, k)}`
        const cur = groups.get(g) ?? { t, tableKey: r.table_key, keys: [k], ids: [] as number[], event: null }
        cur.ids.push(r.id)
        groups.set(g, cur)
      }
    }

    for (const g of groups.values()) {
      const t = g.t!
      let error: string | null = null
      try {
        if (g.keys.length) {
          const cols = t.identityColumns
          const key = g.keys[0]
          let written: string | null = null
          for (let round = 0; round < 5; round++) {
            const [row] = await source.readByKeys(t.source, cols, [cols.map((c) => key[c])])
            const state = row ? JSON.stringify(Object.keys(row).sort().map((c) => [c, normalizeForCompare(row[c])])) : "deleted"
            if (state === written) break
            await apply(t, [row ? { op: "update", tableKey: t.key, after: row, key } : { op: "delete", tableKey: t.key, key }])
            written = state
          }
        } else if (g.event) {
          // no key: the stored change is replayed only while it still holds at the source
          const ev = g.event
          const row = ev.op === "delete" ? (ev.before ?? ev.key) : ev.after
          if (!row) throw new Error("Data baris gagal tidak lengkap")
          const cols = Object.keys(row).filter((c) => row[c] !== undefined && row[c] !== null && t.source.columns.some((x) => x.name === c))
          const present = (await source.readByKeys(t.source, cols, [cols.map((c) => row[c])])).length > 0
          const holds = ev.op === "delete" ? !present : present
          if (holds) await apply(t, [ev])
          else await jobLog(jobId, "info", `Baris gagal #${g.ids[0]} (${t.key}) tidak diterapkan: sumber sudah berubah sejak itu dan perubahannya sudah direplikasi`)
        }
      } catch (err) {
        error = (err as Error).message
      }
      for (const id of g.ids) {
        // a record touching two keys is resolved only when both are
        if (error) outcome.set(id, error)
        else if (!outcome.has(id)) outcome.set(id, null)
      }
    }

    for (const r of rows) {
      const error = outcome.has(r.id) ? outcome.get(r.id)! : "tidak diproses"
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
    await jobLog(jobId, "info", `Coba ulang Baris gagal: ${resolved} berhasil, ${failed} masih gagal`)
  } finally {
    await target.close().catch(() => {})
    await source.close().catch(() => {})
  }
  return { retried: rows.length, resolved, failed }
}
