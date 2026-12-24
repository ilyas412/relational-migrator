// QA Q8: MySQL spatial columns reached the target as the text "[object Object]" and full validation still passed.
// They are now copied as EWKT text (SRID kept), in the snapshot and through CDC.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

let server: Server
let api: Api
const SRC = "rm_qa_geo"
const my = async (db: string, q: string) => myAdmin(async (c) => (await c.query(q))[0] as unknown as Record<string, unknown>[], db)
const conn = (name: string, type: string, database: string) =>
  type === "mysql"
    ? { name, type, host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 }
    : { name, type, host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 }

beforeAll(async () => {
  await Promise.all([recreateMyDb(SRC), recreatePgDb("rm_qa_geo_pg"), recreateMyDb("rm_qa_geo_my")])
  await my(SRC, "CREATE TABLE lok (id int PRIMARY KEY, p point SRID 4326 NULL, g geometry NULL)")
  await my(SRC, "INSERT INTO lok VALUES (1, ST_GeomFromText('POINT(-6.2 106.8)', 4326), ST_GeomFromText('POLYGON((0 0,1 0,1 1,0 0))')), (2, NULL, NULL)")
  server = await startServer("rm_meta_qa_geo", 4058)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
})

async function startJob(src: string, tgt: string) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: [`${SRC}.lok`] })
  const n = `j${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name: n, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name: n, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
  await waitFor(async () => {
    const j = (await api.get(`/api/jobs/${job.id}`)).job
    return j.status === "running" && j.snapshotCompletedAt
  }, slow(120_000), "snapshot selesai")
  return job.id as string
}

describe("Q8: MySQL spatial columns", () => {
  it(
    "snapshot and CDC copy EWKT text to PostgreSQL and MySQL; full validation compares it",
    async () => {
      const src = (await api.post("/api/connections", conn("src", "mysql", SRC))).connection.id
      const pgT = (await api.post("/api/connections", conn("pg", "postgresql", "rm_qa_geo_pg"))).connection.id
      const myT = (await api.post("/api/connections", conn("my", "mysql", "rm_qa_geo_my"))).connection.id
      const jobs = [await startJob(src, pgT), await startJob(src, myT)]
      // storage order (long lat): MySQL shows SRID 4326 as lat long in ST_AsText; the stored x is 106.8
      const snap = [
        { id: 1, p: "SRID=4326;POINT(106.8 -6.2)", g: "POLYGON((0 0, 1 0, 1 1, 0 0))" },
        { id: 2, p: null, g: null },
      ]
      expect((await pgAdmin((c) => c.query("SELECT id, p, g FROM lok ORDER BY id"), "rm_qa_geo_pg")).rows).toEqual(snap)
      await my(SRC, "INSERT INTO lok VALUES (3, ST_GeomFromText('POINT(1 2)', 4326), ST_GeomFromText('MULTIPOINT((1 2),(3 4))'))")
      await my(SRC, "UPDATE lok SET g = ST_GeomFromText('LINESTRING(0 0,2 2)') WHERE id = 2")
      const want = JSON.stringify([
        ...snap.slice(0, 1),
        { id: 2, p: null, g: "LINESTRING(0 0, 2 2)" },
        { id: 3, p: "SRID=4326;POINT(2 1)", g: "MULTIPOINT((1 2), (3 4))" },
      ])
      await waitFor(async () => JSON.stringify((await pgAdmin((c) => c.query("SELECT id, p, g FROM lok ORDER BY id"), "rm_qa_geo_pg")).rows) === want, slow(60_000), "target PostgreSQL")
      await waitFor(async () => JSON.stringify(await my("rm_qa_geo_my", "SELECT id, p, g FROM lok ORDER BY id")) === want, slow(60_000), "target MySQL")
      expect(JSON.stringify(await my("rm_qa_geo_my", "SELECT p FROM lok"))).not.toContain("object Object")
      // full validation now compares real values: a damaged target row is caught
      await pgAdmin((c) => c.query("UPDATE lok SET g = 'POINT(9 9)' WHERE id = 3"), "rm_qa_geo_pg")
      const v = await api.post(`/api/jobs/${jobs[0]}/validations`, { mode: "full" })
      const id = v.id ?? v.validationId ?? v.validation?.id
      let status = "running"
      await waitFor(async () => {
        const r = await api.get(`/api/validations/${id}`)
        status = (r.validation ?? r).status
        return status !== "running" && status !== "queued"
      }, slow(60_000), "validasi selesai")
      expect(status).not.toBe("passed")
      for (const j of jobs) await api.post(`/api/jobs/${j}/cancel`)
    },
    slow(600_000)
  )
})
