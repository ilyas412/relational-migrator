// QA Q19 (K2): running a completed snapshot job again emptied the target table first; readers saw 0 of 300.000 rows
// for the whole copy. Keyed tables are now overwritten in place, and rows gone from the source are removed afterwards.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

let server: Server
let api: Api
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db) as Promise<{ rows: Record<string, unknown>[] }>
const my = async (db: string, q: string) => (await myAdmin((c) => c.query(q), db))[0] as unknown as Record<string, unknown>[]
const conn = (name: string, type: string, database: string) =>
  type === "mysql"
    ? { name, type, host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 }
    : { name, type, host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 }
const ROWS = 60_000

beforeAll(async () => {
  await Promise.all(["rm_qa_ri_s", "rm_qa_ri_t"].map(recreatePgDb))
  await recreateMyDb("rm_qa_ri_my")
  await sql("rm_qa_ri_s", `CREATE TABLE t (id int PRIMARY KEY, v int); INSERT INTO t SELECT g, g FROM generate_series(1, ${ROWS}) g`)
  await sql("postgres", "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rm_qa_ri_reader') THEN CREATE ROLE rm_qa_ri_reader; END IF; END $$")
  server = await startServer("rm_meta_qa_ri", 4067)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
})

async function job(src: string, tgt: string) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.t"] })
  const name = `p${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode: "snapshot", start: true, settings: { autoValidate: "none", batchSize: 500 } })
  return job.id as string
}
const get = async (id: string) => (await api.get(`/api/jobs/${id}`)).job
async function rerunWatching(id: string, count: () => Promise<number>) {
  const runs = (await get(id)).runCount
  await api.post(`/api/jobs/${id}/start`)
  let min = Infinity
  let polls = 0
  const done = await waitFor(async () => {
    min = Math.min(min, await count())
    polls++
    const j = await get(id)
    return j.runCount > runs && ["completed", "failed"].includes(j.status) ? j : null
  }, 300_000, "jalan ulang selesai")
  return { done, min, polls }
}

describe("Q19: running a snapshot job again", () => {
  it(
    "PostgreSQL → PostgreSQL: readers never see an empty table; index, grant and view stay; deleted rows go, changes arrive",
    async () => {
      const src = (await api.post("/api/connections", conn("s", "postgresql", "rm_qa_ri_s"))).connection.id
      const tgt = (await api.post("/api/connections", conn("t", "postgresql", "rm_qa_ri_t"))).connection.id
      const id = await job(src, tgt)
      expect((await waitFor(async () => ((await get(id)).status === "completed" ? true : null), 300_000, "snapshot pertama")) as boolean).toBe(true)
      await sql("rm_qa_ri_t", "CREATE INDEX ix_v ON public.t (v); GRANT SELECT ON public.t TO rm_qa_ri_reader; CREATE VIEW public.vt AS SELECT count(*) AS n FROM public.t")
      await sql("rm_qa_ri_s", "DELETE FROM t WHERE id <= 25; UPDATE t SET v = -1 WHERE id BETWEEN 26 AND 30; INSERT INTO t VALUES (999999, 7)")

      const { done, min, polls } = await rerunWatching(id, async () => Number((await sql("rm_qa_ri_t", "SELECT count(*)::int AS n FROM public.t")).rows[0].n))
      expect(done.status).toBe("completed")
      expect(polls).toBeGreaterThan(1)
      expect(min).toBeGreaterThanOrEqual(ROWS - 25)

      const t = (await sql("rm_qa_ri_t", "SELECT count(*)::int AS n, count(*) FILTER (WHERE id <= 25)::int AS gone, count(*) FILTER (WHERE v = -1)::int AS upd, count(*) FILTER (WHERE id = 999999)::int AS ins FROM public.t")).rows[0]
      expect(t).toEqual({ n: ROWS - 25 + 1, gone: 0, upd: 5, ins: 1 })
      expect((await sql("rm_qa_ri_t", "SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'ix_v'")).rows[0].n).toBe(1)
      expect((await sql("rm_qa_ri_t", "SELECT has_table_privilege('rm_qa_ri_reader', 'public.t', 'select') AS g")).rows[0].g).toBe(true)
      expect(Number((await sql("rm_qa_ri_t", "SELECT n FROM public.vt")).rows[0].n)).toBe(ROWS - 24)
      const logs = ((await api.get(`/api/jobs/${id}/logs?limit=500`)).logs as { message: string }[]).map((l) => l.message).join("\n")
      expect(logs).toMatch(/25 baris di target public\.t tidak ada lagi di sumber/)
    },
    slow(600_000)
  )

  it(
    "PostgreSQL → MySQL: the same in place on another target",
    async () => {
      const src = (await api.post("/api/connections", conn("s2", "postgresql", "rm_qa_ri_s"))).connection.id
      const tgt = (await api.post("/api/connections", conn("my", "mysql", "rm_qa_ri_my"))).connection.id
      const id = await job(src, tgt)
      await waitFor(async () => ((await get(id)).status === "completed" ? true : null), 300_000, "snapshot pertama")
      const before = Number((await sql("rm_qa_ri_s", "SELECT count(*)::int AS n FROM t")).rows[0].n)
      await sql("rm_qa_ri_s", "DELETE FROM t WHERE id BETWEEN 100 AND 109")
      const { done, min } = await rerunWatching(id, async () => Number((await my("rm_qa_ri_my", "SELECT count(*) AS n FROM t"))[0].n))
      expect(done.status).toBe("completed")
      expect(min).toBeGreaterThanOrEqual(before - 10)
      expect(Number((await my("rm_qa_ri_my", "SELECT count(*) AS n FROM t"))[0].n)).toBe(before - 10)
    },
    slow(600_000)
  )
})
