import { guardRouteAccess } from "../auth/access.js"
import Fastify, { type FastifyInstance } from "fastify"
import cookie from "@fastify/cookie"
import { ZodError, config as zodConfig, locales as zodLocales } from "zod"
import { HttpError } from "./errors.js"
import { jsonReplacer } from "./json.js"
import { findSessionUser, sessionToken } from "../auth/sessions.js"
import { authRoutes } from "../auth/routes.js"
import { userRoutes } from "../users/routes.js"
import { connectionRoutes } from "../connections/routes.js"
import { pipelineRoutes } from "../pipelines/routes.js"
import { jobRoutes } from "../jobs/routes.js"
import { dashboardRoutes } from "../dashboard/routes.js"
import { notificationRoutes } from "../notifications/routes.js"
import { settingsRoutes } from "../settings/routes.js"
import { aiRoutes } from "../ai/routes.js"
import { pool } from "../db/pool.js"
import { log } from "../logger.js"
import { config } from "../config.js"

// validation messages in Indonesian, like the rest of the UI
zodConfig(zodLocales.id())

/**
 * Proxies whose X-Forwarded-For is believed (see buildServer): loopback plus RM_TRUSTED_PROXIES. Exported for the
 * tests in keamanan.test.ts.
 */
export const TRUST_PROXY = config.trustedProxies

export async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    bodyLimit: 10 * 1024 * 1024,
    // X-Forwarded-For is believed only from proxies on this machine (Next.js, Nginx) and those in RM_TRUSTED_PROXIES:
    // req.ip becomes the real client, and a client that sends its own X-Forwarded-For cannot pick its IP (it used to
    // reset the login limiter).
    trustProxy: TRUST_PROXY,
  })
  app.setReplySerializer((payload) => JSON.stringify(payload, jsonReplacer))
  await app.register(cookie)

  app.decorateRequest("user", null)
  app.addHook("onRequest", async (req) => {
    req.user = null
    const token = sessionToken(req)
    if (token) req.user = await findSessionUser(token)
  })

  // Per-user access: a limited user only reaches connections/pipelines/jobs in their scope (404 otherwise).
  app.addHook("preHandler", async (req) => {
    await guardRouteAccess(req.user, req.routeOptions?.url, req.params)
  })

  // Cross-site requests are refused for anything that changes data (CSRF protection on top of SameSite).
  app.addHook("onRequest", async (req, reply) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return
    const origin = req.headers.origin
    const host = req.headers["x-forwarded-host"] ?? req.headers.host
    if (origin && host) {
      try {
        if (new URL(origin).host !== String(host).split(",")[0].trim()) {
          return reply.code(403).send({ error: "Permintaan lintas situs ditolak" })
        }
      } catch {
        return reply.code(403).send({ error: "Origin tidak valid" })
      }
    }
  })

  // QA Rendah (F3): PostgreSQL text and jsonb cannot hold the NUL character; a name like "a\u0000b" reached the
  // metadata database and came back as a 500. Rejected up front, before any route acts on the request.
  app.addHook("preValidation", async (req, reply) => {
    const path = nulPath(req.body)
    if (path !== null) return reply.code(400).send({ error: `Data tidak valid: karakter NUL (\\u0000) tidak diizinkan${path ? ` di ${path}` : ""}` })
  })

  app.setErrorHandler((error, req, reply) => {
    const err = error as Error & { statusCode?: number }
    if (err instanceof HttpError) {
      return reply.code(err.status).send({ error: err.message, details: err.details })
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: "Data tidak valid", details: err.issues })
    }
    const status = err.statusCode
    if (status && status < 500) return reply.code(status).send({ error: err.message })
    // text the metadata database cannot store (invalid byte sequence, NUL in jsonb): bad input, not a server fault
    const code = (err as { code?: string }).code
    if (code === "22021" || code === "22P05") return reply.code(400).send({ error: `Data tidak valid: ${err.message}` })
    log.error("kesalahan server", { url: req.url, method: req.method, error: err.message, stack: err.stack })
    return reply.code(500).send({ error: `Terjadi kesalahan di server: ${err.message}` })
  })
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: `Endpoint tidak ada: ${req.method} ${req.url}` }))

  app.get("/api/health", async () => {
    await pool.query("SELECT 1")
    return { ok: true, time: new Date().toISOString() }
  })

  await app.register(authRoutes)
  await app.register(userRoutes)
  await app.register(connectionRoutes)
  await app.register(pipelineRoutes)
  await app.register(jobRoutes)
  await app.register(dashboardRoutes)
  await app.register(notificationRoutes)
  await app.register(settingsRoutes)
  await app.register(aiRoutes)
  return app
}

/** Path of the first string or key holding a NUL character ("" for the body itself), or null when there is none. */
export function nulPath(v: unknown, path = "", depth = 0): string | null {
  if (typeof v === "string") return v.includes("\u0000") ? path : null
  if (!v || typeof v !== "object" || depth > 64) return null
  for (const [k, x] of Object.entries(v)) {
    const p = path ? `${path}.${k}` : k
    if (k.includes("\u0000")) return p
    const found = nulPath(x, p, depth + 1)
    if (found !== null) return found
  }
  return null
}
