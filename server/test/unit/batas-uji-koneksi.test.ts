// Tes koneksi dengan host/kredensial bebas dibatasi per pengguna (pemindaian jaringan, tebak password database).
import { describe, expect, it, vi } from "vitest"
import Fastify from "fastify"
import { HttpError } from "../../src/http/errors.js"

const calls = vi.hoisted(() => ({ n: 0 }))
vi.mock("../../src/db/pool.js", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) }, longQuery: vi.fn() }))
vi.mock("../../src/audit.js", () => ({ audit: vi.fn(async () => {}) }))
vi.mock("../../src/connectors/registry.js", async (orig) => ({
  ...(await orig<typeof import("../../src/connectors/registry.js")>()),
  withConnector: vi.fn(async () => {
    calls.n++
    throw new Error("connect ECONNREFUSED")
  }),
}))

const { connectionRoutes, MAX_CONNECTION_TESTS } = await import("../../src/connections/routes.js")

async function app(id: string, role: "viewer" | "operator" = "operator") {
  const a = Fastify()
  a.decorateRequest("user", null)
  a.addHook("onRequest", async (req) => {
    req.user = { id, email: `${id}@x.id`, name: id, role, scope: "all" }
  })
  a.setErrorHandler((err, _req, reply) =>
    err instanceof HttpError ? reply.code(err.status).send({ error: err.message }) : reply.code(500).send({ error: String(err) })
  )
  await a.register(connectionRoutes)
  return a
}

const test = (a: Awaited<ReturnType<typeof app>>) =>
  a.inject({
    method: "POST",
    url: "/api/connections/test",
    payload: { name: "x", type: "postgresql", host: "10.0.0.9", database: "d", username: "u", password: "tebak", options: {} },
  })

describe("pembatas tes koneksi", () => {
  it(`${MAX_CONNECTION_TESTS} tes lalu 429 tanpa menyentuh database; pengguna lain tidak terdampak`, async () => {
    const a = await app("op-a")
    for (let i = 0; i < MAX_CONNECTION_TESTS; i++) {
      const r = await test(a)
      expect(r.statusCode).toBe(200)
      expect(r.json().ok).toBe(false)
    }
    const before = calls.n
    const blocked = await test(a)
    expect(blocked.statusCode).toBe(429)
    expect(calls.n).toBe(before)
    expect((await test(await app("op-b"))).statusCode).toBe(200)
  })

  it("viewer tetap 403, tidak dihitung", async () => {
    const v = await app("viewer-a", "viewer")
    for (let i = 0; i < MAX_CONNECTION_TESTS + 2; i++) expect((await test(v)).statusCode).toBe(403)
  })

  it("tes koneksi tersimpan dibatasi per koneksi, juga untuk viewer", async () => {
    const saved = (a: Awaited<ReturnType<typeof app>>, n = 1) =>
      a.inject({ method: "POST", url: `/api/connections/00000000-0000-4000-8000-00000000000${n}/test` })
    const v = await app("viewer-b", "viewer")
    // koneksi tidak ada (pool tiruan kosong): tetap dihitung, karena batas dicek sebelum mencari koneksi
    for (let i = 0; i < MAX_CONNECTION_TESTS; i++) expect((await saved(v)).statusCode).not.toBe(429)
    expect((await saved(v)).statusCode).toBe(429)
    expect((await saved(v, 2)).statusCode).not.toBe(429)
    expect((await saved(await app("viewer-c", "viewer"))).statusCode).not.toBe(429)

    // tes koneksi baru punya hitungan sendiri
    const o = await app("op-c")
    for (let i = 0; i < MAX_CONNECTION_TESTS; i++) expect((await test(o)).statusCode).toBe(200)
    expect((await saved(o)).statusCode).not.toBe(429)
  })
})
