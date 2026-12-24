// QA Q1: a job whose target is one of its own source tables used to be accepted and "truncate"/"recreate" emptied
// the source (100 → 0 rows, job "Selesai"). The check compares physical identity (server, database, table), not the
// host: "localhost" and "127.0.0.1" reach the same server. It runs when the job is created and again in the runner
// right before the target is prepared (a connection edited later must not slip through).
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

let server: Server
let api: Api
const ids: Record<string, string> = {}

const pgConn = (name: string, database: string, host = PG.host) => ({
  name, type: "postgresql", host, port: PG.port, database, username: PG.user, password: PG.password, options: {},
})
const myConn = (name: string, database: string, host = MY.host) => ({
  name, type: "mysql", host, port: MY.port, database, username: MY.user, password: MY.password, options: {},
})
const pgCount = async () => Number((await pgAdmin((c) => c.query("SELECT count(*) AS n FROM t"), "rm_qa_same_pg")).rows[0].n)
const myCount = async () => Number((await myAdmin((c) => c.query("SELECT count(*) AS n FROM t"), "rm_qa_same_my"))[0][0].n)

beforeAll(async () => {
  await Promise.all([recreatePgDb("rm_qa_same_pg"), recreatePgDb("rm_qa_same_pg2"), recreateMyDb("rm_qa_same_my")])
  await pgAdmin((c) => c.query("CREATE TABLE t (id int PRIMARY KEY, v int); INSERT INTO t SELECT g, g FROM generate_series(1, 100) g"), "rm_qa_same_pg")
  await myAdmin((c) => c.query("CREATE TABLE t (id int PRIMARY KEY, v int); INSERT INTO t VALUES (1,1),(2,2),(3,3)"), "rm_qa_same_my")
  server = await startServer("rm_meta_qa_same", 4051)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  ids.pg = (await api.post("/api/connections", pgConn("pg", "rm_qa_same_pg"))).connection.id
  // same server and database through another host name: must still count as the same table
  ids.pgLocal = (await api.post("/api/connections", pgConn("pg-localhost", "rm_qa_same_pg", "localhost"))).connection.id
  ids.pg2 = (await api.post("/api/connections", pgConn("pg2", "rm_qa_same_pg2"))).connection.id
  ids.my = (await api.post("/api/connections", myConn("my", "rm_qa_same_my"))).connection.id
  ids.myLocal = (await api.post("/api/connections", myConn("my-localhost", "rm_qa_same_my", "localhost"))).connection.id
}, slow(120_000))

afterAll(async () => {
  await server?.stop()
})

async function pipeline(src: string, tgt: string, table: string, mod: (d: any) => void = () => {}) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: ids[src], targetConnectionId: ids[tgt], tables: [table] })
  mod(definition)
  return (await api.post("/api/pipelines", { name: `p-${src}-${tgt}-${Math.random()}`, sourceConnectionId: ids[src], targetConnectionId: ids[tgt], definition })).pipeline
}

describe("Q1: target = source", () => {
  for (const action of ["create", "truncate", "recreate"]) {
    it(`PostgreSQL, same connection, ${action}: refused, source untouched`, async () => {
      const p = await pipeline("pg", "pg", "public.t", (d) => (d.tables[0].targetAction = action))
      const res = await api.post("/api/jobs", { name: `same-${action}`, pipelineId: p.id, mode: "snapshot", start: true }, 400)
      expect(res.error).toMatch(/Tabel target sama dengan tabel sumber/)
      expect(await pgCount()).toBe(100)
    })
  }

  it("PostgreSQL, localhost vs 127.0.0.1 (two connections, one server): refused", async () => {
    const p = await pipeline("pg", "pgLocal", "public.t", (d) => (d.tables[0].targetAction = "truncate"))
    await api.post("/api/jobs", { name: "same-host-alias", pipelineId: p.id, mode: "snapshot", start: true }, 400)
    expect(await pgCount()).toBe(100)
  })

  it("the plan shows the conflict as an error", async () => {
    const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.pg, targetConnectionId: ids.pgLocal, tables: ["public.t"] })
    const plan = await api.post("/api/pipelines/plan", { sourceConnectionId: ids.pg, targetConnectionId: ids.pgLocal, definition })
    expect(JSON.stringify(plan.errors)).toMatch(/Tabel target sama dengan tabel sumber/)
  })

  it("same connection with another target table name is allowed and copies", async () => {
    const p = await pipeline("pg", "pg", "public.t", (d) => (d.tables[0].target = { ...d.tables[0].target, name: "t_salinan" }))
    const { job } = await api.post("/api/jobs", { name: "same-conn-other-name", pipelineId: p.id, mode: "snapshot", start: true, settings: { autoValidate: "none" } })
    await waitFor(async () => ["completed", "failed"].includes((await api.get(`/api/jobs/${job.id}`)).job.status), slow(60_000))
    expect((await api.get(`/api/jobs/${job.id}`)).job.status).toBe("completed")
    const n = Number((await pgAdmin((c) => c.query("SELECT count(*) AS n FROM t_salinan"), "rm_qa_same_pg")).rows[0].n)
    expect(n).toBe(100)
    expect(await pgCount()).toBe(100)
  })

  it("runner: target connection edited to the source database after the job was created → job fails, source intact", async () => {
    const p = await pipeline("pg", "pg2", "public.t", (d) => (d.tables[0].targetAction = "truncate"))
    const { job } = await api.post("/api/jobs", { name: "edited-later", pipelineId: p.id, mode: "snapshot", start: false })
    // the target connection now points at the source database through another host name
    await api.put(`/api/connections/${ids.pg2}`, pgConn("pg2", "rm_qa_same_pg", "localhost"))
    await api.post(`/api/jobs/${job.id}/start`)
    const done = await waitFor(async () => {
      const j = (await api.get(`/api/jobs/${job.id}`)).job
      return ["completed", "failed"].includes(j.status) ? j : null
    }, slow(60_000))
    expect(done.status).toBe("failed")
    expect(done.error).toMatch(/Tabel target sama dengan tabel sumber/)
    expect(await pgCount()).toBe(100)
    await api.put(`/api/connections/${ids.pg2}`, pgConn("pg2", "rm_qa_same_pg2"))
  })

  for (const tgt of ["my", "myLocal"]) {
    it(`MySQL, ${tgt === "my" ? "same connection" : "localhost alias"}, truncate: refused, source untouched`, async () => {
      const p = await pipeline("my", tgt, "rm_qa_same_my.t", (d) => (d.tables[0].targetAction = "truncate"))
      await api.post("/api/jobs", { name: `my-same-${tgt}`, pipelineId: p.id, mode: "snapshot", start: true }, 400)
      expect(await myCount()).toBe(3)
    })
  }
})
