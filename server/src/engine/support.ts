import { longQuery, pool } from "../db/pool.js"
import { log } from "../logger.js"
import type { StageCounter, StageMetrics, KeyMapStore } from "../core/transform.js"
import { encodeStorable, storableText } from "../core/serde.js"
import type { CdcBacklog, ChangeEvent } from "../connectors/types.js"

export type LogLevel = "debug" | "info" | "warn" | "error"

export async function jobLog(jobId: string, level: LogLevel, message: string, details?: Record<string, unknown>) {
  try {
    await pool.query("INSERT INTO job_logs(job_id, level, message, details) VALUES ($1, $2, $3, $4)", [
      jobId,
      level,
      storableText(message),
      details ? JSON.stringify(encodeStorable(details)) : null,
    ])
  } catch (err) {
    log.warn("gagal menulis log job", err)
  }
  if (level === "error") log.error(message, { jobId, ...details })
}

/**
 * Resolves when the signal aborts, at once if it already has. A plain addEventListener("abort") on a signal that
 * already fired never runs: a pause that arrived while CDC was starting left the job waiting forever
 * (laporan/stabilitas, temuan recovery.test.ts).
 */
export const whenAborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    signal.addEventListener("abort", () => resolve(), { once: true })
  })

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    const t = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => {
      clearTimeout(t)
      resolve()
    })
  })

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

export interface TableCounters {
  read: number
  written: number
  errors: number
  dropped: number
  ignored: number
  skipped: number
  cdcEvents: number
  estimated: number
  lastEventAt: string | null
  /** Snapshot of this table started / finished in this run. */
  startedAt: string | null
  finishedAt: string | null
  /** Rows written per second (smoothed over the last ~30 s). */
  ratePerSec: number
}

/** CDC process state, modelled on GoldenGate's Extract (reader) and Replicat (writer). */
/** reading: nothing received yet but the source log holds unread changes (e.g. PostgreSQL decoding a big transaction) */
export type CdcState = "connecting" | "streaming" | "idle" | "reading" | "catching_up" | "stalled"

export interface CdcMetrics {
  transactions: number
  events: number
  /** Live lag: now − commit time of the oldest change not yet applied (0 when caught up). */
  lagMs: number | null
  /** Commit time (source clock) of the last applied transaction. */
  lastCommitAt: string | null
  /** Last applied position (the checkpoint). */
  position: unknown
  state: CdcState
  connectedAt: string | null
  /** Last time the source confirmed that the reader is caught up. */
  lastIdleAt: string | null
  /**
   * Source clock − worker clock (ms), measured from the source's own wall clock. Commit timestamps are shifted by
   * this before computing lags, so a source whose clock is off does not show a false (or hidden) lag. null = unknown.
   */
  sourceClockOffsetMs: number | null
  reader: {
    lastReadAt: string | null
    /** Source commit → received by the reader, for the last transaction read. */
    readLagMs: number | null
    position: unknown
    positionLabel: string
    transactions: number
    events: number
  }
  writer: {
    /** Last checkpoint written (after applying, or an idle position). */
    lastCheckpointAt: string | null
    /** Source commit → applied, for the last applied transaction ("lag at checkpoint"). */
    checkpointLagMs: number | null
    positionLabel: string
    /** Changes read but not yet applied. */
    pendingEvents: number
    applying: boolean
    events: number
  }
  backlog: (CdcBacklog & { checkedAt: string; error?: string | null }) | null
}

const newCdcMetrics = (): CdcMetrics => ({
  transactions: 0,
  events: 0,
  lagMs: null,
  lastCommitAt: null,
  position: null,
  state: "connecting",
  connectedAt: null,
  lastIdleAt: null,
  sourceClockOffsetMs: null,
  reader: { lastReadAt: null, readLagMs: null, position: null, positionLabel: "–", transactions: 0, events: 0 },
  writer: { lastCheckpointAt: null, checkpointLagMs: null, positionLabel: "–", pendingEvents: 0, applying: false, events: 0 },
  backlog: null,
})

/**
 * Estimates the source server's clock offset (source − worker, ms) like NTP: the sample with the shortest round trip
 * wins, and the estimate is refreshed periodically. Offsets within the measurement error are treated as 0.
 */
export class SourceClock {
  offsetMs = 0
  measured = false
  private lastMeasuredAt = 0
  private inflight = false

  constructor(private readonly read: (() => Promise<number>) | undefined) {}

  get supported(): boolean {
    return Boolean(this.read)
  }

  /** Takes a few samples; returns the new offset, or null when the source can't report its clock. */
  async measure(samples = 3): Promise<number | null> {
    if (!this.read) return null
    let best: { rtt: number; offset: number } | null = null
    for (let i = 0; i < samples; i++) {
      const t0 = Date.now()
      const server = await this.read()
      const t1 = Date.now()
      if (!Number.isFinite(server)) continue
      const rtt = t1 - t0
      const offset = server - (t0 + t1) / 2
      if (!best || rtt < best.rtt) best = { rtt, offset }
    }
    if (!best) return null
    // half the round trip is the uncertainty; don't "correct" noise
    this.offsetMs = Math.abs(best.offset) <= Math.max(50, best.rtt / 2) ? 0 : Math.round(best.offset)
    this.measured = true
    this.lastMeasuredAt = Date.now()
    return this.offsetMs
  }

  /**
   * Re-measures when the last estimate is older than `maxAgeMs`; errors keep the previous estimate. Kept short: after
   * a failover the new primary (another server, another clock) stamps the commits.
   */
  async refresh(maxAgeMs = 30_000): Promise<void> {
    if (!this.read || this.inflight || Date.now() - this.lastMeasuredAt < maxAgeMs) return
    this.inflight = true
    try {
      await this.measure()
    } catch {
      this.lastMeasuredAt = Date.now()
    } finally {
      this.inflight = false
    }
  }

  /** Source-clock timestamp → worker-clock timestamp. */
  toLocal(sourceMs: number): number {
    return sourceMs - this.offsetMs
  }
}

interface MinuteStats {
  written: number
  errors: number
  cdcEvents: number
  lagMax: number | null
  backlogMax: number | null
}

const emptyCounter = (): StageCounter => ({ in: 0, out: 0, dropped: 0, errors: 0, ms: 0 })

export class JobMetrics implements StageMetrics {
  readonly tables = new Map<string, TableCounters>()
  private readonly stages = new Map<string, Map<string, StageCounter>>()
  private readonly minuteWritten = new Map<string, MinuteStats>()
  private readonly rateSamples = new Map<string, { at: number; written: number }>()
  cdc: CdcMetrics = newCdcMetrics()
  /** Tables whose row counters are saved together with their chunk checkpoint (not by persist()). */
  readonly checkpointedCounters = new Set<string>()
  phase = "starting"
  startedAt = new Date().toISOString()

  stage(tableKey: string, stageId: string): StageCounter {
    let m = this.stages.get(tableKey)
    if (!m) {
      m = new Map()
      this.stages.set(tableKey, m)
    }
    let c = m.get(stageId)
    if (!c) {
      c = emptyCounter()
      m.set(stageId, c)
    }
    return c
  }

  table(tableKey: string): TableCounters {
    let t = this.tables.get(tableKey)
    if (!t) {
      t = {
        read: 0,
        written: 0,
        errors: 0,
        dropped: 0,
        ignored: 0,
        skipped: 0,
        cdcEvents: 0,
        estimated: 0,
        lastEventAt: null,
        startedAt: null,
        finishedAt: null,
        ratePerSec: 0,
      }
      this.tables.set(tableKey, t)
    }
    return t
  }

  private minute(): MinuteStats {
    const minute = new Date().toISOString().slice(0, 16) + ":00Z"
    let b = this.minuteWritten.get(minute)
    if (!b) {
      b = { written: 0, errors: 0, cdcEvents: 0, lagMax: null, backlogMax: null }
      this.minuteWritten.set(minute, b)
    }
    return b
  }

  addWritten(tableKey: string, n: number) {
    if (!n) return
    this.table(tableKey).written += n
    this.minute().written += n
  }

  addErrors(tableKey: string, n: number) {
    if (!n) return
    this.table(tableKey).errors += n
    this.minute().errors += n
  }

  addCdcApplied(n: number) {
    if (n) this.minute().cdcEvents += n
  }

  /** Records the live lag and backlog in the per-minute history (max per minute). */
  sampleCdc() {
    const b = this.minute()
    if (this.cdc.lagMs !== null) b.lagMax = Math.max(b.lagMax ?? 0, this.cdc.lagMs)
    const bytes = this.cdc.backlog?.bytes
    if (bytes !== null && bytes !== undefined) b.backlogMax = Math.max(b.backlogMax ?? 0, bytes)
  }

  /** Updates the smoothed rows/second of the given tables. */
  sampleRates(tableKeys: Iterable<string>) {
    const now = Date.now()
    for (const key of tableKeys) {
      const t = this.table(key)
      const prev = this.rateSamples.get(key)
      this.rateSamples.set(key, { at: now, written: t.written })
      if (!prev || now <= prev.at) continue
      const instant = ((t.written - prev.written) * 1000) / (now - prev.at)
      // exponential smoothing, ~30 s window at a 5 s sampling interval
      t.ratePerSec = t.ratePerSec ? t.ratePerSec * 0.8 + instant * 0.2 : instant
    }
  }

  toJSON() {
    const stages: Record<string, Record<string, StageCounter>> = {}
    for (const [t, m] of this.stages) stages[t] = Object.fromEntries([...m].map(([k, v]) => [k, { ...v, ms: Math.round(v.ms) }]))
    return {
      phase: this.phase,
      startedAt: this.startedAt,
      tables: Object.fromEntries(this.tables),
      stages,
      cdc: this.cdc,
    }
  }

  async persist(jobId: string) {
    await pool.query(
      `INSERT INTO job_metrics(job_id, metrics, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (job_id) DO UPDATE SET metrics = EXCLUDED.metrics, updated_at = now()`,
      [jobId, JSON.stringify(encodeStorable(this.toJSON()))]
    )
    if (this.minuteWritten.size) {
      const entries = [...this.minuteWritten]
      this.minuteWritten.clear()
      for (const [minute, v] of entries) {
        await pool.query(
          `INSERT INTO job_throughput(job_id, minute, rows_written, rows_error, cdc_events, lag_ms_max, backlog_bytes_max)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (job_id, minute) DO UPDATE SET rows_written = job_throughput.rows_written + EXCLUDED.rows_written,
                                                   rows_error = job_throughput.rows_error + EXCLUDED.rows_error,
                                                   cdc_events = job_throughput.cdc_events + EXCLUDED.cdc_events,
                                                   lag_ms_max = GREATEST(job_throughput.lag_ms_max, EXCLUDED.lag_ms_max),
                                                   backlog_bytes_max = GREATEST(job_throughput.backlog_bytes_max, EXCLUDED.backlog_bytes_max)`,
          [jobId, minute, v.written, v.errors, v.cdcEvents, v.lagMax === null ? null : Math.round(v.lagMax), v.backlogMax]
        )
      }
    }
    for (const [key, t] of this.tables) {
      if (this.checkpointedCounters.has(key)) continue
      await pool.query(
        `UPDATE job_tables SET rows_read = $3, rows_written = $4, rows_error = $5, estimated_rows = GREATEST(estimated_rows, $6), updated_at = now()
          WHERE job_id = $1 AND table_key = $2`,
        [jobId, key, t.read, t.written, t.errors, t.estimated]
      )
    }
  }
}

// ---------------------------------------------------------------------------
// Key map (row-hash identities written to MongoDB)
// ---------------------------------------------------------------------------

export class PgKeyMap implements KeyMapStore {
  private readonly cache = new Map<string, number>()
  private readonly dirty = new Set<string>()

  constructor(private readonly jobId: string) {}

  private k(table: string, hash: string) {
    return `${table}\u0000${hash}`
  }

  private async get(table: string, hash: string): Promise<number> {
    const key = this.k(table, hash)
    const cached = this.cache.get(key)
    if (cached !== undefined) return cached
    const { rows } = await pool.query("SELECT occurrences FROM key_map WHERE job_id = $1 AND table_key = $2 AND row_hash = $3", [
      this.jobId,
      table,
      hash,
    ])
    const n = rows[0] ? Number(rows[0].occurrences) : 0
    this.cache.set(key, n)
    return n
  }

  async next(table: string, hash: string): Promise<number> {
    const n = (await this.get(table, hash)) + 1
    this.cache.set(this.k(table, hash), n)
    this.dirty.add(this.k(table, hash))
    return n
  }

  async release(table: string, hash: string): Promise<number | null> {
    const n = await this.get(table, hash)
    if (n <= 0) return null
    this.cache.set(this.k(table, hash), n - 1)
    this.dirty.add(this.k(table, hash))
    return n
  }

  async flush() {
    if (!this.dirty.size) return
    const keys = [...this.dirty]
    this.dirty.clear()
    for (const key of keys) {
      const [table, hash] = key.split("\u0000")
      const n = this.cache.get(key) ?? 0
      if (n <= 0) {
        await pool.query("DELETE FROM key_map WHERE job_id = $1 AND table_key = $2 AND row_hash = $3", [this.jobId, table, hash])
      } else {
        await pool.query(
          `INSERT INTO key_map(job_id, table_key, row_hash, occurrences) VALUES ($1, $2, $3, $4)
           ON CONFLICT (job_id, table_key, row_hash) DO UPDATE SET occurrences = EXCLUDED.occurrences`,
          [this.jobId, table, hash, n]
        )
      }
    }
    if (this.cache.size > 200_000) this.cache.clear()
  }

  async reset(table: string) {
    for (const k of [...this.cache.keys()]) if (k.startsWith(`${table}\u0000`)) this.cache.delete(k)
    for (const k of [...this.dirty]) if (k.startsWith(`${table}\u0000`)) this.dirty.delete(k)
    await pool.query(longQuery("DELETE FROM key_map WHERE job_id = $1 AND table_key = $2", [this.jobId, table]))
  }
}

// ---------------------------------------------------------------------------
// Rate limit per connection (rows per second), shared by every job in this process
// ---------------------------------------------------------------------------

const buckets = new Map<string, { nextFree: number }>()

export async function throttle(connectionId: string, rowsPerSecond: number, rows: number, signal?: AbortSignal) {
  if (!rowsPerSecond || rowsPerSecond <= 0 || rows <= 0) return
  const b = buckets.get(connectionId) ?? { nextFree: 0 }
  buckets.set(connectionId, b)
  const now = Date.now()
  const start = Math.max(now, b.nextFree)
  b.nextFree = start + (rows / rowsPerSecond) * 1000
  const wait = start - now
  if (wait > 0) await sleep(wait, signal)
}

// ---------------------------------------------------------------------------
// Error records
// ---------------------------------------------------------------------------

export interface PendingError {
  tableKey: string
  stage: string
  event: ChangeEvent
  message: string
}

export async function saveErrorRecords(jobId: string, errors: PendingError[], limit: number): Promise<number> {
  if (!errors.length) return 0
  const { rows } = await pool.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM error_records WHERE job_id = $1 AND status = 'open'",
    [jobId]
  )
  const room = Math.max(0, limit - Number(rows[0].n))
  const toSave = errors.slice(0, room)
  for (let i = 0; i < toSave.length; i += 200) {
    const part = toSave.slice(i, i + 200)
    const values: unknown[] = []
    const tuples = part.map((e) => {
      values.push(jobId, e.tableKey, e.stage, e.event.op, JSON.stringify(encodeStorable(e.event)), storableText(e.message.slice(0, 4000)))
      const b = values.length - 6
      return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6})`
    })
    await pool.query(`INSERT INTO error_records(job_id, table_key, stage, op, payload, error) VALUES ${tuples.join(", ")}`, values)
  }
  return toSave.length
}
