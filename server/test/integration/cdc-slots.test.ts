// Streaming CDC jobs run until they are stopped. Counted against WORKER_SLOTS they used to hold every slot forever,
// and the queued jobs behind them never ran (stress test T4, finding B7). With WORKER_SLOTS=1 and WORKER_CDC_SLOTS=2:
// two snapshot+CDC jobs stream side by side, a snapshot job still runs and completes, and a CDC-only job waits for
// a CDC slot with a reason that says so.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, dropTestSlots, pgAdmin, recreatePgDb, startServer, waitFor, waitJob, waitSnapshot, slow, type Server } from "./helpers.js"

const META = "rm_meta_cdcslots"
const SRC = "rm_cdcslots_src"
const TGT = "rm_cdcslots_tgt"
let server: Server
let api: Api
const ids: Record<string, string> = {}

const pgConn = (name: string, database: string) => ({
  name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {}, maxConcurrentJobs: 10,
})

beforeAll(async () => {
  await Promise.all([recreatePgDb(SRC), recreatePgDb(TGT)])
  await pgAdmin(async (c) => {
    for (const t of ["a", "b", "c", "d", "e"]) {
      await c.query(`CREATE TABLE ${t} (id integer PRIMARY KEY, v text); INSERT INTO ${t} SELECT g, 'v' || g FROM generate_series(1, 200) g`)
    }
  }, SRC)
  server = await startServer(META, 4033, { WORKER_SLOTS: "1", WORKER_CDC_SLOTS: "2", WORKER_POLL_MS: "200" })
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  ids.src = (await api.post("/api/connections", pgConn("src", SRC))).connection.id
  ids.tgt = (await api.post("/api/connections", pgConn("tgt", TGT))).connection.id
  await api.post(`/api/connections/${ids.src}/prerequisites`, { tables: ["public.a", "public.b", "public.d", "public.e"], cdc: true })
}, slow(180_000))

afterAll(async () => {
  for (const k of ["a", "b", "d", "e"]) if (ids[k]) await api.post(`/api/jobs/${ids[k]}/stop`).catch(() => {})
  await server?.stop()
  await dropTestSlots([SRC])
})

async function makeJob(table: string, mode: string, start = true): Promise<string> {
  const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.src, targetConnectionId: ids.tgt, tables: [`public.${table}`] })
  const { pipeline } = await api.post("/api/pipelines", { name: `p-${table}`, sourceConnectionId: ids.src, targetConnectionId: ids.tgt, definition: draft.definition })
  const { job } = await api.post("/api/jobs", { name: `job-${table}`, pipelineId: pipeline.id, mode, start, settings: { autoValidate: "none" } })
  return job.id
}

const worker = async () => (await api.get("/api/dashboard")).workers[0] as { slots: number; cdc_slots: number; running: number; running_cdc: number }

describe("separate capacity for streaming CDC jobs", () => {
  it("with one snapshot slot: two CDC jobs stream, and a snapshot job queued behind them still runs", async () => {
    ids.a = await makeJob("a", "snapshot_cdc")
    ids.b = await makeJob("b", "snapshot_cdc")
    ids.c = await makeJob("c", "snapshot")
    await waitSnapshot(api, ids.a, slow(120_000))
    await waitSnapshot(api, ids.b, slow(120_000))
    await waitJob(api, ids.c, ["completed"], slow(120_000))
    const w = await worker()
    expect(w).toMatchObject({ slots: 1, cdc_slots: 2, running: 2, running_cdc: 2 })
  }, slow(400_000))

  it("a CDC-only job waits for a CDC slot (and says so), then runs when one is free", async () => {
    ids.e = await makeJob("e", "cdc")
    await new Promise((r) => setTimeout(r, 2000))
    const { job } = await api.get(`/api/jobs/${ids.e}`)
    expect(job.status).toBe("queued")
    expect(job.waitingReason).toMatch(/slot CDC kosong \(2\/2 job CDC berjalan/)
    // a snapshot job still has its own slot meanwhile
    ids.d = await makeJob("d", "snapshot_cdc")
    await waitSnapshot(api, ids.d, slow(120_000))
    // a + b + d stream now (d moved to the CDC side over the limit): the total cap of 1 + 2 holds the queue
    expect((await api.get(`/api/jobs/${ids.e}`)).job.waitingReason).toMatch(/batas 1 snapshot \+ 2 CDC/)
    await api.post(`/api/jobs/${ids.a}/stop`)
    await waitJob(api, ids.a, ["stopped", "paused", "cancelled", "completed"], slow(60_000))
    // still 2 CDC jobs (b, d): e keeps waiting for a CDC slot
    await new Promise((r) => setTimeout(r, 2000))
    expect((await api.get(`/api/jobs/${ids.e}`)).job.status).toBe("queued")
    await api.post(`/api/jobs/${ids.b}/stop`)
    await waitFor(async () => (await api.get(`/api/jobs/${ids.e}`)).job.status === "running", slow(60_000), "job CDC berjalan")
  }, slow(400_000))
})
