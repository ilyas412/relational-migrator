// QA Q2: CDC of a partitioned PostgreSQL table lost every change: the publication sent them under each partition's
// name and the stream only knew the partitioned table. Covered here: publish_via_partition_root on app publications,
// manual publications without it, new partitions, ATTACH with rows, DETACH, rows moving between partitions,
// TRUNCATE of one partition, and the warning for a job that ran with the old behaviour.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, dropTestSlots, PG, pgAdmin, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

let server: Server
let api: Api
const META = "rm_meta_qa_part"
const ids: Record<string, string> = {}
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db)
const rowsOf = async (db: string) => (await sql(db, "SELECT id, tgl::text, v FROM trx ORDER BY id")).rows
const pgConn = (name: string, database: string) => ({
  name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5,
})
const logs = async (jobId: string) => ((await api.get(`/api/jobs/${jobId}/logs?limit=1000`)).logs as { level: string; message: string }[]).map((l) => l.message)

const SCHEMA = `
  CREATE TABLE trx (id int, tgl date, v int, PRIMARY KEY (id, tgl)) PARTITION BY RANGE (tgl);
  CREATE TABLE trx_2026 PARTITION OF trx FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
  CREATE TABLE trx_2027 PARTITION OF trx FOR VALUES FROM ('2027-01-01') TO ('2028-01-01');
  INSERT INTO trx SELECT g, date '2026-01-01' + (g * 3) % 700, g FROM generate_series(1, 200) g;`

beforeAll(async () => {
  server = await startServer(META, 4053, { RM_PG_PARTITION_POLL_MS: "1000" })
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
  await dropTestSlots(["rm_qa_part_app", "rm_qa_part_man", "rm_qa_part_old"])
})

async function setup(tag: string, publication?: string) {
  const src = `rm_qa_part_${tag}`, tgt = `rm_qa_part_${tag}_t`
  await Promise.all([recreatePgDb(src), recreatePgDb(tgt)])
  await sql(src, SCHEMA)
  if (publication) await sql(src, `CREATE PUBLICATION ${publication} FOR TABLE trx`) // no publish_via_partition_root
  const a = (await api.post("/api/connections", pgConn(`${tag}-src`, src))).connection.id
  const b = (await api.post("/api/connections", pgConn(`${tag}-tgt`, tgt))).connection.id
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: a, targetConnectionId: b, tables: ["public.trx"] })
  const { pipeline } = await api.post("/api/pipelines", { name: tag, sourceConnectionId: a, targetConnectionId: b, definition })
  const { job } = await api.post("/api/jobs", {
    name: tag, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true,
    settings: { autoValidate: "none", ...(publication ? { pgPublication: publication } : {}) },
  })
  ids[tag] = job.id
  await waitFor(async () => {
    const j = (await api.get(`/api/jobs/${job.id}`)).job
    return j.status === "running" && j.snapshotCompletedAt
  }, slow(120_000), "snapshot selesai")
  return { src, tgt, jobId: job.id as string, conn: a as string }
}

async function converge(src: string, tgt: string) {
  const want = JSON.stringify(await rowsOf(src))
  await waitFor(async () => JSON.stringify(await rowsOf(tgt)) === want, slow(60_000), "target sama dengan sumber")
}

async function exercise(src: string, tgt: string) {
  // changes in existing partitions, rows moving between partitions
  await sql(src, "UPDATE trx SET v = -v WHERE id <= 20; DELETE FROM trx WHERE id BETWEEN 30 AND 35; INSERT INTO trx VALUES (9001, '2026-03-03', 1)")
  await sql(src, "UPDATE trx SET tgl = tgl + 365 WHERE id BETWEEN 40 AND 45 AND tgl < '2026-12-01'")
  await converge(src, tgt)
  // a partition created later
  await sql(src, "CREATE TABLE trx_2028 PARTITION OF trx FOR VALUES FROM ('2028-01-01') TO ('2029-01-01'); INSERT INTO trx VALUES (9100, '2028-05-05', 5), (9101, '2028-06-06', 6)")
  await converge(src, tgt)
  // ATTACH a table that already has rows (never passed through the WAL as inserts)
  await sql(src, "CREATE TABLE trx_2029 (LIKE trx INCLUDING ALL); INSERT INTO trx_2029 SELECT g, date '2029-01-01' + (g - 10000), g FROM generate_series(10001, 10050) g")
  await sql(src, "ALTER TABLE trx ATTACH PARTITION trx_2029 FOR VALUES FROM ('2029-01-01') TO ('2030-01-01')")
  await converge(src, tgt)
  await sql(src, "UPDATE trx SET v = 0 WHERE id = 10001")
  await converge(src, tgt)
  // DETACH: its rows leave the partitioned table without deletes
  await sql(src, "ALTER TABLE trx DETACH PARTITION trx_2027")
  await converge(src, tgt)
  // the detached table is not ours any more
  await sql(src, "INSERT INTO trx_2027 VALUES (7777, '2027-07-07', 7)")
  await sql(src, "INSERT INTO trx VALUES (9002, '2026-04-04', 2)")
  await converge(src, tgt)
}

describe("Q2: partitioned PostgreSQL tables", () => {
  it(
    "app publication uses publish_via_partition_root; partitions created, attached, detached and rows moving all replicate",
    async () => {
      const { src, tgt, jobId } = await setup("app")
      const pub = (await sql(src, "SELECT pubviaroot FROM pg_publication")).rows
      expect(pub).toEqual([{ pubviaroot: true }])
      await exercise(src, tgt)
      expect((await api.get(`/api/jobs/${jobId}`)).job.status).toBe("running")
      // the applied layout survives a restart: nothing is copied twice or missed
      await api.post(`/api/jobs/${jobId}/pause`)
      await waitFor(async () => (await api.get(`/api/jobs/${jobId}`)).job.status === "paused", slow(60_000), "dijeda")
      await sql(src, "CREATE TABLE trx_2030 (LIKE trx INCLUDING ALL); INSERT INTO trx_2030 VALUES (20001, '2030-02-02', 1)")
      await sql(src, "ALTER TABLE trx ATTACH PARTITION trx_2030 FOR VALUES FROM ('2030-01-01') TO ('2031-01-01')")
      await api.post(`/api/jobs/${jobId}/resume`)
      await converge(src, tgt)
      await api.post(`/api/jobs/${jobId}/cancel`)
    },
    slow(600_000)
  )

  it(
    "manual publication without publish_via_partition_root: changes are mapped to the partitioned table, prerequisites warn",
    async () => {
      const { src, tgt, jobId, conn } = await setup("man", "pub_manual_part")
      const pre = await api.post(`/api/connections/${conn}/prerequisites`, { tables: ["public.trx"], cdc: true })
      const part = (pre.checks as { key: string; ok: boolean; detail: string; fix?: string }[]).find((c) => c.key === "partitions")!
      expect(part.ok).toBe(false)
      expect(part.detail).toContain("pub_manual_part")
      expect(part.fix).toContain("publish_via_partition_root = true")
      await exercise(src, tgt)
      // TRUNCATE of one partition: the other partitions stay in the target, and the job says so
      await sql(src, "TRUNCATE trx_2026")
      await waitFor(async () => (await logs(jobId)).some((m) => m.includes("TRUNCATE partisi public.trx_2026")), slow(60_000), "peringatan TRUNCATE partisi")
      const left = Number((await sql(tgt, "SELECT count(*)::int AS n FROM trx WHERE tgl >= '2027-01-01'")).rows[0].n)
      expect(left).toBeGreaterThan(0)
      await api.post(`/api/jobs/${jobId}/cancel`)
    },
    slow(600_000)
  )

  it(
    "a job that ran with the old behaviour is told to restart the snapshot",
    async () => {
      const { jobId } = await setup("old", "pub_old_part")
      await api.post(`/api/jobs/${jobId}/pause`)
      await waitFor(async () => (await api.get(`/api/jobs/${jobId}`)).job.status === "paused", slow(60_000), "dijeda")
      // what an older version stored: positions without the partition layout
      await pgAdmin(
        (c) => c.query("UPDATE job_checkpoints SET cdc_start = cdc_start - 'parts', cdc_position = cdc_position - 'parts' WHERE job_id = $1", [jobId]),
        META
      )
      await api.post(`/api/jobs/${jobId}/resume`)
      await waitFor(async () => (await logs(jobId)).some((m) => m.includes("MENGABAIKAN perubahan pada partisi") && m.includes("Ulangi snapshot")), slow(60_000), "peringatan job lama")
      await api.post(`/api/jobs/${jobId}/cancel`)
    },
    slow(300_000)
  )
})
