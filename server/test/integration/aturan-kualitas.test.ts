// Aturan kualitas data (docs/rancangan/aturan-kualitas.md), PostgreSQL → PostgreSQL lewat API: catat saja,
// Baris gagal, dan jeda job; ambang; satu notifikasi per aturan; viewer tanpa nilai; lanjut tanpa hilang/ganda.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, PG, dropTestSlots, pgAdmin, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

const SRC = "rm_qk_src"
const TGT = "rm_qk_tgt"
const TGT2 = "rm_qk_tgt2"
const META = "rm_meta_qk"
const PASSWORD = "rahasia12345"
let server: Server
let api: Api
let viewer: Api
let src = ""

const sql = (db: string, q: string, params: unknown[] = []) => pgAdmin((c) => c.query(q, params), db) as Promise<{ rows: Record<string, any>[] }>
const conn = (name: string, database: string) => ({ name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 })
const count = async (db: string, where = "true") => Number((await sql(db, `SELECT count(*)::int AS n FROM pesanan WHERE ${where}`)).rows[0].n)
const events = async (jobId: string) =>
  (await sql(META, "SELECT title, body, data FROM notification_events WHERE kind = 'quality.violated' AND job_id = $1 ORDER BY id", [jobId])).rows

beforeAll(async () => {
  await dropTestSlots([SRC])
  await Promise.all([recreatePgDb(SRC), recreatePgDb(TGT), recreatePgDb(TGT2)])
  // 1000 baris: total negatif di id kelipatan 50 (20 baris), email kosong di id kelipatan 40 (25 baris)
  await sql(
    SRC,
    `CREATE TABLE pesanan (id int PRIMARY KEY, email text, total int);
     INSERT INTO pesanan SELECT g, CASE WHEN g % 40 = 0 THEN NULL ELSE 'rahasia' || g || '@contoh.id' END, CASE WHEN g % 50 = 0 THEN -g ELSE g END
     FROM generate_series(1, 1000) g;`
  )
  server = await startServer(META, 4141, { WORKER_LEASE_SECONDS: "5" })
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: PASSWORD })
  src = (await api.post("/api/connections", conn("s", SRC))).connection.id
  await api.post("/api/users", { name: "v", email: "viewer@test.id", role: "viewer", password: PASSWORD, scope: "all", connectionIds: [] })
  viewer = new Api(server.base)
  await viewer.post("/api/auth/login", { email: "viewer@test.id", password: PASSWORD })
  await api.post("/api/notifications/channels", { name: "kanal", type: "webhook", config: { url: "https://contoh.invalid/hook", format: "json" }, events: ["quality.violated"], jobIds: [], enabled: true })
}, slow(180_000))
afterAll(async () => {
  await server?.stop()
  await dropTestSlots([SRC])
})

async function job(name: string, tgtDb: string, quality: unknown[]) {
  const tgt = (await api.post("/api/connections", conn(`t-${name}`, tgtDb))).connection.id
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.pesanan"] })
  definition.tables[0].quality = quality
  const plan = await api.post("/api/pipelines/plan", { sourceConnectionId: src, targetConnectionId: tgt, definition })
  expect(plan.errors).toEqual([])
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
  return job.id as string
}
const detail = (id: string) => api.get(`/api/jobs/${id}`)
const waitCdc = (id: string) =>
  waitFor(async () => {
    const d = await detail(id)
    if (d.job.status === "failed") throw new Error(`job gagal: ${d.job.error}`)
    return d.job.phase === "cdc" && d.job.status === "running" && d.job.snapshotCompletedAt ? d : null
  }, slow(120_000), "CDC berjalan")
const errorsOf = async (id: string, who = api) => who.get(`/api/jobs/${id}/errors?limit=200`)

describe("Aturan kualitas: PostgreSQL → PostgreSQL", () => {
  it(
    "catat saja + Baris gagal: snapshot dan CDC, satu notifikasi per aturan, baris diperbaiki lewat CDC",
    async () => {
      const id = await job("kualitas", TGT, [
        { id: "total", name: "total positif", expression: "total >= 0", action: "reject" },
        { id: "email", name: "email terisi", expression: "email != null", action: "log", thresholdCount: 10 },
      ])
      await waitCdc(id)
      // 20 baris total negatif ditolak; email kosong tetap ditulis: 25 baris, kecuali 5 (kelipatan 200) yang juga
      // bertotal negatif sehingga ikut ditolak
      await waitFor(async () => (await count(TGT)) === 980, slow(60_000), "980 baris di target")
      expect(await count(TGT, "email IS NULL")).toBe(20)
      expect(await count(TGT, "total < 0")).toBe(0)
      const e1 = await errorsOf(id)
      expect(e1.total).toBe(20)
      expect(new Set(e1.errors.map((e: any) => e.stage))).toEqual(new Set(["kualitas"]))
      expect(e1.errors[0].error).toBe('Aturan kualitas "total positif" dilanggar')
      await waitFor(async () => (await events(id)).length === 2, slow(30_000), "2 notifikasi")

      // CDC: 5 baris baru melanggar, 1 baris lama diperbaiki di sumber
      await sql(SRC, "INSERT INTO pesanan SELECT g, 'x' || g || '@contoh.id', -1 FROM generate_series(2001, 2005) g")
      await sql(SRC, "UPDATE pesanan SET total = 50 WHERE id = 50")
      await waitFor(async () => (await errorsOf(id)).total === 25 && (await count(TGT, "id = 50 AND total = 50")) === 1, slow(60_000), "CDC: 25 Baris gagal, id 50 diperbaiki")
      expect(await count(TGT, "id > 2000")).toBe(0)
      // tidak ada notifikasi baru di run yang sama
      expect(await events(id)).toHaveLength(2)
      const ev = await events(id)
      for (const e of ev) expect(`${e.title} ${e.body}`).not.toMatch(/rahasia|@contoh/)

      // metrik per tahap: disimpan ke meta tiap 2 dtk (Baris gagal langsung), jadi tunggu simpanan berikutnya
      let stages: any = {}
      await waitFor(
        async () => {
          stages = (await detail(id)).metrics?.stages?.["public.pesanan"] ?? {}
          return stages["kualitas:total"]?.errors === 25
        },
        slow(15_000),
        "metrik kualitas:total tersimpan = 25"
      )
      expect(stages["kualitas:total"].errors).toBe(25)
      expect(stages["kualitas:email"].errors).toBe(25)

      // viewer: Baris gagal tanpa payload, log tanpa nilai
      const v = await errorsOf(id, viewer)
      expect(v.errors.every((e: any) => e.payload === null)).toBe(true)
      const logs = await viewer.get(`/api/jobs/${id}/logs?level=warn&limit=50`)
      expect(JSON.stringify(logs)).not.toMatch(/rahasia|@contoh/)
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(300_000)
  )

  it(
    "jeda job: dijeda saat ambang tercapai, lanjut tanpa hilang/ganda, dijeda lagi di run berikutnya",
    async () => {
      const id = await job("kualitas-jeda", TGT2, [{ id: "total", name: "total positif", expression: "total >= 0", action: "pause", thresholdCount: 5 }])
      await waitFor(async () => (await detail(id)).job.status === "paused", slow(120_000), "job dijeda aturan")
      expect((await events(id))[0].data).toMatchObject({ rule: "total", action: "pause" })
      expect((await errorsOf(id)).total).toBeGreaterThanOrEqual(5)
      await api.post(`/api/jobs/${id}/resume`)
      await waitCdc(id)
      const good = Number((await sql(SRC, "SELECT count(*)::int AS n FROM pesanan WHERE total >= 0")).rows[0].n)
      await waitFor(async () => (await count(TGT2)) === good, slow(60_000), "baris baik lengkap")
      expect(Number((await sql(TGT2, "SELECT count(*) - count(DISTINCT id) AS d FROM pesanan")).rows[0].d)).toBe(0)
      // 6 pelanggaran baru di CDC → dijeda lagi (run baru, hitungan dari nol); notifikasi dibatasi sekali per jam
      await sql(SRC, "INSERT INTO pesanan SELECT g, 'y@contoh.id', -1 FROM generate_series(3001, 3006) g")
      await waitFor(async () => (await detail(id)).job.status === "paused", slow(60_000), "dijeda lagi")
      expect(await events(id)).toHaveLength(1)
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(300_000)
  )

  it("syarat tidak valid ditolak saat pipeline disimpan", async () => {
    const tgt = (await api.post("/api/connections", conn("t-salah", TGT))).connection.id
    const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.pesanan"] })
    definition.tables[0].quality = [{ id: "x", name: "salah", expression: "total >=", action: "log" }]
    await api.post("/api/pipelines", { name: "salah", sourceConnectionId: src, targetConnectionId: tgt, definition }, 400)
  })
})
