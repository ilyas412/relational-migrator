// QA Q10: PostgreSQL → MySQL, text keys that differ only by case or accent overwrote each other (default
// utf8mb4_0900_ai_ci): 3,674 rows became 2,027, job "Selesai", 0 error rows. Key columns now compare byte for byte;
// an existing target table whose key collation merges keys is reported (plan, job creation, job log).
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"
import { dropMsDb, hasSqlServer, msExec, msQuery, recreateMsDb } from "./sqlserver-helpers.js"

let server: Server
let api: Api
const sql = (db: string, q: string, p: unknown[] = []) => pgAdmin((c) => c.query(q, p), db)
const my = async (db: string, q: string) => myAdmin(async (c) => (await c.query(q))[0] as unknown as Record<string, unknown>[], db)
const conn = (name: string, type: string, database: string) =>
  type === "mysql"
    ? { name, type, host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 }
    : { name, type, host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 }
const WORDS = ["abc", "ABC", "Abc", "ábc", "áBC", "e", "é", "E", "ß", "ss", "i", "I", "ı", "İ", "x", "x ", "x  ", "中", "😀", "😁"]

beforeAll(async () => {
  await Promise.all([recreatePgDb("rm_qa_coll"), recreateMyDb("rm_qa_coll_my"), recreateMyDb("rm_qa_coll_old")])
  await sql("rm_qa_coll", "CREATE TABLE k (id varchar(20) PRIMARY KEY, v int)")
  for (let i = 0; i < WORDS.length; i++) await sql("rm_qa_coll", "INSERT INTO k VALUES ($1, $2)", [WORDS[i], i])
  // a target table made beforehand with the server's default (case/accent-insensitive) collation
  await my("rm_qa_coll_old", "CREATE TABLE k (id varchar(20) PRIMARY KEY, v int) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci")
  server = await startServer("rm_meta_qa_coll", 4060)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
})

async function pipeline(src: string, tgt: string) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.k"] })
  const n = `p${Math.random().toString(36).slice(2, 8)}`
  return { definition, pipeline: (await api.post("/api/pipelines", { name: n, sourceConnectionId: src, targetConnectionId: tgt, definition })).pipeline }
}
async function run(src: string, tgt: string, mode = "snapshot_cdc") {
  const { pipeline: p } = await pipeline(src, tgt)
  const res = await api.post("/api/jobs", { name: p.name, pipelineId: p.id, mode, start: true, settings: { autoValidate: "none" } })
  await waitFor(async () => {
    const j = (await api.get(`/api/jobs/${res.job.id}`)).job
    return (j.status === "running" && j.snapshotCompletedAt) || j.status === "completed"
  }, slow(120_000), "snapshot selesai")
  return res as { job: { id: string }; warnings: string[] }
}

describe("Q10: text keys compare byte for byte", () => {
  it(
    "PostgreSQL → MySQL: keys differing by case, accent or trailing spaces stay separate (snapshot and CDC)",
    async () => {
      const src = (await api.post("/api/connections", conn("src", "postgresql", "rm_qa_coll"))).connection.id
      const tgt = (await api.post("/api/connections", conn("my", "mysql", "rm_qa_coll_my"))).connection.id
      const { job } = await run(src, tgt)
      expect(Number((await my("rm_qa_coll_my", "SELECT count(*) AS n FROM k"))[0].n)).toBe(WORDS.length)
      await sql("rm_qa_coll", "INSERT INTO k VALUES ('ABc', 100), ('x   ', 101); UPDATE k SET v = -1 WHERE id = 'abc'")
      const want = JSON.stringify((await sql("rm_qa_coll", "SELECT id, v FROM k ORDER BY convert_to(id, 'UTF8')")).rows)
      await waitFor(
        async () => JSON.stringify(await my("rm_qa_coll_my", "SELECT id, v FROM k ORDER BY CAST(id AS binary)")) === want,
        slow(60_000),
        "target sama"
      )
      expect(Number((await my("rm_qa_coll_my", "SELECT v FROM k WHERE id = 'ABC'"))[0].v)).toBe(1)
      await api.post(`/api/jobs/${job.id}/cancel`)
    },
    slow(600_000)
  )

  it(
    "an existing MySQL target table with a case-insensitive key collation is reported in the plan, at job creation and in the log",
    async () => {
      const src = (await api.post("/api/connections", conn("src2", "postgresql", "rm_qa_coll"))).connection.id
      const tgt = (await api.post("/api/connections", conn("old", "mysql", "rm_qa_coll_old"))).connection.id
      const { definition } = await pipeline(src, tgt)
      const plan = await api.post("/api/pipelines/plan", { sourceConnectionId: src, targetConnectionId: tgt, definition })
      expect(JSON.stringify(plan.warnings)).toContain("utf8mb4_0900_ai_ci")
      const res = await run(src, tgt, "snapshot")
      expect(res.warnings.join(" ")).toMatch(/kolom kunci id memakai kolasi utf8mb4_0900_ai_ci.*saling menimpa/)
      const logs = ((await api.get(`/api/jobs/${res.job.id}/logs?limit=500`)).logs as { message: string }[]).map((l) => l.message)
      expect(logs.some((m) => m.includes("utf8mb4_0900_ai_ci"))).toBe(true)
    },
    slow(600_000)
  )

  it.skipIf(!hasSqlServer)(
    "PostgreSQL → SQL Server: case/accent variants stay separate; an existing CI table is reported",
    async () => {
      const MS = "rm_qa_coll_ms"
      const cfg = (await recreateMsDb(MS, { cdc: false, targetLogin: "rm_qa_coll_w" }))!
      const src = (await api.post("/api/connections", conn("src3", "postgresql", "rm_qa_coll"))).connection.id
      const tgt = (await api.post("/api/connections", { name: "ms", ...cfg, maxConcurrentJobs: 5 })).connection.id
      const { job } = await run(src, tgt, "snapshot")
      await waitFor(async () => (await api.get(`/api/jobs/${job.id}`)).job.status === "completed", slow(60_000), "selesai")
      // SQL Server ignores trailing spaces in every comparison: 'x', 'x ' and 'x  ' are one key there (documented)
      const n = (await msQuery<{ n: number }>(MS, "SELECT count(*) AS n FROM dbo.k"))[0].n
      expect(n).toBeGreaterThanOrEqual(WORDS.length - 2)
      const ids = (await msQuery<{ id: string }>(MS, "SELECT id FROM dbo.k")).map((r) => r.id)
      for (const w of ["abc", "ABC", "Abc", "ábc", "áBC", "e", "é", "E", "i", "I"]) expect(ids).toContain(w)
      await msExec(MS, ["DROP TABLE dbo.k", "CREATE TABLE dbo.k (id nvarchar(20) COLLATE SQL_Latin1_General_CP1_CI_AS PRIMARY KEY, v int)"])
      const res = await run(src, tgt, "snapshot")
      expect(res.warnings.join(" ")).toContain("SQL_Latin1_General_CP1_CI_AS")
      await dropMsDb(MS, ["rm_qa_coll_w"]).catch(() => {})
    },
    slow(600_000)
  )
})
