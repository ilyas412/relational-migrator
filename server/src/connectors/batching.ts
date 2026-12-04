import type { Row } from "../core/canonical.js"

/**
 * Byte budget for one batch of rows held in memory (snapshot, validation, target scans, CDC buffer).
 *
 * `batchSize` only counts rows. With 1 MB rows a batch of 1,000 rows is ~1 GB, and with several parallel
 * readers (plus the validator holding a source and a target batch at once) the API ran out of heap and
 * crashed. Readers therefore fetch at most `batchSize` rows AND roughly this many bytes per batch.
 * RM_BATCH_MAX_BYTES overrides it (bytes, minimum 1 MiB).
 */
export const DEFAULT_BATCH_MAX_BYTES = 16 * 1024 * 1024

export function batchMaxBytes(): number {
  const v = Number(process.env.RM_BATCH_MAX_BYTES)
  return Number.isFinite(v) && v >= 1024 * 1024 ? Math.floor(v) : DEFAULT_BATCH_MAX_BYTES
}

/** Rows fetched before anything is known about their size; small enough that 1 MB rows stay harmless. */
export const PROBE_ROWS = 16

/** Rough in-memory size of a value (enough to bound batches, not an exact accounting). */
export function approxValueBytes(v: unknown, depth = 0): number {
  if (v === null || v === undefined) return 1
  switch (typeof v) {
    case "string":
      return v.length + 8
    case "number":
    case "boolean":
    case "bigint":
      return 8
    case "object":
      break
    default:
      return 8
  }
  if (depth > 32) return 8
  if (v instanceof Date) return 8
  if (ArrayBuffer.isView(v)) return v.byteLength + 8
  if (v instanceof ArrayBuffer) return v.byteLength + 8
  if (Array.isArray(v)) {
    let n = 8
    for (const x of v) n += approxValueBytes(x, depth + 1)
    return n
  }
  const proto = Object.getPrototypeOf(v)
  if (proto === Object.prototype || proto === null) {
    let n = 8
    for (const k in v as Record<string, unknown>) n += k.length + approxValueBytes((v as Record<string, unknown>)[k], depth + 1)
    return n
  }
  // driver value classes (Decimal128, ObjectId, Long, Binary ...): their payload is small, except Binary
  const buf = (v as { buffer?: unknown }).buffer
  if (buf && ArrayBuffer.isView(buf)) return buf.byteLength + 16
  return 16
}

export function approxRowBytes(row: Row): number {
  let n = 16
  for (const k in row) n += k.length + approxValueBytes(row[k])
  return n
}

/** Average row size of a batch, measured on at most `sample` evenly spread rows. */
export function averageRowBytes(rows: Row[], sample = 32): number {
  if (!rows.length) return 0
  const step = Math.max(1, Math.floor(rows.length / sample))
  let total = 0
  let n = 0
  for (let i = 0; i < rows.length; i += step) {
    total += approxRowBytes(rows[i])
    n++
  }
  return total / n
}

/**
 * Rows to fetch per round trip so one batch stays within the byte budget. Starts with a small probe, then
 * sizes each next fetch from the average row size seen so far (never above `maxRows`, never below 1).
 */
export class RowBudget {
  private avg = 0
  private seen = 0
  next: number

  constructor(
    readonly maxRows: number,
    readonly maxBytes = batchMaxBytes()
  ) {
    this.next = Math.max(1, Math.min(maxRows, PROBE_ROWS))
  }

  observe(rows: Row[]): void {
    if (!rows.length) return
    const a = averageRowBytes(rows)
    // running average weighted by rows, so one odd batch does not swing the size
    this.avg = (this.avg * this.seen + a * rows.length) / (this.seen + rows.length)
    this.seen = Math.min(this.seen + rows.length, 100_000)
    this.next = Math.max(1, Math.min(this.maxRows, Math.floor(this.maxBytes / Math.max(1, this.avg))))
  }
}

/**
 * Accumulates streamed rows and says when to flush: at `maxRows` rows or `maxBytes` bytes, whichever first.
 * For readers that receive rows one at a time (MySQL stream, MongoDB cursor).
 */
export class RowAccumulator {
  rows: Row[] = []
  bytes = 0

  constructor(
    readonly maxRows: number,
    readonly maxBytes = batchMaxBytes()
  ) {}

  /** Adds a row; returns true when the batch is full and should be flushed. */
  push(row: Row): boolean {
    this.rows.push(row)
    this.bytes += approxRowBytes(row)
    return this.rows.length >= this.maxRows || this.bytes >= this.maxBytes
  }

  take(): Row[] {
    const r = this.rows
    this.rows = []
    this.bytes = 0
    return r
  }
}
