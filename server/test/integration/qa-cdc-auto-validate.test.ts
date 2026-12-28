// Panduan #13 (owner's decision 28-12-2026): a snapshot+CDC job counts rows automatically once, the first time CDC is
// in sync (idle, lag 0) after the snapshot. Pausing and resuming does not run it again; a new snapshot does.
// "Tidak ada" turns it off, and a CDC-only job (no snapshot to compare) never runs it.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, dropTestSlots, pgAdmin, recreatePgDb, slow, startServer, waitFor, waitJob, waitSnapshot, type Server } from "./helpers.js"

const SRC = "rm_qa_autoval_src"
const TGT = { on: "rm_qa_autoval_t1", off: "rm_qa_autoval_t2", cdc: "rm_qa_autoval_t3" }
let server: Server
let api: Api
const ids: Record<string, string> = {}

const pgConn = (name: string, database: string) => ({ name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {}, maxConcurrentJobs: 5 })
type V = { id: string; mode: string; status: string; created_by: string | null; summary: { passed?: boolean } | null }
const autoValidations = async (jobId: string) =>
  ((await api.get(`/api/jobs/${jobId}/validations`)).validations as V[]).filter((v) => v.created_by === null)
const idle = (jobId: string) =>
  waitFor(async () => ((await api.get(`/api/jobs/${jobId}`)).metrics?.cdc?.state === "idle" ? true : null), 120_000, "CDC idle")

beforeAll(async () => {
  await dropTestSlots([SRC])
  await Promise.all([recreatePgDb(SRC), ...Object.values(TGT).map((d) => recreatePgDb(d))])
  await pgAdmin((c) => c.query("CREATE TABLE t (id integer PRIMARY KEY, v text); INSERT INTO t SELECT g, 'x' FROM generate_series(1, 500) g"), SRC)
  // the CDC-only job needs the table on its target already
  await pgAdmin((c) => c.query("CREATE TABLE t (id integer PRIMARY KEY, v text)"), TGT.cdc)
  server = await startServer("rm_meta_qa_autoval", 4074)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  const src = (await api.post("/api/connections", pgConn("src", SRC))).connection.id
  for (const [key, mode, settings] of [
    ["on", "snapshot_cdc", {}], // default setting ("Jumlah baris")
    ["off", "snapshot_cdc", { autoValidate: "none" }],
    ["cdc", "cdc", {}],
  ] as const) {
    const tgt = (await api.post("/api/connections", pgConn(`tgt-${key}`, TGT[key]))).connection.id
    const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.t"] })
    const { pipeline } = await api.post("/api/pipelines", { name: `autoval-${key}`, sourceConnectionId: src, targetConnectionId: tgt, definition: draft.definition })
    ids[key] = (await api.post("/api/jobs", { name: `autoval-${key}`, pipelineId: pipeline.id, mode, start: true, settings })).job.id
  }
  await Promise.all([waitSnapshot(api, ids.on, slow(120_000)), waitSnapshot(api, ids.off, slow(120_000))])
}, slow(300_000))

afterAll(async () => {
  for (const id of Object.values(ids)) await api?.post(`/api/jobs/${id}/stop`, {}).catch(() => {})
  await server?.stop()
  await dropTestSlots([SRC])
})

describe("automatic validation of a snapshot+CDC job", () => {
  it("counts rows once when CDC is first in sync, and the count passes", async () => {
    await idle(ids.on)
    const [v] = await waitFor(async () => {
      const list = await autoValidations(ids.on)
      return list.length && list[0].status !== "running" ? list : null
    }, 60_000, "validasi otomatis")
    expect(v.mode).toBe("count")
    expect(v.status, JSON.stringify(v)).toBe("passed")
    const logs = (await api.get(`/api/jobs/${ids.on}/logs?search=Validasi otomatis`)).logs as { message: string }[]
    expect(logs.map((l) => l.message)).toContain("Validasi otomatis (jumlah baris) dimulai: CDC sinkron dengan lag 0 setelah snapshot")
  }, slow(300_000))

  it("does not run again after pause and resume (a new run of the same snapshot)", async () => {
    await api.post(`/api/jobs/${ids.on}/pause`, {})
    await waitJob(api, ids.on, ["paused"])
    await api.post(`/api/jobs/${ids.on}/resume`, {})
    await waitJob(api, ids.on, ["running"])
    await idle(ids.on)
    await new Promise((r) => setTimeout(r, 20_000))
    expect(await autoValidations(ids.on)).toHaveLength(1)
  }, slow(300_000))

  it("runs again after a new snapshot", async () => {
    await api.post(`/api/jobs/${ids.on}/pause`, {})
    await waitJob(api, ids.on, ["paused"])
    await api.post(`/api/jobs/${ids.on}/restart-snapshot`, {})
    await waitSnapshot(api, ids.on, slow(120_000))
    await idle(ids.on)
    const list = await waitFor(async () => {
      const l = await autoValidations(ids.on)
      return l.length === 2 && l.every((v) => v.status !== "running") ? l : null
    }, 60_000, "validasi otomatis kedua")
    expect(list.map((v) => v.status)).toEqual(["passed", "passed"])
  }, slow(300_000))

  it("never runs with 'Tidak ada' or for a CDC-only job", async () => {
    await Promise.all([idle(ids.off), idle(ids.cdc)])
    await new Promise((r) => setTimeout(r, 20_000))
    expect(await autoValidations(ids.off)).toHaveLength(0)
    expect(await autoValidations(ids.cdc)).toHaveLength(0)
  }, slow(300_000))
})
