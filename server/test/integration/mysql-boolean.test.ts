// MySQL BOOLEAN (= TINYINT(1)) in a new pipeline becomes a real boolean in the target (laporan/matriks-db T1):
// snapshot and CDC carry true/false, a full validation passes, and a value other than 0/1 goes to the error records
// instead of being changed.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, runValidation, slow, startServer, waitFor, waitJob, waitSnapshot, type Server } from "./helpers.js"

const META = "rm_meta_bool"
let server: Server
let api: Api
const ids: Record<string, string> = {}

const myConn = (name: string, database: string) => ({
  name, type: "mysql", host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5,
})
const pgConn = (name: string, database: string) => ({
  name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5,
})
const my = (sql: string, params: unknown[] = []) => myAdmin((c) => c.query(sql, params), "bool_src")
const pgRows = async (sql: string) => pgAdmin(async (c) => (await c.query(sql)).rows, "bool_tgt")

beforeAll(async () => {
  await Promise.all([recreateMyDb("bool_src"), recreateMyDb("bool_tgt_my"), recreatePgDb("bool_tgt")])
  await my("CREATE TABLE t (id INT PRIMARY KEY, aktif BOOLEAN NOT NULL, level TINYINT NOT NULL)")
  await my("INSERT INTO t WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 200) SELECT n, n % 2, n % 100 FROM s")
  server = await startServer(META, 4036)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  ids.src = (await api.post("/api/connections", myConn("src", "bool_src"))).connection.id
  ids.pg = (await api.post("/api/connections", pgConn("pg", "bool_tgt"))).connection.id
  ids.my = (await api.post("/api/connections", myConn("my", "bool_tgt_my"))).connection.id
}, slow(120_000))

afterAll(async () => {
  await server?.stop()
})

async function job(target: string, mode: string) {
  const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.src, targetConnectionId: ids[target], tables: ["bool_src.t"], targetNamespace: target === "pg" ? "public" : undefined })
  const aktif = draft.definition.tables[0].columns.find((c: any) => c.source === "aktif")
  expect(aktif.type).toBe("boolean")
  const { pipeline } = await api.post("/api/pipelines", { name: `bool ${target}`, sourceConnectionId: ids.src, targetConnectionId: ids[target], definition: draft.definition })
  const { job } = await api.post("/api/jobs", { name: `bool ${target}`, pipelineId: pipeline.id, mode, start: true, settings: { autoValidate: "none", maxRetries: 0 } })
  return job.id as string
}

describe("MySQL BOOLEAN in a new pipeline", () => {
  it("MySQL → PostgreSQL: a boolean column, snapshot and CDC as true/false, validation passes, 2 goes to error records", async () => {
    const id = await job("pg", "snapshot_cdc")
    try {
      await waitSnapshot(api, id)
      const cols = await pgRows("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 't' ORDER BY column_name")
      expect(Object.fromEntries(cols.map((c: any) => [c.column_name, c.data_type]))).toMatchObject({ aktif: "boolean", level: "smallint" })
      expect((await pgRows("SELECT aktif FROM t WHERE id IN (1, 2) ORDER BY id")).map((r: any) => r.aktif)).toEqual([true, false])

      // CDC: insert, update, delete
      await my("INSERT INTO t VALUES (201, TRUE, 1)")
      await my("UPDATE t SET aktif = TRUE WHERE id = 2")
      await my("DELETE FROM t WHERE id = 3")
      await waitFor(async () => {
        const [r] = await pgRows("SELECT count(*)::int AS n, bool_and(aktif) FILTER (WHERE id IN (2, 201)) AS b FROM t")
        return r.n === 200 && r.b === true
      }, 60_000, "perubahan CDC tiba")
      const v = await runValidation(api, id, "full")
      expect(v.status, JSON.stringify(v.results, null, 1)).toBe("passed")

      // TINYINT(1) can hold 2: it is not silently turned into true
      await my("INSERT INTO t VALUES (202, 2, 1)")
      const errs = await waitFor(async () => {
        const e = await api.get(`/api/jobs/${id}/errors`)
        return e.total >= 1 ? e : null
      }, 60_000, "error record untuk nilai 2")
      expect(JSON.stringify(errs.errors[0])).toContain("bukan boolean")
      expect(await pgRows("SELECT 1 FROM t WHERE id = 202")).toHaveLength(0)
    } finally {
      await api.post(`/api/jobs/${id}/stop`, {})
      await waitJob(api, id, ["completed", "cancelled", "failed"], 60_000)
    }
  })

  it("MySQL → MySQL: stays TINYINT(1), validation passes", async () => {
    await my("DELETE FROM t WHERE id = 202")
    const id = await job("my", "snapshot")
    await waitJob(api, id, ["completed"])
    const [[col]] = (await myAdmin((c) => c.query("SELECT COLUMN_TYPE AS t FROM information_schema.columns WHERE table_schema = 'bool_tgt_my' AND table_name = 't' AND column_name = 'aktif'"))) as any
    expect(col.t).toBe("tinyint(1)")
    const v = await runValidation(api, id, "full")
    expect(v.status, JSON.stringify(v.results, null, 1)).toBe("passed")
  })
})
