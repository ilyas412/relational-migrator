// COOKIE_SECURE=auto: cookie sesi Secure hanya untuk permintaan HTTPS (X-Forwarded-Proto dari proxy tepercaya),
// dengan nama __Secure-rm_session agar tidak bentrok dengan cookie HTTP biasa di nama host yang sama.
import { afterEach, describe, expect, it, vi } from "vitest"
import Fastify from "fastify"
import cookie from "@fastify/cookie"
import { hashPassword } from "../../src/security/passwords.js"
import { HttpError } from "../../src/http/errors.js"
import { config } from "../../src/config.js"

const state = vi.hoisted(() => ({ hash: "", deleted: [] as (string | undefined)[] }))
vi.mock("../../src/db/pool.js", () => ({
  pool: {
    query: vi.fn(async (sql: string) => ({
      rows: sql.startsWith("SELECT id, email")
        ? [{ id: "u1", email: "a@x.id", name: "A", role: "admin", access_scope: "all", password_hash: state.hash, active: true }]
        : [],
    })),
  },
  withTransaction: vi.fn(),
}))
vi.mock("../../src/audit.js", () => ({ audit: vi.fn(async () => {}) }))
vi.mock("../../src/auth/sessions.js", async (orig) => ({
  ...(await orig<typeof import("../../src/auth/sessions.js")>()),
  createSession: vi.fn(async () => ({ token: "tok", expires: new Date(Date.now() + 3600_000) })),
  deleteSession: vi.fn(async (t: string | undefined) => void state.deleted.push(t)),
}))

const { authRoutes } = await import("../../src/auth/routes.js")
const { sessionToken } = await import("../../src/auth/sessions.js")
const original = config.cookieSecure
afterEach(() => {
  config.cookieSecure = original
})

async function app() {
  // seperti produksi: rm-web/Nginx di loopback adalah proxy tepercaya
  const a = Fastify({ trustProxy: ["loopback"] })
  await a.register(cookie)
  a.decorateRequest("user", null)
  a.setErrorHandler((err, _req, reply) =>
    err instanceof HttpError ? reply.code(err.status).send({ error: err.message }) : reply.code(500).send({ error: String(err) })
  )
  await a.register(authRoutes)
  return a
}

async function login(proto?: string) {
  state.hash ||= await hashPassword("RahasiaSekali2026")
  const r = await (await app()).inject({
    method: "POST",
    url: "/api/auth/login",
    remoteAddress: "127.0.0.1",
    headers: proto ? { "x-forwarded-proto": proto } : {},
    payload: { email: "a@x.id", password: "RahasiaSekali2026" },
  })
  expect(r.statusCode).toBe(200)
  return String(r.headers["set-cookie"])
}

describe("COOKIE_SECURE", () => {
  it("auto: HTTPS dapat __Secure-rm_session dengan Secure, HTTP dapat rm_session tanpa Secure", async () => {
    config.cookieSecure = "auto"
    const https = await login("https")
    expect(https).toMatch(/^__Secure-rm_session=tok;/)
    expect(https).toMatch(/; Secure/)
    const http = await login()
    expect(http).toMatch(/^rm_session=tok;/)
    expect(http).not.toMatch(/Secure/)
  })

  it("auto: X-Forwarded-Proto dari alamat yang tidak dipercaya diabaikan", async () => {
    config.cookieSecure = "auto"
    state.hash ||= await hashPassword("RahasiaSekali2026")
    const r = await (await app()).inject({
      method: "POST",
      url: "/api/auth/login",
      remoteAddress: "10.1.2.3",
      headers: { "x-forwarded-proto": "https" },
      payload: { email: "a@x.id", password: "RahasiaSekali2026" },
    })
    expect(String(r.headers["set-cookie"])).toMatch(/^rm_session=tok;/)
  })

  it("false dan true tidak bergantung protokol", async () => {
    config.cookieSecure = false
    expect(await login("https")).toMatch(/^rm_session=tok;(?!.*Secure)/)
    config.cookieSecure = true
    expect(await login()).toMatch(/^__Secure-rm_session=tok;.*Secure/)
  })

  it("logout menghapus kedua cookie dan memakai token Secure lebih dulu", async () => {
    const r = await (await app()).inject({
      method: "POST",
      url: "/api/auth/logout",
      cookies: { rm_session: "biasa", "__Secure-rm_session": "aman" },
    })
    expect(state.deleted.at(-1)).toBe("aman")
    const set = ([] as string[]).concat(r.headers["set-cookie"] ?? [])
    expect(set.some((c) => c.startsWith("rm_session=;"))).toBe(true)
    expect(set.some((c) => c.startsWith("__Secure-rm_session=;") && c.includes("Secure"))).toBe(true)
    expect(sessionToken({ cookies: { rm_session: "biasa" } })).toBe("biasa")
  })
})
