// Ulangi snapshot tabel terpilih (docs/rancangan/ulangi-tabel.md), PostgreSQL → PostgreSQL. Sumber terus ditulis selama
// tabel diulang; sesudahnya sumber = target untuk tabel yang diulang maupun tidak, tabel lain tidak disalin ulang, dan
// hal yang sama berlaku bila penyalinan ulang dijeda, koneksi target diputus, atau proses dimatikan di tengah.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import pg from "pg"
import { Api, PG, dropTestSlots, pgAdmin, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

const SRC = "rm_ut_src"
const TGT = "rm_ut_tgt"
const META = "rm_meta_ut"
const ROWS = 60_000
const env = { WORKER_LEASE_SECONDS: "5" }
let server: Server
let api: Api
let port = 4091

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
    `CREATE TABLE a (id int PRIMARY KEY, v int, s text);
     INSERT INTO a SELECT g, g, md5(g::text) FROM generate_series(1, ${ROWS}) g;
     CREATE TABLE b (id int PRIMARY KEY, v int);
     INSERT INTO b SELECT g, g FROM generate_series(1, 2000) g;
     CREATE TABLE nokey (v int, s text);
     INSERT INTO nokey SELECT g % 500, 'x' FROM generate_series(1, 3000) g;
     ALTER TABLE nokey REPLICA IDENTITY FULL;`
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
const table = async (id: string, key: string) => (await get(id)).tables.find((t) => t.tableKey === key)

async function makeJob(mode: "snapshot" | "snapshot_cdc", rowsPerSecond = 0, edit?: (def: any) => void) {
  const src = (await api.post("/api/connections", conn(`s${port}${Math.random()}`, SRC, rowsPerSecond))).connection.id
  const tgt = (await api.post("/api/connections", conn(`t${port}${Math.random()}`, TGT))).connection.id
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.a", "public.b", "public.nokey"] })
  edit?.(definition)
  const name = `p${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode, start: true, settings: { autoValidate: "none", batchSize: 500 } })
  return job.id as string
}

async function waitCdc(id: string, label: string) {
  await waitFor(
    async () => {
      const { job, tables } = await get(id)
      if (job.status === "failed") throw new Error(`job gagal: ${job.error}`)
      return job.status === "running" && job.phase === "cdc" && tables.every((t) => t.phase === "streaming" && !t.resnapshot) ? job : null
    },
    300_000,
    label
  )
}

/** Writes changes to every source table until stopped: updates, inserts, deletes, key changes. */
function startWriter() {
  let stop = false
  let n = 0
  const done = (async () => {
    const c = new pg.Client({ ...PG, database: SRC })
    await c.connect()
    try {
      while (!stop) {
        n++
        const id = 1 + ((n * 7919) % ROWS)
        await c.query("BEGIN")
        await c.query("UPDATE a SET v = v + 1, s = $2 WHERE id = $1", [id, `w${n}`])
        await c.query("INSERT INTO a VALUES ($1, $1, 'neu') ON CONFLICT (id) DO UPDATE SET v = -a.v", [ROWS + n])
        if (n % 5 === 0) await c.query("DELETE FROM a WHERE id = $1", [1 + ((n * 104729) % ROWS)])
        if (n % 11 === 0) await c.query("UPDATE a SET id = $2 WHERE id = $1", [1 + ((n * 15485863) % ROWS), 10_000_000 + n])
        await c.query("UPDATE b SET v = v + 1 WHERE id = $1", [1 + (n % 2000)])
        await c.query("INSERT INTO nokey VALUES ($1, 'w')", [n % 500])
        if (n % 3 === 0) await c.query("DELETE FROM nokey WHERE ctid = (SELECT ctid FROM nokey WHERE v = $1 LIMIT 1)", [n % 500])
        await c.query("COMMIT")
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

const keyed = async (db: string, t: string) => (await sql(db, `SELECT md5(string_agg(x::text, ',' ORDER BY id)) h, count(*)::int n FROM ${t} x`)).rows[0]
const bag = async (db: string) => (await sql(db, `SELECT md5(string_agg(v::text || s, ',' ORDER BY v, s)) h, count(*)::int n FROM nokey`)).rows[0]

/**
 * Waits until the re-copy of `key` really runs: a new snapshot attempt with more than `rows` rows written. Between the
 * request and the next run only job.resnapshotTables holds the request, and job_tables still shows the old counts.
 */
async function recopying(id: string, key: string, rows: number) {
  const prev = (await table(id, key)).attempt
  return { started: () => waitFor(async () => {
    const t = await table(id, key)
    return t.attempt > prev && t.phase === "snapshotting" && t.rowsWritten > rows ? t : null
  }, 120_000, `${key} setengah tersalin ulang`) }
}

async function waitSame(label: string) {
  return waitFor(
    async () => {
      const [sa, ta, sb, tb, sn, tn] = await Promise.all([keyed(SRC, "a"), keyed(TGT, "public.a"), keyed(SRC, "b"), keyed(TGT, "public.b"), bag(SRC), bag(TGT)])
      return sa.h === ta.h && sb.h === tb.h && sn.h === tn.h ? { a: sa.n, b: sb.n, nokey: sn.n } : null
    },
    180_000,
    label
  )
}

async function logs(id: string) {
  return ((await api.get(`/api/jobs/${id}/logs?limit=1000`)).logs as { message: string }[]).map((l) => l.message).join("\n")
}

/** Damages the target copy of public.a so a successful re-copy is visible. */
const damageTargetA = () => sql(TGT, "UPDATE public.a SET v = -999 WHERE id % 97 = 0; DELETE FROM public.a WHERE id % 89 = 0; INSERT INTO public.a VALUES (-5, -5, 'sampah')")

describe("Ulangi tabel: PostgreSQL → PostgreSQL", () => {
  it(
    "CDC berjalan dan sumber terus ditulis: a dan nokey diulang, b tidak; tidak ada perubahan hilang, ganda, atau tertimpa",
    async () => {
      await seed()
      const id = await makeJob("snapshot_cdc", 20_000)
      await waitCdc(id, "snapshot awal")
      const before = await get(id)
      const attempt = (k: string) => before.tables.find((t) => t.tableKey === k).attempt
      await damageTargetA()
      const w = startWriter()
      await new Promise((r) => setTimeout(r, 1500))
      await api.post(`/api/jobs/${id}/resnapshot-tables`, { tables: ["public.a", "public.nokey"] })
      await waitFor(async () => ((await table(id, "public.a")).phase === "snapshotting" ? true : null), 120_000, "a disalin ulang")
      await waitCdc(id, "CDC lagi sesudah ulang tabel")
      await new Promise((r) => setTimeout(r, 1500))
      const writes = await w.stop()
      expect(writes).toBeGreaterThan(50)
      const n = await waitSame("sumber = target")
      expect(n.a).toBeGreaterThan(ROWS - 1000)
      const after = await get(id)
      const t = (k: string) => after.tables.find((x) => x.tableKey === k)
      expect(t("public.a").attempt).toBe(attempt("public.a") + 1)
      expect(t("public.nokey").attempt).toBe(attempt("public.nokey") + 1)
      expect(t("public.b").attempt).toBe(attempt("public.b"))
      expect(after.job.resnapshotTables).toEqual([])
      const l = await logs(id)
      expect(l).toMatch(/Ulangi snapshot selesai: public\.a, public\.nokey|Ulangi snapshot selesai: public\.nokey, public\.a/)
      expect(l).toMatch(/Target public\.a tidak dikosongkan/)
      expect(l).toMatch(/Target untuk public\.nokey dikosongkan/)
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(900_000)
  )

  it(
    "dijeda di tengah penyalinan ulang lalu dilanjutkan; koneksi target diputus di tengah: tetap sama",
    async () => {
      await seed()
      const id = await makeJob("snapshot_cdc", 8_000)
      await waitCdc(id, "snapshot awal")
      await damageTargetA()
      const w = startWriter()
      const copy = await recopying(id, "public.a", 5_000)
      await api.post(`/api/jobs/${id}/resnapshot-tables`, { tables: ["public.a"] })
      await copy.started()
      await api.post(`/api/jobs/${id}/pause`)
      await waitFor(async () => ((await get(id)).job.status === "paused" ? true : null), 60_000, "dijeda")
      expect((await table(id, "public.a")).resnapshot).toBe(true)
      await new Promise((r) => setTimeout(r, 2000))
      await api.post(`/api/jobs/${id}/resume`)
      await waitFor(async () => ((await table(id, "public.a")).rowsWritten > 20_000 ? true : null), 120_000, "a lanjut tersalin")
      await sql("postgres", `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${TGT}' AND pid <> pg_backend_pid()`)
      await waitCdc(id, "CDC lagi sesudah jeda dan koneksi putus")
      await w.stop()
      await waitSame("sumber = target sesudah jeda dan koneksi putus")
      const l = await logs(id)
      expect(l).toMatch(/Melanjutkan snapshot public\.a dari checkpoint/)
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(900_000)
  )

  it(
    "proses dimatikan (SIGKILL) di tengah penyalinan ulang: worker berikutnya melanjutkan, tetap sama",
    async () => {
      await seed()
      const id = await makeJob("snapshot_cdc", 8_000)
      await waitCdc(id, "snapshot awal")
      await damageTargetA()
      const w = startWriter()
      const copy = await recopying(id, "public.a", 5_000)
      await api.post(`/api/jobs/${id}/resnapshot-tables`, { tables: ["public.a", "public.nokey"] })
      await copy.started()
      await server.kill()
      await new Promise((r) => setTimeout(r, 2000))
      await restartServer(false)
      await waitCdc(id, "CDC lagi sesudah proses mati")
      await w.stop()
      await waitSame("sumber = target sesudah proses mati")
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(900_000)
  )

  it(
    "job snapshot saja yang selesai: hanya tabel terpilih yang disalin ulang",
    async () => {
      await seed()
      const id = await makeJob("snapshot")
      await waitFor(async () => ((await get(id)).job.status === "completed" ? true : null), 300_000, "snapshot selesai")
      await sql(SRC, "UPDATE a SET v = -1 WHERE id <= 10; UPDATE b SET v = -1 WHERE id <= 10")
      await api.post(`/api/jobs/${id}/resnapshot-tables`, { tables: ["public.a"] })
      await waitFor(async () => {
        const j = (await get(id)).job
        return j.status === "completed" && !(await table(id, "public.a")).resnapshot ? j : null
      }, 300_000, "ulang a selesai")
      expect((await sql(TGT, "SELECT count(*)::int n FROM public.a WHERE v = -1")).rows[0].n).toBe(10)
      // b was not copied again: the target still has the old values
      expect((await sql(TGT, "SELECT count(*)::int n FROM public.b WHERE v = -1")).rows[0].n).toBe(0)
      // a run that ended just before its 'restart' arrived leaves a queued job with desired_state 'restart': the
      // scheduler must run it, never treat it as a cancel
      const runs = (await get(id)).job.runCount
      await sql(META, "UPDATE jobs SET status = 'queued', queued_at = now(), desired_state = 'restart' WHERE id = $1", [id])
      const j = await waitFor(async () => {
        const x = (await get(id)).job
        return x.runCount > runs && x.status !== "queued" && x.status !== "running" ? x : null
      }, 120_000, "job antre dengan restart berjalan")
      expect(j.status).toBe("completed")
    },
    slow(600_000)
  )

  it(
    "foreign key di target menunjuk tabel yang harus dikosongkan: ditolak tanpa mengubah apa pun; validasi permintaan",
    async () => {
      await seed()
      // a filter processor makes public.b one that must be emptied (no in-place rerun)
      const id = await makeJob("snapshot_cdc", 0, (def) => {
        def.tables.find((t: any) => t.source === "public.b").processors = [{ id: "f1", kind: "filter", expression: "v > 0" }]
      })
      await waitCdc(id, "snapshot awal")
      // then a foreign key in the target points at it
      await sql(TGT, "CREATE TABLE public.anak (id int PRIMARY KEY, b_id int REFERENCES public.b(id)); INSERT INTO public.anak VALUES (1, 1)")
      const countB = (await sql(TGT, "SELECT count(*)::int n FROM public.b")).rows[0].n
      await api.post(`/api/jobs/${id}/resnapshot-tables`, { tables: ["public.b"] })
      await waitFor(async () => ((await logs(id)).includes("Ulangi tabel public.b ditolak") ? true : null), 120_000, "penolakan tercatat")
      await waitCdc(id, "CDC tetap jalan")
      expect((await sql(TGT, "SELECT count(*)::int n FROM public.b")).rows[0].n).toBe(countB)
      expect((await get(id)).job.resnapshotTables).toEqual([])

      await api.post(`/api/jobs/${id}/resnapshot-tables`, { tables: ["public.tidak_ada"] }, 400)
      await api.post(`/api/jobs/${id}/resnapshot-tables`, { tables: [] }, 400)
      await api.post("/api/users", { name: "v", email: "v@test.id", role: "viewer", password: "rahasia12345", scope: "all" })
      const viewer = new Api(server.base)
      await viewer.post("/api/auth/login", { email: "v@test.id", password: "rahasia12345" })
      await viewer.post(`/api/jobs/${id}/resnapshot-tables`, { tables: ["public.a"] }, 403)
      await api.post(`/api/jobs/${id}/cancel`)
      await waitFor(async () => ((await get(id)).job.status === "cancelled" ? true : null), 60_000, "dibatalkan")
      await api.post(`/api/jobs/${id}/resnapshot-tables`, { tables: ["public.a"] }, 409)
    },
    slow(900_000)
  )
})
