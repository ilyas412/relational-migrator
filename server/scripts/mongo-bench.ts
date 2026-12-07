/**
 * B10 diagnosis: how long MongoConnector.write takes for one CDC flush (1,000 ops) against the cluster in
 * ~/mongo-rm.uri, and how many server commands groupBulk makes. Uses database rm_st_bench only (dropped at the end).
 * The URI is never printed.
 *
 *   npx tsx scripts/mongo-bench.ts [--keys=1000] [--ops=1000] [--rounds=5]
 */
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { EJSON, type Document } from "bson"
import { MongoConnector, groupBulk } from "../src/connectors/mongodb/connector.js"
import type { TargetTablePlan, WriteOp } from "../src/connectors/types.js"

const opt = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d
const DB = "rm_st_bench"
const uriFile = path.join(os.homedir(), "mongo-rm.uri")
if (!existsSync(uriFile)) throw new Error("~/mongo-rm.uri tidak ada")
const raw = readFileSync(uriFile, "utf8").trim()
const m = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@([^/?]*)(.*)$/.exec(raw)
if (!m) throw new Error("format ~/mongo-rm.uri tidak dikenali")
const [u, p] = m[2].split(":")
const cfg = {
  type: "mongodb" as const,
  host: m[3].split(",")[0].split(":")[0],
  port: 27017,
  database: DB,
  username: decodeURIComponent(u),
  password: decodeURIComponent(p ?? ""),
  options: { uri: withW(m[1] + m[3] + m[4]) },
}
/** BENCH_W=1|majority: write concern through the URI (only for this measurement) */
function withW(uri: string): string {
  const w = process.env.BENCH_W
  if (!w) return uri
  return uri + (uri.includes("?") ? "&" : uri.endsWith("/") ? `${DB}?` : `/${DB}?`) + `w=${w}`
}

const plan: TargetTablePlan = { id: `${DB}.t`, kind: "collection", namespace: DB, name: "t", columns: [], primaryKey: ["_id"], indexes: [], action: "create" }

/** A CDC flush: n ops over `keys` documents, mixing updates (setFields) and delete + re-insert, like T8 hot keys. */
function flushOps(n: number, keys: number, seed: number, mix: "update" | "hot" | "t3b"): WriteOp[] {
  const ops: WriteOp[] = []
  if (mix === "t3b") {
    // like stress T3b: 60 % new documents, 30 % updates, 10 % deletes, each document once
    for (let i = 0; i < n; i++) {
      const r = i % 10
      const id = seed * 1_000_000 + i
      if (r < 6) ops.push({ kind: "setFields", table: plan.id, id, fields: { v: `n${i}`, n: i, s: "baru" } })
      else if (r < 9) ops.push({ kind: "setFields", table: plan.id, id: (seed * 131 + i) % keys, fields: { v: `u${i}`, n: i } })
      else ops.push({ kind: "deleteDoc", table: plan.id, id: seed * 1_000_000 + i - 9 })
    }
    return ops
  }
  for (let i = 0; i < n; i++) {
    const id = (seed * 7919 + i * 31) % keys
    if (mix === "hot" && i % 5 === 4) {
      ops.push({ kind: "deleteDoc", table: plan.id, id })
      ops.push({ kind: "setFields", table: plan.id, id, fields: { v: `r${seed}-${i}`, n: i } })
      i++
    } else ops.push({ kind: "setFields", table: plan.id, id, fields: { v: `u${seed}-${i}`, n: i } })
  }
  return ops.slice(0, n)
}

const docKey = (op: WriteOp) => ("id" in op ? EJSON.stringify({ k: op.id as Document }, { relaxed: false }) : null)

async function main() {
  const keys = Number(opt("keys", "1000"))
  const n = Number(opt("ops", "1000"))
  const rounds = Number(opt("rounds", "5"))
  const conn = new MongoConnector(cfg as never)
  const client = await conn.getClient()
  const admin = client.db("admin")
  try {
    const t0 = Date.now()
    for (let i = 0; i < 5; i++) await admin.command({ ping: 1 })
    console.log(`ping rata-rata: ${((Date.now() - t0) / 5).toFixed(1)} ms`)
    console.log(`write concern klien: ${JSON.stringify(client.writeConcern ?? null)}`)
    try {
      const d = await admin.command({ getDefaultRWConcern: 1 })
      console.log(`default RW concern cluster: ${JSON.stringify({ w: d.defaultWriteConcern, source: d.defaultWriteConcernSource })}`)
    } catch (e) {
      console.log(`getDefaultRWConcern tidak bisa dibaca: ${(e as Error).message.slice(0, 120)}`)
    }
    await client.db(DB).dropDatabase()
    await conn.ensureTables([plan])
    await client.db(DB).collection("t").insertMany(Array.from({ length: keys }, (_, i) => ({ _id: i, v: "awal", n: 0 }) as Document))

    const mixes = (opt("mix", "update,hot").split(",") as ("update" | "hot" | "t3b")[])
    for (const mix of mixes) {
      let ms = 0
      let commands = 0
      let done = 0
      for (let r = 0; r < rounds; r++) {
        const ops = flushOps(n, keys, r + 1, mix)
        commands += groupBulk(ops.map((o) => ({ key: docKey(o), bulk: [(conn as never as { toBulk(o: WriteOp): never }).toBulk(o)].flat() }))).length
        const s = Date.now()
        await conn.write(ops)
        ms += Date.now() - s
        done += ops.length
      }
      console.log(
        `[paralel ${process.env.RM_MONGO_WRITE_PARALLEL ?? 4}, w ${process.env.BENCH_W ?? "default"}] ` +
        `${mix === "update" ? "update kunci tersebar" : mix === "t3b" ? "campuran T3b 60/30/10" : "kunci panas (update + hapus/sisip ulang)"} (${keys} kunci): ` +
          `${done} op dalam ${ms} ms = ${Math.round((done / ms) * 1000)} op/dtk; ${(commands / rounds).toFixed(1)} perintah server per flush ${n} op`
      )
    }
    for (const w of [1, "majority"] as const) {
      const coll = client.db(DB).collection("t", { writeConcern: { w } })
      const s = Date.now()
      for (let i = 0; i < 20; i++) await coll.updateOne({ _id: i } as Document, { $set: { w: String(w), i } })
      console.log(`satu updateOne w:${w}: ${((Date.now() - s) / 20).toFixed(1)} ms`)
    }
  } finally {
    await client.db(DB).dropDatabase().catch(() => {})
    await conn.close()
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(String(e?.message ?? e).replace(/mongodb(\+srv)?:\/\/[^@\s]+@/g, "mongodb://***@"))
    process.exit(1)
  }
)
