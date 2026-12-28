// Ganti password: tebakan "password saat ini" dibatasi per pengguna, supaya sesi curian tidak bisa dipakai menebak.
import { describe, expect, it, vi } from "vitest"
import Fastify from "fastify"
import { hashPassword } from "../../src/security/passwords.js"
import { HttpError } from "../../src/http/errors.js"

const state = vi.hoisted(() => ({ hash: "", updates: 0 }))
vi.mock("../../src/db/pool.js", () => ({
  pool: {
    query: vi.fn(async (sql: string) => {
      if (sql.startsWith("UPDATE users SET password_hash")) state.updates++
      return { rows: sql.startsWith("SELECT password_hash") ? [{ password_hash: state.hash }] : [] }
    }),
  },
  withTransaction: vi.fn(),
}))
vi.mock("../../src/audit.js", () => ({ audit: vi.fn(async () => {}) }))
vi.mock("../../src/auth/sessions.js", async (orig) => ({
  ...(await orig<typeof import("../../src/auth/sessions.js")>()),
  deleteUserSessions: vi.fn(async () => {}),
}))

const { authRoutes } = await import("../../src/auth/routes.js")

async function app(userId: string) {
  const a = Fastify()
  a.decorateRequest("user", null)
  a.addHook("onRequest", async (req) => {
    req.user = { id: userId, email: "u@x.id", name: "U", role: "operator", scope: "all" }
  })
  a.setErrorHandler((err, _req, reply) =>
    err instanceof HttpError ? reply.code(err.status).send({ error: err.message }) : reply.code(500).send({ error: String(err) })
  )
  await a.register(authRoutes)
  return a
}

const change = (a: Awaited<ReturnType<typeof app>>, currentPassword: string) =>
  a.inject({ method: "POST", url: "/api/auth/password", payload: { currentPassword, newPassword: "BaruSekali2026" } })

describe("pembatas ganti password", () => {
  it("5 password salah lalu 429, juga untuk password yang benar; pengguna lain tidak terdampak", async () => {
    state.hash = await hashPassword("LamaSekali2026")
    const a = await app("user-a")
    for (let i = 0; i < 5; i++) expect((await change(a, "salah" + i)).statusCode).toBe(400)
    const blocked = await change(a, "LamaSekali2026")
    expect(blocked.statusCode).toBe(429)
    expect(state.updates).toBe(0)

    const b = await app("user-b")
    expect((await change(b, "LamaSekali2026")).statusCode).toBe(200)
    expect(state.updates).toBe(1)
  })

  it("password benar menghapus hitungan gagal sebelumnya", async () => {
    state.hash = await hashPassword("LamaSekali2026")
    const a = await app("user-c")
    for (let i = 0; i < 4; i++) expect((await change(a, "salah" + i)).statusCode).toBe(400)
    expect((await change(a, "LamaSekali2026")).statusCode).toBe(200)
    for (let i = 0; i < 4; i++) expect((await change(a, "salah" + i)).statusCode).toBe(400)
    expect((await change(a, "LamaSekali2026")).statusCode).toBe(200)
  })
})
