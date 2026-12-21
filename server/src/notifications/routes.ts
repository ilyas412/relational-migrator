import type { FastifyInstance } from "fastify"
import { z, ZodError } from "zod"
import { pool } from "../db/pool.js"
import { parseBody, requireUser, uuidParam } from "../http/context.js"
import { badRequest, notFound } from "../http/errors.js"
import { audit } from "../audit.js"
import { assertDestination, CHANNEL_TYPES, channelSchemas, parseChannel, type ChannelSpec, type ChannelType } from "./channels.js"
import { SUBSCRIPTIONS } from "./messages.js"
import { openSecret, sealSecret, sendTest, wakeDispatcher, type ChannelRow } from "./service.js"

const secretPatch = z.record(z.string(), z.string().max(500).nullable()).optional()

const channelBody = z.object({
  name: z.string().trim().min(1, "Nama wajib diisi").max(100),
  type: z.enum(CHANNEL_TYPES),
  config: z.record(z.string(), z.unknown()),
  /** Secret fields: a value sets it, null clears it, a missing or empty field keeps what is stored. */
  secret: secretPatch,
  events: z.array(z.enum(SUBSCRIPTIONS)).min(1, "Pilih minimal satu kejadian").max(SUBSCRIPTIONS.length),
  jobIds: z.array(z.string().uuid()).max(500).default([]),
  enabled: z.boolean().default(true),
})

/** Validates a channel and turns schema errors into one readable message. */
function validChannel(type: ChannelType, config: unknown, secret: Record<string, string | undefined>): ChannelSpec {
  try {
    return parseChannel({ type, config, secret })
  } catch (err) {
    if (err instanceof ZodError) {
      throw badRequest(err.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; "), err.issues)
    }
    throw err
  }
}

/** A webhook/SMTP destination on an internal address is refused when the channel is saved or tested. */
async function refuseInternalDestination(spec: ChannelSpec) {
  try {
    await assertDestination(spec)
  } catch (err) {
    throw badRequest((err as Error).message)
  }
}

function mergeSecret(stored: Record<string, string | undefined>, patch: Record<string, string | null> | undefined, type: ChannelType) {
  const allowed = new Set<string>(channelSchemas[type].secretFields)
  const out: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(stored)) if (allowed.has(k)) out[k] = v
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (!allowed.has(k)) continue
    if (v === null) delete out[k]
    else if (v !== "") out[k] = v
  }
  return out
}

function publicChannel(row: ChannelRow & { last_status?: string | null; last_error?: string | null; last_at?: string | null }) {
  let secret: Record<string, string | undefined> = {}
  let secretError: string | null = null
  try {
    secret = openSecret(row)
  } catch (err) {
    secretError = (err as Error).message
  }
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    config: row.config,
    events: row.events,
    jobIds: row.job_ids,
    enabled: row.enabled,
    secretSet: Object.fromEntries(channelSchemas[row.type].secretFields.map((f) => [f, Boolean(secret[f])])),
    secretError,
    lastDelivery: row.last_status ? { status: row.last_status, error: row.last_error ?? null, at: row.last_at } : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

async function loadChannel(id: string): Promise<ChannelRow> {
  const { rows } = await pool.query<ChannelRow>("SELECT * FROM notification_channels WHERE id = $1", [id])
  if (!rows[0]) throw notFound("Kanal notifikasi tidak ditemukan")
  return rows[0]
}

async function checkJobs(ids: string[]) {
  if (!ids.length) return
  const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE id = ANY($1::uuid[])", [ids])
  if (rows[0].n !== new Set(ids).size) throw badRequest("Ada job yang dipilih sudah tidak ada")
}

/** What the audit log records about a channel: never the secret, and never the full recipient list. */
const auditView = (b: { name: string; type: string; events: string[]; jobIds: string[]; enabled: boolean }) => ({
  name: b.name,
  type: b.type,
  events: b.events,
  jobs: b.jobIds.length || "semua",
  enabled: b.enabled,
})

export async function notificationRoutes(app: FastifyInstance) {
  app.get("/api/notifications/channels", async (req) => {
    requireUser(req, "admin")
    const { rows } = await pool.query(
      `SELECT c.*, d.status AS last_status, d.last_error, COALESCE(d.sent_at, d.created_at) AS last_at
         FROM notification_channels c
         LEFT JOIN LATERAL (
           SELECT status, last_error, sent_at, created_at FROM notification_deliveries
            WHERE channel_id = c.id AND status IN ('sent', 'failed', 'pending') AND attempts > 0
            ORDER BY id DESC LIMIT 1) d ON true
        ORDER BY c.created_at`
    )
    return { channels: rows.map(publicChannel), events: SUBSCRIPTIONS }
  })

  app.post("/api/notifications/channels", async (req) => {
    const user = requireUser(req, "admin")
    const body = parseBody(channelBody, req.body)
    const spec = validChannel(body.type, body.config, mergeSecret({}, body.secret, body.type))
    await refuseInternalDestination(spec)
    await checkJobs(body.jobIds)
    const { rows } = await pool.query<ChannelRow>(
      `INSERT INTO notification_channels(name, type, config, secret, events, job_ids, enabled, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [body.name, body.type, JSON.stringify(spec.config), sealSecret(spec.secret), body.events, body.jobIds, body.enabled, user.id]
    )
    await audit(user, "notification_channel_create", "notification_channel", rows[0].id, auditView(body))
    return { channel: publicChannel(rows[0]) }
  })

  app.patch("/api/notifications/channels/:id", async (req) => {
    const user = requireUser(req, "admin")
    const { id } = parseBody(uuidParam, req.params)
    const row = await loadChannel(id)
    const body = parseBody(channelBody.omit({ type: true }), req.body)
    let stored: Record<string, string | undefined> = {}
    try {
      stored = openSecret(row)
    } catch {
      // the key changed: the stored secret is lost, the request has to supply it again
    }
    const spec = validChannel(row.type, body.config, mergeSecret(stored, body.secret, row.type))
    await refuseInternalDestination(spec)
    await checkJobs(body.jobIds)
    const { rows } = await pool.query<ChannelRow>(
      `UPDATE notification_channels SET name = $2, config = $3, secret = $4, events = $5, job_ids = $6, enabled = $7, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [id, body.name, JSON.stringify(spec.config), sealSecret(spec.secret), body.events, body.jobIds, body.enabled]
    )
    await audit(user, "notification_channel_update", "notification_channel", id, auditView({ ...body, type: row.type }))
    return { channel: publicChannel(rows[0]) }
  })

  app.delete("/api/notifications/channels/:id", async (req) => {
    const user = requireUser(req, "admin")
    const { id } = parseBody(uuidParam, req.params)
    const row = await loadChannel(id)
    await pool.query("DELETE FROM notification_channels WHERE id = $1", [id])
    await audit(user, "notification_channel_delete", "notification_channel", id, { name: row.name, type: row.type })
    return { ok: true }
  })

  /** Sends a test message with the given settings; a channelId fills in secrets that are not sent again. */
  app.post("/api/notifications/test", async (req) => {
    const user = requireUser(req, "admin")
    const body = parseBody(
      z.object({
        channelId: z.string().uuid().optional(),
        name: z.string().trim().min(1).max(100).optional(),
        type: z.enum(CHANNEL_TYPES),
        config: z.record(z.string(), z.unknown()),
        secret: secretPatch,
      }),
      req.body
    )
    let stored: Record<string, string | undefined> = {}
    let channelName = body.name
    if (body.channelId) {
      const row = await loadChannel(body.channelId)
      channelName ??= row.name
      if (row.type !== body.type) throw badRequest("Jenis kanal tidak cocok dengan kanal yang tersimpan")
      try {
        stored = openSecret(row)
      } catch {
        stored = {}
      }
    }
    const spec = validChannel(body.type, body.config, mergeSecret(stored, body.secret, body.type))
    await refuseInternalDestination(spec)
    try {
      await sendTest({ name: channelName ?? "Uji", type: spec.type, config: spec.config, secret: spec.secret })
    } catch (err) {
      await audit(user, "notification_test", "notification_channel", body.channelId ?? null, { type: body.type, ok: false })
      throw badRequest(`Uji kirim gagal: ${(err as Error).message}`)
    }
    await audit(user, "notification_test", "notification_channel", body.channelId ?? null, { type: body.type, ok: true })
    return { ok: true }
  })

  /** Recent events with what happened to each delivery. */
  app.get("/api/notifications/history", async (req) => {
    requireUser(req, "admin")
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query ?? {})
    const { rows } = await pool.query(
      `SELECT e.id, e.kind, e.severity, e.title, e.body, e.job_id AS "jobId", j.name AS "jobName", e.created_at AS "createdAt",
              COALESCE(json_agg(json_build_object(
                'id', d.id, 'channelId', d.channel_id, 'channelName', c.name, 'channelType', c.type, 'status', d.status,
                'attempts', d.attempts, 'lastError', d.last_error, 'sentAt', d.sent_at, 'nextAttemptAt', d.next_attempt_at)
                ORDER BY d.id) FILTER (WHERE d.id IS NOT NULL), '[]') AS deliveries
         FROM notification_events e
         LEFT JOIN jobs j ON j.id = e.job_id
         LEFT JOIN notification_deliveries d ON d.event_id = e.id
         LEFT JOIN notification_channels c ON c.id = d.channel_id
        WHERE e.kind <> 'test'
        GROUP BY e.id, j.name
        ORDER BY e.id DESC
        LIMIT $1`,
      [q.limit]
    )
    return { events: rows.map((r) => ({ ...r, id: Number(r.id) })) }
  })

  /** Sends a failed (or waiting) delivery again now. */
  app.post("/api/notifications/deliveries/:id/retry", async (req) => {
    const user = requireUser(req, "admin")
    const { id } = parseBody(z.object({ id: z.coerce.number().int().positive() }), req.params)
    const { rows } = await pool.query(
      `UPDATE notification_deliveries SET status = 'pending', next_attempt_at = now(), locked_until = NULL,
              attempts = CASE WHEN status = 'failed' THEN 0 ELSE attempts END
        WHERE id = $1 AND status IN ('failed', 'pending') RETURNING id`,
      [id]
    )
    if (!rows[0]) throw badRequest("Pesan ini sudah terkirim atau sedang dikirim")
    await audit(user, "notification_retry", "notification_delivery", String(id))
    wakeDispatcher()
    return { ok: true }
  })
}
