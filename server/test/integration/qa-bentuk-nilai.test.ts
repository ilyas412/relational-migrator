// QA B2/A5: PostgreSQL → PostgreSQL copied every value without error rows, but not all of them identically:
// jsonb 'null' became SQL NULL, numeric 1.50 became 1.5, float8 -0 became 0, inet '::1' (text '::1/128') became the
// text '::1', char(5) became varchar(5) holding the padding, and json lost its own text (duplicate keys merged by
// jsonb). The same roots were checked on the other targets: JSON null and -0 in MySQL, SQL Server and Oracle.
import oracledb from "oracledb"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, dropTestSlots, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, runValidation, slow, startServer, waitFor, waitSnapshot, type Server } from "./helpers.js"
import { dropOraSchema, hasOracle, oraAdmin, recreateOraSchema } from "./oracle-helpers.js"
import { dropMsDb, hasSqlServer, msQuery, recreateMsDb } from "./sqlserver-helpers.js"

let server: Server
let api: Api
const sql = async (db: string, q: string) => (await pgAdmin((c) => c.query(q), db)).rows as Record<string, unknown>[]
const my = async (db: string, q: string) => (await myAdmin((c) => c.query(q), db))[0] as unknown as Record<string, unknown>[]
const pgConn = (name: string, database: string) => ({ name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 })

const COLS = "j jsonb, js json, ip inet, cid cidr, n numeric, f float8, ch char(5), iv interval, r int4range, b bit(3), vb varbit, mac macaddr"
const ROW1 = `'null', '{"b":1, "a":2, "a":3}', '::1', '10.0.0.0/8', 1.50, '-0', 'ab', '1 year 2 mons', '[1,10)', B'101', B'1', '08:00:2b:01:02:03'`
const ROW2 = `'{"a":[1,null],"z":1.10}', ' [ 1 ,2 ] ', '10.0.0.1/8', '::/0', 0.00, 0.1, 'abcde', '-1 day 04:05:06.789', 'empty', B'000', B'', '08:00:2b:01:02:04'`
const NULLS = Array(12).fill("NULL").join(", ")
const ALL = "id, j::text, js::text, ip::text, cid::text, n::text, f::text, ch::text, iv::text, r::text, b::text, vb::text, mac::text"

beforeAll(async () => {
  await dropTestSlots(["rm_qa_bn_s", "rm_qa_bn_x"])
  await Promise.all(["rm_qa_bn_s", "rm_qa_bn_t", "rm_qa_bn_x"].map(recreatePgDb))
  await recreateMyDb("rm_qa_bn_my")
  await sql("rm_qa_bn_s", `CREATE TABLE v (id int PRIMARY KEY, ${COLS}); INSERT INTO v VALUES (1, ${ROW1}), (2, ${ROW2}), (3, ${NULLS})`)
  await sql("rm_qa_bn_x", `CREATE TABLE x (id int PRIMARY KEY, j jsonb, f float8); INSERT INTO x VALUES (1, 'null', '-0'), (2, NULL, 0), (3, '{"a":null}', 1.5)`)
  server = await startServer("rm_meta_qa_bn", 4067)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
  await dropTestSlots(["rm_qa_bn_s", "rm_qa_bn_x"])
})

async function start(src: string, tgt: string, table: string, mode: "snapshot" | "snapshot_cdc") {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: [table] })
  const name = `p${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode, start: true, settings: { autoValidate: "none" } })
  return job.id as string
}
async function completed(id: string) {
  const j = await waitFor(async () => {
    const job = (await api.get(`/api/jobs/${id}`)).job
    return ["completed", "failed"].includes(job.status) ? job : null
  }, slow(120_000), "job selesai")
  expect(j.status).toBe("completed")
}
const noErrors = async (id: string) => expect(((await api.get(`/api/jobs/${id}/errors?limit=100`)).errors ?? []).map((e: { message: string }) => e.message)).toEqual([])

describe("QA B2: PostgreSQL → PostgreSQL keeps each value as it is", () => {
  it(
    "snapshot and CDC: every column reads back as the same text; json, inet, char(n) keep their own type; full validation passes",
    async () => {
      const src = (await api.post("/api/connections", pgConn("s", "rm_qa_bn_s"))).connection.id
      const tgt = (await api.post("/api/connections", pgConn("t", "rm_qa_bn_t"))).connection.id
      const id = await start(src, tgt, "public.v", "snapshot_cdc")
      await waitSnapshot(api, id, slow(120_000))
      await sql("rm_qa_bn_s", `INSERT INTO v VALUES (4, ${ROW1}); UPDATE v SET j = 'null', n = 2.500, f = '-0', js = '{"k":1,"k":2}' WHERE id = 2`)
      const want = await sql("rm_qa_bn_s", `SELECT ${ALL} FROM v ORDER BY id`)
      await waitFor(async () => {
        const got = await sql("rm_qa_bn_t", `SELECT ${ALL} FROM v ORDER BY id`).catch(() => [])
        return JSON.stringify(got) === JSON.stringify(want) ? got : null
      }, slow(90_000), "CDC sampai").catch(async (e) => {
        expect(await sql("rm_qa_bn_t", `SELECT ${ALL} FROM v ORDER BY id`)).toEqual(want)
        throw e
      })
      await noErrors(id)
      const types = await sql("rm_qa_bn_t", "SELECT attname, format_type(atttypid, atttypmod) t FROM pg_attribute WHERE attrelid = 'v'::regclass AND attnum > 0 ORDER BY attnum")
      expect(Object.fromEntries(types.map((r) => [r.attname, r.t]))).toMatchObject({
        j: "jsonb", js: "json", ip: "inet", cid: "cidr", n: "numeric", f: "double precision", ch: "character(5)",
        iv: "interval", r: "int4range", b: "bit(3)", vb: "bit varying", mac: "macaddr",
      })
      // JSON null is a value, SQL NULL is not
      expect(await sql("rm_qa_bn_t", "SELECT id FROM v WHERE j IS NULL ORDER BY id")).toEqual([{ id: 3 }])
      const v = await runValidation(api, id, "full")
      expect(v.status).toBe("passed")
      await api.post(`/api/jobs/${id}/cancel`, {})
    },
    slow(300_000)
  )
})

describe("QA B2, same roots on the other targets: JSON null stays JSON null, -0 keeps its sign", () => {
  it(
    "PostgreSQL → MySQL",
    async () => {
      const src = (await api.post("/api/connections", pgConn("sx", "rm_qa_bn_x"))).connection.id
      const tgt = (await api.post("/api/connections", { name: "my", type: "mysql", host: MY.host, port: MY.port, database: "rm_qa_bn_my", username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 })).connection.id
      const id = await start(src, tgt, "public.x", "snapshot")
      await completed(id)
      await noErrors(id)
      const rows = await my("rm_qa_bn_my", "SELECT id, j IS NULL AS sqlnull, JSON_TYPE(j) AS jt, CAST(f AS CHAR) AS f FROM x ORDER BY id")
      expect(rows.map((r) => [r.id, Number(r.sqlnull), r.jt, r.f])).toEqual([
        [1, 0, "NULL", "-0"],
        [2, 1, null, "0"],
        [3, 0, "OBJECT", "1.5"],
      ])
    },
    slow(180_000)
  )

  it.skipIf(!hasSqlServer)(
    "PostgreSQL → SQL Server",
    async () => {
      const cfg = (await recreateMsDb("rm_qa_bn_ms", { targetLogin: "rm_qa_bn_msw" }))!
      const src = (await api.post("/api/connections", pgConn("sx2", "rm_qa_bn_x"))).connection.id
      const tgt = (await api.post("/api/connections", { name: "ms", ...cfg, maxConcurrentJobs: 5 })).connection.id
      const id = await start(src, tgt, "public.x", "snapshot")
      await completed(id)
      await noErrors(id)
      const rows = await msQuery<{ id: number; j: string | null; fb: Buffer }>("rm_qa_bn_ms", "SELECT id, CAST(j AS nvarchar(100)) AS j, CAST(f AS binary(8)) AS fb FROM dbo.x ORDER BY id")
      expect(rows.map((r) => [r.id, r.j, r.fb.toString("hex")])).toEqual([
        [1, "null", "8000000000000000"],
        [2, null, "0000000000000000"],
        [3, '{"a":null}', "3ff8000000000000"],
      ])
      await dropMsDb("rm_qa_bn_ms")
    },
    slow(180_000)
  )

  it.skipIf(!hasOracle)(
    "PostgreSQL → Oracle",
    async () => {
      const S = "RM_QA_BN_ORA"
      const cfg = await recreateOraSchema(S)
      const src = (await api.post("/api/connections", pgConn("sx3", "rm_qa_bn_x"))).connection.id
      const tgt = (await api.post("/api/connections", { name: "ora", ...cfg, maxConcurrentJobs: 5 })).connection.id
      const id = await start(src, tgt, "public.x", "snapshot")
      await completed(id)
      await noErrors(id)
      const rows = await oraAdmin(async (c) => {
        const r = await c.execute<[number, string | null, string]>(
          `SELECT "id", DBMS_LOB.SUBSTR("j", 100, 1), DUMP("f", 16) FROM ${S}."x" ORDER BY "id"`,
          [],
          { fetchInfo: {} as Record<string, oracledb.FetchInfo> }
        )
        return r.rows ?? []
      })
      expect(rows.map(([i, j]) => [i, j])).toEqual([
        [1, "null"],
        [2, null],
        [3, '{"a":null}'],
      ])
      // BINARY_DOUBLE -0 is stored as 7f,ff,ff,ff,ff,ff,ff,ff; +0 as 80,0,0,0,0,0,0,0
      expect(rows[0][2]).toMatch(/: 7f,ff,ff,ff,ff,ff,ff,ff$/)
      expect(rows[1][2]).toMatch(/: 80,0,0,0,0,0,0,0$/)
      await dropOraSchema(S)
    },
    slow(180_000)
  )
})
