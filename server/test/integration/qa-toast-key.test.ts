// QA Q6: an UPDATE that changes the key of a row with a long (TOAST) value the update did not touch: PostgreSQL does
// not send that value, and the row rewritten under its new key got NULL (NOT NULL column: error record, old row left
// behind). SQL Server does the same with unchanged (max) columns. Also covered: a row that newly passes a filter.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"
import { dropMsDb, enableTableCdc, hasSqlServer, msExec, recreateMsDb, sqlServerConfig } from "./sqlserver-helpers.js"

let server: Server
let api: Api
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db)
const pgConn = (name: string, database: string) => ({
  name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5,
})
const myConn = (name: string, database: string) => ({
  name, type: "mysql", host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5,
})
const BIG = "(SELECT string_agg(md5(random()::text), '') FROM generate_series(1, 600) WHERE g > 0)" // ~19 KB, toasted

beforeAll(async () => {
  await Promise.all([recreatePgDb("rm_qa_toast"), recreatePgDb("rm_qa_toast_t"), recreateMyDb("rm_qa_toast_my")])
  await sql("rm_qa_toast", `CREATE TABLE t (id int PRIMARY KEY, x text NOT NULL, k text); INSERT INTO t SELECT g, ${BIG}, 'n' FROM generate_series(1, 5) g`)
  await sql("rm_qa_toast", `CREATE TABLE f (id int PRIMARY KEY, x text NOT NULL, aktif boolean); INSERT INTO f SELECT g, ${BIG}, g = 1 FROM generate_series(1, 3) g`)
  server = await startServer("rm_meta_qa_toast", 4056)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
})

async function startJob(src: string, tgt: string, tables: string[], edit?: (d: any) => void) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables })
  edit?.(definition)
  const n = `j${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name: n, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name: n, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
  await waitFor(async () => {
    const j = (await api.get(`/api/jobs/${job.id}`)).job
    return j.status === "running" && j.snapshotCompletedAt
  }, slow(120_000), "snapshot selesai")
  return job.id as string
}

const md5s = async (db: string, t: string) => (await sql(db, `SELECT id, md5(x) AS h FROM ${t} ORDER BY id`)).rows

describe("Q6: unchanged long values when the key changes", () => {
  it(
    "PostgreSQL → PostgreSQL and MySQL: key update keeps the long text; a row entering a filter gets it too",
    async () => {
      const src = (await api.post("/api/connections", pgConn("src", "rm_qa_toast"))).connection.id
      const pgT = (await api.post("/api/connections", pgConn("pg", "rm_qa_toast_t"))).connection.id
      const myT = (await api.post("/api/connections", myConn("my", "rm_qa_toast_my"))).connection.id
      const j1 = await startJob(src, pgT, ["public.t", "public.f"], (d) => {
        const f = d.tables.find((t: any) => t.source === "public.f")
        f.processors = [{ id: "p1", kind: "filter", expression: "aktif == true" }]
      })
      const j2 = await startJob(src, myT, ["public.t"])
      await sql("rm_qa_toast", "UPDATE t SET id = id + 100 WHERE id <= 3; UPDATE t SET id = 50, k = 'baru' WHERE id = 4")
      await sql("rm_qa_toast", "UPDATE f SET aktif = true WHERE id = 2") // x not sent: unchanged TOAST
      const want = JSON.stringify(await md5s("rm_qa_toast", "t"))
      await waitFor(async () => JSON.stringify(await md5s("rm_qa_toast_t", "t")) === want, slow(60_000), "target PostgreSQL t")
      await waitFor(
        async () =>
          JSON.stringify((await myAdmin(async (c) => (await c.query("SELECT id, md5(x) AS h FROM t ORDER BY id"))[0], "rm_qa_toast_my"))) === want,
        slow(60_000),
        "target MySQL t"
      )
      const wantF = JSON.stringify((await sql("rm_qa_toast", "SELECT id, md5(x) AS h FROM f WHERE aktif ORDER BY id")).rows)
      await waitFor(async () => JSON.stringify(await md5s("rm_qa_toast_t", "f")) === wantF, slow(60_000), "target f berfilter")
      for (const j of [j1, j2]) {
        const job = (await api.get(`/api/jobs/${j}`)).job
        expect(job.openErrors).toBe(0)
        await api.post(`/api/jobs/${j}/cancel`)
      }
    },
    slow(600_000)
  )

  it.skipIf(!hasSqlServer)(
    "SQL Server (max) column unchanged by a key update",
    async () => {
      const MS = "rm_qa_toast_ms"
      await recreateMsDb(MS)
      await recreatePgDb("rm_qa_toast_mst")
      await msExec(MS, [
        "CREATE TABLE dbo.t (id int PRIMARY KEY, x nvarchar(max) NOT NULL, k nvarchar(10) NULL)",
        "INSERT dbo.t (id, x, k) SELECT v, REPLICATE(CAST(CONCAT(N'isi', v) AS nvarchar(max)), 20000), N'n' FROM (VALUES (1), (2)) AS s(v)",
      ])
      await enableTableCdc(MS, "dbo", "t")
      const src = (await api.post("/api/connections", { name: "ms", type: "sqlserver", ...sqlServerConfig(MS) })).connection.id
      const tgt = (await api.post("/api/connections", pgConn("mst", "rm_qa_toast_mst"))).connection.id
      await waitFor(async () => {
        const pre = await api.post(`/api/connections/${src}/prerequisites`, { tables: ["dbo.t"], cdc: true })
        return pre.checks.find((c: any) => c.key === "capture_job")?.ok
      }, slow(60_000), "job capture berjalan")
      const j = await startJob(src, tgt, ["dbo.t"])
      await msExec(MS, ["UPDATE dbo.t SET id = 10 WHERE id = 1"])
      await waitFor(
        async () => {
          const r = (await sql("rm_qa_toast_mst", "SELECT id, length(x) AS l FROM public.t ORDER BY id").catch(() => ({ rows: [] }))).rows
          return JSON.stringify(r) === JSON.stringify([{ id: 2, l: 80000 }, { id: 10, l: 80000 }])
        },
        slow(90_000),
        "target dari SQL Server"
      )
      expect((await api.get(`/api/jobs/${j}`)).job.openErrors).toBe(0)
      await api.post(`/api/jobs/${j}/cancel`)
      await dropMsDb(MS).catch(() => {})
    },
    slow(600_000)
  )
})
