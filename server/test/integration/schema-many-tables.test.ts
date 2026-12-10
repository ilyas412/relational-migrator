// B8 (uji stres): the schema of a pipeline with ~1,000+ tables did not fit in a query string (HTTP 431).
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, pgAdmin, recreatePgDb, slow, startServer, type Server } from "./helpers.js"

const DB = "st_many_tables"
const N = 1500
let server: Server
let api: Api
let connId: string

beforeAll(async () => {
  await recreatePgDb(DB)
  await pgAdmin(async (c) => {
    // long names on purpose: a list of 1,500 keys like these is ~60 KB once URL-encoded
    const ddl = Array.from({ length: N }, (_, i) => `CREATE TABLE "tabel_transaksi_cabang_${String(i).padStart(4, "0")}" (id int PRIMARY KEY, v text);`)
    await c.query(ddl.join("\n"))
  }, DB)
  server = await startServer("rm_meta_many_tables", 4021)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  connId = (
    await api.post("/api/connections", {
      name: "banyak",
      type: "postgresql",
      host: "127.0.0.1",
      port: 5432,
      database: DB,
      username: "postgres",
      password: "",
      options: {},
    })
  ).connection.id
}, slow(180_000))

afterAll(async () => {
  await server?.stop()
  // 1,500 tables: do not leave them behind after every run
  await pgAdmin(async (c) => {
    await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [DB])
    await c.query(`DROP DATABASE IF EXISTS ${DB}`)
  })
}, slow(120_000))

const keys = Array.from({ length: N }, (_, i) => `public.tabel_transaksi_cabang_${String(i).padStart(4, "0")}`)

describe("schema of a pipeline with many tables", () => {
  it("the old query-string form cannot carry 1,500 table names", async () => {
    await expect(api.get(`/api/connections/${connId}/schema?tables=${encodeURIComponent(keys.join(","))}`)).rejects.toThrow(/→ (400|414|431)/)
  })

  it("POST returns the schema of every requested table, and ignores duplicates", async () => {
    const res = await api.post(`/api/connections/${connId}/schema`, { tables: [...keys, keys[0]] })
    const got = new Set((res.tables as { key: string }[]).map((t) => t.key))
    for (const k of keys) expect(got.has(k), k).toBe(true)
    const one = (res.tables as { key: string; columns: { name: string }[] }[]).find((t) => t.key === keys[7])!
    expect(one.columns.map((c) => c.name)).toEqual(["id", "v"])
  }, slow(120_000))

  it("POST with refresh re-reads the listed tables", async () => {
    await pgAdmin((c) => c.query(`ALTER TABLE tabel_transaksi_cabang_0003 ADD COLUMN baru int`), DB)
    const stale = await api.post(`/api/connections/${connId}/schema`, { tables: [keys[3]] })
    expect((stale.tables as { key: string; columns: { name: string }[] }[]).find((t) => t.key === keys[3])!.columns.map((c) => c.name)).not.toContain("baru")
    const fresh = await api.post(`/api/connections/${connId}/schema`, { tables: [keys[3]], refresh: true })
    expect((fresh.tables as { key: string; columns: { name: string }[] }[]).find((t) => t.key === keys[3])!.columns.map((c) => c.name)).toContain("baru")
  }, slow(60_000))

  it("rejects an empty list and requires login", async () => {
    await expect(api.post(`/api/connections/${connId}/schema`, { tables: [] })).rejects.toThrow()
    const anon = await fetch(`${server.base}/api/connections/${connId}/schema`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tables: [keys[0]] }),
    })
    expect(anon.status).toBe(401)
  })
})
