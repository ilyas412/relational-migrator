// QA Q9: big or precise JSON numbers were rounded (12345678901234567890 → 12345678901234567000) on PostgreSQL targets
// or became text on MySQL, and full validation passed because it read both sides the same lossy way.
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Long, MongoClient } from "mongodb"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, dropTestSlots, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

let server: Server
let api: Api
const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db)
const my = async (db: string, q: string) => myAdmin(async (c) => (await c.query(q))[0] as unknown as Record<string, unknown>[], db)
const conn = (name: string, type: string, database: string) =>
  type === "mysql"
    ? { name, type, host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 }
    : { name, type, host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 }
const DOC = '{"a": 12345678901234567890, "d": 0.12345678901234567891, "z": 1.10, "n": 5}'
const uriFile = path.join(os.homedir(), "mongo-rm.uri")
const MONGO_DB = "rm_st_qa_json"

beforeAll(async () => {
  await Promise.all([recreatePgDb("rm_qa_json"), recreatePgDb("rm_qa_json_t"), recreateMyDb("rm_qa_json_my"), recreateMyDb("rm_qa_json_mys"), recreatePgDb("rm_qa_json_myt")])
  await sql("rm_qa_json", `CREATE TABLE j (id int PRIMARY KEY, v jsonb, w json); INSERT INTO j VALUES (1, '${DOC}', '${DOC}')`)
  await my("rm_qa_json_mys", `CREATE TABLE j (id int PRIMARY KEY, v json)`)
  await my("rm_qa_json_mys", `INSERT INTO j VALUES (1, '{"a": 12345678901234567890, "b": -9223372036854775808}')`)
  server = await startServer("rm_meta_qa_json", 4059)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
  await dropTestSlots(["rm_qa_json"])
})

async function startJob(src: string, tgt: string, tables: string[]) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables })
  const n = `j${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name: n, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name: n, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
  await waitFor(async () => {
    const j = (await api.get(`/api/jobs/${job.id}`)).job
    return j.status === "running" && j.snapshotCompletedAt
  }, slow(120_000), "snapshot selesai")
  return job.id as string
}

async function validate(jobId: string): Promise<string> {
  const v = await api.post(`/api/jobs/${jobId}/validations`, { mode: "full" })
  const id = v.id ?? v.validationId ?? v.validation?.id
  let status = "running"
  await waitFor(async () => {
    const r = await api.get(`/api/validations/${id}`)
    status = (r.validation ?? r).status
    return status !== "running" && status !== "queued"
  }, slow(60_000), "validasi selesai")
  return status
}

describe("Q9: JSON numbers keep their digits", () => {
  it(
    "PostgreSQL json/jsonb → PostgreSQL and MySQL (snapshot and CDC); validation catches a rounded number",
    async () => {
      const src = (await api.post("/api/connections", conn("src", "postgresql", "rm_qa_json"))).connection.id
      const pgT = (await api.post("/api/connections", conn("pg", "postgresql", "rm_qa_json_t"))).connection.id
      const myT = (await api.post("/api/connections", conn("my", "mysql", "rm_qa_json_my"))).connection.id
      const jp = await startJob(src, pgT, ["public.j"])
      const jm = await startJob(src, myT, ["public.j"])
      await sql("rm_qa_json", `INSERT INTO j VALUES (2, '${DOC}', '${DOC}')`)
      const pgRows = async () => (await sql("rm_qa_json_t", "SELECT id, v::text AS v FROM j ORDER BY id")).rows
      const want = (await sql("rm_qa_json", "SELECT id, v::text AS v FROM j ORDER BY id")).rows
      await waitFor(async () => JSON.stringify(await pgRows()) === JSON.stringify(want), slow(60_000), "target PostgreSQL")
      expect(want[0].v).toContain("12345678901234567890")
      expect(want[0].v).toContain("0.12345678901234567891")
      await waitFor(async () => (await my("rm_qa_json_my", "SELECT id FROM j")).length === 2, slow(60_000), "target MySQL")
      const myRows = await my("rm_qa_json_my", "SELECT id, CAST(v AS char) AS v, JSON_TYPE(JSON_EXTRACT(v, '$.a')) AS t FROM j ORDER BY id")
      for (const r of myRows) {
        expect(r.v).toContain("12345678901234567890") // MySQL keeps uint64 exactly
        expect(r.t).toBe("UNSIGNED INTEGER") // a number, not text
      }
      expect(await validate(jp)).toBe("passed")
      // a rounded value in the target is now a difference
      await sql("rm_qa_json_t", `UPDATE j SET v = jsonb_set(v, '{a}', '12345678901234567000') WHERE id = 1`)
      expect(await validate(jp)).not.toBe("passed")
      for (const j of [jp, jm]) await api.post(`/api/jobs/${j}/cancel`)
    },
    slow(600_000)
  )

  it(
    "MySQL JSON → PostgreSQL keeps 64-bit integers (snapshot and CDC)",
    async () => {
      const src = (await api.post("/api/connections", conn("mys", "mysql", "rm_qa_json_mys"))).connection.id
      const tgt = (await api.post("/api/connections", conn("myt", "postgresql", "rm_qa_json_myt"))).connection.id
      const j = await startJob(src, tgt, ["rm_qa_json_mys.j"])
      await my("rm_qa_json_mys", `INSERT INTO j VALUES (2, '{"a": 18446744073709551615, "b": [9007199254740993]}')`)
      await waitFor(async () => (await sql("rm_qa_json_myt", "SELECT count(*)::int AS n FROM j")).rows[0].n === 2, slow(60_000), "target")
      const rows = (await sql("rm_qa_json_myt", "SELECT id, v->'a' AS a, jsonb_typeof(v->'a') AS t, v::text AS v FROM j ORDER BY id")).rows
      expect(rows[0].v).toContain("12345678901234567890")
      expect(rows[0].v).toContain("-9223372036854775808")
      expect(rows[1].v).toContain("18446744073709551615")
      expect(rows[1].v).toContain("9007199254740993")
      for (const r of rows) expect(r.t).toBe("number")
      await api.post(`/api/jobs/${j}/cancel`)
    },
    slow(600_000)
  )

  it.skipIf(!existsSync(uriFile))(
    "PostgreSQL jsonb → MongoDB: integers as Long, precise decimals as Decimal128",
    async () => {
      const raw = readFileSync(uriFile, "utf8").trim()
      const m = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@([^/?]*)(.*)$/.exec(raw)!
      const [u, p] = m[2].split(":")
      const src = (await api.post("/api/connections", conn("src2", "postgresql", "rm_qa_json"))).connection.id
      const client = new MongoClient(raw)
      await client.connect()
      try {
        await client.db(MONGO_DB).dropDatabase()
        const tgt = (
          await api.post("/api/connections", {
            name: "mg", type: "mongodb", host: m[3].split(",")[0].split(":")[0], port: 27017, database: MONGO_DB,
            username: decodeURIComponent(u), password: decodeURIComponent(p ?? ""), options: { uri: m[1] + m[3] + m[4] }, maxConcurrentJobs: 5,
          })
        ).connection.id
        const j = await startJob(src, tgt, ["public.j"])
        await waitFor(async () => (await client.db(MONGO_DB).collection("j").countDocuments()) >= 2, slow(60_000), "dokumen MongoDB")
        const doc = (await client.db(MONGO_DB).collection("j").findOne({}, { promoteLongs: false })) as Record<string, any>
        const v = doc.v
        expect(v.a._bsontype).toBe("Decimal128") // beyond int64
        expect(v.a.toString()).toBe("12345678901234567890")
        expect(v.d.toString()).toBe("0.12345678901234567891")
        expect(v.n).toBe(5)
        expect(Long.isLong(v.n)).toBe(false)
        await api.post(`/api/jobs/${j}/cancel`)
      } finally {
        await client.db(MONGO_DB).dropDatabase().catch(() => {})
        await client.close()
      }
    },
    slow(600_000)
  )
})
