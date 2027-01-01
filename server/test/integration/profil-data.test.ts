// Profil data (docs/rancangan/profil-data.md), PostgreSQL → PostgreSQL lewat API: sampel dan seluruh tabel,
// maxRows memotong, batas baris per detik koneksi ditaati, viewer tanpa nilai, sumber tidak berubah.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, PG, pgAdmin, recreatePgDb, slow, startServer, type Server } from "./helpers.js"

const SRC = "rm_pf_src"
const TGT = "rm_pf_tgt"
const META = "rm_meta_pf"
const PASSWORD = "rahasia12345"
let server: Server
let api: Api
let viewer: Api
let src = ""
let tgt = ""
let definition: any

const sql = (db: string, q: string, params: unknown[] = []) => pgAdmin((c) => c.query(q, params), db) as Promise<{ rows: Record<string, any>[] }>
const conn = (name: string, database: string, rowsPerSecond = 0) => ({
  name,
  type: "postgresql",
  host: PG.host,
  port: PG.port,
  database,
  username: PG.user,
  password: PG.password,
  options: {},
  maxConcurrentJobs: 5,
  rowsPerSecond,
})
const sourceState = async () =>
  (
    await sql(
      SRC,
      `SELECT (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast'))::int AS rel,
              (SELECT count(*) FROM barang)::int AS n, (SELECT md5(string_agg(t::text, ',' ORDER BY id)) FROM barang t) AS h`
    )
  ).rows[0]

beforeAll(async () => {
  await recreatePgDb(SRC)
  await recreatePgDb(TGT)
  // nama: 1 dari 10 kosong, nilai berulang tiap 50; kode: 1 dari 1000 lebih dari 8 karakter; stok melebihi int32 di 3 baris
  await sql(
    SRC,
    `CREATE TABLE barang (id int PRIMARY KEY, nama text, kode text, stok bigint, harga numeric(10,2), dibuat timestamptz);
     INSERT INTO barang SELECT g,
       CASE WHEN g % 10 = 0 THEN NULL ELSE 'barang ' || (g % 50) END,
       CASE WHEN g % 1000 = 0 THEN 'KODE-PANJANG-' || g ELSE 'K' || g END,
       CASE WHEN g IN (7, 8, 9) THEN 5000000000 ELSE g END,
       g * 0.25, timestamptz '2026-01-01' + g * interval '1 minute'
     FROM generate_series(1, 20000) g;`
  )
  server = await startServer(META, 4131)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: PASSWORD })
  src = (await api.post("/api/connections", conn("s", SRC))).connection.id
  tgt = (await api.post("/api/connections", conn("t", TGT))).connection.id
  await api.post("/api/users", { name: "v", email: "viewer@test.id", role: "viewer", password: PASSWORD, scope: "all", connectionIds: [] })
  viewer = new Api(server.base)
  await viewer.post("/api/auth/login", { email: "viewer@test.id", password: PASSWORD })
  definition = (await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.barang"] })).definition
  const cols = definition.tables[0].columns
  cols.find((c: any) => c.source === "kode").nativeType = "varchar(8)"
  cols.find((c: any) => c.source === "kode").type = "string"
  cols.find((c: any) => c.source === "stok").type = "int32"
}, slow(180_000))
afterAll(async () => {
  await server?.stop()
})

const profile = (who: Api, extra: Record<string, unknown> = {}, status = 200) =>
  who.post("/api/pipelines/profile", { sourceConnectionId: src, targetConnectionId: tgt, definition, table: "public.barang", ...extra }, status)
const col = (p: any, name: string) => p.columns.find((c: any) => c.source === name)

describe("Profil data: PostgreSQL → PostgreSQL", () => {
  it("seluruh tabel: angka tepat, nilai berisiko di tipe target, sumber tidak berubah", async () => {
    const before = await sourceState()
    const p = await profile(api, { mode: "full", maxRows: 1_000_000 })
    expect(p).toMatchObject({ mode: "full", rowsRead: 20000, rowsProfiled: 20000, truncated: null })
    expect(col(p, "nama")).toMatchObject({ nulls: 2000, nullPct: 10, distinct: 45, duplicates: 18000 - 45, maxLength: 9 })
    expect(col(p, "id")).toMatchObject({ distinct: 20000, duplicates: 0, min: "1", max: "20000" })
    expect(col(p, "harga")).toMatchObject({ min: "0.25", max: "5000.00" })
    // bentuk kanonik konektor PostgreSQL: UTC, 6 digit mikrodetik
    const first = (await sql(SRC, `SELECT to_char(min(dibuat) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS m FROM barang`)).rows[0].m as string
    expect(col(p, "dibuat").min).toBe(first)
    expect(col(p, "kode").risky).toBe(20)
    expect(col(p, "kode").riskExamples[0]).toMatch(/melebihi panjang kolom 8/)
    expect(col(p, "stok").risky).toBe(3)
    expect(col(p, "stok").riskExamples[0]).toMatch(/di luar jangkauan int32/)
    expect(await sourceState()).toEqual(before)
  })

  it("sampel acak (bawaan): 1000 baris, ditandai sampel", async () => {
    const p = await profile(api)
    expect(p).toMatchObject({ mode: "sample", sampled: "random", rowsProfiled: 1000, truncated: null })
    expect(col(p, "nama").nullPct).toBeGreaterThan(4)
    expect(col(p, "nama").nullPct).toBeLessThan(18)
  })

  it("maxRows memotong; batas baris per detik koneksi ditaati", async () => {
    const p = await profile(api, { mode: "full", maxRows: 3000 })
    expect(p).toMatchObject({ rowsRead: 3000, truncated: "rows" })
    await api.put(`/api/connections/${src}`, conn("s", SRC, 2000))
    const t0 = Date.now()
    const q = await profile(api, { mode: "full", maxRows: 5000 })
    const elapsed = Date.now() - t0
    expect(q).toMatchObject({ rowsRead: 5000, rowsPerSecond: 2000 })
    // 5 batch @1000 baris pada 2000 baris/dtk: batch terakhir menunggu ≥ 2 dtk
    expect(elapsed).toBeGreaterThanOrEqual(1900)
    await api.put(`/api/connections/${src}`, conn("s", SRC, 0))
  })

  it("viewer: jumlah terlihat, nilai tidak", async () => {
    const p = await profile(viewer, { mode: "full", maxRows: 1_000_000 })
    expect(p.valuesHidden).toBe(true)
    expect(col(p, "nama")).toMatchObject({ nulls: 2000, distinct: 45, min: null, max: null })
    expect(col(p, "kode")).toMatchObject({ risky: 20, riskExamples: [] })
    expect(JSON.stringify(p)).not.toContain("barang 1")
  })

  it("tabel tidak ada di pipeline → 400", async () => {
    await profile(api, { table: "public.tidak_ada" }, 400)
  })
})
