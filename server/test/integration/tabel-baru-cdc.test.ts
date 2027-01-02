// Tabel baru saat CDC (docs/rancangan/tabel-baru-cdc.md), PostgreSQL → PostgreSQL. Mode otomatis: tabel yang dibuat
// di sumber selama CDC (dan terus ditulis sejak dibuat) dibuat di target, disalin, lalu diikuti tanpa celah; tabel
// yang sudah ada sebelumnya atau tidak cocok pola tidak ditambahkan; tabel tanpa replica identity menunggu perintah DBA.
// Mode beri tahu: log + notifikasi tanpa perubahan. Bawaan (abaikan): tidak ada pemeriksaan sama sekali.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import pg from "pg"
import { Api, PG, dropTestSlots, pgAdmin, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

const SRC = "rm_tb_src"
const TGT = "rm_tb_tgt"
const META = "rm_meta_tb"
const env = { WORKER_LEASE_SECONDS: "5", RM_NEW_TABLE_POLL_SECONDS: "2" }
let server: Server
let api: Api
let port = 4111

const sql = (db: string, q: string, params: unknown[] = []) => pgAdmin((c) => c.query(q, params), db) as Promise<{ rows: Record<string, any>[] }>
const conn = (name: string, database: string, rowsPerSecond = 0) => ({
  name,
  type: "postgresql",
  host: PG.host,
  port: PG.port,
  database,
  username: PG.user,
  password: PG.password,
  options: {},
  maxConcurrentJobs: 5,
  rowsPerSecond,
})

async function seed() {
  await dropTestSlots([SRC])
  await recreatePgDb(SRC)
  await recreatePgDb(TGT)
  await sql(
    SRC,
    `CREATE TABLE a (id int PRIMARY KEY, v int);
     INSERT INTO a SELECT g, g FROM generate_series(1, 5000) g;
     CREATE TABLE baru_lama (id int PRIMARY KEY, v int);
     INSERT INTO baru_lama VALUES (1, 1);`
  )
}

async function restartServer(fresh: boolean) {
  await server?.stop()
  server = await startServer(META, port++, env, fresh)
  api = new Api(server.base)
  if (fresh) await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  else await api.post("/api/auth/login", { email: "admin@test.id", password: "rahasia12345" })
}

beforeAll(async () => {
  await restartServer(true)
}, slow(180_000))
afterAll(async () => {
  await server?.stop()
  await dropTestSlots([SRC])
})

const get = async (id: string) => (await api.get(`/api/jobs/${id}`)) as { job: any; tables: any[] }
const logs = async (id: string) => ((await api.get(`/api/jobs/${id}/logs?limit=1000`)).logs as { message: string }[]).map((l) => l.message).join("\n")
const meta = (q: string, params: unknown[] = []) => sql(META, q, params)

async function makeJob(newTables?: { mode: string; patterns: string[] }, rowsPerSecond = 0) {
  const src = (await api.post("/api/connections", conn(`s${port}${Math.random()}`, SRC, rowsPerSecond))).connection.id
  const tgt = (await api.post("/api/connections", conn(`t${port}${Math.random()}`, TGT))).connection.id
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.a"] })
  const name = `p${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const settings = { autoValidate: "none", batchSize: 500, ...(newTables ? { newTables } : {}) }
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings })
  return job.id as string
}

async function waitCdc(id: string, label: string, keys?: string[]) {
  await waitFor(
    async () => {
      const { job, tables } = await get(id)
      if (job.status === "failed") throw new Error(`job gagal: ${job.error}`)
      const all = keys ? keys.every((k) => tables.some((t) => t.tableKey === k)) : true
      return all && job.status === "running" && job.phase === "cdc" && tables.every((t) => t.phase === "streaming" && !t.resnapshot) ? job : null
    },
    300_000,
    label
  )
}

/** Keeps writing to a and, once they exist, to the new tables (from their first moment on). */
function startWriter() {
  let stop = false
  let n = 0
  const done = (async () => {
    const c = new pg.Client({ ...PG, database: SRC })
    await c.connect()
    try {
      while (!stop) {
        n++
        await c.query("UPDATE a SET v = v + 1 WHERE id = $1", [1 + (n % 5000)])
        await c.query("INSERT INTO a VALUES ($1, 0) ON CONFLICT (id) DO UPDATE SET v = -a.v", [100_000 + n])
        const { rows } = await c.query<{ t: string }>("SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'baru\\_%' AND tablename <> 'baru_lama'")
        for (const { t } of rows) {
          if (t === "baru_nokey") {
            await c.query("INSERT INTO baru_nokey VALUES ($1, 'w')", [n % 300])
            continue
          }
          await c.query(`INSERT INTO ${t} VALUES ($1, $1) ON CONFLICT (id) DO UPDATE SET v = ${t}.v + 1`, [n % 40_000])
          if (n % 4 === 0) await c.query(`DELETE FROM ${t} WHERE id = $1`, [(n * 7) % 40_000])
        }
        await new Promise((r) => setTimeout(r, 15))
      }
    } finally {
      await c.end()
    }
  })()
  return {
    stop: async () => {
      stop = true
      await done
      return n
    },
  }
}

const keyed = async (db: string, t: string) => (await sql(db, `SELECT md5(coalesce(string_agg(x::text, ',' ORDER BY id), '')) h, count(*)::int n FROM ${t} x`)).rows[0]
const bag = async (db: string, t: string) => (await sql(db, `SELECT md5(coalesce(string_agg(x::text, ',' ORDER BY x::text), '')) h, count(*)::int n FROM ${t} x`)).rows[0]
async function waitSame(tables: string[], label: string, nokey: string[] = []) {
  return waitFor(
    async () => {
      for (const t of tables) if ((await keyed(SRC, t)).h !== (await keyed(TGT, `public.${t}`)).h) return null
      for (const t of nokey) if ((await bag(SRC, t)).h !== (await bag(TGT, `public.${t}`)).h) return null
      return true
    },
    180_000,
    label
  )
}
const targetExists = async (t: string) => (await sql(TGT, "SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = $1", [t])).rows.length > 0

describe("Tabel baru saat CDC: PostgreSQL → PostgreSQL", () => {
  it(
    "mode otomatis untuk job CDC saja ditolak 400 (buat dan ubah); job lama dengan auto tersimpan tetap bisa diubah",
    async () => {
      await seed()
      const src = (await api.post("/api/connections", conn(`s${port}${Math.random()}`, SRC))).connection.id
      const tgt = (await api.post("/api/connections", conn(`t${port}${Math.random()}`, TGT))).connection.id
      const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.a"] })
      const name = `pc${Math.random().toString(36).slice(2, 8)}`
      const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
      const before = (await meta("SELECT count(*)::int AS n FROM jobs")).rows[0].n
      const res = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode: "cdc", settings: { newTables: { mode: "auto", patterns: [] } } }, 400)
      expect(JSON.stringify(res)).toMatch(/Tambahkan otomatis butuh mode Snapshot \+ CDC/)
      expect((await meta("SELECT count(*)::int AS n FROM jobs")).rows[0].n).toBe(before)

      const { job } = await api.post("/api/jobs", { name: `${name}-n`, pipelineId: pipeline.id, mode: "cdc", settings: { newTables: { mode: "notify", patterns: [] } } })
      await api.patch(`/api/jobs/${job.id}`, { settings: { newTables: { mode: "auto", patterns: [] } } }, 400)
      // job lama (sebelum aturan ini) dengan auto tersimpan: ubah pengaturan lain tetap boleh, auto tidak disentuh
      await meta(`UPDATE jobs SET settings = jsonb_set(settings, '{newTables}', '{"mode":"auto","patterns":[]}') WHERE id = $1`, [job.id])
      await api.patch(`/api/jobs/${job.id}`, { settings: { batchSize: 700 } })
      const stored = (await meta("SELECT settings FROM jobs WHERE id = $1", [job.id])).rows[0].settings
      expect(stored.batchSize).toBe(700)
      expect(stored.newTables.mode).toBe("auto")
      await api.del(`/api/jobs/${job.id}`)
    },
    slow(120_000)
  )

  it(
    "otomatis: tabel baru dibuat, disalin, dan diikuti tanpa celah; tabel lama dan yang tidak cocok pola diabaikan; tanpa PK menunggu DBA",
    async () => {
      await seed()
      const id = await makeJob({ mode: "auto", patterns: ["baru_*"] })
      await waitCdc(id, "snapshot awal")
      const w = startWriter()
      await sql(SRC, "CREATE TABLE baru_1 (id int PRIMARY KEY, v int); INSERT INTO baru_1 SELECT g, g FROM generate_series(1, 20000) g;")
      await sql(SRC, "CREATE TABLE lain (id int PRIMARY KEY); INSERT INTO lain VALUES (1);")
      await sql(SRC, "CREATE TABLE baru_nokey (v int, s text); INSERT INTO baru_nokey SELECT g % 300, 'x' FROM generate_series(1, 1000) g;")
      await waitCdc(id, "baru_1 ditambahkan", ["public.baru_1"])
      await waitFor(async () => ((await logs(id)).includes("REPLICA IDENTITY FULL") ? true : null), 60_000, "perintah DBA untuk baru_nokey")
      expect((await get(id)).job.status).toBe("running")
      expect(await targetExists("baru_nokey")).toBe(false)
      // the DBA runs the command: the table is added on a later check without anything else
      await sql(SRC, "ALTER TABLE baru_nokey REPLICA IDENTITY FULL")
      await waitCdc(id, "baru_nokey ditambahkan", ["public.baru_1", "public.baru_nokey"])
      await new Promise((r) => setTimeout(r, 1500))
      expect(await w.stop()).toBeGreaterThan(50)
      await waitSame(["a", "baru_1"], "sumber = target", ["baru_nokey"])
      const { tables } = await get(id)
      expect(tables.map((t) => t.tableKey).sort()).toEqual(["public.a", "public.baru_1", "public.baru_nokey"])
      expect(await targetExists("lain")).toBe(false)
      expect(await targetExists("baru_lama")).toBe(false)
      // the publication the job created follows the new tables; the pipeline itself is unchanged
      const pubs = await sql(SRC, "SELECT tablename FROM pg_publication_tables WHERE pubname LIKE 'rm_pub_%' ORDER BY 1")
      expect(pubs.rows.map((r) => r.tablename)).toEqual(["a", "baru_1", "baru_nokey"])
      const l = await logs(id)
      expect(l).toMatch(/hanya tabel yang dibuat sesudah ini dianggap baru/)
      expect(l).toMatch(/Tabel baru public\.baru_1 ditambahkan otomatis/)
      expect(l).toMatch(/Portage tidak mengubah pengaturan sumber sendiri/)
      const ev = await meta("SELECT title FROM notification_events WHERE kind = 'table.new' AND job_id = $1 ORDER BY id", [id])
      expect(ev.rows.map((r) => r.title).join("\n")).toMatch(/butuh DBA[\s\S]*ditambahkan/)
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(900_000)
  )

  it(
    "otomatis: proses dimatikan (SIGKILL) saat tabel baru disalin, lalu jeda/lanjut: tetap sama",
    async () => {
      await seed()
      const id = await makeJob({ mode: "auto", patterns: [] }, 6_000)
      await waitCdc(id, "snapshot awal")
      const w = startWriter()
      await sql(SRC, "CREATE TABLE baru_besar (id int PRIMARY KEY, v int); INSERT INTO baru_besar SELECT g, g FROM generate_series(1, 40000) g;")
      await waitFor(async () => ((await get(id)).tables.find((t) => t.tableKey === "public.baru_besar")?.rowsWritten > 3_000 ? true : null), 120_000, "baru_besar setengah tersalin")
      await server.kill()
      await new Promise((r) => setTimeout(r, 2000))
      await restartServer(false)
      await waitFor(async () => ((await get(id)).job.status === "running" ? true : null), 120_000, "jalan lagi")
      await api.post(`/api/jobs/${id}/pause`)
      await waitFor(async () => ((await get(id)).job.status === "paused" ? true : null), 120_000, "dijeda")
      await new Promise((r) => setTimeout(r, 2000))
      await api.post(`/api/jobs/${id}/resume`)
      await waitCdc(id, "CDC lagi", ["public.baru_besar"])
      await w.stop()
      await waitSame(["a", "baru_besar"], "sumber = target sesudah mati dan jeda")
      // added once, not again after the restart
      expect((await get(id)).tables.filter((t) => t.tableKey === "public.baru_besar")).toHaveLength(1)
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(900_000)
  )

  it(
    "beri tahu: log dan notifikasi, job dan target tidak berubah",
    async () => {
      await seed()
      const id = await makeJob({ mode: "notify", patterns: [] })
      await waitCdc(id, "snapshot awal")
      await sql(SRC, "CREATE TABLE baru_x (id int PRIMARY KEY)")
      await waitFor(async () => ((await logs(id)).includes("Tabel baru di sumber: public.baru_x") ? true : null), 60_000, "log tabel baru")
      await new Promise((r) => setTimeout(r, 5000))
      const { job, tables } = await get(id)
      expect(job.status).toBe("running")
      expect(tables.map((t) => t.tableKey)).toEqual(["public.a"])
      expect(await targetExists("baru_x")).toBe(false)
      const ev = await meta("SELECT count(*)::int n FROM notification_events WHERE kind = 'table.new' AND job_id = $1", [id])
      expect(ev.rows[0].n).toBe(1) // once, not at every check
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(600_000)
  )

  it(
    "bawaan (abaikan): tidak ada pemeriksaan, perilaku lama",
    async () => {
      await seed()
      const id = await makeJob()
      await waitCdc(id, "snapshot awal")
      await sql(SRC, "CREATE TABLE baru_y (id int PRIMARY KEY)")
      await new Promise((r) => setTimeout(r, 8000))
      expect(await logs(id)).not.toMatch(/[Tt]abel baru/)
      expect((await meta("SELECT new_tables FROM jobs WHERE id = $1", [id])).rows[0].new_tables).toBeNull()
      expect((await get(id)).tables.map((t) => t.tableKey)).toEqual(["public.a"])
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(600_000)
  )
})
