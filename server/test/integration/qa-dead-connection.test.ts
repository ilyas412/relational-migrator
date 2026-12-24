// QA Q12: a connection that dies without FIN/RST (firewall/NAT drop) froze the job: CDC from a PostgreSQL source did
// not recover in 150 s (qa/g2.ts "gs"), a target write waited for the OS retransmission timeout. A proxy here
// "blackholes" the established connections: they stay open but nothing passes, exactly what the application sees.
// Thresholds are shortened through the environment (production: 2 minutes).
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

class Blackhole {
  private server: net.Server
  private pairs = new Set<[net.Socket, net.Socket]>()
  constructor(readonly port: number, to: { host: string; port: number }) {
    this.server = net.createServer((c) => {
      const u = net.connect(to.port, to.host)
      const pair: [net.Socket, net.Socket] = [c, u]
      this.pairs.add(pair)
      c.pipe(u)
      u.pipe(c)
      const end = () => {
        this.pairs.delete(pair)
        c.destroy()
        u.destroy()
      }
      c.on("error", end).on("close", end)
      u.on("error", end).on("close", end)
    })
  }
  listen() {
    return new Promise<void>((r) => this.server.listen(this.port, "127.0.0.1", () => r()))
  }
  /** Existing connections stop passing data in both directions but stay open (no FIN, no RST). */
  drop(): number {
    for (const [c, u] of this.pairs) {
      c.unpipe(u)
      u.unpipe(c)
      c.pause()
      u.pause()
      c.removeAllListeners("data")
      u.removeAllListeners("data")
    }
    const n = this.pairs.size
    this.pairs.clear() // new connections pass normally
    return n
  }
  close() {
    this.server.close()
  }
}

let server: Server
let api: Api
// connections go through the proxy port, which ~/.pgpass does not list: take the password of the real host:port
function pgPassword(): string | undefined {
  if (PG.password) return PG.password
  try {
    for (const line of fs.readFileSync(path.join(os.homedir(), ".pgpass"), "utf8").split("\n")) {
      const [h, p, , u, pw] = line.split(":")
      if ((h === PG.host || h === "*" || (h === "localhost" && PG.host === "127.0.0.1")) && (p === String(PG.port) || p === "*") && (u === PG.user || u === "*")) return pw
    }
  } catch {
    // no .pgpass
  }
  return undefined
}
const pgSrc = new Blackhole(25441, { host: PG.host, port: PG.port })
const pgTgt = new Blackhole(25442, { host: PG.host, port: PG.port })
const mySrc = new Blackhole(25443, { host: MY.host, port: MY.port })
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db) as Promise<{ rows: Record<string, unknown>[] }>
const conn = (name: string, type: string, database: string, port?: number) =>
  type === "mysql"
    ? { name, type, host: "127.0.0.1", port: port ?? MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 }
    : { name, type, host: "127.0.0.1", port: port ?? PG.port, database, username: PG.user, password: pgPassword(), options: {}, maxConcurrentJobs: 5 }

beforeAll(async () => {
  await Promise.all([pgSrc.listen(), pgTgt.listen(), mySrc.listen()])
  await Promise.all(["rm_qa_dead_s", "rm_qa_dead_t1", "rm_qa_dead_t2", "rm_qa_dead_t3", "rm_qa_dead_t4"].map(recreatePgDb))
  await recreateMyDb("rm_qa_dead_my")
  await sql("rm_qa_dead_s", "CREATE TABLE t (id int PRIMARY KEY, v int); INSERT INTO t SELECT g, g FROM generate_series(1, 100) g")
  await myAdmin((c) => c.query("CREATE TABLE t (id int PRIMARY KEY, v int); INSERT INTO t VALUES (1,1),(2,2),(3,3)"), "rm_qa_dead_my")
  server = await startServer("rm_meta_qa_dead", 4062, {
    RM_CDC_STUCK_MS: "20000",
    RM_WRITE_STALL_MS: "15000",
    RM_WRITE_STALL_CHECK_MS: "3000",
  })
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
  pgSrc.close()
  pgTgt.close()
  mySrc.close()
})

async function streaming(src: string, tgt: string, table: string) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: [table] })
  const name = `p${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
  await waitFor(async () => {
    const d = await api.get(`/api/jobs/${job.id}`)
    return d.job.status === "running" && d.job.snapshotCompletedAt && d.job.cdcState && d.job.cdcState !== "connecting"
  }, slow(120_000), "CDC berjalan")
  return job.id as string
}
const logs = async (id: string) => ((await api.get(`/api/jobs/${id}/logs?limit=500`)).logs as { message: string }[]).map((l) => l.message)
const sum = async (db: string) => Number((await sql(db, "SELECT sum(v) AS s FROM public.t")).rows[0].s)

describe("Q12: connections that die silently", () => {
  it(
    "PostgreSQL source: CDC stuck after the connection is dropped reconnects from the checkpoint by itself",
    async () => {
      const src = (await api.post("/api/connections", conn("pgs", "postgresql", "rm_qa_dead_s", pgSrc.port))).connection.id
      const tgt = (await api.post("/api/connections", conn("t1", "postgresql", "rm_qa_dead_t1"))).connection.id
      const id = await streaming(src, tgt, "public.t")
      expect(pgSrc.drop()).toBeGreaterThan(0)
      await sql("rm_qa_dead_s", "UPDATE t SET v = -v")
      await waitFor(async () => (await sum("rm_qa_dead_t1")) === -5050, slow(150_000), "perubahan sampai setelah menyambung ulang")
      expect((await logs(id)).join("\n")).toMatch(/CDC macet|Pemeriksaan log sumber tidak menjawab/)
      expect((await api.get(`/api/jobs/${id}`)).job.status).toBe("running")
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(400_000)
  )

  it(
    "PostgreSQL target: a write on a dropped connection is cut off and retried from the checkpoint",
    async () => {
      const src = (await api.post("/api/connections", conn("s2", "postgresql", "rm_qa_dead_s"))).connection.id
      const tgt = (await api.post("/api/connections", conn("pgt", "postgresql", "rm_qa_dead_t2", pgTgt.port))).connection.id
      const id = await streaming(src, tgt, "public.t")
      const want = await sum("rm_qa_dead_s")
      expect(await sum("rm_qa_dead_t2")).toBe(want)
      expect(pgTgt.drop()).toBeGreaterThan(0)
      await sql("rm_qa_dead_s", "UPDATE t SET v = v * 3")
      await waitFor(async () => (await sum("rm_qa_dead_t2")) === want * 3, slow(150_000), "target terbarui setelah koneksi diputus")
      expect((await logs(id)).join("\n")).toMatch(/Koneksi tulis ke target macet/)
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(400_000)
  )

  it(
    "MySQL source: binlog stream stuck after the connection is dropped reconnects by itself",
    async () => {
      const src = (await api.post("/api/connections", conn("mys", "mysql", "rm_qa_dead_my", mySrc.port))).connection.id
      const tgt = (await api.post("/api/connections", conn("t3", "postgresql", "rm_qa_dead_t3"))).connection.id
      const id = await streaming(src, tgt, "rm_qa_dead_my.t")
      expect(mySrc.drop()).toBeGreaterThan(0)
      await myAdmin((c) => c.query("UPDATE t SET v = -v"), "rm_qa_dead_my")
      await waitFor(async () => (await sum("rm_qa_dead_t3")) === -6, slow(150_000), "perubahan sampai setelah menyambung ulang")
      expect((await logs(id)).join("\n")).toMatch(/CDC macet|Pemeriksaan log sumber tidak menjawab/)
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(400_000)
  )

  it(
    "a long write that is still executing on the target is not cut off",
    async () => {
      // every row written to this target takes 0.4 s in a trigger: one batch of 100 rows runs ~40 s, far past the
      // 15 s threshold, with the server session "active" the whole time
      await sql("rm_qa_dead_t4", "CREATE TABLE public.t (id int PRIMARY KEY, v int)")
      await sql(
        "rm_qa_dead_t4",
        "CREATE FUNCTION lambat() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.4); RETURN NEW; END $$; CREATE TRIGGER lambat BEFORE INSERT OR UPDATE ON public.t FOR EACH ROW EXECUTE FUNCTION lambat()"
      )
      const src = (await api.post("/api/connections", conn("s4", "postgresql", "rm_qa_dead_s"))).connection.id
      const tgt = (await api.post("/api/connections", conn("t4", "postgresql", "rm_qa_dead_t4"))).connection.id
      const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.t"] })
      for (const t of definition.tables) t.targetAction = "truncate"
      const { pipeline } = await api.post("/api/pipelines", { name: "lambat", sourceConnectionId: src, targetConnectionId: tgt, definition })
      const { job } = await api.post("/api/jobs", { name: "lambat", pipelineId: pipeline.id, mode: "snapshot", start: true, settings: { autoValidate: "none", batchSize: 1000 } })
      await waitFor(async () => ["completed", "failed"].includes((await api.get(`/api/jobs/${job.id}`)).job.status), slow(240_000), "selesai")
      const d = await api.get(`/api/jobs/${job.id}`)
      expect(d.job.status).toBe("completed")
      expect((await logs(job.id)).join("\n")).not.toMatch(/macet/)
      expect(Number((await sql("rm_qa_dead_t4", "SELECT count(*) AS n FROM public.t")).rows[0].n)).toBe(100)
    },
    slow(400_000)
  )
})
