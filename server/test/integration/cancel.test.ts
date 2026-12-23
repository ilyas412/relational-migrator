// Cancel stops a job at once even when a statement runs for a long time (stress test B4: on a loaded machine
// "Batalkan" waited for the running statements, more than 180 s). The long statement here is a write or a read
// blocked by a lock held in another session: without cancelling it the job would wait for the lock.
import type pg from "pg"
import type mysql from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, dropTestSlots, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"
import pgLib from "pg"
import mysqlLib from "mysql2/promise"

let server: Server
let api: Api
const ids: Record<string, string> = {}

const pgConn = (name: string, database: string, extra: Record<string, unknown> = {}) => ({
  name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, ...extra,
})
const myConn = (name: string, database: string) => ({
  name, type: "mysql", host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {},
})

beforeAll(async () => {
  await Promise.all([recreatePgDb("cancel_src"), recreatePgDb("cancel_tgt"), recreateMyDb("cancel_my")])
  await pgAdmin((c) => c.query("CREATE TABLE t (id integer PRIMARY KEY, v text); INSERT INTO t SELECT g, md5(g::text) FROM generate_series(1, 100000) g"), "cancel_src")
  await myAdmin(async (c) => {
    await c.query("CREATE TABLE m (id int PRIMARY KEY, v varchar(40))")
    await c.query("INSERT INTO m WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 900) SELECT n, MD5(n) FROM s")
  }, "cancel_my")
  server = await startServer("rm_meta_cancel", 4031)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  // the source is throttled so the snapshot is still running when the target table is locked
  ids.src = (await api.post("/api/connections", pgConn("src", "cancel_src", { rowsPerSecond: 3000 }))).connection.id
  ids.tgt = (await api.post("/api/connections", pgConn("tgt", "cancel_tgt", { maxConcurrentJobs: 5 }))).connection.id
  ids.my = (await api.post("/api/connections", myConn("my", "cancel_my"))).connection.id
}, slow(120_000))

afterAll(async () => {
  await server?.stop()
  await dropTestSlots(["cancel_src"])
})

async function makeJob(src: string, tables: string[], name: string) {
  const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids[src], targetConnectionId: ids.tgt, tables })
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: ids[src], targetConnectionId: ids.tgt, definition: draft.definition })
  const { job } = await api.post("/api/jobs", {
    name,
    pipelineId: pipeline.id,
    mode: "snapshot_cdc",
    start: true,
    settings: { batchSize: 500, readersPerTable: 1, autoValidate: "none", maxRetries: 0 },
  })
  return job.id as string
}

/** Cancels the job and returns the seconds until it is no longer running. */
async function cancelAndTime(jobId: string) {
  const t0 = Date.now()
  await api.post(`/api/jobs/${jobId}/cancel`, {})
  const job = await waitFor(async () => {
    const { job } = await api.get(`/api/jobs/${jobId}`)
    return job.status !== "running" ? job : null
  }, 60_000, "job berhenti")
  return { status: job.status as string, seconds: (Date.now() - t0) / 1000 }
}

describe("cancel during a long-running statement (B4)", () => {
  it("PostgreSQL target write blocked by a lock: the job is cancelled within seconds, the slot is removed", async () => {
    const jobId = await makeJob("src", ["public.t"], "pg-lock")
    await waitFor(async () => {
      const d = await api.get(`/api/jobs/${jobId}`)
      return (d.tables?.[0]?.rowsWritten ?? 0) > 2000
    }, 60_000, "snapshot berjalan")
    // another session holds the target table: the next INSERT of the job waits for it
    const locker: pg.Client = new pgLib.Client({ ...PG, database: "cancel_tgt" })
    await locker.connect()
    try {
      await locker.query("BEGIN; LOCK TABLE t IN ACCESS EXCLUSIVE MODE")
      await waitFor(async () => {
        const r = await pgAdmin((c) => c.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = 'cancel_tgt' AND wait_event_type = 'Lock'"))
        return r.rows[0].n > 0
      }, 30_000, "penulis job menunggu lock")
      const r = await cancelAndTime(jobId)
      expect(r.status).toBe("cancelled")
      expect(r.seconds).toBeLessThan(slow(20))
    } finally {
      await locker.query("ROLLBACK").catch(() => {})
      await locker.end().catch(() => {})
    }
    const slots = await pgAdmin((c) => c.query("SELECT slot_name FROM pg_replication_slots WHERE database = 'cancel_src'"))
    expect(slots.rows).toEqual([])
    const pubs = await pgAdmin((c) => c.query("SELECT pubname FROM pg_publication"), "cancel_src")
    expect(pubs.rows).toEqual([])
    const logs = (await api.get(`/api/jobs/${jobId}/logs?limit=200`)).logs as { message: string }[]
    expect(logs.some((l) => l.message.startsWith("Batalkan: kueri yang sedang berjalan dihentikan"))).toBe(true)
  }, slow(240_000))

  it("MySQL source read blocked by a lock: the job is cancelled within seconds", async () => {
    // another session holds the source table for writing: the job's snapshot SELECT waits for it
    const locker: mysql.Connection = await mysqlLib.createConnection({ allowPublicKeyRetrieval: true, ...MY, database: "cancel_my" })
    try {
      await locker.query("LOCK TABLES m WRITE")
      const jobId = await makeJob("my", ["cancel_my.m"], "my-lock")
      await waitFor(async () => {
        const [rows] = await myAdmin((c) => c.query("SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE DB = 'cancel_my' AND (STATE LIKE 'Waiting for table%' OR STATE LIKE 'Waiting for global read lock%')"))
        return Number((rows as { n: number }[])[0].n) > 0
      }, 60_000, "pembaca job menunggu lock")
      const r = await cancelAndTime(jobId)
      expect(r.status).toBe("cancelled")
      expect(r.seconds).toBeLessThan(slow(20))
    } finally {
      await locker.query("UNLOCK TABLES").catch(() => {})
      await locker.end().catch(() => {})
    }
  }, slow(240_000))
})
