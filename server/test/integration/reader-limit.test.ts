// The connection form promises "Maks pembaca paralel (per tabel)" as a load limit on the source database, but
// snapshots used the job's readersPerTable as is: a job with 4 readers per table opened 4 parallel reads on a
// source limited to 1. The limit is now applied when the snapshot of a table is planned.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, PG, pgAdmin, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

const META = "rm_meta_readers"
let server: Server
let api: Api
const ids: Record<string, string> = {}

const pgConn = (name: string, database: string, extra: Record<string, unknown> = {}) => ({
  name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, ...extra,
})

beforeAll(async () => {
  await Promise.all([recreatePgDb("readers_src"), recreatePgDb("readers_tgt")])
  await pgAdmin((c) => c.query("CREATE TABLE t (id integer PRIMARY KEY, v text); INSERT INTO t SELECT g, md5(g::text) FROM generate_series(1, 20000) g"), "readers_src")
  server = await startServer(META, 4035)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  ids.limited = (await api.post("/api/connections", pgConn("terbatas", "readers_src", { maxParallelReaders: 1 }))).connection.id
  ids.wide = (await api.post("/api/connections", pgConn("lebar", "readers_src", { maxParallelReaders: 8 }))).connection.id
  ids.tgt = (await api.post("/api/connections", pgConn("tgt", "readers_tgt", { maxConcurrentJobs: 5 }))).connection.id
}, slow(120_000))

afterAll(async () => {
  await server?.stop()
})

async function snapshot(src: string, namespace: string) {
  const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids[src], targetConnectionId: ids.tgt, tables: ["public.t"], targetNamespace: namespace })
  const { pipeline } = await api.post("/api/pipelines", { name: namespace, sourceConnectionId: ids[src], targetConnectionId: ids.tgt, definition: draft.definition })
  const { job } = await api.post("/api/jobs", {
    name: namespace,
    pipelineId: pipeline.id,
    mode: "snapshot",
    start: true,
    settings: { batchSize: 1000, readersPerTable: 4, autoValidate: "none", maxRetries: 0 },
  })
  const done = await waitFor(async () => {
    const d = await api.get(`/api/jobs/${job.id}`)
    if (d.job.status === "failed") throw new Error(`job gagal: ${d.job.error}`)
    return d.job.status === "completed" ? d : null
  }, slow(120_000), "snapshot selesai")
  const logs = (await api.get(`/api/jobs/${job.id}/logs?limit=500`)).logs as { message: string }[]
  return { table: done.tables[0], logs: logs.map((l) => l.message) }
}

describe("connection limit on parallel readers", () => {
  it("a source limited to 1 reader is read by 1 reader, whatever the job asks for", async () => {
    await pgAdmin((c) => c.query("CREATE SCHEMA IF NOT EXISTS terbatas"), "readers_tgt")
    const { table, logs } = await snapshot("limited", "terbatas")
    expect(table.rowsWritten).toBe(20000)
    expect(table.chunks).toHaveLength(1)
    expect(logs.some((m) => m.includes("dibatasi koneksi sumber") && m.includes("1 pembaca"))).toBe(true)
  })

  it("a wider limit leaves the job's 4 readers per table", async () => {
    await pgAdmin((c) => c.query("CREATE SCHEMA IF NOT EXISTS lebar"), "readers_tgt")
    const { table, logs } = await snapshot("wide", "lebar")
    expect(table.rowsWritten).toBe(20000)
    expect(table.chunks).toHaveLength(4)
    expect(logs.some((m) => m.includes("dibatasi koneksi sumber"))).toBe(false)
  })
})
