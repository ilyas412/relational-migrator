// QA Q16: with a foreign key on the target, the child table was copied before its parent: 3,000 of 3,000 child rows
// went to error records and the job ended "Selesai". Tables are now copied parents first; a cycle is warned about.
// QA Q15: two jobs writing the same target table, without a warning (50 of 100 rows overwritten).
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"
import { dropMsDb, hasSqlServer, msExec, msQuery, recreateMsDb } from "./sqlserver-helpers.js"

let server: Server
let api: Api
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db) as Promise<{ rows: Record<string, unknown>[] }>
const conn = (name: string, type: string, database: string) =>
  type === "mysql"
    ? { name, type, host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 }
    : { name, type, host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 }
// "a_anak" sorts before "b_induk": copied in list order (and in parallel) the children came first
const SRC = `CREATE TABLE b_induk (id int PRIMARY KEY, nama text);
CREATE TABLE a_anak (id int PRIMARY KEY, induk_id int NOT NULL REFERENCES b_induk(id), v int);
INSERT INTO b_induk SELECT g, 'i' || g FROM generate_series(1, 3000) g;
INSERT INTO a_anak SELECT g, 1 + (g % 3000), g FROM generate_series(1, 30000) g;
CREATE TABLE c_x (id int PRIMARY KEY, y_id int); CREATE TABLE d_y (id int PRIMARY KEY, x_id int);
INSERT INTO c_x SELECT g, g FROM generate_series(1, 100) g; INSERT INTO d_y SELECT g, g FROM generate_series(1, 100) g`
let src: string

beforeAll(async () => {
  await Promise.all(["rm_qa_fk_s", "rm_qa_fk_t", "rm_qa_fk_c"].map(recreatePgDb))
  await recreateMyDb("rm_qa_fk_my")
  await sql("rm_qa_fk_s", SRC)
  server = await startServer("rm_meta_qa_fk", 4065)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  src = (await api.post("/api/connections", conn("s", "postgresql", "rm_qa_fk_s"))).connection.id
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
})

async function copy(tgt: string, tables: string[]) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables })
  const name = `p${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const res = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode: "snapshot", start: true, settings: { autoValidate: "none", tableParallelism: 4 } })
  const job = await waitFor(async () => {
    const j = (await api.get(`/api/jobs/${res.job.id}`)).job
    return ["completed", "failed"].includes(j.status) ? j : null
  }, 180_000, "snapshot selesai")
  const logs = ((await api.get(`/api/jobs/${res.job.id}/logs?limit=500`)).logs as { message: string }[]).map((l) => l.message).join("\n")
  return { job, logs, warnings: res.warnings as string[] }
}

describe("Q16: parents are copied before children when the target has foreign keys", () => {
  it(
    "PostgreSQL target: no child row fails; a cycle is warned about",
    async () => {
      await sql(
        "rm_qa_fk_t",
        "CREATE TABLE public.b_induk (id int PRIMARY KEY, nama text); CREATE TABLE public.a_anak (id int PRIMARY KEY, induk_id int NOT NULL REFERENCES public.b_induk(id), v int)"
      )
      const tgt = (await api.post("/api/connections", conn("t", "postgresql", "rm_qa_fk_t"))).connection.id
      const { job, logs } = await copy(tgt, ["public.a_anak", "public.b_induk"])
      expect(job.status).toBe("completed")
      expect(job.openErrors ?? 0).toBe(0)
      expect(Number((await sql("rm_qa_fk_t", "SELECT count(*) n FROM public.a_anak")).rows[0].n)).toBe(30000)
      expect(logs).toMatch(/induk lebih dulu \(b_induk → a_anak\)/)

      await sql(
        "rm_qa_fk_c",
        "CREATE TABLE public.c_x (id int PRIMARY KEY, y_id int); CREATE TABLE public.d_y (id int PRIMARY KEY, x_id int REFERENCES public.c_x(id)); ALTER TABLE public.c_x ADD FOREIGN KEY (y_id) REFERENCES public.d_y(id)"
      )
      const cyc = (await api.post("/api/connections", conn("c", "postgresql", "rm_qa_fk_c"))).connection.id
      const r = await copy(cyc, ["public.c_x", "public.d_y"])
      expect(r.logs).toMatch(/Foreign key di target membentuk siklus antara c_x, d_y/)
    },
    slow(600_000)
  )

  it(
    "MySQL target",
    async () => {
      await myAdmin(
        (c) => c.query("CREATE TABLE b_induk (id int PRIMARY KEY, nama text); CREATE TABLE a_anak (id int PRIMARY KEY, induk_id int NOT NULL, v int, FOREIGN KEY (induk_id) REFERENCES b_induk(id))"),
        "rm_qa_fk_my"
      )
      const tgt = (await api.post("/api/connections", conn("my", "mysql", "rm_qa_fk_my"))).connection.id
      const { job } = await copy(tgt, ["public.a_anak", "public.b_induk"])
      expect(job.status).toBe("completed")
      expect(job.openErrors ?? 0).toBe(0)
    },
    slow(600_000)
  )

  it.skipIf(!hasSqlServer)(
    "SQL Server target",
    async () => {
      const MS = "rm_qa_fk_ms"
      const cfg = (await recreateMsDb(MS, { cdc: false, targetLogin: "rm_qa_fk_w" }))!
      await msExec(MS, [
        "CREATE TABLE dbo.b_induk (id int PRIMARY KEY, nama nvarchar(max))",
        "CREATE TABLE dbo.a_anak (id int PRIMARY KEY, induk_id int NOT NULL REFERENCES dbo.b_induk(id), v int)",
      ])
      const tgt = (await api.post("/api/connections", { name: "ms", ...cfg, maxConcurrentJobs: 5 })).connection.id
      const { job } = await copy(tgt, ["public.a_anak", "public.b_induk"])
      expect(job.status).toBe("completed")
      expect(job.openErrors ?? 0).toBe(0)
      expect((await msQuery<{ n: number }>(MS, "SELECT count(*) AS n FROM dbo.a_anak"))[0].n).toBe(30000)
      await dropMsDb(MS, ["rm_qa_fk_w"]).catch(() => {})
    },
    slow(600_000)
  )
})

describe("Q15: two jobs writing one target table are warned about", () => {
  it(
    "the second job on the same target table gets a warning, also through another connection to the same database",
    async () => {
      await recreatePgDb("rm_qa_fk_d9")
      const t1 = (await api.post("/api/connections", conn("d9a", "postgresql", "rm_qa_fk_d9"))).connection.id
      const t2 = (await api.post("/api/connections", conn("d9b", "postgresql", "rm_qa_fk_d9"))).connection.id
      const first = await copy(t1, ["public.b_induk"])
      expect(first.warnings.join(" ")).not.toMatch(/juga menulis tabel target/)
      const second = await copy(t2, ["public.b_induk"])
      expect(second.warnings.join(" ")).toMatch(/juga menulis tabel target b_induk/)
      expect(second.logs).toMatch(/juga menulis tabel target b_induk/)
    },
    slow(600_000)
  )
})
