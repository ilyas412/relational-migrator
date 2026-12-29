// QA Q4: one terminated connection to a PostgreSQL target (restart, failover, pg_terminate_backend) killed the whole
// API process: the client checked out of the pool had no 'error' listener. Here the app's connections to the target,
// the source (walsender included) and the metadata database are terminated over and over while CDC writes; the
// server process (same PID, nothing restarts it in tests) must stay alive and the data must end up identical.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, dropTestSlots, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"
import { dropMsDb, hasSqlServer, msAdmin, msQuery, recreateMsDb } from "./sqlserver-helpers.js"

let server: Server
let api: Api
const ids: Record<string, string> = {}
const META = "rm_meta_qa_loss"
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const pgConn = (name: string, database: string) => ({
  name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5,
})
const myConn = (name: string, database: string) => ({
  name, type: "mysql", host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5,
})

beforeAll(async () => {
  await Promise.all([recreatePgDb("rm_qa_loss_src"), recreatePgDb("rm_qa_loss_tgt"), recreateMyDb("rm_qa_loss_my")])
  await pgAdmin((c) => c.query("CREATE TABLE t (id serial PRIMARY KEY, v int); INSERT INTO t(v) SELECT g FROM generate_series(1, 2000) g"), "rm_qa_loss_src")
  server = await startServer(META, 4052)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  ids.src = (await api.post("/api/connections", pgConn("src", "rm_qa_loss_src"))).connection.id
  ids.tgt = (await api.post("/api/connections", pgConn("tgt", "rm_qa_loss_tgt"))).connection.id
  ids.my = (await api.post("/api/connections", myConn("my", "rm_qa_loss_my"))).connection.id
}, slow(120_000))

afterAll(async () => {
  for (const j of Object.values(jobs)) await api.post(`/api/jobs/${j}/cancel`).catch(() => {})
  await server?.stop()
  await dropTestSlots(["rm_qa_loss_src"])
})

const jobs: Record<string, string> = {}
async function startJob(tgt: string) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.src, targetConnectionId: ids[tgt], tables: ["public.t"] })
  const { pipeline } = await api.post("/api/pipelines", { name: `loss-${tgt}`, sourceConnectionId: ids.src, targetConnectionId: ids[tgt], definition })
  const { job } = await api.post("/api/jobs", { name: `loss-${tgt}`, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none", maxRetries: 100 } })
  jobs[tgt] = job.id
  await waitFor(async () => {
    const j = (await api.get(`/api/jobs/${job.id}`)).job
    return j.status === "running" && j.snapshotCompletedAt
  }, slow(120_000), "snapshot selesai")
  return job.id as string
}

/** Terminates the app's own PostgreSQL connections to `db` (application_name of both the connector and the metadata pool). */
const terminatePg = (db: string) =>
  pgAdmin(
    async (c) =>
      Number(
        (
          await c.query(
            "SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE datname = $1 AND application_name = 'universal-db-migrator' AND pid <> pg_backend_pid()",
            [db]
          )
        ).rows[0].n
      ),
    "postgres"
  )
const killMy = (db: string) =>
  myAdmin(async (c) => {
    const [rows] = (await c.query("SELECT ID AS id FROM information_schema.PROCESSLIST WHERE DB = ? AND ID <> CONNECTION_ID()", [db])) as unknown as [{ id: number }[]]
    for (const r of rows) await c.query(`KILL ${Number(r.id)}`).catch(() => {})
    return rows.length
  })

async function sourceSum() {
  return Number((await pgAdmin((c) => c.query("SELECT coalesce(sum(v), 0)::bigint AS s FROM t"), "rm_qa_loss_src")).rows[0].s)
}

describe("Q4: lost connections never kill the process", () => {
  it(
    "PostgreSQL target, source and metadata connections terminated 40× during writes",
    async () => {
      const pid = server.pid
      const jobId = await startJob("tgt")
      let stop = false
      const writer = (async () => {
        while (!stop) {
          await pgAdmin((c) => c.query("UPDATE t SET v = v + 1 WHERE id % 7 = 0"), "rm_qa_loss_src").catch(() => {})
          await sleep(40)
        }
      })()
      let terminated = 0
      for (let i = 0; i < 40; i++) {
        await sleep(500)
        // target every round; source (walsender included) and metadata every few rounds
        terminated += await terminatePg("rm_qa_loss_tgt")
        if (i % 4 === 1) terminated += await terminatePg("rm_qa_loss_src")
        if (i % 4 === 3) terminated += await terminatePg(META)
        expect(server.exited(), `proses mati pada putaran ${i}:\n${server.logs().slice(-2000)}`).toBe(false)
      }
      stop = true
      await writer
      expect(terminated).toBeGreaterThan(5)
      expect(server.exited()).toBe(false)
      expect(server.pid).toBe(pid)
      expect((await fetch(`${server.base}/api/health`)).ok).toBe(true)
      // the job recovers on its own (retry from checkpoint) and the target catches up
      const want = await sourceSum()
      await waitFor(
        async () => Number((await pgAdmin((c) => c.query("SELECT coalesce(sum(v), 0)::bigint AS s FROM t"), "rm_qa_loss_tgt")).rows[0].s) === want,
        slow(180_000),
        "target sama dengan sumber"
      )
      const j = (await api.get(`/api/jobs/${jobId}`)).job
      expect(["running", "queued"]).toContain(j.status)
    },
    slow(600_000)
  )

  it(
    "MySQL target connections killed 30× during writes",
    async () => {
      const pid = server.pid
      const jobId = await startJob("my")
      let stop = false
      const writer = (async () => {
        while (!stop) {
          await pgAdmin((c) => c.query("UPDATE t SET v = v + 1 WHERE id % 11 = 0"), "rm_qa_loss_src").catch(() => {})
          await sleep(40)
        }
      })()
      let killed = 0
      for (let i = 0; i < 30; i++) {
        await sleep(500)
        killed += await killMy("rm_qa_loss_my")
        expect(server.exited(), `proses mati pada putaran ${i}:\n${server.logs().slice(-2000)}`).toBe(false)
      }
      stop = true
      await writer
      expect(killed).toBeGreaterThan(0)
      expect(server.pid).toBe(pid)
      expect(server.exited()).toBe(false)
      const want = await sourceSum()
      await waitFor(
        async () => Number((await myAdmin((c) => c.query("SELECT coalesce(sum(v), 0) AS s FROM t"), "rm_qa_loss_my"))[0][0].s) === want,
        slow(180_000),
        "target MySQL sama dengan sumber"
      )
      expect(["running", "queued"]).toContain((await api.get(`/api/jobs/${jobId}`)).job.status)
    },
    slow(600_000)
  )

  it.skipIf(!hasSqlServer)(
    "SQL Server target sessions killed 20× during writes",
    async () => {
      const pid = server.pid
      const cfg = (await recreateMsDb("rm_qa_loss_ms", { cdc: false, targetLogin: "rm_qa_loss_w" }))!
      ids.ms = (await api.post("/api/connections", { name: "ms", ...cfg, maxConcurrentJobs: 5 })).connection.id
      const jobId = await startJob("ms")
      let stop = false
      const writer = (async () => {
        while (!stop) {
          await pgAdmin((c) => c.query("UPDATE t SET v = v + 1 WHERE id % 13 = 0"), "rm_qa_loss_src").catch(() => {})
          await sleep(40)
        }
      })()
      let killed = 0
      for (let i = 0; i < 20; i++) {
        await sleep(500)
        killed += await msAdmin(async (p) => {
          const r = await p.request().query("SELECT session_id AS id FROM sys.dm_exec_sessions WHERE login_name = 'rm_qa_loss_w' AND session_id <> @@SPID")
          for (const x of r.recordset) await p.request().query(`KILL ${Number(x.id)}`).catch(() => {})
          return r.recordset.length
        })
        expect(server.exited(), `proses mati pada putaran ${i}:\n${server.logs().slice(-2000)}`).toBe(false)
      }
      stop = true
      await writer
      expect(killed).toBeGreaterThan(0)
      expect(server.pid).toBe(pid)
      const want = await sourceSum()
      await waitFor(async () => Number((await msQuery<{ s: number }>("rm_qa_loss_ms", "SELECT COALESCE(SUM(CAST(v AS bigint)), 0) AS s FROM dbo.t"))[0]?.s) === want, slow(180_000), "target SQL Server sama")
      expect(["running", "queued"]).toContain((await api.get(`/api/jobs/${jobId}`)).job.status)
      await api.post(`/api/jobs/${jobId}/cancel`).catch(() => {})
      await dropMsDb("rm_qa_loss_ms", ["rm_qa_loss_w"])
    },
    slow(600_000)
  )
})
