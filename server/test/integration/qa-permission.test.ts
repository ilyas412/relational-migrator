// QA Q17: write privileges on the target revoked while CDC ran: every row went to error records and the job stayed
// "Berjalan". A permission error now stops the job with a clear message; after the grant is back, resuming from the
// checkpoint applies what was missed.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"
import { dropMsDb, hasSqlServer, msExec, msQuery, recreateMsDb } from "./sqlserver-helpers.js"

let server: Server
let api: Api
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db) as Promise<{ rows: Record<string, unknown>[] }>
const my = (db: string | undefined, q: string) => myAdmin((c) => c.query(q), db)
const W_PG = "rm_qa_perm_w"
const W_PW = "Rm7perm" + Math.random().toString(36).slice(2, 10)

beforeAll(async () => {
  await Promise.all(["rm_qa_perm_s", "rm_qa_perm_t"].map(recreatePgDb))
  await recreateMyDb("rm_qa_perm_my")
  await sql("rm_qa_perm_s", "CREATE TABLE t (id int PRIMARY KEY, v int); INSERT INTO t SELECT g, g FROM generate_series(1, 200) g")
  await sql("postgres", `DROP ROLE IF EXISTS ${W_PG}`).catch(() => {})
  await sql("postgres", `CREATE ROLE ${W_PG} LOGIN PASSWORD '${W_PW}'`)
  // the writer owns nothing: the table is created by the admin, the writer only gets privileges on it
  await sql("rm_qa_perm_t", `GRANT CONNECT ON DATABASE rm_qa_perm_t TO ${W_PG}; GRANT USAGE, CREATE ON SCHEMA public TO ${W_PG}; CREATE TABLE public.t (id int PRIMARY KEY, v int); GRANT SELECT, INSERT, UPDATE, DELETE ON public.t TO ${W_PG}`)
  await my(undefined, `DROP USER IF EXISTS '${W_PG}'@'%'`)
  await my(undefined, `CREATE USER '${W_PG}'@'%' IDENTIFIED BY '${W_PW}'`)
  await my("rm_qa_perm_my", `CREATE TABLE t (id int PRIMARY KEY, v int); GRANT SELECT, INSERT, UPDATE, DELETE, CREATE ON rm_qa_perm_my.t TO '${W_PG}'@'%'`)
  server = await startServer("rm_meta_qa_perm", 4064)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
  await sql("rm_qa_perm_t", `DROP OWNED BY ${W_PG}`).catch(() => {})
  await Promise.all(["rm_qa_perm_t"].map(recreatePgDb)).catch(() => {})
  await sql("postgres", `DROP ROLE IF EXISTS ${W_PG}`).catch(() => {})
  await my(undefined, `DROP USER IF EXISTS '${W_PG}'@'%'`).catch(() => {})
})

async function run(tgt: string) {
  const src = (await api.post("/api/connections", { name: `s${Math.random()}`, type: "postgresql", host: PG.host, port: PG.port, database: "rm_qa_perm_s", username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 })).connection.id
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.t"] })
  const name = `p${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
  const started = await waitFor(async () => {
    const j = (await api.get(`/api/jobs/${job.id}`)).job
    return j.status === "failed" || (j.status === "running" && j.snapshotCompletedAt && j.cdcState && j.cdcState !== "connecting") ? j : null
  }, 120_000, "CDC berjalan")
  if (started.status === "failed") throw new Error(`job gagal sebelum CDC: ${started.error}`)
  return job.id as string
}
async function stopsAndResumes(id: string, revoke: () => Promise<unknown>, grant: () => Promise<unknown>, targetSum: () => Promise<number>) {
  await revoke()
  await sql("rm_qa_perm_s", "UPDATE t SET v = v + 1000")
  const failed = await waitFor(async () => {
    const j = (await api.get(`/api/jobs/${id}`)).job
    return j.status === "failed" ? j : null
  }, 60_000, "job berhenti")
  expect(failed.error).toMatch(/Izin ditolak di database target/)
  expect(failed.openErrors ?? 0).toBe(0)
  await grant()
  await api.post(`/api/jobs/${id}/resume`, {})
  const want = Number((await sql("rm_qa_perm_s", "SELECT sum(v) s FROM t")).rows[0].s)
  await waitFor(async () => (await targetSum()) === want, 90_000, "data sama setelah dilanjutkan")
  await api.post(`/api/jobs/${id}/cancel`)
}

describe("Q17: a permission error stops the job with a clear message", () => {
  it(
    "PostgreSQL target",
    async () => {
      const tgt = (await api.post("/api/connections", { name: "pgw", type: "postgresql", host: PG.host, port: PG.port, database: "rm_qa_perm_t", username: W_PG, password: W_PW, options: {}, maxConcurrentJobs: 5 })).connection.id
      const id = await run(tgt)
      await stopsAndResumes(
        id,
        () => sql("rm_qa_perm_t", `REVOKE INSERT, UPDATE, DELETE ON public.t FROM ${W_PG}`),
        () => sql("rm_qa_perm_t", `GRANT INSERT, UPDATE, DELETE ON public.t TO ${W_PG}`),
        async () => Number((await sql("rm_qa_perm_t", "SELECT sum(v) s FROM public.t")).rows[0].s)
      )
    },
    slow(600_000)
  )

  it(
    "MySQL target",
    async () => {
      const tgt = (await api.post("/api/connections", { name: "myw", type: "mysql", host: MY.host, port: MY.port, database: "rm_qa_perm_my", username: W_PG, password: W_PW, options: {}, maxConcurrentJobs: 5 })).connection.id
      const id = await run(tgt)
      await stopsAndResumes(
        id,
        () => my(undefined, `REVOKE INSERT, UPDATE, DELETE ON rm_qa_perm_my.t FROM '${W_PG}'@'%'`),
        () => my(undefined, `GRANT INSERT, UPDATE, DELETE ON rm_qa_perm_my.t TO '${W_PG}'@'%'`),
        async () => Number(((await my("rm_qa_perm_my", "SELECT sum(v) AS s FROM t")) as unknown as [{ s: string }[]])[0][0].s)
      )
    },
    slow(600_000)
  )

  it.skipIf(!hasSqlServer)(
    "SQL Server target",
    async () => {
      const MS = "rm_qa_perm_ms"
      const cfg = (await recreateMsDb(MS, { cdc: false, targetLogin: "rm_qa_perm_msw" }))!
      // db_owner cannot be denied anything: a plain user with table grants
      await msExec(MS, [
        "CREATE TABLE dbo.t (id int PRIMARY KEY, v int)",
        "ALTER ROLE db_owner DROP MEMBER [rm_qa_perm_msw]",
        "GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.t TO [rm_qa_perm_msw]",
        "GRANT VIEW DEFINITION TO [rm_qa_perm_msw]",
      ])
      const tgt = (await api.post("/api/connections", { name: "msw", ...cfg, maxConcurrentJobs: 5 })).connection.id
      const id = await run(tgt)
      await stopsAndResumes(
        id,
        () => msExec(MS, ["DENY INSERT, UPDATE, DELETE ON dbo.t TO [rm_qa_perm_msw]"]),
        () => msExec(MS, ["REVOKE INSERT, UPDATE, DELETE ON dbo.t TO [rm_qa_perm_msw]", "GRANT INSERT, UPDATE, DELETE ON dbo.t TO [rm_qa_perm_msw]"]),
        async () => Number((await msQuery<{ s: number }>(MS, "SELECT sum(v) AS s FROM dbo.t"))[0].s)
      )
      await dropMsDb(MS, ["rm_qa_perm_msw"]).catch(() => {})
    },
    slow(600_000)
  )
})
