import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, runValidation, startServer, waitFor, waitJob, type Server, slow, dropTestSlots } from "./helpers.js"

let s1: Server | null = null
let s2: Server | null = null
const META = "rm_meta_recovery"
const env = { WORKER_LEASE_SECONDS: "5" }

beforeAll(async () => {
  await Promise.all([recreatePgDb("rec_src"), recreateMyDb("rec_tgt"), recreateMyDb("rec_my_src"), recreatePgDb("rec_pg_tgt")])
  await pgAdmin(async (c) => {
    await c.query(`CREATE TABLE big (id bigint PRIMARY KEY, payload text, amount numeric(18,6), at timestamptz)`)
    await c.query(
      `INSERT INTO big SELECT g, md5(g::text) || repeat('z', 50), g * 1.000001, timestamptz '2024-01-01Z' + (g || ' seconds')::interval FROM generate_series(1, 300000) g`
    )
  }, "rec_src")
  await myAdmin(async (c) => {
    await c.query(`CREATE TABLE items (id INT PRIMARY KEY, label VARCHAR(50), qty INT)`)
    const rows: string[] = []
    for (let i = 1; i <= 20000; i++) rows.push(`(${i}, 'item ${i}', ${i % 97})`)
    await c.query(`INSERT INTO items VALUES ${rows.join(",")}`)
  }, "rec_my_src")
}, slow(300_000))

afterAll(async () => {
  await s1?.stop()
  await s2?.stop()
  await dropTestSlots(["rec_src"])
})

async function login(server: Server, setup: boolean) {
  const api = new Api(server.base)
  if (setup) await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  else await api.post("/api/auth/login", { email: "admin@test.id", password: "rahasia12345" })
  return api
}

describe("crash recovery", () => {
  const ids: Record<string, string> = {}

  it("a worker killed in the middle of a snapshot: another worker resumes from the checkpoint", async () => {
    s1 = await startServer(META, 4021, { ...env, WORKER_ID: "worker-a" })
    const api = await login(s1, true)
    const src = (await api.post("/api/connections", { name: "src", type: "postgresql", host: "127.0.0.1", port: 5432, database: "rec_src", username: "postgres", options: {} })).connection
    const tgt = (await api.post("/api/connections", { name: "tgt", type: "mysql", host: "127.0.0.1", port: 3306, database: "rec_tgt", username: "root", password: "rootpw", options: {} })).connection
    const mysrc = (await api.post("/api/connections", { name: "mysrc", type: "mysql", host: "127.0.0.1", port: 3306, database: "rec_my_src", username: "root", password: "rootpw", options: {} })).connection
    const pgtgt = (await api.post("/api/connections", { name: "pgtgt", type: "postgresql", host: "127.0.0.1", port: 5432, database: "rec_pg_tgt", username: "postgres", options: {} })).connection
    ids.myToPgSrc = mysrc.id
    ids.myToPgTgt = pgtgt.id
    const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: src.id, targetConnectionId: tgt.id, tables: ["public.big"] })
    const { pipeline } = await api.post("/api/pipelines", { name: "big", sourceConnectionId: src.id, targetConnectionId: tgt.id, definition: draft.definition })
    const { job } = await api.post("/api/jobs", {
      name: "big job",
      pipelineId: pipeline.id,
      mode: "snapshot_cdc",
      start: true,
      settings: { batchSize: 1000, readersPerTable: 3 },
    })
    ids.job = job.id
    // wait until part of the table is written, then crash the worker
    await waitFor(async () => {
      const d = await api.get(`/api/jobs/${job.id}`)
      const w = d.tables[0]?.rowsWritten ?? 0
      return w > 30000 && w < 250000 ? true : null
    }, 120_000, "snapshot sebagian")
    await s1.kill()
    s1 = null
    // changes while nobody runs the job
    await pgAdmin(async (c) => {
      await c.query("UPDATE big SET payload = 'ubah-1' WHERE id = 5")
      await c.query("DELETE FROM big WHERE id = 299999")
      await c.query("INSERT INTO big VALUES (300001, 'baru', 1.5, now())")
    }, "rec_src")
    s2 = await startServer(META, 4022, { ...env, WORKER_ID: "worker-b" }, false)
    const api2 = await login(s2, false)
    await waitFor(async () => {
      const { job: j } = await api2.get(`/api/jobs/${job.id}`)
      if (j.status === "failed") throw new Error(j.error)
      return j.snapshotCompletedAt && j.phase === "cdc" ? j : null
    }, 240_000, "snapshot selesai setelah failover")
    const logs = await api2.get(`/api/jobs/${job.id}/logs?limit=200`)
    expect(logs.logs.some((l: any) => /Melanjutkan snapshot/.test(l.message))).toBe(true)
    await waitFor(async () => {
      const r = await myAdmin(async (c) => ((await c.query("SELECT payload FROM big WHERE id = 5"))[0] as any[])[0], "rec_tgt")
      return r?.payload === "ubah-1"
    }, 60_000, "perubahan setelah failover")
    const v = await runValidation(api2, job.id, "full")
    expect(v.status, JSON.stringify(v.results, null, 1)).toBe("passed")
    expect(v.summary.compared).toBe(300000)
  })

  it("a worker killed while CDC is busy: no change is lost after restart", async () => {
    const api2 = await login(s2!, false)
    // continuous writes on the source while we crash the worker
    let stop = false
    let written = 0
    const writer = (async () => {
      await pgAdmin(async (c) => {
        while (!stop) {
          await c.query("UPDATE big SET amount = amount + 1 WHERE id = $1", [1 + (written % 1000)])
          await c.query("INSERT INTO big VALUES ($1, 'cdc', 0, now())", [400000 + written])
          written++
        }
      }, "rec_src")
    })()
    await new Promise((r) => setTimeout(r, 1500))
    await s2!.kill()
    s2 = null
    await new Promise((r) => setTimeout(r, 1000))
    stop = true
    await writer
    s1 = await startServer(META, 4023, { ...env, WORKER_ID: "worker-c" }, false)
    const api3 = await login(s1, false)
    void api2
    await waitFor(async () => {
      const r = await myAdmin(async (c) => ((await c.query("SELECT count(*) AS n FROM big WHERE id >= 400000"))[0] as any[])[0], "rec_tgt")
      return Number(r.n) === written
    }, 120_000, `semua ${written} insert CDC sampai`)
    await waitFor(async () => {
      const v = await runValidation(api3, ids.job, "full")
      return v.status === "passed" ? v : null
    }, 120_000, "validasi lulus")
  })

  it("MySQL source: pause during snapshot, resume continues; binlog position survives a crash", async () => {
    const api = await login(s1!, false)
    const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.myToPgSrc, targetConnectionId: ids.myToPgTgt, tables: ["rec_my_src.items"] })
    const { pipeline } = await api.post("/api/pipelines", { name: "items", sourceConnectionId: ids.myToPgSrc, targetConnectionId: ids.myToPgTgt, definition: draft.definition })
    const { job } = await api.post("/api/jobs", { name: "items job", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { batchSize: 200, readersPerTable: 2 } })
    await waitFor(async () => {
      const d = await api.get(`/api/jobs/${job.id}`)
      return (d.tables[0]?.rowsWritten ?? 0) > 1000 ? true : null
    }, 60_000, "snapshot MySQL mulai")
    await api.post(`/api/jobs/${job.id}/pause`)
    await waitJob(api, job.id, ["paused"])
    await myAdmin(async (c) => {
      await c.query("UPDATE items SET qty = 999 WHERE id = 19999")
      await c.query("INSERT INTO items VALUES (20001, 'baru', 1)")
    }, "rec_my_src")
    await api.post(`/api/jobs/${job.id}/resume`)
    await waitFor(async () => {
      const { job: j } = await api.get(`/api/jobs/${job.id}`)
      return j.snapshotCompletedAt && j.phase === "cdc" ? j : null
    }, 120_000, "snapshot MySQL selesai")
    await myAdmin(async (c) => c.query("UPDATE items SET label = 'sebelum crash' WHERE id = 1"), "rec_my_src")
    await waitFor(async () => (await pgAdmin(async (c) => (await c.query("SELECT label FROM items WHERE id = 1")).rows[0], "rec_pg_tgt"))?.label === "sebelum crash", 30_000, "CDC MySQL")
    await s1!.kill()
    s1 = null
    await myAdmin(async (c) => {
      await c.query("UPDATE items SET label = 'saat mati' WHERE id = 2")
      await c.query("DELETE FROM items WHERE id = 3")
    }, "rec_my_src")
    s2 = await startServer(META, 4024, { ...env, WORKER_ID: "worker-d" }, false)
    const api2 = await login(s2, false)
    await waitFor(async () => (await pgAdmin(async (c) => (await c.query("SELECT label FROM items WHERE id = 2")).rows[0], "rec_pg_tgt"))?.label === "saat mati", 60_000, "CDC MySQL setelah crash")
    const v = await runValidation(api2, job.id, "full")
    expect(v.status, JSON.stringify(v.results, null, 1)).toBe("passed")
    const row = await pgAdmin(async (c) => (await c.query("SELECT qty FROM items WHERE id = 19999")).rows[0], "rec_pg_tgt")
    expect(row.qty).toBe(999)
  })
})
