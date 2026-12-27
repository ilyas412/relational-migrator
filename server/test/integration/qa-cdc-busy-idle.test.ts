// Gladi 27-12-2026 (laporan/gladi, temuan sampingan): a healthy CDC job with nothing to do switched between
// "stalled" and "idle" every 15–20 s when other databases on the source server kept writing WAL. The walsender
// decodes all WAL, so the source probe usually finds the head a few bytes ahead of it; with no transaction of the job's
// own tables for 60 s that was taken for a stream that reads nothing. "Stalled" tells the operator the job is stuck,
// and when it lasts STUCK_MS the job even reconnects. Here a quiet job watches another database write for 150 s.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, dropTestSlots, pgAdmin, recreatePgDb, slow, startServer, waitFor, waitSnapshot, type Server } from "./helpers.js"

const SRC = "rm_qa_busy_src"
const TGT = "rm_qa_busy_tgt"
const OTHER = "rm_qa_busy_other"
let server: Server
let api: Api
let jobId = ""

const pgConn = (name: string, database: string) => ({ name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {}, maxConcurrentJobs: 5 })

beforeAll(async () => {
  await dropTestSlots([SRC])
  await Promise.all([recreatePgDb(SRC), recreatePgDb(TGT), recreatePgDb(OTHER)])
  await pgAdmin((c) => c.query("CREATE TABLE t (id integer PRIMARY KEY, v text); INSERT INTO t SELECT g, 'x' FROM generate_series(1, 100) g"), SRC)
  await pgAdmin((c) => c.query("CREATE TABLE noise (id bigserial PRIMARY KEY, v text)"), OTHER)
  server = await startServer("rm_meta_qa_busy", 4072)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  const src = (await api.post("/api/connections", pgConn("src", SRC))).connection.id
  const tgt = (await api.post("/api/connections", pgConn("tgt", TGT))).connection.id
  const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.t"] })
  const { pipeline } = await api.post("/api/pipelines", { name: "busy", sourceConnectionId: src, targetConnectionId: tgt, definition: draft.definition })
  const { job } = await api.post("/api/jobs", { name: "busy", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
  jobId = job.id
  await waitSnapshot(api, jobId, slow(120_000))
}, slow(240_000))

afterAll(async () => {
  await api?.post(`/api/jobs/${jobId}/stop`, {}).catch(() => {})
  await server?.stop()
  await dropTestSlots([SRC])
})

describe("quiet CDC job on a busy source server", () => {
  it("stays idle (never 'stalled', no reconnect) while another database writes WAL for 150 s", async () => {
    // one change of its own, then nothing more for the job's tables
    await pgAdmin((c) => c.query("UPDATE t SET v = 'y' WHERE id = 1"), SRC)
    await waitFor(async () => ((await api.get(`/api/jobs/${jobId}`)).metrics?.cdc?.state === "idle" ? true : null), 90_000, "CDC idle")
    const startedAt = new Date().toISOString()
    let stop = false
    const noise = (async () => {
      while (!stop) {
        await pgAdmin((c) => c.query("INSERT INTO noise(v) SELECT repeat('n', 400) FROM generate_series(1, 50)"), OTHER)
        await new Promise((r) => setTimeout(r, 30))
      }
    })()
    const states: Record<string, number> = {}
    const bad: string[] = []
    let maxLag = 0
    const t0 = Date.now()
    try {
      while (Date.now() - t0 < 150_000) {
        const d = await api.get(`/api/jobs/${jobId}`)
        const st = d.metrics?.cdc?.state ?? "?"
        states[st] = (states[st] ?? 0) + 1
        maxLag = Math.max(maxLag, Number(d.metrics?.cdc?.lagMs ?? 0))
        if (st === "stalled" || d.job.status !== "running") bad.push(`${Math.round((Date.now() - t0) / 1000)} s: ${d.job.status}/${st}, backlog ${JSON.stringify(d.metrics?.cdc?.backlog)}`)
        await new Promise((r) => setTimeout(r, 1000))
      }
    } finally {
      stop = true
      await noise
    }
    const logs = ((await api.get(`/api/jobs/${jobId}/logs?limit=500`)).logs as { ts: string; level: string; message: string }[]).filter((l) => l.ts >= startedAt)
    const trouble = logs.filter((l) => /macet|terputus|Menyambung|tidak menjawab|stalled/i.test(l.message)).map((l) => `${l.level}: ${l.message}`)
    expect(bad.slice(0, 5), JSON.stringify(states)).toEqual([])
    expect(trouble).toEqual([])
    // nothing of its own to apply: the job shows it is in sync most of the time, with a small lag at most
    expect(states.idle ?? 0, JSON.stringify(states)).toBeGreaterThan(100)
    expect(maxLag).toBeLessThan(15_000)
  }, slow(600_000))
})
