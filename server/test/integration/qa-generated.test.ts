// QA Q7: PostgreSQL GENERATED … STORED columns became NULL in the target after CDC inserts/updates (pgoutput leaves
// generated columns out before PostgreSQL 18). Also checked: MySQL STORED and VIRTUAL generated columns as source.
import { afterAll, beforeAll, describe, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

let server: Server
let api: Api
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db)
const my = async (db: string, q: string) => myAdmin(async (c) => (await c.query(q))[0] as unknown as Record<string, unknown>[], db)
const conn = (name: string, type: string, database: string) =>
  type === "mysql"
    ? { name, type, host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 }
    : { name, type, host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 }

beforeAll(async () => {
  await Promise.all([recreatePgDb("rm_qa_gen"), recreatePgDb("rm_qa_gen_t"), recreateMyDb("rm_qa_gen_my"), recreateMyDb("rm_qa_gen_mys"), recreatePgDb("rm_qa_gen_myt")])
  await sql("rm_qa_gen", "CREATE TABLE g (id int PRIMARY KEY, a int, d int GENERATED ALWAYS AS (a * 2) STORED); INSERT INTO g(id, a) VALUES (1, 1)")
  await my("rm_qa_gen_mys", "CREATE TABLE g (id int PRIMARY KEY, a int, s int AS (a * 2) STORED, v int AS (a * 3) VIRTUAL)")
  await my("rm_qa_gen_mys", "INSERT INTO g(id, a) VALUES (1, 1)")
  server = await startServer("rm_meta_qa_gen", 4057)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
})

async function startJob(src: string, tgt: string, tables: string[]) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables })
  const n = `j${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name: n, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name: n, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
  await waitFor(async () => {
    const j = (await api.get(`/api/jobs/${job.id}`)).job
    return j.status === "running" && j.snapshotCompletedAt
  }, slow(120_000), "snapshot selesai")
  return job.id as string
}

describe("Q7: generated columns through CDC", () => {
  it(
    "PostgreSQL STORED → PostgreSQL and MySQL targets",
    async () => {
      const src = (await api.post("/api/connections", conn("src", "postgresql", "rm_qa_gen"))).connection.id
      const pgT = (await api.post("/api/connections", conn("pg", "postgresql", "rm_qa_gen_t"))).connection.id
      const myT = (await api.post("/api/connections", conn("my", "mysql", "rm_qa_gen_my"))).connection.id
      const jobs = [await startJob(src, pgT, ["public.g"]), await startJob(src, myT, ["public.g"])]
      await sql("rm_qa_gen", "INSERT INTO g(id, a) VALUES (11, 5); UPDATE g SET a = 7 WHERE id = 1")
      const want = JSON.stringify([{ id: 1, a: 7, d: 14 }, { id: 11, a: 5, d: 10 }])
      await waitFor(async () => JSON.stringify((await sql("rm_qa_gen_t", "SELECT id, a, d FROM g ORDER BY id")).rows) === want, slow(60_000), "target PostgreSQL")
      await waitFor(async () => JSON.stringify(await my("rm_qa_gen_my", "SELECT id, a, d FROM g ORDER BY id")) === want, slow(60_000), "target MySQL")
      for (const j of jobs) await api.post(`/api/jobs/${j}/cancel`)
    },
    slow(600_000)
  )

  it(
    "MySQL STORED and VIRTUAL → PostgreSQL",
    async () => {
      const src = (await api.post("/api/connections", conn("mys", "mysql", "rm_qa_gen_mys"))).connection.id
      const tgt = (await api.post("/api/connections", conn("myt", "postgresql", "rm_qa_gen_myt"))).connection.id
      const j = await startJob(src, tgt, ["rm_qa_gen_mys.g"])
      await my("rm_qa_gen_mys", "INSERT INTO g(id, a) VALUES (11, 5)")
      await my("rm_qa_gen_mys", "UPDATE g SET a = 7 WHERE id = 1")
      const want = JSON.stringify([{ id: 1, a: 7, s: 14, v: 21 }, { id: 11, a: 5, s: 10, v: 15 }])
      await waitFor(async () => JSON.stringify((await sql("rm_qa_gen_myt", "SELECT id, a, s, v FROM g ORDER BY id")).rows) === want, slow(60_000), "target dari MySQL")
      await api.post(`/api/jobs/${j}/cancel`)
    },
    slow(600_000)
  )
})
