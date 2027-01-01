import crypto from "node:crypto"
import type { Row } from "./canonical.js"
import { coerce, normalizeForCompare, normalizeRecord, toPlainJson } from "./canonical.js"
import type { CompiledTable, ResolvedColumn } from "./compile.js"
import { readPath, splitPath, deletePath } from "./paths.js"
import { QUALITY_STAGE, evaluateQuality } from "./quality.js"
import { toBson } from "../connectors/mongodb/types.js"
import type { ChangeEvent, WriteOp } from "../connectors/types.js"

export interface StageCounter {
  in: number
  out: number
  dropped: number
  errors: number
  ms: number
}

export interface StageMetrics {
  stage(tableKey: string, stageId: string): StageCounter
}

/** Occurrence counters for row-hash identities written to MongoDB. */
export interface KeyMapStore {
  next(tableKey: string, hash: string): Promise<number>
  release(tableKey: string, hash: string): Promise<number | null>
}

export interface TransformContext {
  phase: "snapshot" | "cdc"
  metrics: StageMetrics
  keyMap?: KeyMapStore
  /** fullRefresh copies are written into the shadow table. */
  useShadow?: boolean
}

export interface TransformError {
  eventIndex: number
  stage: string
  message: string
}

export interface TransformResult {
  ops: { op: WriteOp; eventIndex: number }[]
  errors: TransformError[]
  dropped: number
  ignored: number
}

class StageError extends Error {
  constructor(
    public readonly stage: string,
    message: string
  ) {
    super(message)
  }
}

export function rowHash(table: CompiledTable, row: Row): string {
  return crypto.createHash("sha256").update(normalizeRecord(row, table.hashColumns)).digest("hex").slice(0, 40)
}

/** Converts one value for the target column (canonical for relational, BSON for MongoDB). */
export function convertValue(table: CompiledTable, col: ResolvedColumn, value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (table.targetType === "mongodb") {
    return toBson(value, col.type, { precision: col.precision, scale: col.scale, elementType: col.elementType })
  }
  // MongoDB field with mixed types mapped to a JSON column: a BSON string is a JSON string value, not JSON text
  // to parse (otherwise every plain string in that field would be rejected as "not valid JSON")
  if (table.sourceType === "mongodb" && (col.type ?? "json") === "json" && typeof value === "string") return value
  return coerce(value, col.type ?? "json", {
    length: col.length,
    precision: col.precision,
    scale: col.scale,
    elementType: col.elementType,
  })
}

function convertOrThrow(table: CompiledTable, col: ResolvedColumn, value: unknown): unknown {
  try {
    return convertValue(table, col, value)
  } catch (err) {
    throw new StageError("mapping", `Kolom ${col.source} → ${col.target}: ${(err as Error).message}`)
  }
}

/** Runs processors; returns null when filtered out. */
export function runProcessors(table: CompiledTable, row: Row, metrics: StageMetrics): Row | null {
  let rec: Row | null = row
  for (const p of table.processors) {
    const counter = metrics.stage(table.key, p.id)
    counter.in++
    const t0 = performance.now()
    try {
      rec = p.apply(rec)
    } catch (err) {
      counter.errors++
      throw new StageError(p.id, `${p.label}: ${(err as Error).message}`)
    } finally {
      counter.ms += performance.now() - t0
    }
    if (rec === null) {
      counter.dropped++
      return null
    }
    counter.out++
  }
  return rec
}

/** Maps a processed source record to target columns (undefined values = not sent / unchanged). */
export function mapRecord(table: CompiledTable, rec: Row): Row {
  const out: Row = {}
  const sourceIsMongo = table.sourceType === "mongodb"
  const targetIsMongo = table.targetType === "mongodb"
  let base: Row | null = null
  if (sourceIsMongo && targetIsMongo && table.mapping.keepUnmapped) {
    base = rec
    for (const m of table.mapping.columns) base = deletePath(base, m.source)
  }
  for (const col of table.columns) {
    const hasOwn = Object.prototype.hasOwnProperty.call(rec, col.source)
    const v = readPath(rec, col.source)
    if (v === undefined) {
      if (hasOwn) out[col.target] = undefined // pgoutput: unchanged TOAST value
      else if (!targetIsMongo) out[col.target] = null
      continue
    }
    out[col.target] = convertOrThrow(table, col, v)
  }
  if (table.mapping.extraColumn) {
    const consumed = new Set<string>()
    for (const m of table.mapping.columns) consumed.add(splitPath(m.source)[0])
    for (const a of table.mapping.arrayTables) consumed.add(splitPath(a.field)[0])
    const extra: Row = {}
    for (const [k, v] of Object.entries(rec)) if (!consumed.has(k)) extra[k] = v
    out[table.mapping.extraColumn] = Object.keys(extra).length ? toPlainJson(extra) : null
  }
  return base ? { ...base, ...out } : out
}

/** Target key (relational) from source key values. */
function targetKey(table: CompiledTable, source: Row): Row {
  const key: Row = {}
  table.identityColumns.forEach((c, i) => {
    const col = table.keyTargets[i]
    const v = source[c]
    if (v === null || v === undefined) throw new StageError("mapping", `Nilai kunci ${c} kosong`)
    key[col.target] = convertOrThrow(table, col, v)
  })
  return key
}

/** MongoDB _id from source key values: single key → the value, composite → sub-document. */
export function mongoId(table: CompiledTable, source: Row): unknown {
  const key = targetKey(table, source)
  const names = table.keyTargets.map((k) => k.target)
  if (names.length === 1) return key[names[0]]
  return key
}

function parentIdOf(table: CompiledTable, row: Row): unknown {
  const embed = table.embed!
  const parentValues: Row = {}
  for (const f of embed.fk) {
    const v = row[f.childColumn]
    if (v === null || v === undefined) throw new StageError("mapping", `Kolom foreign key ${f.childColumn} kosong; baris tidak bisa di-embed`)
    parentValues[f.parentKey.source] = v
  }
  return mongoId(embed.parent, parentValues)
}

function elementKeyOf(table: CompiledTable, row: Row): Row {
  return targetKey(table, row)
}

export function sourceKeyOf(table: CompiledTable, ev: ChangeEvent): Row | null {
  const src = ev.key ?? ev.before ?? ev.after
  if (!src) return null
  const out: Row = {}
  for (const c of table.identityColumns) {
    if (src[c] === undefined) {
      const fallback = ev.before?.[c] ?? ev.after?.[c]
      if (fallback === undefined) return null
      out[c] = fallback
    } else out[c] = src[c]
  }
  return out
}

function childRows(table: CompiledTable, rec: Row, parentKey: unknown): { table: string; parentKey: Row; rows: Row[] }[] {
  return table.arrays.map((a) => {
    const arr = readPath(rec, a.config.field)
    const rows: Row[] = []
    if (Array.isArray(arr)) {
      arr.forEach((el, idx) => {
        const r: Row = { [a.parentKey.target]: parentKey, [a.config.indexColumn]: idx }
        for (const col of a.columns) {
          const v = col.source === "$value" ? el : el && typeof el === "object" && !Array.isArray(el) ? readPath(el as Row, col.source) : undefined
          r[col.target] = v === undefined ? null : convertOrThrow(table, col, v)
        }
        rows.push(r)
      })
    }
    return { table: a.plan.id, parentKey: { [a.parentKey.target]: parentKey }, rows }
  })
}

/** Aturan kualitas: dinilai sesudah processor, sebelum pemetaan; dipanggil hanya bila tabel punya aturan. */
function checkQuality(table: CompiledTable, rec: Row, metrics: StageMetrics) {
  const rejected = evaluateQuality(table.quality, rec, (r) => metrics.stage(table.key, r.stageId))
  if (rejected) throw new StageError(QUALITY_STAGE, rejected)
}

/**
 * Turns change events of one table into target write operations.
 * Errors are collected per event (the record goes to error records); other events continue.
 */
export async function transformEvents(table: CompiledTable, events: ChangeEvent[], ctx: TransformContext): Promise<TransformResult> {
  const result: TransformResult = { ops: [], errors: [], dropped: 0, ignored: 0 }
  const mapping = ctx.metrics.stage(table.key, "mapping")
  const strategy = table.strategy
  const targetIsMongo = table.targetType === "mongodb"
  const planId = ctx.useShadow && table.shadowPlan ? table.shadowPlan.id : table.plan?.id
  const keyCols = table.keyTargets.map((k) => k.target)

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    const emit = (op: WriteOp) => result.ops.push({ op, eventIndex: i })
    // riwayat perubahan: baris sesudah (termapping) dan apakah event ini diterapkan tanpa galat
    let histAfter: Row | null = null
    let failed = false
    const opsBefore = result.ops.length
    try {
      // fullRefresh tables are copied by snapshot; CDC events are ignored.
      if (strategy === "fullRefresh" && ctx.phase === "cdc") {
        result.ignored++
        continue
      }

      const processed = (row: Row) => runProcessors(table, row, ctx.metrics)

      const emitDeleteForKey = (srcKey: Row) => {
        if (table.embed) {
          const elementKey = elementKeyOf(table, srcKey)
          if (table.embed.config.kind === "array") emit({ kind: "embedArrayPull", table: table.embed.parent.plan!.id, field: table.embed.config.field, elementKey })
          else emit({ kind: "embedObjectUnset", table: table.embed.parent.plan!.id, field: table.embed.config.field, elementKey })
          return
        }
        if (targetIsMongo) emit({ kind: "deleteDoc", table: planId!, id: mongoId(table, srcKey) })
        else {
          emit({ kind: "delete", table: planId!, key: targetKey(table, srcKey) })
          for (const a of table.arrays) emit({ kind: "deleteChildren", table: a.plan.id, parentKey: { [a.parentKey.target]: targetKey(table, srcKey)[keyCols[0]] } })
        }
      }

      // --- rows without a key: rowHash / appendOnly ---------------------------------
      if (!table.hasKey) {
        const insertRow = async (row: Row) => {
          const rec = processed(row)
          if (!rec) {
            result.dropped++
            return
          }
          if (table.quality.length) checkQuality(table, rec, ctx.metrics)
          mapping.in++
          const mapped = mapRecord(table, rec)
          mapping.out++
          histAfter = mapped
          if (targetIsMongo) {
            if (strategy === "rowHash") {
              const hash = rowHash(table, row)
              const n = await ctx.keyMap!.next(table.key, hash)
              emit({ kind: "replaceDoc", table: planId!, id: `${hash}#${n}`, doc: mapped })
            } else emit({ kind: "insertDoc", table: planId!, doc: mapped })
          } else emit({ kind: "insert", table: planId!, row: mapped })
        }
        const deleteRow = async (row: Row) => {
          if (targetIsMongo) {
            if (strategy !== "rowHash") throw new StageError("mapping", "Append-only ke MongoDB tidak bisa menerapkan UPDATE/DELETE")
            const hash = rowHash(table, row)
            const n = await ctx.keyMap!.release(table.key, hash)
            if (n !== null) emit({ kind: "deleteDoc", table: planId!, id: `${hash}#${n}` })
            return
          }
          const rec = processed(row)
          if (!rec) return
          emit({ kind: "deleteMatch", table: planId!, row: mapRecord(table, rec) })
        }
        if (ev.op === "insert") await insertRow(ev.after!)
        else {
          if (!ev.before) {
            throw new StageError(
              "mapping",
              "Tabel tanpa kunci butuh before image lengkap untuk UPDATE/DELETE (PostgreSQL: REPLICA IDENTITY FULL, MySQL: binlog_row_image=FULL)"
            )
          }
          await deleteRow(ev.before)
          if (ev.op === "update") await insertRow(ev.after!)
        }
        continue
      }

      // --- keyed rows --------------------------------------------------------------
      if (ev.op === "delete") {
        const srcKey = sourceKeyOf(table, ev)
        if (!srcKey) throw new StageError("mapping", "Event DELETE tanpa nilai kunci")
        emitDeleteForKey(srcKey)
        continue
      }

      const after = ev.after!
      // Primary key changed by the UPDATE: remove the row under its old key first.
      if (ev.op === "update") {
        const oldKey = ev.key ?? ev.before
        if (oldKey && table.identityColumns.every((c) => oldKey[c] !== undefined)) {
          const changed = table.identityColumns.some(
            (c) => normalizeForCompare(oldKey[c]) !== normalizeForCompare(after[c])
          )
          if (changed) emitDeleteForKey(Object.fromEntries(table.identityColumns.map((c) => [c, oldKey[c]])))
        }
      }
      const rec = processed(after)
      if (!rec) {
        result.dropped++
        // An update that no longer passes the filter removes the row from the target.
        if (ev.op === "update") {
          const srcKey = sourceKeyOf(table, ev)
          if (srcKey) emitDeleteForKey(srcKey)
        }
        continue
      }
      if (table.quality.length) checkQuality(table, rec, ctx.metrics)
      mapping.in++
      const mapped = mapRecord(table, rec)
      mapping.out++
      histAfter = mapped

      if (table.embed) {
        const parentId = parentIdOf(table, after)
        const elementKey = elementKeyOf(table, after)
        const pullFirst = ctx.phase === "cdc" && ev.op === "update"
        const parentTable = table.embed.parent.plan!.id
        if (table.embed.config.kind === "array") {
          emit({ kind: "embedArrayUpsert", table: parentTable, parentId, field: table.embed.config.field, elementKey, element: mapped, pullFirst })
        } else {
          emit({ kind: "embedObjectSet", table: parentTable, parentId, field: table.embed.config.field, element: mapped, elementKey, pullFirst })
        }
        continue
      }

      if (targetIsMongo) {
        const id = mongoId(table, after)
        const doc: Row = { ...mapped }
        delete doc._id
        if (table.sourceType === "mongodb") emit({ kind: "replaceDoc", table: planId!, id, doc })
        else {
          // relational parents keep embedded children: only set mapped fields
          const fields: Row = {}
          for (const [k, v] of Object.entries(doc)) if (v !== undefined) fields[k] = v
          emit({ kind: "setFields", table: planId!, id, fields })
        }
        continue
      }

      emit({ kind: "upsert", table: planId!, row: mapped, keyColumns: keyCols })
      if (table.arrays.length) {
        const pk = mapped[keyCols[0]]
        for (const c of childRows(table, rec, pk)) emit({ kind: "replaceChildren", table: c.table, parentKey: c.parentKey, rows: c.rows })
      }
    } catch (err) {
      failed = true
      const stage = err instanceof StageError ? err.stage : "mapping"
      if (stage === "mapping") mapping.errors++
      result.errors.push({ eventIndex: i, stage, message: (err as Error).message })
    } finally {
      // only what was applied (not filtered, rejected, or failed) goes into the history; `continue` also ends here
      if (table.history && ev.rm && ctx.phase === "cdc" && !failed && result.ops.length > opsBefore && ev.op !== "truncate") {
        try {
          emit(historyOp(table, ev, histAfter))
        } catch (err) {
          result.errors.push({ eventIndex: i, stage: "riwayat", message: `Riwayat perubahan: ${(err as Error).message}` })
        }
      }
    }
  }
  return result
}

/** Baris sumber lewat processor (tanpa metrik, supaya tidak dihitung dua kali) dan pemetaan; null bila tersaring/gagal. */
function mapForHistory(table: CompiledTable, row: Row): Row | null {
  try {
    let rec: Row | null = row
    for (const p of table.processors) {
      rec = p.apply(rec)
      if (rec === null) return null
    }
    return mapRecord(table, rec)
  } catch {
    return null
  }
}

function historyOp(table: CompiledTable, ev: ChangeEvent, after: Row | null): WriteOp {
  const h = table.history!
  const c = h.cols
  const srcKey = table.hasKey ? sourceKeyOf(table, ev) : null
  const key = srcKey ? targetKey(table, srcKey) : null
  const before = ev.before ? mapForHistory(table, ev.before) : null
  const op = ev.op as "insert" | "update" | "delete"
  const commitMs = ev.rm!.commitMs
  if (table.targetType === "mongodb") {
    return {
      kind: "replaceDoc",
      table: h.plan.id,
      id: ev.rm!.id,
      doc: { [c.op]: op, [c.commitAt]: commitMs ? new Date(commitMs) : null, [c.key]: key, [c.before]: before, [c.after]: op === "delete" ? null : after },
    }
  }
  return {
    kind: "upsert",
    table: h.plan.id,
    keyColumns: [c.id],
    row: {
      [c.id]: ev.rm!.id,
      [c.op]: op,
      [c.commitAt]: commitMs ? coerce(new Date(commitMs), "timestamptz") : null,
      [c.key]: key ? toPlainJson(key) : null,
      [c.before]: before ? toPlainJson(before) : null,
      [c.after]: op !== "delete" && after ? toPlainJson(after) : null,
    },
  }
}
