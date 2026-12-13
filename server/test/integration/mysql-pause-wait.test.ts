// A table whose readers wait for pool connections (the other table being copied holds them) must still react to
// Pause and Cancel at once (laporan/matriks-db B1, "saran lanjutan": a job waiting for a connection could not be
// paused or cancelled and hung without a word). Readers take their connections one table at a time since PR #7;
// this checks that the waiting table does not keep the job from stopping.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

const META = "rm_meta_mywait"
let server: Server
let api: Api
const ids: Record<string, string> = {}

beforeAll(async () => {
  await Promise.all([recreateMyDb("mywait_src"), recreatePgDb("mywait_tgt")])
  await myAdmin(async (c) => {
    for (const t of ["a", "b"]) {
      await c.query(`CREATE TABLE ${t} (id INT PRIMARY KEY, v VARCHAR(40))`)
      await c.query("SET SESSION cte_max_recursion_depth = 100000")
      await c.query(`INSERT INTO ${t} WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 20000) SELECT n, MD5(n) FROM s`)
    }
  }, "mywait_src")
  server = await startServer(META, 4037)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  // pool = maxParallelReaders + 2 = 4 connections: one table with 3 readers + a control connection fills it
  ids.src = (
    await api.post("/api/connections", {
      name: "src", type: "mysql", host: MY.host, port: MY.port, database: "mywait_src", username: MY.user, password: MY.password, options: {},
      maxParallelReaders: 2, rowsPerSecond: 2000, maxConcurrentJobs: 5,
    })
  ).connection.id
  ids.tgt = (
    await api.post("/api/connections", { name: "tgt", type: "postgresql", host: PG.host, port: PG.port, database: "mywait_tgt", username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 })
  ).connection.id
}, slow(180_000))

afterAll(async () => {
  await server?.stop()
})

async function startJob(name: string) {
  await pgAdmin((c) => c.query(`CREATE SCHEMA IF NOT EXISTS ${name}`), "mywait_tgt")
  const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.src, targetConnectionId: ids.tgt, tables: ["mywait_src.a", "mywait_src.b"], targetNamespace: name })
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: ids.src, targetConnectionId: ids.tgt, definition: draft.definition })
  const { job } = await api.post("/api/jobs", {
    name, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true,
    settings: { batchSize: 200, tableParallelism: 2, readersPerTable: 2, autoValidate: "none", maxRetries: 0 },
  })
  // the snapshot is running (and throttled, so it still runs when we act)
  await waitFor(async () => {
    const d = await api.get(`/api/jobs/${job.id}`)
    if (d.job.status === "failed") throw new Error(`job gagal: ${d.job.error}`)
    return d.tables.some((t: any) => t.rowsWritten > 500) ? d : null
  }, 90_000, "snapshot berjalan")
  return job.id as string
}

async function timeUntil(jobId: string, statuses: string[]) {
  const t0 = Date.now()
  const job = await waitFor(async () => {
    const { job } = await api.get(`/api/jobs/${jobId}`)
    return statuses.includes(job.status) ? job : null
  }, 60_000, `job → ${statuses.join("/")}`)
  return { status: job.status as string, seconds: (Date.now() - t0) / 1000 }
}

describe("MySQL source: tables waiting for pool connections", () => {
  it("Pause stops the job within seconds, Resume finishes the snapshot", async () => {
    const id = await startJob("jeda")
    // the second table is still waiting for connections held by the first
    const before = (await api.get(`/api/jobs/${id}`)).tables.map((t: any) => t.rowsWritten).sort((a: number, b: number) => a - b)
    expect(before[0]).toBe(0)
    await api.post(`/api/jobs/${id}/pause`, {})
    const paused = await timeUntil(id, ["paused"])
    expect(paused.seconds).toBeLessThan(slow(15))
    await api.post(`/api/jobs/${id}/resume`, {})
    await waitFor(async () => {
      const d = await api.get(`/api/jobs/${id}`)
      if (d.job.status === "failed") throw new Error(`job gagal: ${d.job.error}`)
      return d.job.snapshotCompletedAt ? d : null
    }, 120_000, "snapshot selesai setelah lanjut")
    const d = await api.get(`/api/jobs/${id}`)
    expect(d.tables.map((t: any) => t.rowsWritten)).toEqual([20000, 20000])
    await api.post(`/api/jobs/${id}/stop`, {})
    await timeUntil(id, ["completed", "cancelled"])
  })

  it("Cancel stops the job within seconds", async () => {
    const id = await startJob("batal")
    await api.post(`/api/jobs/${id}/cancel`, {})
    const cancelled = await timeUntil(id, ["cancelled"])
    expect(cancelled.seconds).toBeLessThan(slow(15))
  })
})
