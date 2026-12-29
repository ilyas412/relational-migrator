// QA Q5: retrying a failed row replayed the stored (old) change: it overwrote newer values CDC had applied since and
// revived rows deleted at the source. A retry now writes the row's current source state (or deletes it), once per key,
// stays correct while CDC writes the same rows, and replays changes of keyless tables only while they still hold.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, dropTestSlots, PG, pgAdmin, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

let server: Server
let api: Api
const SRC = "rm_qa_retry", TGT = "rm_qa_retry_t"
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db)
const rows = async (db: string, t: string) => (await sql(db, `SELECT * FROM ${t} ORDER BY 1, 2`)).rows
const pgConn = (name: string, database: string) => ({
  name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5,
})
let jobId = ""
const openErrors = async () => Number((await api.get(`/api/jobs/${jobId}`)).job.openErrors)

beforeAll(async () => {
  await Promise.all([recreatePgDb(SRC), recreatePgDb(TGT)])
  await sql(SRC, "CREATE TABLE t (id int PRIMARY KEY, v int, w text); INSERT INTO t SELECT g, g, 'x' FROM generate_series(1, 50) g")
  await sql(SRC, "CREATE TABLE nk (a int, b text); ALTER TABLE nk REPLICA IDENTITY FULL; INSERT INTO nk VALUES (1, 'satu')")
  server = await startServer("rm_meta_qa_retry", 4055)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  const a = (await api.post("/api/connections", pgConn("src", SRC))).connection.id
  const b = (await api.post("/api/connections", pgConn("tgt", TGT))).connection.id
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: a, targetConnectionId: b, tables: ["public.t", "public.nk"] })
  const { pipeline } = await api.post("/api/pipelines", { name: "retry", sourceConnectionId: a, targetConnectionId: b, definition })
  const { job } = await api.post("/api/jobs", { name: "retry", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
  jobId = job.id
  await waitFor(async () => {
    const j = (await api.get(`/api/jobs/${jobId}`)).job
    return j.status === "running" && j.snapshotCompletedAt
  }, slow(120_000), "snapshot selesai")
}, slow(240_000))
afterAll(async () => {
  await api?.post(`/api/jobs/${jobId}/cancel`).catch(() => {})
  await server?.stop()
  await dropTestSlots([SRC])
})

describe("Q5: retry applies the current source state", () => {
  it(
    "stale errors (newer value since, row deleted since, several errors per key) settle on the source state",
    async () => {
      await sql(TGT, "ALTER TABLE t ADD CONSTRAINT tolak CHECK (v <> 77777)")
      await sql(SRC, "UPDATE t SET v = 77777 WHERE id = 1; INSERT INTO t VALUES (90001, 77777, 'baru')")
      // three failures for the same key
      for (const w of ["a", "b", "c"]) await sql(SRC, `UPDATE t SET v = 77777, w = '${w}' WHERE id = 5`)
      await waitFor(async () => (await openErrors()) >= 5, slow(60_000), "baris gagal tercatat")
      await sql(TGT, "ALTER TABLE t DROP CONSTRAINT tolak")
      // newer changes reach the target through CDC
      await sql(SRC, "UPDATE t SET v = 2 WHERE id = 1; DELETE FROM t WHERE id = 90001; UPDATE t SET v = 55, w = 'akhir' WHERE id = 5")
      await waitFor(async () => (await sql(TGT, "SELECT v FROM t WHERE id = 5")).rows[0]?.v === 55, slow(60_000), "CDC menerapkan perubahan baru")
      const r = await api.post(`/api/jobs/${jobId}/errors/retry`, {})
      expect(r.resolved).toBe(5)
      expect(r.failed).toBe(0)
      expect(await rows(TGT, "t")).toEqual(await rows(SRC, "t"))
      expect((await sql(TGT, "SELECT count(*)::int AS n FROM t WHERE id = 90001")).rows[0].n).toBe(0)
      expect(await openErrors()).toBe(0)
    },
    slow(300_000)
  )

  it(
    "a retry while CDC keeps changing the same rows does not leave an older state behind",
    async () => {
      await sql(TGT, "ALTER TABLE t ADD CONSTRAINT tolak CHECK (v <> 77777)")
      await sql(SRC, "UPDATE t SET v = 77777 WHERE id BETWEEN 10 AND 30")
      await waitFor(async () => (await openErrors()) >= 21, slow(60_000), "baris gagal tercatat")
      await sql(TGT, "ALTER TABLE t DROP CONSTRAINT tolak")
      let stop = false
      const writer = (async () => {
        let i = 0
        while (!stop) {
          await sql(SRC, `UPDATE t SET v = ${1000 + i++} WHERE id BETWEEN 10 AND 30`)
          await new Promise((res) => setTimeout(res, 30))
        }
      })()
      const r = await api.post(`/api/jobs/${jobId}/errors/retry`, {})
      stop = true
      await writer
      expect(r.failed).toBe(0)
      const want = JSON.stringify(await rows(SRC, "t"))
      await waitFor(async () => JSON.stringify(await rows(TGT, "t")) === want, slow(60_000), "target sama dengan sumber")
    },
    slow(300_000)
  )

  it(
    "keyless table: a failed insert whose row was deleted since is not revived; one that still exists is written",
    async () => {
      await sql(TGT, "ALTER TABLE nk ADD CONSTRAINT tolak CHECK (a <> 77777)")
      await sql(SRC, "INSERT INTO nk VALUES (77777, 'hapus'), (77777, 'tetap')")
      await waitFor(async () => (await openErrors()) >= 2, slow(60_000), "baris gagal tercatat")
      await sql(TGT, "ALTER TABLE nk DROP CONSTRAINT tolak")
      await sql(SRC, "DELETE FROM nk WHERE b = 'hapus'")
      await new Promise((res) => setTimeout(res, 3000))
      const r = await api.post(`/api/jobs/${jobId}/errors/retry`, {})
      expect(r.failed).toBe(0)
      const t = (await sql(TGT, "SELECT a, b FROM nk ORDER BY a, b")).rows
      expect(t).toEqual([{ a: 1, b: "satu" }, { a: 77777, b: "tetap" }])
    },
    slow(300_000)
  )
})
