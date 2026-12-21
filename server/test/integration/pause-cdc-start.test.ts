// Jeda yang tiba tepat saat CDC baru dimulai (setelah stream dibuka, sebelum runner menunggu stream) dulu hilang:
// listener "abort" dipasang pada sinyal yang sudah dibatalkan, jadi tidak pernah berjalan, dan job tetap "running"
// selamanya. Ini akar tes recovery.test.ts "MySQL source: pause during snapshot…" yang sesekali timeout di suite penuh
// (laporan/stabilitas/LAPORAN.md). RM_TEST_CDC_START_DELAY_MS melebarkan jendela itu supaya jeda pasti jatuh di sana.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, recreateMyDb, recreatePgDb, startServer, waitFor, type Server } from "./helpers.js"

const META = "rm_meta_pause_cdc_start"
let server: Server
let api: Api

beforeAll(async () => {
  await Promise.all([recreateMyDb("st_pcs_src"), recreatePgDb("st_pcs_tgt")])
  await myAdmin(async (c) => {
    await c.query("CREATE TABLE items (id INT PRIMARY KEY, label VARCHAR(50))")
    await c.query("INSERT INTO items VALUES (1, 'a'), (2, 'b'), (3, 'c')")
  }, "st_pcs_src")
  server = await startServer(META, 4042, { RM_TEST_CDC_START_DELAY_MS: "8000" })
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
})

afterAll(async () => {
  await server?.stop()
})

describe("jeda saat CDC baru dimulai", () => {
  it("job berhenti dengan status dijeda, tidak menggantung", async () => {
    const src = (await api.post("/api/connections", { name: "src", type: "mysql", host: MY.host, port: MY.port, database: "st_pcs_src", username: MY.user, password: MY.password, options: {} })).connection
    const tgt = (await api.post("/api/connections", { name: "tgt", type: "postgresql", host: PG.host, port: PG.port, database: "st_pcs_tgt", username: PG.user, options: {} })).connection
    const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: src.id, targetConnectionId: tgt.id, tables: ["st_pcs_src.items"] })
    const { pipeline } = await api.post("/api/pipelines", { name: "items", sourceConnectionId: src.id, targetConnectionId: tgt.id, definition: draft.definition })
    const { job } = await api.post("/api/jobs", { name: "items", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true })
    // stream CDC sudah dibuka ("CDC dimulai dari …"), runner sedang di jendela 8 dtk sebelum menunggu stream
    await waitFor(async () => {
      const logs = (await api.get(`/api/jobs/${job.id}/logs?limit=50`)).logs
      return logs.some((l: any) => /CDC dimulai/.test(l.message)) || null
    }, 60_000, "CDC dimulai")
    const t = Date.now()
    await api.post(`/api/jobs/${job.id}/pause`)
    // tanpa perbaikan: tetap "running" selamanya. Dengan perbaikan: dijeda setelah sisa jendela (≤ 8 dtk) + polling 1 dtk.
    const deadline = Date.now() + 30_000
    let status = ""
    while (Date.now() < deadline) {
      status = (await api.get(`/api/jobs/${job.id}`)).job.status
      if (status === "paused") break
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(status, `status ${Math.round((Date.now() - t) / 1000)} dtk setelah jeda`).toBe("paused")
    // dan bisa dilanjutkan seperti biasa
    await api.post(`/api/jobs/${job.id}/resume`)
    await myAdmin(async (c) => c.query("INSERT INTO items VALUES (4, 'setelah lanjut')"), "st_pcs_src")
    const { pgAdmin } = await import("./helpers.js")
    await waitFor(async () => (await pgAdmin(async (c) => (await c.query("SELECT count(*)::int AS n FROM items")).rows[0].n, "st_pcs_tgt")) === 4 || null, 60_000, "CDC setelah lanjut")
  })
})
