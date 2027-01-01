// Riwayat perubahan (docs/rancangan/riwayat-perubahan.md), PostgreSQL → PostgreSQL lewat API: insert/update/delete
// tercatat dengan nilai sebelum/sesudah termasking, tidak ganda sesudah kill -9, masa simpan menghapus baris lama,
// tabel tanpa REPLICA IDENTITY FULL mencatat tanpa nilai sebelum dan diberi peringatan.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, PG, dropTestSlots, pgAdmin, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

const SRC = "rm_rw_src"
const TGT = "rm_rw_tgt"
const META = "rm_meta_rw"
const PORT = 4151
const ENV = { WORKER_LEASE_SECONDS: "5" }
let server: Server
let api: Api

const sql = (db: string, q: string, params: unknown[] = []) => pgAdmin((c) => c.query(q, params), db) as Promise<{ rows: Record<string, any>[] }>
const conn = (name: string, database: string) => ({ name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 })
const n = async (q: string) => Number((await sql(TGT, q)).rows[0].n)
const login = async () => {
  api = new Api(server.base)
  await api.post("/api/auth/login", { email: "admin@test.id", password: "rahasia12345" })
}

beforeAll(async () => {
  await dropTestSlots([SRC])
  await Promise.all([recreatePgDb(SRC), recreatePgDb(TGT)])
  await sql(
    SRC,
    `CREATE TABLE pelanggan (id int PRIMARY KEY, email text, saldo int);
     ALTER TABLE pelanggan REPLICA IDENTITY FULL;
     INSERT INTO pelanggan SELECT g, 'rahasia' || g || '@contoh.id', g FROM generate_series(1, 500) g;
     CREATE TABLE catatan (id int PRIMARY KEY, isi text);
     INSERT INTO catatan SELECT g, 'isi ' || g FROM generate_series(1, 10) g;`
  )
  server = await startServer(META, PORT, ENV)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(180_000))
afterAll(async () => {
  await server?.stop()
  await dropTestSlots([SRC])
})

describe("Riwayat perubahan: PostgreSQL → PostgreSQL", () => {
  it(
    "insert/update/delete tercatat termasking; tidak ganda sesudah kill -9; masa simpan; tanpa REPLICA IDENTITY FULL",
    async () => {
      const src = (await api.post("/api/connections", conn("s", SRC))).connection.id
      const tgt = (await api.post("/api/connections", conn("t", TGT))).connection.id
      const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.pelanggan", "public.catatan"] })
      for (const t of definition.tables) t.history = { enabled: true, retentionDays: 30 }
      const pel = definition.tables.find((t: any) => t.source === "public.pelanggan")
      pel.processors = [{ id: "m", kind: "mask", enabled: true, field: "email", mode: "full" }]
      const plan = await api.post("/api/pipelines/plan", { sourceConnectionId: src, targetConnectionId: tgt, definition })
      expect(plan.errors).toEqual([])
      const warn = plan.warnings.map((w: any) => `${w.table}: ${w.message}`).join("\n")
      expect(warn).toMatch(/public\.catatan: Riwayat: PostgreSQL .*REPLICA IDENTITY FULL/)
      expect(warn).not.toMatch(/public\.pelanggan: Riwayat/)
      expect(plan.tables.length).toBe(2)

      const { pipeline } = await api.post("/api/pipelines", { name: "riwayat", sourceConnectionId: src, targetConnectionId: tgt, definition })
      const { job } = await api.post("/api/jobs", { name: "riwayat", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
      const waitCdc = () =>
        waitFor(async () => {
          const d = await api.get(`/api/jobs/${job.id}`)
          if (d.job.status === "failed") throw new Error(d.job.error)
          return d.job.phase === "cdc" && d.job.status === "running" && d.job.snapshotCompletedAt
        }, slow(120_000), "CDC berjalan")
      await waitCdc()
      // snapshot tidak dicatat
      expect(await n("SELECT count(*)::int AS n FROM pelanggan_riwayat")).toBe(0)

      await sql(SRC, "INSERT INTO pelanggan SELECT g, 'baru' || g || '@contoh.id', g FROM generate_series(1001, 1100) g")
      await sql(SRC, "UPDATE pelanggan SET saldo = saldo + 1000 WHERE id <= 50")
      await sql(SRC, "DELETE FROM pelanggan WHERE id BETWEEN 51 AND 70")
      await sql(SRC, "UPDATE catatan SET isi = 'ubah' WHERE id = 1")
      const byOp = async () =>
        Object.fromEntries((await sql(TGT, "SELECT rm_op, count(*)::int AS n FROM pelanggan_riwayat GROUP BY rm_op")).rows.map((r) => [r.rm_op, r.n]))
      await waitFor(async () => {
        const o = await byOp()
        return o.insert === 100 && o.update === 50 && o.delete === 20
      }, slow(60_000), "100 insert, 50 update, 20 delete di riwayat")
      const u = (await sql(TGT, "SELECT * FROM pelanggan_riwayat WHERE rm_op = 'update' AND rm_key->>'id' = '7'")).rows[0]
      expect(u.rm_before).toMatchObject({ id: 7, saldo: 7 })
      expect(u.rm_after).toMatchObject({ id: 7, saldo: 1007 })
      expect(u.rm_after.email).toMatch(/^\*+$/)
      expect(u.rm_commit_at).toBeInstanceOf(Date)
      const d = (await sql(TGT, "SELECT * FROM pelanggan_riwayat WHERE rm_op = 'delete' AND rm_key->>'id' = '60'")).rows[0]
      expect(d).toMatchObject({ rm_after: null })
      expect(d.rm_before).toMatchObject({ id: 60 })
      expect(await n("SELECT count(*)::int AS n FROM pelanggan_riwayat WHERE rm_before::text LIKE '%rahasia%' OR rm_after::text LIKE '%baru%'")).toBe(0)
      // tanpa REPLICA IDENTITY FULL: nilai sebelum kosong, kunci ada
      await waitFor(async () => (await n("SELECT count(*)::int AS n FROM catatan_riwayat")) === 1, slow(30_000), "riwayat catatan")
      const c = (await sql(TGT, "SELECT * FROM catatan_riwayat")).rows[0]
      expect(c).toMatchObject({ rm_op: "update", rm_before: null, rm_key: { id: 1 } })

      // baris riwayat lama untuk masa simpan (dihapus saat CDC mulai lagi)
      await sql(TGT, "INSERT INTO pelanggan_riwayat (rm_id, rm_op, rm_commit_at) VALUES ('lama', 'insert', now() - interval '40 days')")

      // kill -9 saat sumber ditulis 200 transaksi kecil; sesudah restart tidak ada baris riwayat ganda
      const writer = (async () => {
        for (let i = 2001; i <= 2200; i++) await sql(SRC, "INSERT INTO pelanggan VALUES ($1, 'k@contoh.id', 1)", [i])
      })()
      await waitFor(async () => (await n("SELECT count(*)::int AS n FROM pelanggan WHERE id > 2000")) > 30, slow(60_000), "sebagian tertulis")
      await server.kill()
      await writer
      server = await startServer(META, PORT, ENV, false)
      await login()
      await waitFor(async () => (await n("SELECT count(*)::int AS n FROM pelanggan WHERE id > 2000")) === 200, slow(180_000), "200 baris sesudah restart")
      await waitFor(async () => (await n("SELECT count(*)::int AS n FROM pelanggan_riwayat WHERE rm_op = 'insert' AND (rm_key->>'id')::int > 2000")) >= 200, slow(60_000), "riwayat 200 insert")
      await new Promise((r) => setTimeout(r, 3000))
      expect(await n("SELECT count(*)::int AS n FROM pelanggan_riwayat WHERE rm_op = 'insert' AND (rm_key->>'id')::int > 2000")).toBe(200)
      expect(await n("SELECT count(*)::int AS n FROM (SELECT rm_key, rm_op FROM pelanggan_riwayat GROUP BY 1, 2, rm_commit_at HAVING count(*) > 1) x")).toBe(0)
      // masa simpan
      await waitFor(async () => (await n("SELECT count(*)::int AS n FROM pelanggan_riwayat WHERE rm_id = 'lama'")) === 0, slow(60_000), "baris lama dihapus masa simpan")
      // Ulangi snapshot tidak mengosongkan riwayat
      const before = await n("SELECT count(*)::int AS n FROM pelanggan_riwayat")
      await api.post(`/api/jobs/${job.id}/pause`)
      await waitFor(async () => (await api.get(`/api/jobs/${job.id}`)).job.status === "paused", slow(60_000), "dijeda")
      await api.post(`/api/jobs/${job.id}/restart-snapshot`)
      await waitCdc()
      expect(await n("SELECT count(*)::int AS n FROM pelanggan_riwayat")).toBeGreaterThanOrEqual(before)
      await api.post(`/api/jobs/${job.id}/cancel`)
    },
    slow(600_000)
  )
})
