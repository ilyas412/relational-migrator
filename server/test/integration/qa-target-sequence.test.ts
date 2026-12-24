// QA Q11 (E7): a target table created beforehand with its own serial/identity column. The copied rows carry their
// key, which does not advance the target's sequence: the application's first insert after the move failed with
// "duplicate key value violates unique constraint". The job now moves the sequence past the copied keys.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, PG, pgAdmin, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"
import { dropMsDb, hasSqlServer, msExec, msQuery, recreateMsDb } from "./sqlserver-helpers.js"
import { dropOraSchema, hasOracle, oraAdmin, oraExec, recreateOraSchema } from "./oracle-helpers.js"
import oracledb from "oracledb"

let server: Server
let api: Api
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db) as Promise<{ rows: Record<string, unknown>[] }>
const pgConn = (name: string, database: string) => ({ name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 })

beforeAll(async () => {
  await Promise.all(["rm_qa_seq_s", "rm_qa_seq_t"].map(recreatePgDb))
  await sql("rm_qa_seq_s", "CREATE TABLE t (id int PRIMARY KEY, v int); INSERT INTO t SELECT g, g FROM generate_series(1, 50) g; INSERT INTO t VALUES (1000, 0)")
  server = await startServer("rm_meta_qa_seq", 4068)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
})

async function job(src: string, tgt: string, mode: string) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.t"] })
  for (const t of definition.tables) t.targetAction = "create"
  const name = `p${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode, start: true, settings: { autoValidate: "none" } })
  return job.id as string
}
const get = async (id: string) => (await api.get(`/api/jobs/${id}`)).job
const logs = async (id: string) => ((await api.get(`/api/jobs/${id}/logs?limit=500`)).logs as { message: string }[]).map((l) => l.message).join("\n")

describe("Q11 (E7): target sequence of a table created beforehand", () => {
  it(
    "PostgreSQL → PostgreSQL (snapshot + CDC): after the job is finished, an insert without id works",
    async () => {
      await sql("rm_qa_seq_t", "CREATE TABLE public.t (id serial PRIMARY KEY, v int)")
      const src = (await api.post("/api/connections", pgConn("s", "rm_qa_seq_s"))).connection.id
      const tgt = (await api.post("/api/connections", pgConn("t", "rm_qa_seq_t"))).connection.id
      const id = await job(src, tgt, "snapshot_cdc")
      await waitFor(async () => {
        const j = await get(id)
        return j.status === "running" && j.snapshotCompletedAt && j.cdcState && j.cdcState !== "connecting"
      }, 120_000, "CDC berjalan")
      await sql("rm_qa_seq_s", "INSERT INTO t VALUES (2000, 1)")
      await waitFor(async () => Number((await sql("rm_qa_seq_t", "SELECT count(*)::int AS n FROM public.t WHERE id = 2000")).rows[0].n) === 1, 60_000, "baris CDC")
      await api.post(`/api/jobs/${id}/stop`)
      await waitFor(async () => (await get(id)).status === "completed", 120_000, "job selesai")
      const r = (await sql("rm_qa_seq_t", "INSERT INTO public.t (v) VALUES (7) RETURNING id")).rows[0]
      expect(Number(r.id)).toBeGreaterThan(2000)
      expect(await logs(id)).toMatch(/Sequence .*t_id_seq.* dimajukan/)
    },
    slow(300_000)
  )

  it.skipIf(!hasSqlServer)(
    "PostgreSQL → SQL Server: a table with IDENTITY created beforehand takes new rows after the copy",
    async () => {
      const MS = "rm_qa_seq_ms"
      const cfg = (await recreateMsDb(MS, { targetLogin: "rm_qa_seq_msw" }))!
      await msExec(MS, ["CREATE TABLE dbo.t (id int IDENTITY(1,1) PRIMARY KEY, v int)"])
      const src = (await api.post("/api/connections", pgConn("s2", "rm_qa_seq_s"))).connection.id
      const tgt = (await api.post("/api/connections", { name: "ms", ...cfg, maxConcurrentJobs: 5 })).connection.id
      const id = await job(src, tgt, "snapshot")
      await waitFor(async () => (await get(id)).status === "completed", 180_000, "snapshot selesai")
      const r = (await msQuery<{ id: number }>(MS, "INSERT INTO dbo.t (v) OUTPUT inserted.id VALUES (7)"))[0]
      expect(r.id).toBeGreaterThan(1000)
      await dropMsDb(MS, ["rm_qa_seq_msw"]).catch(() => {})
    },
    slow(300_000)
  )

  it.skipIf(!hasOracle)(
    "PostgreSQL → Oracle: an identity column created beforehand moves past the copied keys",
    async () => {
      const S = "RM_QA_SEQ_ORA"
      const cfg = await recreateOraSchema(S)
      // an identity column needs its own sequence
      await oraAdmin((c) => c.execute(`GRANT CREATE SEQUENCE TO ${S}`))
      await oraExec(cfg, ["CREATE TABLE T (ID NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, V NUMBER)"])
      const src = (await api.post("/api/connections", pgConn("s3", "rm_qa_seq_s"))).connection.id
      const tgt = (await api.post("/api/connections", { name: "ora", ...cfg, maxConcurrentJobs: 5 })).connection.id
      const id = await job(src, tgt, "snapshot")
      await waitFor(async () => (await get(id)).status === "completed", 300_000, "snapshot selesai")
      const conn = await oracledb.getConnection({ user: cfg.username!, password: cfg.password!, connectString: `${cfg.host}:${cfg.port}/${cfg.database}` })
      try {
        const out = await conn.execute<{ ID: number }>(`INSERT INTO T (V) VALUES (7) RETURNING ID INTO :id`, { id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } })
        expect(Number((out.outBinds as { id: number[] }).id[0])).toBeGreaterThan(1000)
        await conn.rollback()
      } finally {
        await conn.close()
      }
      expect(await logs(id)).toMatch(/Identity T\.ID dimajukan/)
      await dropOraSchema(S).catch(() => {})
    },
    slow(400_000)
  )
})
