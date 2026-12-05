import { ZodError } from "zod"
import { pool, withTransaction, type Queryable } from "../db/pool.js"
import { log } from "../logger.js"
import { decryptSecret, encryptSecret } from "../security/secrets.js"
import { appSettings, refreshAppSettings } from "../settings/app-settings.js"
import { PermanentError, sendToChannel, type ChannelType } from "./channels.js"
import { jobLink, messages, subscriptionOf, type EventKind, type JobRef, type NotificationEvent, type OutgoingMessage, type Severity } from "./messages.js"

/** Send again after 30 s, 2 min, 5 min, 15 min, 30 min, 1 h; then give up. */
const BACKOFF_SECONDS = [30, 120, 300, 900, 1_800, 3_600]
export const MAX_ATTEMPTS = BACKOFF_SECONDS.length + 1

let wake: (() => void) | null = null

/** Lets the dispatcher (when it runs in this process) send queued messages now instead of at its next tick. */
export function wakeDispatcher() {
  wake?.()
}

/**
 * Records an event and queues one delivery for every enabled channel subscribed to it. Never throws: a notification
 * problem must not break the job or the request that caused it. When `db` is a transaction it works inside a
 * savepoint, so a failure here does not abort the caller's transaction.
 *
 * The job may already be gone (deleted right after it finished): the event is then kept without a job reference
 * instead of being refused by the foreign key, and channels limited to that job still receive it.
 */
export async function emitEvent(e: NotificationEvent, db: Queryable = pool): Promise<number | null> {
  const inTransaction = db !== pool
  try {
    if (inTransaction) await db.query("SAVEPOINT rm_emit_event")
    const id = await recordEvent(e, db)
    if (inTransaction) await db.query("RELEASE SAVEPOINT rm_emit_event")
    return id
  } catch (err) {
    if (inTransaction) await db.query("ROLLBACK TO SAVEPOINT rm_emit_event").catch(() => {})
    log.warn("gagal mencatat notifikasi", { kind: e.kind, job: e.jobId, err: (err as Error).message })
    return null
  }
}

async function recordEvent(e: NotificationEvent, db: Queryable): Promise<number> {
  const insert = (jobRef: "lookup" | "none") =>
    db.query<{ id: string }>(
      `INSERT INTO notification_events(kind, severity, job_id, title, body, data)
       VALUES ($1, $2, ${jobRef === "lookup" ? "(SELECT id FROM jobs WHERE id = $3::uuid)" : "NULL::uuid"}, $4, $5, $6) RETURNING id`,
      [e.kind, e.severity, jobRef === "lookup" ? e.jobId : null, e.title, e.body, e.data ? JSON.stringify(e.data) : null]
    )
  const inTransaction = db !== pool
  let rows: { id: string }[]
  try {
    if (inTransaction) await db.query("SAVEPOINT rm_emit_insert")
    ;({ rows } = await insert("lookup"))
    if (inTransaction) await db.query("RELEASE SAVEPOINT rm_emit_insert")
  } catch (err) {
    // the job was deleted between the lookup and the foreign key check: keep the event without the reference
    if ((err as { code?: string }).code !== "23503") throw err
    if (inTransaction) await db.query("ROLLBACK TO SAVEPOINT rm_emit_insert")
    ;({ rows } = await insert("none"))
  }
  const id = Number(rows[0].id)
  const sub = subscriptionOf(e.kind)
  if (sub) {
    const { rowCount } = await db.query(
      `INSERT INTO notification_deliveries(event_id, channel_id)
       SELECT $1, c.id FROM notification_channels c
        WHERE c.enabled AND $2 = ANY(c.events) AND (cardinality(c.job_ids) = 0 OR $3::uuid = ANY(c.job_ids))
       ON CONFLICT DO NOTHING`,
      [id, sub, e.jobId]
    )
    if (rowCount) wake?.()
  }
  return id
}

export async function jobRef(jobId: string, db: Queryable = pool): Promise<JobRef | null> {
  const { rows } = await db.query<JobRef>("SELECT id, name, mode FROM jobs WHERE id = $1", [jobId])
  return rows[0] ?? null
}

// ---------------------------------------------------------------------------------------------------------------
// Channels: secrets are encrypted at rest and never leave the server.

export interface ChannelRow {
  id: string
  name: string
  type: ChannelType
  config: Record<string, unknown>
  secret: string | null
  events: string[]
  job_ids: string[]
  enabled: boolean
  created_at: string
  updated_at: string
}

export function openSecret(row: Pick<ChannelRow, "secret">): Record<string, string | undefined> {
  if (!row.secret) return {}
  return JSON.parse(decryptSecret(row.secret)) as Record<string, string | undefined>
}

export function sealSecret(secret: Record<string, string | undefined>): string | null {
  const kept = Object.fromEntries(Object.entries(secret).filter(([, v]) => typeof v === "string" && v !== ""))
  return Object.keys(kept).length ? encryptSecret(JSON.stringify(kept)) : null
}

export function outgoing(
  e: { id: number | null; kind: EventKind; severity: Severity; title: string; body: string; job_id: string | null; data: Record<string, unknown> | null; created_at: string },
  publicUrl: string | null
): OutgoingMessage {
  return {
    eventId: e.id,
    kind: e.kind,
    severity: e.severity,
    title: e.title,
    body: e.body,
    link: jobLink(publicUrl, e.job_id),
    jobId: e.job_id,
    createdAt: new Date(e.created_at).toISOString(),
    data: e.data ?? {},
  }
}

/** Sends a test message straight away (not through the outbox), so the person sees the result at once. */
export async function sendTest(spec: { name: string; type: ChannelType; config: Record<string, unknown>; secret: Record<string, string | undefined> }) {
  await refreshAppSettings(0)
  const e = messages.test(spec.name)
  await sendToChannel(
    { type: spec.type, config: spec.config, secret: spec.secret },
    outgoing({ id: null, kind: e.kind, severity: e.severity, title: e.title, body: e.body, job_id: null, data: null, created_at: new Date().toISOString() }, appSettings().publicUrl)
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Dispatcher: sends queued deliveries. Several workers can run it; each delivery is claimed by one of them.

interface ClaimedDelivery {
  id: string
  attempts: number
  event_id: string
  kind: EventKind
  severity: Severity
  title: string
  body: string
  job_id: string | null
  data: Record<string, unknown> | null
  created_at: string
  channel: ChannelRow
}

export async function dispatchDue(limit = 20): Promise<number> {
  const { rows } = await pool.query<ClaimedDelivery>(
    `WITH claimed AS (
       UPDATE notification_deliveries d
          SET status = 'sending', locked_until = now() + interval '2 minutes', attempts = d.attempts + 1
        WHERE d.id IN (
          SELECT id FROM notification_deliveries
           WHERE (status = 'pending' AND next_attempt_at <= now()) OR (status = 'sending' AND locked_until < now())
           ORDER BY id
           LIMIT $1
           FOR UPDATE SKIP LOCKED)
        RETURNING d.id, d.attempts, d.event_id, d.channel_id)
     SELECT c.id, c.attempts, c.event_id, e.kind, e.severity, e.title, e.body, e.job_id, e.data, e.created_at, to_jsonb(ch) AS channel
       FROM claimed c
       JOIN notification_events e ON e.id = c.event_id
       JOIN notification_channels ch ON ch.id = c.channel_id`,
    [limit]
  )
  if (!rows.length) return 0
  await refreshAppSettings()
  const publicUrl = appSettings().publicUrl
  await Promise.all(
    rows.map(async (d) => {
      try {
        if (!d.channel.enabled) throw new PermanentError("Kanal dinonaktifkan sebelum pesan terkirim")
        let secret: Record<string, string | undefined>
        try {
          secret = openSecret(d.channel)
        } catch (err) {
          throw new PermanentError((err as Error).message)
        }
        await sendToChannel(
          { type: d.channel.type, config: d.channel.config, secret },
          outgoing({ id: Number(d.event_id), kind: d.kind, severity: d.severity, title: d.title, body: d.body, job_id: d.job_id, data: d.data, created_at: d.created_at }, publicUrl)
        )
        await pool.query(
          `UPDATE notification_deliveries SET status = 'sent', sent_at = now(), locked_until = NULL, last_error = NULL WHERE id = $1`,
          [d.id]
        )
      } catch (err) {
        const invalid = err instanceof ZodError
        const message = invalid ? `Pengaturan kanal tidak valid: ${err.issues.map((i) => i.message).join("; ")}` : (err as Error).message
        const giveUp = invalid || err instanceof PermanentError || d.attempts >= MAX_ATTEMPTS
        await pool.query(
          `UPDATE notification_deliveries
              SET status = $2, last_error = $3, locked_until = NULL,
                  next_attempt_at = CASE WHEN $2 = 'pending' THEN now() + make_interval(secs => $4) ELSE next_attempt_at END
            WHERE id = $1`,
          [d.id, giveUp ? "failed" : "pending", message, BACKOFF_SECONDS[Math.min(d.attempts - 1, BACKOFF_SECONDS.length - 1)]]
        )
        log.warn("notifikasi gagal dikirim", { channel: d.channel.name, attempt: d.attempts, giveUp, err: message })
      }
    })
  )
  return rows.length
}

// ---------------------------------------------------------------------------------------------------------------
// CDC lag alerts: reported once when the lag has stayed high long enough, and once when it is back under the limit.

export interface AlertState {
  since: number
  firing: boolean
  firedAt: number | null
  peakLagMs: number
}

export type AlertStep =
  | { action: "none"; state: AlertState | null }
  | { action: "fire"; state: AlertState }
  | { action: "resolve"; state: null; peakLagMs: number; durationMs: number }

/** Pure state machine; `lagMs` null means "no reliable reading now" and changes nothing. */
export function stepLagAlert(
  prev: AlertState | null,
  lagMs: number | null,
  now: number,
  opts: { thresholdMs: number; sustainMs: number }
): AlertStep {
  if (lagMs === null) return { action: "none", state: prev }
  const high = lagMs >= opts.thresholdMs
  if (!prev) {
    if (!high) return { action: "none", state: null }
    const state: AlertState = { since: now, firing: false, firedAt: null, peakLagMs: lagMs }
    return opts.sustainMs <= 0 ? { action: "fire", state: { ...state, firing: true, firedAt: now } } : { action: "none", state }
  }
  if (high) {
    const state = { ...prev, peakLagMs: Math.max(prev.peakLagMs, lagMs) }
    if (!prev.firing && now - prev.since >= opts.sustainMs) return { action: "fire", state: { ...state, firing: true, firedAt: now } }
    return { action: "none", state }
  }
  // back under the limit
  if (prev.firing) return { action: "resolve", state: null, peakLagMs: prev.peakLagMs, durationMs: now - prev.since }
  return { action: "none", state: null }
}

/** Metrics older than this are not trusted (worker stalled or gone; its lease handling deals with that). */
const METRICS_FRESH_MS = 120_000

export async function evaluateLagAlerts(now = Date.now()): Promise<void> {
  const settings = await refreshAppSettings()
  const opts = { thresholdMs: settings.lagThresholdSeconds * 1000, sustainMs: settings.lagSustainMinutes * 60_000 }
  await withTransaction(async (c) => {
    // one evaluator at a time across workers, otherwise two could report the same alert
    const { rows: lock } = await c.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock(727003) AS ok")
    if (!lock[0].ok) return
    const { rows } = await c.query<{
      id: string
      name: string
      mode: string
      status: string
      lag_ms: string | null
      metrics_at: string | null
      since: string | null
      firing: boolean | null
      fired_at: string | null
      peak_lag_ms: string | null
    }>(
      `SELECT j.id, j.name, j.mode, j.status, (m.metrics #>> '{cdc,lagMs}') AS lag_ms, m.updated_at AS metrics_at,
              a.since, a.firing, a.fired_at, a.peak_lag_ms
         FROM jobs j
         LEFT JOIN job_metrics m ON m.job_id = j.id
         LEFT JOIN job_alerts a ON a.job_id = j.id AND a.kind = 'cdc.lag'
        WHERE (j.status = 'running' AND j.mode <> 'snapshot') OR a.job_id IS NOT NULL`
    )
    for (const r of rows) {
      const prev: AlertState | null = r.since
        ? { since: Date.parse(r.since), firing: Boolean(r.firing), firedAt: r.fired_at ? Date.parse(r.fired_at) : null, peakLagMs: Number(r.peak_lag_ms ?? 0) }
        : null
      const ref: JobRef = { id: r.id, name: r.name, mode: r.mode }
      if (r.status !== "running") {
        // the job stopped (finished, paused, failed: those have their own messages); the alert is closed quietly
        await c.query("DELETE FROM job_alerts WHERE job_id = $1 AND kind = 'cdc.lag'", [r.id])
        continue
      }
      const fresh = r.metrics_at !== null && now - Date.parse(r.metrics_at) <= METRICS_FRESH_MS
      const lag = fresh && r.lag_ms !== null && r.lag_ms !== "null" ? Number(r.lag_ms) : null
      const step = stepLagAlert(prev, lag !== null && Number.isFinite(lag) ? lag : null, now, opts)
      if (step.action === "resolve") {
        await c.query("DELETE FROM job_alerts WHERE job_id = $1 AND kind = 'cdc.lag'", [r.id])
        await emitEvent(messages.cdcLagRecovered(ref, lag ?? 0, step.peakLagMs, step.durationMs), c)
        continue
      }
      if (!step.state) {
        if (prev) await c.query("DELETE FROM job_alerts WHERE job_id = $1 AND kind = 'cdc.lag'", [r.id])
        continue
      }
      const s = step.state
      await c.query(
        `INSERT INTO job_alerts(job_id, kind, since, firing, fired_at, peak_lag_ms) VALUES ($1, 'cdc.lag', $2, $3, $4, $5)
         ON CONFLICT (job_id, kind) DO UPDATE SET since = EXCLUDED.since, firing = EXCLUDED.firing, fired_at = EXCLUDED.fired_at,
                                                  peak_lag_ms = EXCLUDED.peak_lag_ms`,
        [r.id, new Date(s.since).toISOString(), s.firing, s.firedAt ? new Date(s.firedAt).toISOString() : null, Math.round(s.peakLagMs)]
      )
      if (step.action === "fire") await emitEvent(messages.cdcLag(ref, lag ?? s.peakLagMs, opts.thresholdMs, settings.lagSustainMinutes), c)
    }
  })
}

/** History is kept 90 days (deliveries go with their event). */
export async function purgeOldEvents(days = 90): Promise<number> {
  const { rowCount } = await pool.query("DELETE FROM notification_events WHERE created_at < now() - make_interval(days => $1)", [days])
  return rowCount ?? 0
}

// ---------------------------------------------------------------------------------------------------------------

export class NotificationService {
  private dispatchTimer: NodeJS.Timeout | null = null
  private alertTimer: NodeJS.Timeout | null = null
  private dispatching = false
  private again = false
  private evaluating = false
  private stopped = false
  private lastPurge = 0

  start(opts: { dispatchMs?: number; alertMs?: number } = {}) {
    wake = () => void this.dispatch()
    this.dispatchTimer = setInterval(() => void this.dispatch(), opts.dispatchMs ?? 5_000)
    this.alertTimer = setInterval(() => void this.evaluate(), opts.alertMs ?? 15_000)
    void this.dispatch()
  }

  async stop() {
    this.stopped = true
    wake = null
    if (this.dispatchTimer) clearInterval(this.dispatchTimer)
    if (this.alertTimer) clearInterval(this.alertTimer)
  }

  private async dispatch() {
    if (this.stopped) return
    if (this.dispatching) {
      this.again = true
      return
    }
    this.dispatching = true
    try {
      do {
        this.again = false
        while (!this.stopped && (await dispatchDue()) > 0) {
          /* keep going while there is work */
        }
      } while (this.again && !this.stopped)
    } catch (err) {
      log.warn("pengirim notifikasi gagal", { err: (err as Error).message })
    } finally {
      this.dispatching = false
    }
  }

  private async evaluate() {
    if (this.stopped || this.evaluating) return
    this.evaluating = true
    try {
      await evaluateLagAlerts()
      if (Date.now() - this.lastPurge > 3_600_000) {
        this.lastPurge = Date.now()
        await purgeOldEvents()
      }
    } catch (err) {
      log.warn("pemeriksaan lag untuk notifikasi gagal", { err: (err as Error).message })
    } finally {
      this.evaluating = false
    }
  }
}
