// QA A1: a CDC batch failed with a lost connection while the next one was already queued; the queued batch was still
// written (on a new connection) and checkpointed, so the failed changes were never read again — rows missing in the
// target with the job "running" and no error record.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, PG, dropTestSlots, pgAdmin, recreatePgDb, slow, startServer, waitFor, waitSnapshot, type Server } from "./helpers.js"

let server: Server
let api: Api
const SRC = "st_cdcfail_s"
const TGT = "st_cdcfail_t"
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db) as Promise<{ rows: Record<string, unknown>[] }>
const conn = (name: string, database: string) => ({ name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  await dropTestSlots([SRC])
  await Promise.all([recreatePgDb(SRC), recreatePgDb(TGT)])
  await sql(SRC, "CREATE TABLE t (id int PRIMARY KEY, v int); INSERT INTO t SELECT g, g FROM generate_series(1, 10) g")
  server = await startServer("st_cdcfail_meta", 4071)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
  await dropTestSlots([SRC])
})

describe("CDC: a batch that fails while the next one is queued", () => {
  it(
    "is read again from the checkpoint: nothing is lost",
    async () => {
      const source = (await api.post("/api/connections", conn("s", SRC))).connection.id
      const target = (await api.post("/api/connections", conn("t", TGT))).connection.id
      const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: source, targetConnectionId: target, tables: ["public.t"] })
      const { pipeline } = await api.post("/api/pipelines", { name: "p", sourceConnectionId: source, targetConnectionId: target, definition })
      const { job } = await api.post("/api/jobs", { name: "j", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
      await waitSnapshot(api, job.id, 120_000)
      // the write of id 1000 is slow and then loses its connection, once (a sequence is not rolled back)
      await sql(
        TGT,
        `CREATE SEQUENCE once;
         CREATE FUNCTION cut_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
           IF NEW.id = 1000 AND nextval('once') = 1 THEN
             PERFORM pg_sleep(4);
             RAISE EXCEPTION 'connection cut by the test' USING ERRCODE = '57P01';
           END IF;
           RETURN NEW; END $$;
         CREATE TRIGGER cut_once BEFORE INSERT OR UPDATE ON t FOR EACH ROW EXECUTE FUNCTION cut_once()`
      )
      await sql(SRC, "INSERT INTO t SELECT g, g FROM generate_series(1000, 1299) g")
      // these arrive while the first batch is still being written
      await sleep(1500)
      await sql(SRC, "INSERT INTO t SELECT g, g FROM generate_series(2000, 2099) g")

      const count = async (db: string) => Number((await sql(db, "SELECT count(*) n FROM t")).rows[0].n)
      const expected = await count(SRC)
      // the job retries by itself after 10 s
      await waitFor(async () => (await count(TGT)) === expected, 60_000, "target lengkap").catch(() => {})
      expect(await count(TGT)).toBe(expected)
      const after = (await api.get(`/api/jobs/${job.id}`)).job
      expect(after.openErrors).toBe(0)
      expect(Number((await sql(TGT, "SELECT last_value n FROM once")).rows[0].n)).toBeGreaterThan(1)
    },
    slow(300_000)
  )
})
