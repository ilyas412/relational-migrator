// QA Q3: MySQL does not write foreign-key cascades (ON DELETE/UPDATE CASCADE, SET NULL) to the binlog, so child rows
// in the target stayed behind. The job now detects them (prerequisites, job creation) and applies the cascades itself
// when the child is in the pipeline, also chained (grandchildren) and inside the transaction that caused them.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

let server: Server
let api: Api
const SRC = "rm_qa_casc"
const my = (q: string) => myAdmin(async (c) => (await c.query(q))[0] as unknown as Record<string, unknown>[], SRC)
const conn = (name: string, type: string, database: string) =>
  type === "mysql"
    ? { name, type, host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 }
    : { name, type, host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 }
const TABLES = ["induk", "anak", "cucu", "anak2"]
const logs = async (jobId: string) => ((await api.get(`/api/jobs/${jobId}/logs?limit=1000`)).logs as { message: string }[]).map((l) => l.message)

beforeAll(async () => {
  await recreateMyDb(SRC)
  await my(`CREATE TABLE induk (id int PRIMARY KEY, n varchar(9))`)
  await my(`CREATE TABLE anak (id int PRIMARY KEY, induk_id int, FOREIGN KEY (induk_id) REFERENCES induk(id) ON DELETE CASCADE ON UPDATE CASCADE)`)
  await my(`CREATE TABLE cucu (id int PRIMARY KEY, anak_id int, FOREIGN KEY (anak_id) REFERENCES anak(id) ON DELETE CASCADE)`)
  await my(`CREATE TABLE anak2 (id int PRIMARY KEY, induk_id int NULL, FOREIGN KEY (induk_id) REFERENCES induk(id) ON DELETE SET NULL ON UPDATE CASCADE)`)
  await my(`CREATE TABLE yatim (id int PRIMARY KEY, induk_id int, FOREIGN KEY (induk_id) REFERENCES induk(id) ON DELETE CASCADE)`)
  await my(`INSERT INTO induk VALUES (1,'a'),(2,'b'),(3,'c'),(4,'d')`)
  await my(`INSERT INTO anak VALUES (10,1),(11,1),(20,2),(30,3),(40,4)`)
  await my(`INSERT INTO cucu VALUES (100,10),(101,10),(110,11),(200,20),(300,30)`)
  await my(`INSERT INTO anak2 VALUES (10,1),(20,2),(30,3)`)
  await my(`INSERT INTO yatim VALUES (1,1)`)
  server = await startServer("rm_meta_qa_casc", 4054)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
})

async function startJob(src: string, tgt: string, tables: string[]) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables })
  const { pipeline } = await api.post("/api/pipelines", { name: `p-${tgt.slice(0, 8)}-${tables.length}`, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const res = await api.post("/api/jobs", { name: `j-${tgt.slice(0, 8)}-${tables.length}`, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
  await waitFor(async () => {
    const j = (await api.get(`/api/jobs/${res.job.id}`)).job
    return j.status === "running" && j.snapshotCompletedAt
  }, slow(120_000), "snapshot selesai")
  return res as { job: { id: string }; warnings: string[] }
}

describe("Q3: MySQL foreign-key cascades", () => {
  it(
    "prerequisites and job creation warn; cascades are applied in PostgreSQL and MySQL targets (chained, SET NULL, ON UPDATE, same transaction)",
    async () => {
      const src = (await api.post("/api/connections", conn("src", "mysql", SRC))).connection.id
      const pre = await api.post(`/api/connections/${src}/prerequisites`, { tables: TABLES.map((t) => `${SRC}.${t}`).concat(`${SRC}.yatim`), cdc: true })
      const fk = (pre.checks as { key: string; ok: boolean; detail: string }[]).find((c) => c.key === "fk_cascade")!
      expect(fk.ok).toBe(false)
      expect(fk.detail).toContain("binlog")

      await recreatePgDb("rm_qa_casc_pg")
      await recreateMyDb("rm_qa_casc_my")
      const pgT = (await api.post("/api/connections", conn("pg", "postgresql", "rm_qa_casc_pg"))).connection.id
      const myT = (await api.post("/api/connections", conn("my", "mysql", "rm_qa_casc_my"))).connection.id
      const a = await startJob(src, pgT, TABLES.map((t) => `${SRC}.${t}`))
      expect(a.warnings.join(" ")).toContain("job menerapkannya sendiri")
      const b = await startJob(src, myT, TABLES.map((t) => `${SRC}.${t}`))
      // a child whose parent is not replicated: the job cannot see the parent's deletes, and says so firmly
      const c = await startJob(src, pgT, [`${SRC}.yatim`])
      expect(c.warnings.join(" ")).toMatch(/tabel induk .*induk tidak ikut.*TIDAK ikut berubah/)
      await api.post(`/api/jobs/${c.job.id}/cancel`)

      await my("DELETE FROM induk WHERE id = 1") // anak 10, 11 + cucu 100, 101, 110 deleted; anak2 10 → NULL
      await my("UPDATE induk SET id = 22 WHERE id = 2") // anak 20 and anak2 20 → 22
      // inside one transaction: rows inserted, then removed by the cascade of the same transaction
      await myAdmin(async (cn) => {
        await cn.query("START TRANSACTION")
        await cn.query("INSERT INTO cucu VALUES (400, 40), (401, 40)")
        await cn.query("INSERT INTO anak VALUES (41, 4)")
        await cn.query("DELETE FROM induk WHERE id = 4")
        await cn.query("COMMIT")
      }, SRC)

      const want: Record<string, string> = {}
      for (const t of TABLES) want[t] = JSON.stringify(await my(`SELECT * FROM ${t} ORDER BY id`))
      expect(JSON.parse(want.anak2)).toEqual([{ id: 10, induk_id: null }, { id: 20, induk_id: 22 }, { id: 30, induk_id: 3 }])
      for (const t of TABLES) {
        await waitFor(
          async () => JSON.stringify((await pgAdmin((cl) => cl.query(`SELECT * FROM public.${t} ORDER BY id`), "rm_qa_casc_pg")).rows) === want[t],
          slow(60_000),
          `PostgreSQL ${t}`
        )
        await waitFor(
          async () => JSON.stringify((await myAdmin(async (cl) => (await cl.query(`SELECT * FROM ${t} ORDER BY id`))[0], "rm_qa_casc_my"))) === want[t],
          slow(60_000),
          `MySQL ${t}`
        )
      }
      expect((await logs(a.job.id)).some((m) => m.includes("diterapkan job di target"))).toBe(true)
      for (const j of [a, b]) {
        expect((await api.get(`/api/jobs/${j.job.id}`)).job.status).toBe("running")
        await api.post(`/api/jobs/${j.job.id}/cancel`)
      }
    },
    slow(600_000)
  )
})
