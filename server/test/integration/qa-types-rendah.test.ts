// QA Q18 and the "Rendah" type findings (B2, F1, F2):
// - one timestamp before Christ failed the whole table's snapshot (Q18);
// - timetz lost its zone; MySQL zero dates became NULL without a note; numeric NaN/Infinity, BC dates and MySQL
//   scalar-text JSON went to error records although the target can hold them;
// - swapping unique values through a deferrable constraint went to error records.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, dropTestSlots, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

let server: Server
let api: Api
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db) as Promise<{ rows: Record<string, unknown>[] }>
const my = async (db: string, q: string) => (await myAdmin((c) => c.query(q), db))[0] as unknown as Record<string, unknown>[]
const conn = (name: string, type: string, database: string) =>
  type === "mysql"
    ? { name, type, host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 }
    : { name, type, host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 }

beforeAll(async () => {
  await Promise.all(["rm_qa_ty_s", "rm_qa_ty_t", "rm_qa_ty_t2", "rm_qa_ty_t3", "rm_qa_ty_u", "rm_qa_ty_ut"].map(recreatePgDb))
  await Promise.all(["rm_qa_ty_my", "rm_qa_ty_myt"].map(recreateMyDb))
  await sql(
    "rm_qa_ty_s",
    `CREATE TABLE w (id int PRIMARY KEY, ts timestamp, tz timestamptz, d date, n numeric, tt timetz);
     INSERT INTO w VALUES
       (1, '2024-05-01 10:00:00', '2024-05-01 10:00:00+00', '2024-05-01', 1.5, '10:00:00+07'),
       (2, '0044-03-15 12:30:00 BC', '2000-01-01 00:00:00+00 BC', '0044-03-15 BC', 'NaN', '23:59:59.5-03:30'),
       (3, '2024-05-02 10:00:00', '2024-05-02 10:00:00+00', '2024-05-02', 'Infinity', '00:00:00+00'),
       (4, '2024-05-03 10:00:00', '2024-05-03 10:00:00+00', '2024-05-03', '-Infinity', NULL)`
  )
  await my(
    "rm_qa_ty_my",
    `SET SESSION sql_mode = ''; CREATE TABLE z (id int PRIMARY KEY, d date, dt datetime, j json);
     INSERT INTO z VALUES (1, '2024-05-01', '2024-05-01 10:00:00', '{"a": 1}'), (2, '0000-00-00', '0000-00-00 00:00:00', '"teks"'), (3, '2024-00-10', '2024-05-01 10:00:00', '42')`
  )
  server = await startServer("rm_meta_qa_ty", 4066)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
  await dropTestSlots(["rm_qa_ty_s", "rm_qa_ty_u"])
})

async function start(src: string, tgt: string, table: string, mode = "snapshot") {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: [table] })
  const name = `p${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode, start: true, settings: { autoValidate: "none" } })
  return job.id as string
}
async function finished(id: string) {
  return waitFor(async () => {
    const j = (await api.get(`/api/jobs/${id}`)).job
    return ["completed", "failed"].includes(j.status) ? j : null
  }, 120_000, "job selesai")
}
async function errors(id: string) {
  return ((await api.get(`/api/jobs/${id}/errors?limit=100`)).errors ?? []) as { message: string }[]
}

describe("Q18: values before Christ", () => {
  it(
    "PostgreSQL → PostgreSQL: the table copies; BC timestamps, dates, NaN/Infinity and timetz arrive unchanged",
    async () => {
      const src = (await api.post("/api/connections", conn("s", "postgresql", "rm_qa_ty_s"))).connection.id
      const tgt = (await api.post("/api/connections", conn("t", "postgresql", "rm_qa_ty_t"))).connection.id
      const id = await start(src, tgt, "public.w")
      const j = await finished(id)
      expect(j.status).toBe("completed")
      expect(await errors(id)).toEqual([])
      const q = "SELECT id, ts::text, tz::text, d::text, n::text, tt::text FROM public.w ORDER BY id"
      expect((await sql("rm_qa_ty_t", "SET TIME ZONE 'UTC'; " + q).then((r) => (r as unknown as { rows: unknown[] }[])[1]?.rows ?? r.rows))).toEqual(
        (await sql("rm_qa_ty_s", "SET TIME ZONE 'UTC'; " + q).then((r) => (r as unknown as { rows: unknown[] }[])[1]?.rows ?? r.rows))
      )
    },
    slow(300_000)
  )

  it(
    "PostgreSQL → MySQL: only the rows MySQL cannot hold fail, each with its reason; the job still completes",
    async () => {
      const src = (await api.post("/api/connections", conn("s2", "postgresql", "rm_qa_ty_s"))).connection.id
      const tgt = (await api.post("/api/connections", conn("my", "mysql", "rm_qa_ty_myt"))).connection.id
      const id = await start(src, tgt, "public.w")
      const j = await finished(id)
      expect(j.status).toBe("completed")
      const n = Number((await my("rm_qa_ty_myt", "SELECT count(*) AS n FROM w"))[0].n)
      const errs = await errors(id)
      expect(n + errs.length).toBe(4)
      expect(n).toBeGreaterThanOrEqual(1)
    },
    slow(300_000)
  )
})

describe("Rendah: MySQL zero dates and scalar JSON", () => {
  it(
    "MySQL → PostgreSQL: scalar JSON arrives as JSON; a zero date becomes NULL and the job log says so",
    async () => {
      const src = (await api.post("/api/connections", conn("my2", "mysql", "rm_qa_ty_my"))).connection.id
      const tgt = (await api.post("/api/connections", conn("t2", "postgresql", "rm_qa_ty_t2"))).connection.id
      const id = await start(src, tgt, "rm_qa_ty_my.z")
      const j = await finished(id)
      expect(j.status).toBe("completed")
      // a date with only some zero parts ("2024-00-10") is not a date: that row is filed with the reason
      const errs = await errors(id)
      expect(errs.length).toBe(1)
      expect(JSON.stringify(errs[0])).toContain("2024-00-10")
      const rows = (await sql("rm_qa_ty_t2", "SELECT id, d::text, dt::text, j::text FROM public.z ORDER BY id")).rows
      expect(rows.map((r) => r.j)).toEqual(['{"a": 1}', '"teks"'])
      expect(rows[1].d).toBeNull()
      expect(rows[1].dt).toBeNull()
      const logs = ((await api.get(`/api/jobs/${id}/logs?limit=500`)).logs as { message: string }[]).map((l) => l.message).join("\n")
      expect(logs).toMatch(/tanggal nol/i)
    },
    slow(300_000)
  )
})

describe("Rendah: unique values swapped through a deferrable constraint", () => {
  it(
    "PostgreSQL CDC: a swap inside one transaction is applied, not filed as error records",
    async () => {
      await sql("rm_qa_ty_u", "CREATE TABLE u (id int PRIMARY KEY, kode text NOT NULL, CONSTRAINT u_kode UNIQUE (kode) DEFERRABLE INITIALLY DEFERRED); INSERT INTO u VALUES (1, 'A'), (2, 'B')")
      await sql("rm_qa_ty_ut", "CREATE TABLE public.u (id int PRIMARY KEY, kode text NOT NULL, CONSTRAINT u_kode UNIQUE (kode))")
      const src = (await api.post("/api/connections", conn("u", "postgresql", "rm_qa_ty_u"))).connection.id
      const tgt = (await api.post("/api/connections", conn("ut", "postgresql", "rm_qa_ty_ut"))).connection.id
      const id = await start(src, tgt, "public.u", "snapshot_cdc")
      await waitFor(async () => {
        const j = (await api.get(`/api/jobs/${id}`)).job
        return j.status === "running" && j.snapshotCompletedAt && j.cdcState && j.cdcState !== "connecting"
      }, 120_000, "CDC berjalan")
      await sql("rm_qa_ty_u", "BEGIN; UPDATE u SET kode = 'B' WHERE id = 1; UPDATE u SET kode = 'A' WHERE id = 2; COMMIT")
      await waitFor(
        async () => JSON.stringify((await sql("rm_qa_ty_ut", "SELECT id, kode FROM public.u ORDER BY id")).rows) === JSON.stringify([{ id: 1, kode: "B" }, { id: 2, kode: "A" }]),
        60_000,
        "tukar diterapkan"
      )
      expect(await errors(id)).toEqual([])
      await api.post(`/api/jobs/${id}/cancel`)
    },
    slow(300_000)
  )
})

describe("Rendah: NUL character in request data (F3)", () => {
  it(
    "a connection name with NUL is rejected with 400, nothing is saved, and the server keeps serving",
    async () => {
      const before = ((await api.get("/api/connections")).connections as unknown[]).length
      const r = await fetch(`${server.base}/api/connections`, {
        method: "POST",
        headers: { cookie: (api as unknown as { cookie: string }).cookie, "content-type": "application/json" },
        body: JSON.stringify({ ...conn("a\u0000b", "postgresql", "rm_qa_ty_s") }),
      })
      expect(r.status).toBe(400)
      expect((await r.json()).error).toMatch(/NUL/)
      expect(((await api.get("/api/connections")).connections as unknown[]).length).toBe(before)
      expect((await fetch(`${server.base}/api/health`)).status).toBe(200)
    },
    slow(60_000)
  )
})
