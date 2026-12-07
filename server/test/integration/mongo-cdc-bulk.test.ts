// CDC to a MongoDB target (stress test B10: ±650 events/s, CPU idle). Every command waits for the cluster's
// w:majority (±65 ms on the test cluster) and applies its operations one by one, so a flush must send few operations
// (one per document: compaction) spread over parallel commands (partitions by key), without changing the result.
// Runs against the shared cluster in ~/mongo-rm.uri, database rm_st_b10test only; skipped when the file is missing.
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Document } from "bson"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { MongoClient } from "mongodb"
import { MongoConnector, mongoUri } from "../../src/connectors/mongodb/connector.js"
import type { TargetTablePlan, WriteOp } from "../../src/connectors/types.js"

const DB = "rm_st_b10test"
const uriFile = path.join(os.homedir(), "mongo-rm.uri")
const hasCluster = existsSync(uriFile)

function config() {
  const raw = readFileSync(uriFile, "utf8").trim()
  const m = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@([^/?]*)(.*)$/.exec(raw)!
  const [u, p] = m[2].split(":")
  return {
    type: "mongodb" as const,
    host: m[3].split(",")[0].split(":")[0],
    port: 27017,
    database: DB,
    username: decodeURIComponent(u),
    password: decodeURIComponent(p ?? ""),
    options: { uri: m[1] + m[3] + m[4] },
  }
}

const plan = (name: string, indexes: TargetTablePlan["indexes"] = []): TargetTablePlan => ({
  id: `${DB}.${name}`,
  kind: "collection",
  namespace: DB,
  name,
  columns: [],
  primaryKey: ["_id"],
  indexes,
  action: "recreate",
})

let conn: MongoConnector
/** write commands seen by the connector's client: operations per command and how many ran at once */
const seen = { coll: "", ops: 0, commands: 0, inFlight: 0, maxInFlight: 0 }
/** counts the write commands on one collection from now on */
const reset = (coll: string) => Object.assign(seen, { coll, ops: 0, commands: 0, inFlight: 0, maxInFlight: 0 })
const slow = (ms: number) => ms * Number(process.env.TEST_SLOW_FACTOR ?? 1)

beforeAll(async () => {
  if (!hasCluster) return
  const cfg = config()
  conn = new MongoConnector(cfg as never)
  // the connector's client, with command monitoring (only possible when the client is created)
  const client = new MongoClient(mongoUri(cfg as never), { promoteValues: false, promoteLongs: false, monitorCommands: true, maxPoolSize: 8 })
  await client.connect()
  ;(conn as unknown as { client: MongoClient }).client = client
  client.on("commandStarted", (e) => {
    const c = e.command as Document
    if (e.databaseName !== DB || !["insert", "update", "delete"].includes(e.commandName) || c[e.commandName] !== seen.coll) return
    seen.ops += (c.documents ?? c.updates ?? c.deletes ?? []).length
    seen.commands++
    seen.inFlight++
    seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight)
  })
  const started = new Set<number>()
  client.on("commandStarted", (e) => {
    const c = e.command as Document
    if (e.databaseName === DB && ["insert", "update", "delete"].includes(e.commandName) && c[e.commandName] === seen.coll) started.add(e.requestId)
  })
  const done = (e: { requestId: number }) => {
    if (started.delete(e.requestId)) seen.inFlight--
  }
  client.on("commandSucceeded", done)
  client.on("commandFailed", done)
  await client.db(DB).dropDatabase()
}, 60_000)

afterAll(async () => {
  if (!hasCluster) return
  await (await conn.getClient()).db(DB).dropDatabase().catch(() => {})
  await conn.close()
})

/** The same operations applied one at a time (one command each, in order): the reference result. */
async function reference(name: string, ops: WriteOp[]) {
  const ref = plan(`${name}_ref`)
  await conn.ensureTables([ref])
  for (const op of ops) await conn.write([{ ...op, table: ref.id } as WriteOp])
  return docs(`${name}_ref`)
}

async function docs(name: string) {
  const all = await (await conn.getClient()).db(DB).collection(name).find({}).sort({ _id: 1 }).toArray()
  // field order is not part of the comparison ($set in turn and one merged replacement order them differently)
  const sorted = (v: unknown): unknown =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Document)[k])])) : v
  return all.map((d) => JSON.stringify(sorted(d)))
}

/** A CDC flush on hot keys: updates, deletes and delete + insert again of the same documents. */
function hotOps(table: string, n: number, keys: number): WriteOp[] {
  const ops: WriteOp[] = []
  for (let i = 0; ops.length < n; i++) {
    const id = (i * 7) % keys
    if (i % 6 === 5) ops.push({ kind: "deleteDoc", table, id }, { kind: "setFields", table, id, fields: { v: `r${i}`, n: i } })
    else if (i % 11 === 10) ops.push({ kind: "deleteDoc", table, id })
    else ops.push({ kind: "setFields", table, id, fields: { v: `u${i}`, [`f${i % 3}`]: i } })
  }
  return ops.slice(0, n)
}

describe.skipIf(!hasCluster)("MongoDB target: CDC flush in few, parallel commands", () => {
  it("hot keys: one operation per document reaches the server, with the same result as one at a time", async () => {
    const p = plan("hot")
    await conn.ensureTables([p])
    const ops = hotOps(p.id, 150, 15)
    reset("hot")
    await conn.write(ops)
    // before: all 150 operations were sent; now at most one per document
    expect(seen.ops).toBeLessThanOrEqual(15)
    expect(await docs("hot")).toEqual(await reference("hot", ops))
  }, slow(240_000))

  it("many documents: the flush is spread over parallel commands", async () => {
    const p = plan("wide")
    await conn.ensureTables([p])
    const ops: WriteOp[] = Array.from({ length: 2000 }, (_, i) => ({ kind: "setFields", table: p.id, id: i, fields: { v: i } }))
    reset("wide")
    await conn.write(ops)
    expect(seen.maxInFlight).toBeGreaterThan(1)
    expect(Number(await (await conn.getClient()).db(DB).collection("wide").countDocuments())).toBe(2000)
  }, slow(240_000))

  it("a batch applied again from the checkpoint gives the same result (idempotent)", async () => {
    const p = plan("again")
    await conn.ensureTables([p])
    const ops = hotOps(p.id, 300, 20)
    await conn.write(ops)
    const once = await docs("again")
    await conn.write(ops)
    expect(await docs("again")).toEqual(once)
  }, slow(240_000))

  it("a collection with another unique index keeps the exact order (no compaction, no partitions)", async () => {
    const p = plan("uniq", [{ name: "u_code", fields: ["code"], unique: true }])
    await conn.ensureTables([p])
    // a code moves from document 1 to document 2: only valid in this order
    const ops: WriteOp[] = [
      { kind: "setFields", table: p.id, id: 1, fields: { code: "A" } },
      { kind: "setFields", table: p.id, id: 1, fields: { code: "B" } },
      { kind: "setFields", table: p.id, id: 2, fields: { code: "A" } },
    ]
    reset("uniq")
    await conn.write(ops)
    expect(seen.ops).toBe(3)
    expect(await docs("uniq")).toEqual(await reference("uniq", ops))
    expect(await docs("uniq")).toHaveLength(2)
  }, slow(240_000))

  it("operations on several documents (embedding) keep their place between the others", async () => {
    const p = plan("embed")
    await conn.ensureTables([p])
    const ops: WriteOp[] = [
      { kind: "setFields", table: p.id, id: 1, fields: { items: [{ k: 1 }, { k: 2 }] } },
      { kind: "setFields", table: p.id, id: 2, fields: { items: [{ k: 2 }] } },
      { kind: "embedArrayPull", table: p.id, field: "items", elementKey: { k: 2 } },
      { kind: "setFields", table: p.id, id: 2, fields: { items: [{ k: 2 }, { k: 3 }] } },
    ]
    await conn.write(ops)
    expect(await docs("embed")).toEqual(await reference("embed", ops))
  }, slow(240_000))
})
