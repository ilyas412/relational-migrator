import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { assertConnectionAccess } from "../auth/access.js"
import { getConnectionConfig } from "../connections/repo.js"
import { createConnector } from "../connectors/registry.js"
import type { DbType, SourceConnector, SqlObject } from "../connectors/types.js"
import { audit } from "../audit.js"
import { badRequest, conflict, HttpError } from "../http/errors.js"
import { parseBody, requireUser } from "../http/context.js"
import { AiError, MAX_SQL_CHARS, buildPayload, callClaude, payloadHash, referencedTables, type ConvertItem } from "./convert.js"
import { aiCredentials, aiSettingsInput, getAiSettings, saveAiSettings } from "./settings.js"

const KIND_LABEL: Record<SqlObject["kind"], string> = {
  view: "view",
  materialized_view: "materialized view",
  procedure: "procedure",
  function: "function",
  package: "package",
}

const requestSchema = z
  .object({
    sourceConnectionId: z.string().uuid(),
    targetType: z.enum(["postgresql", "mysql", "oracle", "sqlserver"]),
    objectIds: z.array(z.string().min(1).max(600)).max(20).default([]),
    query: z.string().max(MAX_SQL_CHARS).optional(),
  })
  .refine((b) => b.objectIds.length > 0 || Boolean(b.query?.trim()), "Pilih objek atau tulis query")

async function withSource<T>(id: string, fn: (src: SourceConnector, type: DbType) => Promise<T>): Promise<T> {
  const cfg = await getConnectionConfig(id)
  const conn = createConnector(cfg)
  try {
    return await fn(conn, cfg.type)
  } finally {
    await conn.close().catch(() => {})
  }
}

/** Builds exactly what would be sent: SQL definitions read from the source catalog plus the referenced table schema. */
async function build(body: z.infer<typeof requestSchema>) {
  const settings = await getAiSettings()
  if (!settings.enabled) throw badRequest("Konversi SQL dengan AI belum dinyalakan admin (Pengaturan → AI)")
  return withSource(body.sourceConnectionId, async (src, sourceType) => {
    if (sourceType === "mongodb") throw badRequest("Sumber MongoDB tidak punya view/prosedur SQL untuk dikonversi")
    const items: ConvertItem[] = []
    if (body.objectIds.length) {
      if (!src.listSqlObjects || !src.sqlObjectDefinition) throw badRequest("Konektor ini belum bisa membaca definisi objek")
      const all = new Map((await src.listSqlObjects()).map((o) => [o.id, o]))
      for (const id of body.objectIds) {
        const o = all.get(id)
        if (!o) throw badRequest("Objek tidak ditemukan lagi di sumber; muat ulang daftar")
        const def = await src.sqlObjectDefinition(o)
        if (!def) throw badRequest(`Definisi ${o.namespace}.${o.name} tidak bisa dibaca (hak akses atau objek terenkripsi)`)
        items.push({ label: `${KIND_LABEL[o.kind]} ${o.namespace}.${o.name}`, sql: def })
      }
    }
    if (body.query?.trim()) items.push({ label: "query", sql: body.query })
    const size = items.reduce((n, i) => n + i.sql.length, 0)
    if (size > MAX_SQL_CHARS) throw badRequest(`Total definisi ${size} karakter; batasnya ${MAX_SQL_CHARS}. Pilih objek lebih sedikit.`)
    const list = src.listTables ? await src.listTables() : await src.introspect()
    const keys = referencedTables(list, items)
    const tables = keys.length ? await src.introspect({ tables: keys }) : []
    const payload = buildPayload(settings.model, sourceType, body.targetType, items, tables)
    return { payload, hash: payloadHash(payload), objects: items.length, tables: tables.map((t) => t.key), keySet: settings.keySet }
  })
}

export async function aiRoutes(app: FastifyInstance) {
  app.get("/api/settings/ai", async (req) => {
    requireUser(req, "admin")
    return { settings: await getAiSettings() }
  })

  app.put("/api/settings/ai", async (req) => {
    const user = requireUser(req, "admin")
    const body = parseBody(aiSettingsInput, req.body)
    const settings = await saveAiSettings(body, user.id)
    // the key itself is never audited or logged
    await audit(user, "ai_settings_update", "settings", "ai", { enabled: body.enabled, model: body.model, keyChanged: Boolean(body.apiKey), keyCleared: Boolean(body.clearKey) })
    return { settings }
  })

  /** Whether the feature can be used (any signed-in user; no key material). */
  app.get("/api/ai/status", async (req) => {
    requireUser(req)
    const s = await getAiSettings()
    return { enabled: s.enabled, keySet: s.keySet, model: s.model }
  })

  app.get("/api/ai/objects", async (req) => {
    const user = requireUser(req, "operator")
    const { connectionId } = z.object({ connectionId: z.string().uuid() }).parse(req.query)
    await assertConnectionAccess(user, connectionId)
    return withSource(connectionId, async (src) => {
      if (!src.listSqlObjects) return { objects: [], supported: false }
      return { objects: await src.listSqlObjects(), supported: true }
    }).catch((err) => {
      if (err instanceof HttpError) throw err
      throw badRequest(`Daftar objek sumber tidak bisa dibaca: ${(err as Error).message}`)
    })
  })

  /** Shows exactly what would be sent. Nothing leaves the server here. */
  app.post("/api/ai/preview", async (req) => {
    const user = requireUser(req, "operator")
    const body = parseBody(requestSchema, req.body)
    await assertConnectionAccess(user, body.sourceConnectionId)
    const b = await build(body).catch(rethrow)
    return { ...b, bytes: Buffer.byteLength(b.payload.system + b.payload.user) }
  })

  /** Sends the approved payload. The hash must match a fresh build, so only what the person saw is sent. */
  app.post("/api/ai/convert", async (req) => {
    const user = requireUser(req, "operator")
    const body = parseBody(requestSchema.and(z.object({ approvedHash: z.string().regex(/^[0-9a-f]{64}$/) })), req.body)
    await assertConnectionAccess(user, body.sourceConnectionId)
    const creds = await aiCredentials()
    if (!creds) throw badRequest("Kunci API belum diisi admin atau fitur dimatikan (Pengaturan → AI)")
    const b = await build(body).catch(rethrow)
    if (b.hash !== body.approvedHash) throw conflict("Definisi atau pengaturan berubah sejak pratinjau. Tinjau ulang apa yang akan dikirim.")
    const started = Date.now()
    try {
      const r = await callClaude(b.payload, creds.apiKey)
      await audit(user, "ai_convert", "connection", body.sourceConnectionId, {
        targetType: body.targetType,
        objects: b.objects,
        tables: b.tables.length,
        hash: b.hash,
        model: r.model,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        ms: Date.now() - started,
      })
      return { ...r, hash: b.hash }
    } catch (err) {
      if (err instanceof AiError) {
        await audit(user, "ai_convert_failed", "connection", body.sourceConnectionId, { hash: b.hash, error: err.message })
        throw new HttpError(err.status, err.message)
      }
      throw err
    }
  })
}

function rethrow(err: unknown): never {
  if (err instanceof HttpError) throw err
  throw badRequest(`Definisi sumber tidak bisa dibaca: ${(err as Error).message}`)
}
