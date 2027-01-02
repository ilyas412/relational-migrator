import crypto from "node:crypto"
import { pool } from "../db/pool.js"
import { log } from "../logger.js"
import type { Row } from "../core/canonical.js"
import { normalizeForCompare } from "../core/canonical.js"
import { compilePipeline, type CompiledTable } from "../core/compile.js"
import { mapRecord, mongoId, runProcessors } from "../core/transform.js"
import { evaluateQuality } from "../core/quality.js"
import { toDisplay } from "../core/serde.js"
import { createConnector, type Connector } from "../connectors/registry.js"
import { getConnection, getSchemaFor, toConfig } from "../connections/repo.js"
import { getJob } from "../jobs/repo.js"
import { emitEvent, jobRef } from "../notifications/service.js"
import { messages } from "../notifications/messages.js"

export type ValidationMode = "count" | "sample" | "full"

interface TableResult {
  table: string
  target: string
  status: "passed" | "failed" | "skipped" | "error"
  sourceCount: number | null
  targetCount: number | null
  compared: number
  mismatched: number
  missing: number
  extra: number
  notes: string[]
  examples: { key: unknown; column?: string; expected?: unknown; actual?: unknown; problem: string }[]
}

const noMetrics = { stage: () => ({ in: 0, out: 0, dropped: 0, errors: 0, ms: 0 }) }
const MAX_EXAMPLES = 25

function keyLabel(t: CompiledTable, row: Row): unknown {
  return toDisplay(Object.fromEntries(t.identityColumns.map((c) => [c, row[c]])))
}

const qualityCounter = () => ({ in: 0, errors: 0 })

/**
 * Whether a source/target count difference is acceptable. A filter keeps its old tolerance (either way); a quality rule
 * that rejects rows explains only fewer target rows, never more.
 */
export function countsAcceptable(sourceCount: number | null, targetCount: number | null, why: { filter: boolean; rejects: boolean }): boolean {
  if (sourceCount === targetCount || why.filter) return true
  return why.rejects && sourceCount !== null && targetCount !== null && targetCount < sourceCount
}

/**
 * Expected target row (what the pipeline writes) for a source row; null when filtered out or rejected by a quality
 * rule (the job sends that row to Baris gagal on purpose, so it is not missing from the target).
 */
export function expectedFor(t: CompiledTable, row: Row): Row | null {
  const rec = runProcessors(t, { ...row }, noMetrics)
  if (!rec) return null
  if (t.quality.length && evaluateQuality(t.quality, rec, qualityCounter)) return null
  return mapRecord(t, rec)
}

/** Oracle stores '' as NULL: when it is a side of the comparison, an empty string equals NULL. */
function norm(value: unknown, type: Parameters<typeof normalizeForCompare>[1], emptyNull: boolean): string {
  return normalizeForCompare(value === undefined || (emptyNull && value === "") ? null : value, type)
}

function compareRow(t: CompiledTable, expected: Row, actual: Row, emptyNull = false): { column: string; expected: unknown; actual: unknown }[] {
  const diffs: { column: string; expected: unknown; actual: unknown }[] = []
  for (const col of t.columns) {
    if (col.target === "_id") continue
    const e = expected[col.target]
    if (e === undefined) continue
    const a = actual[col.target]
    const type = col.type
    if (norm(e, type, emptyNull) !== norm(a, type, emptyNull)) {
      diffs.push({ column: col.target, expected: toDisplay(e), actual: toDisplay(a) })
    }
  }
  return diffs
}

async function countTarget(t: CompiledTable, target: Connector): Promise<number> {
  if (t.embed) {
    if (!target.countEmbedded) throw new Error("Target tidak mendukung hitung embed")
    return target.countEmbedded(t.embed.parent.plan!.name, t.embed.config.field, t.embed.config.kind)
  }
  return target.countRows(t.plan!)
}

async function readTargetRows(t: CompiledTable, target: Connector, expected: { key: Row; row: Row }[]): Promise<Map<string, Row>> {
  const out = new Map<string, Row>()
  if (!expected.length) return out
  const keyNames = t.keyTargets.map((k) => k.target)
  const keyId = (r: Row) => keyNames.map((k) => normalizeForCompare(r[k], t.keyTargets.find((x) => x.target === k)?.type)).join("|")
  if (t.embed) {
    const rows = await target.readEmbedded!(
      t.embed.parent.plan!.name,
      t.embed.config.field,
      keyNames,
      expected.map((e) => Object.fromEntries(keyNames.map((k) => [k, e.row[k]])))
    )
    for (const r of rows) out.set(keyId(r), r)
    return out
  }
  if (t.targetType === "mongodb") {
    const ids = expected.map((e) => ({ _id: mongoId(t, e.key) }))
    const rows = await target.readTargetByKeys(t.plan!, ["_id"], ids)
    for (const r of rows) out.set(keyId(r), r)
    return out
  }
  const rows = await target.readTargetByKeys(
    t.plan!,
    keyNames,
    expected.map((e) => Object.fromEntries(keyNames.map((k) => [k, e.row[k]])))
  )
  for (const r of rows) out.set(keyId(r), r)
  return out
}

async function compareBatch(t: CompiledTable, target: Connector, sourceRows: Row[], res: TableResult) {
  const expected: { key: Row; row: Row; source: Row }[] = []
  for (const r of sourceRows) {
    let exp: Row | null
    try {
      exp = expectedFor(t, r)
    } catch (err) {
      res.mismatched++
      if (res.examples.length < MAX_EXAMPLES) res.examples.push({ key: keyLabel(t, r), problem: `Baris tidak bisa dipetakan: ${(err as Error).message}` })
      continue
    }
    if (!exp) continue // filtered out by the pipeline
    expected.push({ key: Object.fromEntries(t.identityColumns.map((c) => [c, r[c]])), row: exp, source: r })
  }
  const actual = await readTargetRows(t, target, expected)
  const keyNames = t.keyTargets.map((k) => k.target)
  for (const e of expected) {
    res.compared++
    const id = keyNames.map((k) => normalizeForCompare(e.row[k], t.keyTargets.find((x) => x.target === k)?.type)).join("|")
    const a = actual.get(id)
    if (!a) {
      res.missing++
      if (res.examples.length < MAX_EXAMPLES) res.examples.push({ key: keyLabel(t, e.source), problem: "Baris tidak ada di target" })
      continue
    }
    const diffs = compareRow(t, e.row, a, target.type === "oracle")
    if (diffs.length) {
      res.mismatched++
      for (const d of diffs) {
        if (res.examples.length >= MAX_EXAMPLES) break
        res.examples.push({ key: keyLabel(t, e.source), column: d.column, expected: d.expected, actual: d.actual, problem: "Nilai berbeda" })
      }
    }
  }
}

/** Multiset comparison for tables without a key: hash every row on both sides. */
async function compareMultiset(t: CompiledTable, source: Connector, target: Connector, batchSize: number, res: TableResult) {
  const counts = new Map<string, number>()
  const cols = t.columns.map((c) => ({ name: c.target, type: c.type }))
  const emptyNull = source.type === "oracle" || target.type === "oracle"
  const hashRow = (r: Row) =>
    crypto
      .createHash("sha256")
      .update(cols.map((c) => norm(r[c.name], c.type, emptyNull)).join("|"))
      .digest("hex")
  const reader = await source.openTableReader(t.source, [], { consistent: false, readers: 1 })
  try {
    await reader.readChunk(
      { id: "v", lower: null, upper: null, lastKey: null, done: false, rowsRead: 0 },
      batchSize,
      async (rows) => {
        for (const r of rows) {
          const exp = expectedFor(t, r)
          if (!exp) continue
          const h = hashRow(exp)
          counts.set(h, (counts.get(h) ?? 0) + 1)
          res.compared++
        }
      },
      new AbortController().signal
    )
  } finally {
    await reader.close()
  }
  await target.scanAll(t.plan!, batchSize, async (rows) => {
    for (const r of rows) {
      const h = hashRow(r)
      const n = counts.get(h) ?? 0
      if (n > 0) counts.set(h, n - 1)
      else res.extra++
    }
  })
  for (const n of counts.values()) res.missing += n
  if (res.missing || res.extra) {
    res.examples.push({ key: null, problem: `${res.missing} baris sumber tidak ditemukan di target, ${res.extra} baris target tidak ada di sumber` })
  }
}

async function validateTable(
  t: CompiledTable,
  source: Connector,
  target: Connector,
  mode: ValidationMode,
  sampleSize: number,
  cdcRunning: boolean
): Promise<TableResult> {
  const res: TableResult = {
    table: t.key,
    target: t.embed ? `${t.embed.parent.plan!.name}.${t.embed.config.field}` : t.plan!.name,
    status: "passed",
    sourceCount: null,
    targetCount: null,
    compared: 0,
    mismatched: 0,
    missing: 0,
    extra: 0,
    notes: [],
    examples: [],
  }
  const rejects = t.quality.some((q) => q.action !== "log")
  const filter = t.processors.some((p) => p.kind === "filter")
  // rows left out on purpose (filter, or a quality rule sending them to Baris gagal)
  const hasFilter = rejects || filter
  if (cdcRunning) res.notes.push("CDC sedang berjalan: selisih kecil bisa terjadi karena data masih berubah.")
  try {
    res.sourceCount = await source.countRows(t.source)
    if (t.targetType === "mongodb" && !t.hasKey && t.strategy === "appendOnly") res.notes.push("Append-only: target bisa berisi baris lama")
    res.targetCount = await countTarget(t, target)
    for (const a of t.arrays) {
      const n = await target.countRows(a.plan)
      res.notes.push(`Tabel anak ${a.plan.name}: ${n} baris`)
    }
    const countsOk = countsAcceptable(res.sourceCount, res.targetCount, { filter, rejects })
    if (filter) res.notes.push("Tabel punya filter: jumlah baris target memang bisa lebih sedikit.")
    if (rejects)
      res.notes.push("Tabel punya aturan kualitas yang menolak baris: baris yang melanggar ada di Baris gagal, bukan di target, jadi jumlah baris target bisa lebih sedikit.")

    if (mode === "count") {
      if (!countsOk) res.status = "failed"
      return res
    }
    if (!t.hasKey) {
      if (mode === "full") await compareMultiset(t, source, target, 1000, res)
      else res.notes.push("Tabel tanpa kunci hanya bisa dibandingkan penuh (mode full).")
    } else if (mode === "sample") {
      // QA Q14: rows picked at random across the whole key range (the first N in key order missed every change
      // past them); a source without random sampling falls back to the first N
      const rows = source.sampleRandom
        ? await source.sampleRandom(t.source, Math.min(sampleSize, 1000), res.sourceCount ?? t.source.estimatedRows)
        : await source.sampleRows(t.source, Math.min(sampleSize, 1000))
      if (!source.sampleRandom) res.notes.push("Sampel diambil dari baris pertama menurut kunci (sumber ini belum mendukung sampel acak).")
      await compareBatch(t, target, rows, res)
    } else {
      const reader = await source.openTableReader(t.source, t.identityColumns, { consistent: false, readers: 1 })
      try {
        await reader.readChunk(
          { id: "v", lower: null, upper: null, lastKey: null, done: false, rowsRead: 0 },
          1000,
          async (rows) => compareBatch(t, target, rows, res),
          new AbortController().signal
        )
      } finally {
        await reader.close()
      }
      // QA Q13: target rows with no source counterpart (extra rows, rows the filter should have left out) were not
      // counted. Every source row that passes the pipeline was looked up: whatever the target holds beyond those
      // found is an orphan.
      const found = res.compared - res.missing
      const orphans = (res.targetCount ?? 0) - found
      if (orphans > 0) {
        res.extra += orphans
        if (res.examples.length < MAX_EXAMPLES)
          res.examples.push({ key: null, problem: `${orphans} baris di target tidak punya pasangan di sumber${hasFilter ? " (baris tambahan, atau baris yang seharusnya tersaring filter atau ditolak aturan kualitas)" : ""}` })
      }
    }
    const bad = res.mismatched + res.missing + res.extra
    if (bad > 0 || (!countsOk && mode === "full")) res.status = "failed"
    else if (!countsOk) {
      res.status = "failed"
      res.notes.push("Jumlah baris berbeda walaupun sampel cocok.")
    }
  } catch (err) {
    res.status = "error"
    res.notes.push(`Validasi gagal dijalankan: ${(err as Error).message}`)
  }
  return res
}

/** Runs a validation for a job and stores the report. Returns the validation id. */
async function notifyValidation(jobId: string, v: Parameters<typeof messages.validationFailed>[1]) {
  try {
    const job = await jobRef(jobId)
    if (job) await emitEvent(messages.validationFailed(job, v))
  } catch (err) {
    log.warn("notifikasi validasi gagal dicatat", { jobId, err: (err as Error).message })
  }
}

export async function runValidation(jobId: string, mode: ValidationMode, sampleSize: number, userId: string | null): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO validations(job_id, mode, sample_size, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
    [jobId, mode, mode === "sample" ? sampleSize : null, userId]
  )
  const id = rows[0].id as string
  void (async () => {
    let source: Connector | null = null
    let target: Connector | null = null
    try {
      const job = await getJob(jobId)
      const sourceRow = await getConnection(job.source_connection_id)
      const targetRow = await getConnection(job.target_connection_id)
      source = createConnector(toConfig(sourceRow))
      target = createConnector(toConfig(targetRow))
      const schema = (await getSchemaFor(job.source_connection_id, job.definition.tables.map((t) => t.source))).tables
      const compiled = compilePipeline(job.definition, schema, sourceRow.type, target)
      if (compiled.errors.length) throw new Error(compiled.errors.map((e) => e.message).join("; "))
      // relational targets need the plans registered to read with the right types
      ;(target as unknown as { registerPlans?: (p: unknown) => void }).registerPlans?.(compiled.plans)
      const cdcRunning = job.status === "running" && job.mode !== "snapshot"
      const results: TableResult[] = []
      for (const t of compiled.tables) {
        results.push(await validateTable(t, source, target, mode, sampleSize, cdcRunning))
        await pool.query("UPDATE validations SET results = $2 WHERE id = $1", [id, JSON.stringify(results)])
      }
      const failed = results.filter((r) => r.status === "failed").length
      const errored = results.filter((r) => r.status === "error").length
      const summary = {
        tables: results.length,
        passed: results.filter((r) => r.status === "passed").length,
        failed,
        errored,
        compared: results.reduce((a, r) => a + r.compared, 0),
        mismatched: results.reduce((a, r) => a + r.mismatched + r.missing + r.extra, 0),
      }
      const status = errored ? "error" : failed ? "failed" : "passed"
      await pool.query(
        `UPDATE validations SET status = $2, finished_at = now(), summary = $3, results = $4 WHERE id = $1`,
        [id, status, JSON.stringify(summary), JSON.stringify(results)]
      )
      const countDiffs = results.filter((r) => r.status === "failed" && r.sourceCount !== r.targetCount).length
      if (status !== "passed") await notifyValidation(jobId, { id, mode, status, summary, countDiffs })
    } catch (err) {
      log.warn("validasi gagal", { jobId, err: (err as Error).message })
      await pool.query(`UPDATE validations SET status = 'error', finished_at = now(), error = $2 WHERE id = $1`, [
        id,
        (err as Error).message,
      ])
      await notifyValidation(jobId, { id, mode, status: "error", error: (err as Error).message })
    } finally {
      await source?.close().catch(() => {})
      await target?.close().catch(() => {})
    }
  })()
  return id
}
