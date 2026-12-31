// Ulangi tabel dengan embed MongoDB (docs/rancangan/ulangi-tabel.md): PostgreSQL → MongoDB, public.lines disematkan
// sebagai array di dokumen public.orders. Mengulang induk ikut mengulang anak yang disematkan (koleksinya dikosongkan);
// mengulang anak saja hanya mengisi ulang field-nya. Sumber terus ditulis; sesudahnya dokumen = isi sumber.
// Memakai cluster bersama di ~/mongo-rm.uri, database rm_st_ut_embed saja; dilewati bila berkasnya tidak ada.
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { MongoClient } from "mongodb"
import pg from "pg"
import { Api, PG, dropTestSlots, pgAdmin, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

const SRC = "rm_ut_embed_src"
const MDB = "rm_st_ut_embed"
const META = "rm_meta_ut_embed"
const uriFile = path.join(os.homedir(), "mongo-rm.uri")
const hasCluster = existsSync(uriFile)

let server: Server
let api: Api
let mongo: MongoClient

function mongoConn() {
  const raw = readFileSync(uriFile, "utf8").trim()
  const m = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@([^/?]*)(.*)$/.exec(raw)!
  const [u, p] = m[2].split(":")
  return {
    name: "mg",
    type: "mongodb",
    host: m[3].split(",")[0].split(":")[0],
    port: 27017,
    database: MDB,
    username: decodeURIComponent(u),
    password: decodeURIComponent(p ?? ""),
    options: { uri: m[1] + m[3] + m[4] },
    maxConcurrentJobs: 5,
  }
}
const sql = (q: string, params: unknown[] = []) => pgAdmin((c) => c.query(q, params), SRC) as Promise<{ rows: Record<string, any>[] }>

describe.skipIf(!hasCluster)("Ulangi tabel: embed MongoDB", () => {
  beforeAll(async () => {
    await dropTestSlots([SRC])
    await recreatePgDb(SRC)
    await sql(
      `CREATE TABLE orders (id int PRIMARY KEY, v int);
       INSERT INTO orders SELECT g, g FROM generate_series(1, 3000) g;
       CREATE TABLE lines (id int PRIMARY KEY, order_id int NOT NULL, q int);
       INSERT INTO lines SELECT g, 1 + (g % 3000), g FROM generate_series(1, 9000) g;`
    )
    mongo = new MongoClient(readFileSync(uriFile, "utf8").trim())
    await mongo.connect()
    await mongo.db(MDB).dropDatabase()
    server = await startServer(META, 4097, { WORKER_LEASE_SECONDS: "5" })
    api = new Api(server.base)
    await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  }, slow(180_000))
  afterAll(async () => {
    await server?.stop()
    await mongo?.db(MDB).dropDatabase().catch(() => {})
    await mongo?.close()
    await dropTestSlots([SRC])
  })

  const get = async (id: string) => (await api.get(`/api/jobs/${id}`)) as { job: any; tables: any[] }
  async function waitCdc(id: string, label: string) {
    await waitFor(async () => {
      const { job, tables } = await get(id)
      if (job.status === "failed") throw new Error(`job gagal: ${job.error}`)
      return job.status === "running" && job.phase === "cdc" && tables.every((t) => t.phase === "streaming" && !t.resnapshot) ? job : null
    }, 300_000, label)
  }

  /** Every order document carries exactly its source lines, and the order's own values. */
  async function sameAsSource() {
    const orders = (await sql("SELECT id, v FROM orders ORDER BY id")).rows
    const lines = (await sql("SELECT id, order_id, q FROM lines ORDER BY id")).rows
    const want = new Map(orders.map((o) => [o.id, { v: o.v, lines: [] as string[] }]))
    for (const l of lines) want.get(l.order_id)?.lines.push(`${l.id}:${l.q}`)
    const docs = await mongo.db(MDB).collection("orders").find({}).toArray()
    if (docs.length !== orders.length) return false
    for (const d of docs) {
      const w = want.get(Number(d._id ?? d.id))
      if (!w || Number(d.v) !== w.v) return false
      const got = ((d.lines ?? []) as any[]).map((l) => `${Number(l.id)}:${Number(l.q)}`).sort()
      if (got.join(",") !== [...w.lines].sort().join(",")) return false
    }
    return true
  }

  it(
    "induk diulang: anak yang disematkan ikut diulang; anak diulang sendiri: induk tidak disalin ulang",
    async () => {
      const src = (await api.post("/api/connections", { name: "pg", type: "postgresql", host: PG.host, port: PG.port, database: SRC, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 })).connection.id
      const tgt = (await api.post("/api/connections", mongoConn())).connection.id
      const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.orders", "public.lines"], targetNamespace: MDB })
      const lines = definition.tables.find((t: any) => t.source === "public.lines")
      lines.mode = "embed"
      lines.embed = { parent: "public.orders", field: "lines", kind: "array", foreignKey: [{ child: "order_id", parent: "id" }] }
      const { pipeline } = await api.post("/api/pipelines", { name: "embed", sourceConnectionId: src, targetConnectionId: tgt, definition })
      const { job } = await api.post("/api/jobs", { name: "embed", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none", batchSize: 500 } })
      await waitCdc(job.id, "snapshot awal")
      await waitFor(sameAsSource, 120_000, "awal sama")

      let writing = true
      const writer = (async () => {
        const c = new pg.Client({ ...PG, database: SRC })
        await c.connect()
        for (let n = 1; writing; n++) {
          await c.query("UPDATE orders SET v = v + 1 WHERE id = $1", [1 + (n % 3000)])
          await c.query("UPDATE lines SET q = q + 1 WHERE id = $1", [1 + ((n * 7) % 9000)])
          await c.query("INSERT INTO lines VALUES ($1, $2, 0)", [100_000 + n, 1 + (n % 3000)])
          if (n % 4 === 0) await c.query("DELETE FROM lines WHERE id = $1", [1 + ((n * 13) % 9000)])
          await new Promise((r) => setTimeout(r, 20))
        }
        await c.end()
      })()
      const before = await get(job.id)
      const att = (d: any, k: string) => d.tables.find((t: any) => t.tableKey === k).attempt
      await api.post(`/api/jobs/${job.id}/resnapshot-tables`, { tables: ["public.orders"] })
      // the resnapshot flag is only set while the table is being copied (a few seconds here): wait for the new attempt instead
      await waitFor(async () => (att(await get(job.id), "public.orders") > att(before, "public.orders") ? true : null), 120_000, "orders mulai diulang")
      await waitCdc(job.id, "CDC lagi sesudah induk diulang")
      const mid = await get(job.id)
      expect(att(mid, "public.orders")).toBe(att(before, "public.orders") + 1)
      expect(att(mid, "public.lines")).toBe(att(before, "public.lines") + 1)

      await api.post(`/api/jobs/${job.id}/resnapshot-tables`, { tables: ["public.lines"] })
      await waitFor(async () => (att(await get(job.id), "public.lines") > att(mid, "public.lines") ? true : null), 120_000, "lines mulai diulang")
      await waitCdc(job.id, "CDC lagi sesudah anak diulang")
      writing = false
      await writer
      await waitFor(sameAsSource, 180_000, "dokumen = sumber")
      const end = await get(job.id)
      expect(att(end, "public.orders")).toBe(att(mid, "public.orders"))
      expect(att(end, "public.lines")).toBe(att(mid, "public.lines") + 1)
      const logs = ((await api.get(`/api/jobs/${job.id}/logs?limit=1000`)).logs as { message: string }[]).map((l) => l.message).join("\n")
      expect(logs).toMatch(/public\.lines ikut diulang karena disematkan/)
      await api.post(`/api/jobs/${job.id}/cancel`)
    },
    slow(900_000)
  )
})
