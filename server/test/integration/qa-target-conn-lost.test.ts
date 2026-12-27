// Gladi 27-12-2026 (laporan/gladi, catatan 2): the job's target sessions were killed in the middle of CDC and the job
// log said nothing. The pool opened new connections and the data stayed right, but the operator never saw that the
// target had dropped its connections. Now the job writes a warning; replication goes on.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, dropTestSlots, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, waitSnapshot, type Server } from "./helpers.js"

const SRC = "rm_qa_tcl_src"
const TGT = "rm_qa_tcl_tgt"
const MYDB = "rm_qa_tcl_my"
let server: Server
let api: Api
const jobs: Record<string, string> = {}

const pgConn = (name: string, database: string) => ({ name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {}, maxConcurrentJobs: 5 })
const myConn = (name: string, database: string) => ({ name, type: "mysql", host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 })

const killPg = () =>
  pgAdmin(async (c) => Number((await c.query("SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE datname = $1 AND application_name = 'universal-db-migrator'", [TGT])).rows[0].n))
const killMy = () =>
  myAdmin(async (c) => {
    const [rows] = (await c.query("SELECT ID AS id FROM information_schema.PROCESSLIST WHERE DB = ? AND ID <> CONNECTION_ID()", [MYDB])) as any
    for (const r of rows) await c.query(`KILL ${Number(r.id)}`).catch(() => {})
    return rows.length as number
  })
const targetValue = async (kind: "pg" | "my", id: number) =>
  kind === "pg"
    ? ((await pgAdmin((c) => c.query("SELECT v FROM t WHERE id = $1", [id]), TGT)).rows[0]?.v as string | undefined)
    : (((await myAdmin((c) => c.query(`SELECT v FROM \`${MYDB}\`.t WHERE id = ?`, [id]))) as any)[0][0]?.v as string | undefined)

beforeAll(async () => {
  await dropTestSlots([SRC])
  await Promise.all([recreatePgDb(SRC), recreatePgDb(TGT), recreateMyDb(MYDB)])
  await pgAdmin((c) => c.query("CREATE TABLE t (id integer PRIMARY KEY, v text); INSERT INTO t SELECT g, 'x' FROM generate_series(1, 100) g"), SRC)
  server = await startServer("rm_meta_qa_tcl", 4073)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  const src = (await api.post("/api/connections", pgConn("src", SRC))).connection.id
  const tgt: Record<string, string> = {
    pg: (await api.post("/api/connections", pgConn("tgt", TGT))).connection.id,
    my: (await api.post("/api/connections", myConn("my", MYDB))).connection.id,
  }
  for (const kind of ["pg", "my"]) {
    const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt[kind], tables: ["public.t"], ...(kind === "my" ? { targetNamespace: MYDB } : {}) })
    const { pipeline } = await api.post("/api/pipelines", { name: `tcl-${kind}`, sourceConnectionId: src, targetConnectionId: tgt[kind], definition: draft.definition })
    jobs[kind] = (await api.post("/api/jobs", { name: `tcl-${kind}`, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })).job.id
  }
  await Promise.all(Object.values(jobs).map((id) => waitSnapshot(api, id, slow(120_000))))
}, slow(300_000))

afterAll(async () => {
  for (const id of Object.values(jobs)) await api?.post(`/api/jobs/${id}/stop`, {}).catch(() => {})
  await server?.stop()
  await dropTestSlots([SRC])
})

describe("target connections cut by the server", () => {
  for (const kind of ["pg", "my"] as const) {
    it(`${kind === "pg" ? "PostgreSQL" : "MySQL"} target: the job log reports the cut, CDC goes on`, async () => {
      const id = kind === "pg" ? 11 : 12
      // a change applied first: the target pool holds connections
      await pgAdmin((c) => c.query("UPDATE t SET v = $2 WHERE id = $1", [id, "sebelum"]), SRC)
      await waitFor(async () => ((await targetValue(kind, id)) === "sebelum" ? true : null), 60_000, "perubahan pertama di target")
      const cutAt = new Date().toISOString()
      const killed = kind === "pg" ? await killPg() : await killMy()
      expect(killed).toBeGreaterThan(0)
      const warn = await waitFor(async () => {
        const logs = (await api.get(`/api/jobs/${jobs[kind]}/logs?limit=200`)).logs as { ts: string; level: string; message: string }[]
        return logs.find((l) => l.ts >= cutAt && l.level === "warn" && l.message.startsWith("Koneksi ke database target diputus server"))
      }, 30_000, "peringatan koneksi target diputus di log job")
      expect(warn.message).toMatch(/\(\d+ koneksi: .+\)/)
      // replication goes on over new connections
      await pgAdmin((c) => c.query("UPDATE t SET v = $2 WHERE id = $1", [id, "sesudah"]), SRC)
      await waitFor(async () => ((await targetValue(kind, id)) === "sesudah" ? true : null), 90_000, "perubahan sesudah pemutusan di target")
      expect((await api.get(`/api/jobs/${jobs[kind]}`)).job.status).toBe("running")
    }, slow(240_000))
  }
})
