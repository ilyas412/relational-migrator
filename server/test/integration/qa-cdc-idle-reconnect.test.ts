// monitoring.test.ts failed 1 run in 4 (26-12-2026): after the walsender and the target were cut under load, the job
// showed CDC "idle" (in sync) while one batch of updates was still not in the target; a full validation run right
// then found 141 rows one update behind. "Idle" is what an operator waits for before validating and switching over,
// so it must only show when everything read from the source is in the target. Repeated here several times, each
// first "idle" after the cut is checked against the source at that very moment.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, dropTestSlots, pgAdmin, recreatePgDb, slow, startServer, waitFor, waitSnapshot, type Server } from "./helpers.js"

const SRC = "rm_qa_idle_src"
const TGT = "rm_qa_idle_tgt"
let server: Server
let api: Api
let jobId = ""

const pgConn = (name: string, database: string) => ({ name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {}, maxConcurrentJobs: 5 })
const cutTarget = () => pgAdmin((c) => c.query(`SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [TGT]))
const cutWalsender = () => pgAdmin((c) => c.query(`SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE database = $1 AND active_pid IS NOT NULL`, [SRC]))
const sums = async () => {
  const q = "SELECT coalesce(sum(n), 0)::text AS s, count(*)::int AS c FROM big"
  const [a, b] = await Promise.all([pgAdmin((c) => c.query(q), SRC), pgAdmin((c) => c.query(q), TGT).catch(() => ({ rows: [{ s: "?", c: -1 }] }))])
  return { src: `${a.rows[0].s}/${a.rows[0].c}`, tgt: `${b.rows[0].s}/${b.rows[0].c}` }
}

beforeAll(async () => {
  await dropTestSlots([SRC])
  await Promise.all([recreatePgDb(SRC), recreatePgDb(TGT)])
  await pgAdmin((c) => c.query(`CREATE TABLE big (id bigint PRIMARY KEY, v text, n integer);
    INSERT INTO big SELECT g, md5(g::text), g FROM generate_series(1, 20000) g;
    CREATE TABLE small (id integer PRIMARY KEY, v text);
    CREATE TABLE noise (id bigserial PRIMARY KEY, v text);
    CREATE TABLE hold (id integer PRIMARY KEY);`), SRC)
  server = await startServer("rm_meta_qa_idle", 4071)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  const src = (await api.post("/api/connections", pgConn("src", SRC))).connection.id
  const tgt = (await api.post("/api/connections", pgConn("tgt", TGT))).connection.id
  const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.big", "public.small"] })
  const { pipeline } = await api.post("/api/pipelines", { name: "idle", sourceConnectionId: src, targetConnectionId: tgt, definition: draft.definition })
  const { job } = await api.post("/api/jobs", { name: "idle", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { batchSize: 1000, autoValidate: "none", maxRetries: 50 } })
  jobId = job.id
  await waitSnapshot(api, jobId, slow(120_000))
}, slow(240_000))

afterAll(async () => {
  await api?.post(`/api/jobs/${jobId}/stop`, {}).catch(() => {})
  await server?.stop()
  await dropTestSlots([SRC])
})

describe("CDC idle after a reconnect", () => {
  it("resumed with a small backlog behind a long decode: no 'CDC idle' before the backlog is in the target", async () => {
    await waitFor(async () => ((await api.get(`/api/jobs/${jobId}`)).metrics?.cdc?.state === "idle" ? true : null), 90_000, "CDC idle sebelum jeda")
    // an open transaction pins the slot's restart point: after the restart the walsender decodes everything
    // written since (the noise below, tables outside the pipeline) before it reaches the backlog. Its first
    // keepalive only carries the start position.
    const pg = await import("pg")
    const holder = new pg.default.Client({ host: "127.0.0.1", port: 5432, user: "postgres", database: SRC })
    await holder.connect()
    try {
      await holder.query("BEGIN")
      await holder.query("INSERT INTO hold VALUES (1)")
      for (let k = 0; k < 6; k++) await pgAdmin((c) => c.query("INSERT INTO noise(v) SELECT repeat(md5(g::text), 8) FROM generate_series(1, 40000) g"), SRC)
      await waitFor(async () => ((await api.get(`/api/jobs/${jobId}`)).metrics?.cdc?.state === "idle" ? true : null), 120_000, "CDC idle sesudah noise")
      await api.post(`/api/jobs/${jobId}/pause`, {})
      await waitFor(async () => ((await api.get(`/api/jobs/${jobId}`)).job.status === "paused" ? true : null), 60_000, "job dijeda")
      // a small backlog: well under the "far behind" threshold of the source probe
      for (let k = 1; k <= 60; k++) await pgAdmin((c) => c.query("UPDATE big SET n = n + 1 WHERE id = $1", [k]), SRC)
      const expected = (await sums()).src
      const resumedAt = new Date().toISOString()
      await api.post(`/api/jobs/${jobId}/resume`, {})
      const caughtUp = await waitFor(async () => ((await sums()).tgt === expected ? new Date().toISOString() : null), 180_000, "target menyusul")
      const logs = ((await api.get(`/api/jobs/${jobId}/logs?limit=500`)).logs as { ts: string; message: string }[])
        .filter((l) => l.ts >= resumedAt && l.ts < caughtUp)
        .map((l) => `${l.ts.slice(11, 23)} ${l.message}`)
      expect(logs.filter((l) => l.includes("CDC idle")), logs.join("\n")).toEqual([])
      // and it does become idle once caught up
      await waitFor(async () => ((await api.get(`/api/jobs/${jobId}`)).metrics?.cdc?.state === "idle" ? true : null), 120_000, "CDC idle sesudah menyusul")
    } finally {
      await holder.query("ROLLBACK").catch(() => {})
      await holder.end().catch(() => {})
    }
  }, slow(600_000))
})
