// QA Q13: full validation of a filtered table did not count orphan target rows (extra rows, rows the filter should
// have left out) and passed. QA Q14: sample validation read only the first 1,000 rows in key order and missed every
// change past them.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"
import { dropMsDb, hasSqlServer, msExec, recreateMsDb, sqlServerConfig } from "./sqlserver-helpers.js"

let server: Server
let api: Api
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db)
const conn = (name: string, type: string, database: string) =>
  type === "mysql"
    ? { name, type, host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 }
    : { name, type, host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 }

beforeAll(async () => {
  await Promise.all(["rm_qa_val_s", "rm_qa_val_t", "rm_qa_val_t2", "rm_qa_val_t3", "rm_qa_val_t4"].map(recreatePgDb))
  await recreateMyDb("rm_qa_val_my")
  await sql("rm_qa_val_s", "CREATE TABLE t (id int PRIMARY KEY, v int, aktif boolean); INSERT INTO t SELECT g, g, g % 10 <> 0 FROM generate_series(1, 5000) g")
  await myAdmin(
    (c) => c.query("SET SESSION cte_max_recursion_depth = 10000; CREATE TABLE t (id int PRIMARY KEY, v int); INSERT INTO t WITH RECURSIVE s(g) AS (SELECT 1 UNION ALL SELECT g + 1 FROM s WHERE g < 5000) SELECT g, g FROM s"),
    "rm_qa_val_my"
  )
  server = await startServer("rm_meta_qa_val", 4063)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
})

async function copy(src: string, tgt: string, table: string, filter?: string) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: [table] })
  if (filter) definition.tables[0].processors = [{ id: "f1", kind: "filter", expression: filter }]
  const name = `p${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode: "snapshot", start: true, settings: { autoValidate: "none" } })
  await waitFor(async () => (await api.get(`/api/jobs/${job.id}`)).job.status === "completed", slow(120_000), "snapshot selesai")
  return job.id as string
}
async function validate(jobId: string, mode: "sample" | "full", sampleSize = 1000) {
  const { id } = await api.post(`/api/jobs/${jobId}/validations`, { mode, sampleSize })
  return waitFor(
    async () => {
      const { validation } = await api.get(`/api/validations/${id}`)
      return validation.status === "running" ? null : validation
    },
    slow(120_000),
    "validasi"
  )
}

describe("Q13: full validation counts orphan target rows", () => {
  it(
    "filtered table: an extra row and a row the filter should have left out both fail",
    async () => {
      const src = (await api.post("/api/connections", conn("s", "postgresql", "rm_qa_val_s"))).connection.id
      const tgt = (await api.post("/api/connections", conn("t", "postgresql", "rm_qa_val_t"))).connection.id
      const job = await copy(src, tgt, "public.t", "aktif == true")
      expect((await validate(job, "full")).status).toBe("passed")
      await sql("rm_qa_val_t", "INSERT INTO public.t VALUES (99999, 1, true)")
      let v = await validate(job, "full")
      expect(v.status).toBe("failed")
      expect(JSON.stringify(v)).toContain("1 baris di target tidak punya pasangan di sumber")
      await sql("rm_qa_val_t", "DELETE FROM public.t WHERE id = 99999; INSERT INTO public.t VALUES (10, 10, false)") // id 10 is filtered out
      v = await validate(job, "full")
      expect(v.status).toBe("failed")
      await sql("rm_qa_val_t", "DELETE FROM public.t WHERE id = 10")
      expect((await validate(job, "full")).status).toBe("passed")
    },
    slow(600_000)
  )
})

describe("Q14: sample validation looks across the whole key range", () => {
  // 250 changed rows in the last 10% of the keys: a sample of 1,000 out of 5,000 misses all of them with probability
  // (1 - 0.05)^1000 ≈ 5e-23
  it(
    "PostgreSQL source: changes past the first 1,000 rows are found",
    async () => {
      const src = (await api.post("/api/connections", conn("s2", "postgresql", "rm_qa_val_s"))).connection.id
      const tgt = (await api.post("/api/connections", conn("t2", "postgresql", "rm_qa_val_t2"))).connection.id
      const job = await copy(src, tgt, "public.t")
      expect((await validate(job, "sample")).status).toBe("passed")
      await sql("rm_qa_val_t2", "UPDATE public.t SET v = -v WHERE id > 4500 AND id % 2 = 0")
      const v = await validate(job, "sample")
      expect(v.status).toBe("failed")
    },
    slow(600_000)
  )

  it(
    "MySQL source: the same",
    async () => {
      const src = (await api.post("/api/connections", conn("my", "mysql", "rm_qa_val_my"))).connection.id
      const tgt = (await api.post("/api/connections", conn("t3", "postgresql", "rm_qa_val_t3"))).connection.id
      const job = await copy(src, tgt, "rm_qa_val_my.t")
      await sql("rm_qa_val_t3", "UPDATE public.t SET v = -v WHERE id > 4500 AND id % 2 = 0")
      expect((await validate(job, "sample")).status).toBe("failed")
    },
    slow(600_000)
  )

  it.skipIf(!hasSqlServer)(
    "SQL Server source: the same",
    async () => {
      const MS = "rm_qa_val_ms"
      await recreateMsDb(MS, { cdc: false })
      const cfg = sqlServerConfig(MS)
      await msExec(MS, [
        "CREATE TABLE dbo.t (id int PRIMARY KEY, v int)",
        "WITH s AS (SELECT TOP (5000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS g FROM sys.all_objects a CROSS JOIN sys.all_objects b) INSERT INTO dbo.t SELECT g, g FROM s",
      ])
      const src = (await api.post("/api/connections", { name: "ms", ...cfg, maxConcurrentJobs: 5 })).connection.id
      const tgt = (await api.post("/api/connections", conn("t4", "postgresql", "rm_qa_val_t4"))).connection.id
      const job = await copy(src, tgt, "dbo.t")
      await sql("rm_qa_val_t4", "UPDATE public.t SET v = -v WHERE id > 4500 AND id % 2 = 0")
      expect((await validate(job, "sample")).status).toBe("failed")
      await dropMsDb(MS).catch(() => {})
    },
    slow(600_000)
  )
})

