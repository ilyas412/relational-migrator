// Login: paling banyak 100 gagal per 15 menit per IP (semua email). IP yang dihitung adalah req.ip dengan TRUST_PROXY
// seperti produksi: IP asli pengguna di belakang Nginx -> Next.js, dan X-Forwarded-For dari klien tidak bisa memilihnya.
import { beforeEach, describe, expect, it, vi } from "vitest"
import Fastify from "fastify"
import cookie from "@fastify/cookie"
import { HttpError } from "../../src/http/errors.js"

const OWNER = "pemilik@contoh.id"
const GOOD = "BenarSekali2026"
vi.mock("../../src/db/pool.js", () => ({
  pool: {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("SELECT id, email, name, role") && params?.[0] === OWNER)
        return { rows: [{ id: "u1", email: OWNER, name: "P", role: "operator", access_scope: "all", password_hash: "h", active: true }] }
      return { rows: [] }
    }),
  },
  withTransaction: vi.fn(),
}))
vi.mock("../../src/audit.js", () => ({ audit: vi.fn(async () => {}) }))
// scrypt asli 100x terlalu lambat untuk tes unit; yang diuji di sini limiternya
vi.mock("../../src/security/passwords.js", async (orig) => ({
  ...(await orig<typeof import("../../src/security/passwords.js")>()),
  verifyPassword: vi.fn(async (pw: string) => pw === GOOD),
}))

const { authRoutes } = await import("../../src/auth/routes.js")
const { TRUST_PROXY } = await import("../../src/http/server.js")
const { MAX_IP_FAILURES } = await import("../../src/auth/sessions.js")

let app: Awaited<ReturnType<typeof build>>
async function build() {
  const a = Fastify({ trustProxy: TRUST_PROXY })
  await a.register(cookie)
  a.decorateRequest("user", null)
  a.setErrorHandler((err, _req, reply) =>
    err instanceof HttpError ? reply.code(err.status).send({ error: err.message }) : reply.code(500).send({ error: String(err) })
  )
  await a.register(authRoutes)
  return a
}
beforeEach(async () => {
  app = await build()
})

let seq = 0
const freshEmail = () => `acak${++seq}@contoh.id`

// Jalur produksi. Nginx menimpa X-Forwarded-For dengan $remote_addr (rm-tls.conf). proxy.ts memindah header itu ke
// x-rm-claimed-for. Next.js mengisi X-Forwarded-For dengan alamat soketnya (Nginx, 127.0.0.1), dan route.ts mengirim
// "<claimed>, <peer>" ke API dari 127.0.0.1.
const viaNginx = (realIp: string) => ({ remoteAddress: "127.0.0.1", xff: `${realIp}, 127.0.0.1` })
// Langsung ke :3000 dari jaringan dengan X-Forwarded-For palsu: claimed = header palsu, peer = IP asli klien.
const directToWeb = (realIp: string, spoof: string) => ({ remoteAddress: "127.0.0.1", xff: `${spoof}, ${realIp}` })
// Langsung ke API (seandainya :4000 terjangkau) dengan header palsu.
const directToApi = (realIp: string, spoof: string) => ({ remoteAddress: realIp, xff: spoof })

const login = (via: { remoteAddress: string; xff: string }, email: string, password = "salah-sekali") =>
  app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: via.remoteAddress, headers: { "x-forwarded-for": via.xff }, payload: { email, password } })

async function failMany(n: number, via: () => { remoteAddress: string; xff: string }) {
  for (let i = 0; i < n; i++) expect((await login(via(), freshEmail())).statusCode).toBe(401)
}

describe("batas login gagal per IP", () => {
  it("100 gagal (email berbeda) lewat Nginx: IP itu diblokir, termasuk password benar; IP lain tidak", async () => {
    await failMany(MAX_IP_FAILURES, () => viaNginx("203.0.113.10"))
    expect((await login(viaNginx("203.0.113.10"), freshEmail())).statusCode).toBe(429)
    expect((await login(viaNginx("203.0.113.10"), OWNER, GOOD)).statusCode).toBe(429)
    // pengguna lain di belakang Nginx yang sama tidak ikut terblokir (bukan dihitung sebagai 127.0.0.1)
    expect((await login(viaNginx("203.0.113.11"), OWNER, GOOD)).statusCode).toBe(200)
  })

  it("99 gagal belum diblokir", async () => {
    await failMany(MAX_IP_FAILURES - 1, () => viaNginx("203.0.113.20"))
    expect((await login(viaNginx("203.0.113.20"), OWNER, GOOD)).statusCode).toBe(200)
  })

  it("langsung ke web dengan X-Forwarded-For palsu yang berganti tiap permintaan: tetap dihitung di IP asli", async () => {
    await failMany(MAX_IP_FAILURES, () => directToWeb("198.51.100.30", `10.9.${seq % 250}.${seq % 200}`))
    expect((await login(directToWeb("198.51.100.30", "10.250.0.1"), OWNER, GOOD)).statusCode).toBe(429)
    // IP yang dipalsukan tidak ikut terblokir
    expect((await login(viaNginx("10.9.1.1"), OWNER, GOOD)).statusCode).toBe(200)
  })

  it("rantai palsu berisi loopback atau IP proxy tidak bisa menggeser IP asli", async () => {
    await failMany(MAX_IP_FAILURES, () => directToWeb("198.51.100.40", `${seq}.1.1.1, 127.0.0.1`))
    expect((await login(directToWeb("198.51.100.40", "8.8.8.8, 127.0.0.1"), OWNER, GOOD)).statusCode).toBe(429)
  })

  it("langsung ke API dengan X-Forwarded-For palsu: dihitung di alamat soket", async () => {
    await failMany(MAX_IP_FAILURES, () => directToApi("192.0.2.50", `172.16.${seq % 250}.1`))
    expect((await login(directToApi("192.0.2.50", "172.16.9.9"), OWNER, GOOD)).statusCode).toBe(429)
  })

  it("login berhasil di tengah jalan tidak mereset hitungan IP", async () => {
    await failMany(60, () => viaNginx("203.0.113.60"))
    expect((await login(viaNginx("203.0.113.60"), OWNER, GOOD)).statusCode).toBe(200)
    await failMany(40, () => viaNginx("203.0.113.60"))
    expect((await login(viaNginx("203.0.113.60"), OWNER, GOOD)).statusCode).toBe(429)
  })
})
