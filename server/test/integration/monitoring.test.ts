// Monitoring (GoldenGate-style lag) and resume after the connection drops in the middle of a run.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, runValidation, startServer, waitFor, waitSnapshot, type Server, slow, dropTestSlots } from "./helpers.js"

let server: Server
let api: Api
const ids: Record<string, string> = {}

const pgConn = (name: string, database: string, extra: Record<string, unknown> = {}) => ({
  name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {}, ...extra,
})
const myConn = (name: string, database: string) => ({
  name, type: "mysql", host: "127.0.0.1", port: 3306, database, username: "root", password: "rootpw", options: {}, maxConcurrentJobs: 5,
})

/** Kills every session of `db` except the admin's own (what a network cut or a DB restart does to the app). */
const cutPg = (db: string) =>
  pgAdmin((c) => c.query(`SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [db]))
const cutWalsender = (slotLike: string) =>
  pgAdmin((c) => c.query(`SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE slot_name LIKE $1 AND active_pid IS NOT NULL`, [slotLike]))
const cutMy = (db: string) =>
  myAdmin(async (c) => {
    const [rows] = await c.query(`SELECT id FROM information_schema.processlist WHERE db = ? AND id <> CONNECTION_ID()`, [db])
    for (const r of rows as { id: number }[]) await c.query(`KILL ${Number(r.id)}`).catch(() => {})
    return (rows as unknown[]).length
  })

const logs = async (jobId: string) => (await api.get(`/api/jobs/${jobId}/logs?limit=1000`)).logs as { level: string; message: string }[]

beforeAll(async () => {
  await Promise.all([recreatePgDb("mon_src"), recreatePgDb("mon_tgt"), recreatePgDb("mon_other"), recreateMyDb("mon_my")])
  await pgAdmin(async (c) => {
    await c.query(`CREATE TABLE big (id bigint PRIMARY KEY, v text, n integer);
      INSERT INTO big SELECT g, md5(g::text), g FROM generate_series(1, 150000) g;
      CREATE TABLE small (id integer PRIMARY KEY, v text);
      INSERT INTO small SELECT g, 'x' || g FROM generate_series(1, 100) g;`)
  }, "mon_src")
  await pgAdmin((c) => c.query("CREATE TABLE noise (id bigserial PRIMARY KEY, v text)"), "mon_other")
  server = await startServer("rm_meta_mon", 4013)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  // the source is throttled so the snapshot lasts long enough to be cut in the middle
  ids.src = (await api.post("/api/connections", pgConn("src", "mon_src", { rowsPerSecond: 7000 }))).connection.id
  ids.tgt = (await api.post("/api/connections", pgConn("tgt", "mon_tgt", { maxConcurrentJobs: 5 }))).connection.id
  ids.my = (await api.post("/api/connections", myConn("my", "mon_my"))).connection.id
}, slow(120_000))

afterAll(async () => {
  await server?.stop()
  await dropTestSlots(["mon_src"])
})

async function makeJob(target: string, tables: string[], name: string) {
  const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.src, targetConnectionId: ids[target], tables })
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: ids.src, targetConnectionId: ids[target], definition: draft.definition })
  const { job } = await api.post("/api/jobs", {
    name,
    pipelineId: pipeline.id,
    mode: "snapshot_cdc",
    start: true,
    settings: { batchSize: 1000, readersPerTable: 2, autoValidate: "none", maxRetries: 5 },
  })
  return job.id as string
}

describe("resume after a connection drop + GoldenGate-style lag", () => {
  it("source connection cut in the middle of the snapshot: retried automatically, resumes from the checkpoint, exact result", async () => {
    ids.jobA = await makeJob("tgt", ["public.big", "public.small"], "A")
    // wait until the snapshot is well under way
    await waitFor(async () => {
      const d = await api.get(`/api/jobs/${ids.jobA}`)
      const big = d.tables.find((t: any) => t.tableKey === "public.big")
      return big && big.rowsWritten > 40000 && big.rowsWritten < 110000
    }, 60_000, "snapshot berjalan")
    const before = (await api.get(`/api/jobs/${ids.jobA}`)).tables.find((t: any) => t.tableKey === "public.big").rowsWritten
    const { rows } = await cutPg("mon_src")
    expect(rows[0].n).toBeGreaterThan(0)
    // the job notices, waits for the backoff and comes back
    await waitFor(async () => (await logs(ids.jobA)).some((l) => l.message.startsWith("Koneksi terputus")), 30_000, "log koneksi terputus").catch(async (err) => {
      const d = await api.get(`/api/jobs/${ids.jobA}`)
      console.log("JOB", JSON.stringify(d.job), JSON.stringify(d.tables.map((t: any) => [t.tableKey, t.phase, t.rowsWritten, t.error])))
      console.log("LOGS", (await logs(ids.jobA)).map((l) => `${l.level} ${l.message}`).join("\n"))
      console.log("SERVER", server.logs().slice(-3000))
      throw err
    })
    const queued = (await api.get(`/api/jobs/${ids.jobA}`)).job
    expect(queued.retryCount).toBeGreaterThanOrEqual(1)
    await waitSnapshot(api, ids.jobA, 120_000)
    const all = await logs(ids.jobA)
    expect(all.some((l) => l.message.includes("Menyambung kembali setelah gangguan"))).toBe(true)
    expect(all.some((l) => /^Melanjutkan snapshot public\.big dari checkpoint: [\d.]+ baris sudah tersalin/.test(l.message))).toBe(true)
    expect(all.some((l) => l.message.startsWith("Snapshot public.big selesai: 150.000 baris"))).toBe(true)
    // progress lines tell how far the snapshot is
    expect(all.some((l) => /^Snapshot public\.big: [\d.]+ \/ ~[\d.]+ baris/.test(l.message))).toBe(true)
    // resumed, not restarted: the target was not emptied again
    expect(all.filter((l) => l.message.includes("dikosongkan")).length).toBe(0)
    const v = await runValidation(api, ids.jobA, "full")
    expect(v.status, JSON.stringify(v.results)).toBe("passed")
    expect(before).toBeGreaterThan(0)
  }, slow(240_000))

  it("idle CDC: lag 0, state idle, and the slot keeps up with WAL written by other databases", async () => {
    // other databases on the same server write a lot of WAL
    await pgAdmin((c) => c.query("INSERT INTO noise(v) SELECT repeat('n', 200) FROM generate_series(1, 20000)"), "mon_other")
    const head = await pgAdmin(async (c) => (await c.query("SELECT pg_current_wal_lsn()::text AS l")).rows[0].l as string)
    const detail = await waitFor(async () => {
      const d = await api.get(`/api/jobs/${ids.jobA}`)
      const cdc = d.metrics?.cdc
      return cdc?.state === "idle" && cdc.lagMs === 0 ? d : null
    }, 90_000, "CDC idle")
    expect(detail.metrics.cdc.reader.positionLabel).toMatch(/^LSN /)
    expect(detail.metrics.cdc.writer.positionLabel).toMatch(/^LSN /)
    // WAL of other databases is confirmed (not retained) once the job is idle
    await waitFor(async () => {
      const r = await pgAdmin(
        (c) => c.query("SELECT confirmed_flush_lsn >= $1::pg_lsn AS ok FROM pg_replication_slots WHERE database = 'mon_src'", [head]),
      )
      return r.rows[0]?.ok
    }, 90_000, "slot maju melewati WAL database lain")
    const bl = (await api.get(`/api/jobs/${ids.jobA}`)).metrics.cdc.backlog
    expect(bl.head).toMatch(/^LSN /)
    expect(bl.bytes).not.toBeNull()
  }, slow(200_000))

  it("CDC under load with the walsender and the target cut: no change lost, lag is measured and recorded", async () => {
    let stop = false
    let n = 0
    const writer = (async () => {
      while (!stop) {
        n++
        await pgAdmin(async (c) => {
          await c.query("INSERT INTO small VALUES ($1, 'cdc') ON CONFLICT (id) DO UPDATE SET v = 'upd'", [1000 + n])
          await c.query("UPDATE big SET n = n + 1 WHERE id = $1", [(n % 1000) + 1])
        }, "mon_src")
        await new Promise((r) => setTimeout(r, 20))
      }
    })()
    await waitFor(async () => {
      const cdc = (await api.get(`/api/jobs/${ids.jobA}`)).metrics?.cdc
      return cdc && cdc.writer.events > 50 && cdc.lagMs !== null
    }, 60_000, "CDC menerapkan perubahan")
    await cutWalsender("rm_slot_%")
    await new Promise((r) => setTimeout(r, 1500))
    await cutPg("mon_tgt")
    await new Promise((r) => setTimeout(r, 3000))
    stop = true
    await writer
    // after the retry the job catches up
    await waitFor(async () => {
      const d = await api.get(`/api/jobs/${ids.jobA}`)
      return d.job.status === "running" && d.metrics?.cdc?.state === "idle" ? d : null
    }, 150_000, "CDC pulih dan idle")
    const v = await runValidation(api, ids.jobA, "full")
    expect(v.status, JSON.stringify(v.results).slice(0, 600)).toBe("passed")
    const all = await logs(ids.jobA)
    expect(all.some((l) => l.message.startsWith("CDC dilanjutkan dari checkpoint LSN"))).toBe(true)
    const tp = await api.get(`/api/jobs/${ids.jobA}/throughput?hours=1`)
    expect(tp.points.some((p: any) => p.lagMs !== null)).toBe(true)
    expect(tp.points.reduce((a: number, p: any) => a + p.cdcEvents, 0)).toBeGreaterThan(0)
  }, slow(300_000))

  it("big transaction still being decoded by PostgreSQL: not idle and lag not 0 while the WAL waits (B2)", async () => {
    await waitFor(async () => (await api.get(`/api/jobs/${ids.jobA}`)).metrics?.cdc?.state === "idle", 90_000, "A idle")
    const before = (await api.get(`/api/jobs/${ids.jobA}`)).metrics.cdc.writer.events as number
    const N = 1_200_000
    // one transaction: PostgreSQL decodes all of it (tens of seconds) before the first change reaches the job
    await pgAdmin((c) => c.query(`INSERT INTO small SELECT g, repeat('b', 40) FROM generate_series(10000001, ${10_000_000 + N}) g`), "mon_src")
    try {
      const committedAt = Date.now()
      const samples: { s: number; state: string; lagMs: number | null; applied: number }[] = []
      await waitFor(async () => {
        const cdc = (await api.get(`/api/jobs/${ids.jobA}`)).metrics?.cdc
        const applied = cdc.writer.events - before
        samples.push({ s: Math.round((Date.now() - committedAt) / 1000), state: cdc.state, lagMs: cdc.lagMs, applied })
        return applied >= N
      }, 300_000, "transaksi besar diterapkan")
      // samples while nothing of the transaction has been applied yet, after the detection time (two probes 5 s apart)
      const waiting = samples.filter((x) => x.s >= 12 && x.applied === 0)
      // the scenario needs a decode longer than the detection (two probes, 5 s apart)
      expect(waiting.length, JSON.stringify(samples.slice(0, 40))).toBeGreaterThan(0)
      for (const x of waiting) {
        expect(x.state, JSON.stringify(x)).not.toBe("idle")
        expect(x.lagMs ?? 0, JSON.stringify(x)).toBeGreaterThanOrEqual(5_000)
      }
      // "reading" while nothing has arrived yet; a fast machine already streams the transaction in that window
      for (const x of waiting) expect(["reading", "streaming", "catching_up", "stalled"], JSON.stringify(x)).toContain(x.state)
    } finally {
      // keep the next test's snapshot the size it was written for, also when an assertion above failed
      await pgAdmin((c) => c.query(`DELETE FROM small WHERE id > 10000000`), "mon_src")
    }
  }, slow(400_000))

  it("MySQL target cut during CDC + 'retry now' on a job waiting out its delay", async () => {
    ids.jobB = await makeJob("my", ["public.small"], "B")
    await waitSnapshot(api, ids.jobB, 120_000)
    await waitFor(async () => (await api.get(`/api/jobs/${ids.jobB}`)).metrics?.cdc?.state === "idle", 90_000, "B idle")
    // writes arrive while the target connection is cut
    await pgAdmin((c) => c.query("INSERT INTO small SELECT g, 'b' FROM generate_series(50001, 50200) g"), "mon_src")
    await cutMy("mon_my")
    await pgAdmin((c) => c.query("INSERT INTO small SELECT g, 'b' FROM generate_series(50201, 50400) g"), "mon_src")
    const waiting = await waitFor(async () => {
      const { job } = await api.get(`/api/jobs/${ids.jobB}`)
      return job.status === "queued" && job.notBefore ? job : null
    }, 60_000, "B menunggu dicoba lagi").catch(() => null)
    // the cut may also be absorbed by the next write's reconnect; only act when the job is waiting
    if (waiting) await api.post(`/api/jobs/${ids.jobB}/resume`)
    await waitFor(async () => {
      const d = await api.get(`/api/jobs/${ids.jobB}`)
      return d.job.status === "running" && d.metrics?.cdc?.state === "idle"
    }, 120_000, "B pulih")
    const v = await runValidation(api, ids.jobB, "full")
    expect(v.status, JSON.stringify(v.results).slice(0, 600)).toBe("passed")
  }, slow(300_000))

  it("MySQL source: DDL on other tables does not leave the job 'stalled'; the checkpoint moves past it", async () => {
    await myAdmin((c) => c.query("CREATE TABLE src_items (id INT PRIMARY KEY, v VARCHAR(20)); INSERT INTO src_items VALUES (1, 'a'), (2, 'b')"), "mon_my")
    const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.my, targetConnectionId: ids.tgt, tables: ["mon_my.src_items"] })
    const { pipeline } = await api.post("/api/pipelines", { name: "C", sourceConnectionId: ids.my, targetConnectionId: ids.tgt, definition: draft.definition })
    const { job } = await api.post("/api/jobs", { name: "C", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
    await waitSnapshot(api, job.id, 120_000)
    await waitFor(async () => (await api.get(`/api/jobs/${job.id}`)).metrics?.cdc?.state === "idle", 90_000, "C idle")
    // statements outside any transaction that touch no watched table (also what another job's ensureTables does)
    await myAdmin((c) => c.query("CREATE TABLE IF NOT EXISTS unrelated (id INT PRIMARY KEY); CREATE TABLE IF NOT EXISTS unrelated (id INT PRIMARY KEY)"), "mon_my")
    const head = await myAdmin(async (c) => ((await c.query("SHOW MASTER STATUS"))[0] as any[])[0])
    const d = await waitFor(async () => {
      const d = await api.get(`/api/jobs/${job.id}`)
      const pos = d.cdc.position as { file?: string; pos?: number } | null
      return pos?.file === head.File && Number(pos.pos) >= Number(head.Position) && d.metrics?.cdc?.state === "idle" ? d : null
    }, 60_000, "checkpoint melewati DDL dan job idle")
    expect(d.metrics.cdc.lagMs).toBe(0)
    // a change after the DDL still arrives
    await myAdmin((c) => c.query("UPDATE src_items SET v = 'z' WHERE id = 2"), "mon_my")
    await waitFor(async () => (await pgAdmin((c) => c.query("SELECT v FROM src_items WHERE id = 2"), "mon_tgt")).rows[0]?.v === "z", 30_000, "update setelah DDL")
  }, slow(300_000))
})
