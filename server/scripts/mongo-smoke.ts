/**
 * MongoDB smoke test against a REAL server (replica set), using the app's own connector.
 *
 *   MONGO_URI='mongodb://user:pass@host1:27017,host2:27017/?replicaSet=rs0' npm run mongo:smoke --prefix server
 *
 * It only touches a scratch database named rm_smoke_<timestamp>, which is dropped at the end.
 * Nothing else on the server is read or modified.
 */
import { MongoClient, ObjectId, Decimal128, Long, Binary } from "mongodb"
import { MongoConnector } from "../src/connectors/mongodb/connector.js"
import type { CdcTransaction, ChunkState, TargetTablePlan } from "../src/connectors/types.js"

const uri = process.env.MONGO_URI
if (!uri) {
  console.error("Isi MONGO_URI dulu (lihat komentar di atas file ini).")
  process.exit(2)
}
const dbName = `rm_smoke_${Date.now()}`
const results: { name: string; ok: boolean; detail: string }[] = []
async function step(name: string, fn: () => Promise<string | void>) {
  const t = Date.now()
  try {
    const detail = (await fn()) ?? ""
    results.push({ name, ok: true, detail: `${detail} (${Date.now() - t} ms)`.trim() })
    console.log(`✓ ${name} ${detail}`)
  } catch (err) {
    results.push({ name, ok: false, detail: (err as Error).message })
    console.log(`✗ ${name}: ${(err as Error).message}`)
  }
}
function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

const raw = new MongoClient(uri, { serverSelectionTimeoutMS: 15_000 })
const conn = new MongoConnector({ type: "mongodb", host: "", port: 0, database: dbName, options: { uri } })

async function main() {
  await step("koneksi + versi", async () => {
    const r = await conn.test()
    return r.version
  })
  if (!results[0].ok) return
  await raw.connect()
  const db = raw.db(dbName)

  await step("topologi: replica set (syarat CDC)", async () => {
    const hello = await raw.db("admin").command({ hello: 1 })
    check(hello.setName, "bukan replica set")
    return `set=${hello.setName}, primary=${hello.primary}, anggota=${hello.hosts?.length}`
  })

  await step("siapkan data uji (2.500 dokumen, tipe campuran)", async () => {
    const docs = Array.from({ length: 2500 }, (_, i) => ({
      _id: i < 5 ? new ObjectId() : i,
      name: `Pengguna ${i}`,
      email: i % 50 === 0 ? null : `u${i}@contoh.id`,
      age: i % 90,
      score: i / 7,
      big: Long.fromNumber(9007199254740000 + i),
      price: Decimal128.fromString(`${i}.25`),
      active: i % 2 === 0,
      created: new Date(Date.UTC(2024, 0, 1, 0, 0, i)),
      blob: new Binary(Buffer.from([i % 256, 1, 2])),
      tags: ["a", `t${i % 5}`],
      address: { city: "Jakarta", geo: { lat: -6.2, lng: 106.8 }, zip: i % 3 ? "10110" : undefined },
      items: [{ sku: `S${i}`, qty: 1 }, { sku: "X", qty: 2 }],
      ...(i % 10 === 0 ? { rare: "ada" } : {}),
      emoji: "😀é\n\"'\\",
    }))
    await db.collection<any>("people").insertMany(docs)
    await db.collection<any>("people").createIndex({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: "string" } } })
    await db.collection<any>("kosong").insertOne({ _id: 1 })
    await db.collection<any>("kosong").deleteOne({ _id: 1 })
    return "2.500 dok di people, koleksi kosong dibuat"
  })

  let tables: Awaited<ReturnType<typeof conn.introspect>> = []
  await step("introspect: koleksi dan tipe kolom", async () => {
    tables = await conn.introspect()
    const p = tables.find((t) => t.name === "people")
    check(p, "koleksi people tidak ditemukan")
    check(tables.some((t) => t.name === "kosong"), "koleksi kosong tidak ditemukan")
    console.table(p.columns.map((c) => ({ kolom: c.name, tipe: c.type, nullable: c.nullable })))
    check(p.primaryKey[0] === "_id", "PK harus _id")
    return `${tables.length} koleksi, ${p.columns.length} kolom, estimasi ${p.estimatedRows}`
  })

  await step("prasyarat CDC", async () => {
    const checks = await conn.checkPrerequisites(tables.filter((t) => t.name === "people"), true)
    for (const c of checks) console.log(`   ${c.ok ? "ok " : "GAGAL"} [${c.severity}] ${c.label}: ${c.detail}`)
    check(checks.every((c) => c.ok || c.severity !== "error"), "ada prasyarat error")
    return `${checks.length} pemeriksaan`
  })

  await step("snapshot: baca semua dokumen, hitungan dan urutan tepat", async () => {
    const people = tables.find((t) => t.name === "people")!
    const reader = await conn.openTableReader(people, ["_id"], { consistent: true })
    check(reader.point, "snapshot point kosong (operationTime)")
    const chunks: ChunkState[] = await conn.planChunks()
    let n = 0
    const seen = new Set<string>()
    await reader.readChunk(chunks[0], 500, async (rows) => {
      n += rows.length
      for (const r of rows) seen.add(String(r._id))
    }, new AbortController().signal)
    await reader.close()
    check(n === 2500, `terbaca ${n} dari 2500`)
    check(seen.size === 2500, "ada _id ganda")
    return `${n} dokumen`
  })

  await step("resume snapshot dari lastKey", async () => {
    const people = tables.find((t) => t.name === "people")!
    const reader = await conn.openTableReader(people, ["_id"], { consistent: false })
    let n = 0
    const chunk: ChunkState = { id: "c0", lower: null, upper: null, lastKey: [1000], done: false, rowsRead: 0 }
    await reader.readChunk(chunk, 300, async (rows) => void (n += rows.length), new AbortController().signal)
    await reader.close()
    // _id campuran (ObjectId lebih besar dari angka di urutan BSON): hanya cek tidak 0 dan kurang dari total
    check(n > 0 && n < 2500, `resume membaca ${n}`)
    return `${n} dokumen setelah _id=1000`
  })

  await step("CDC: insert, update, delete, replace tertangkap berurutan", async () => {
    const people = tables.find((t) => t.name === "people")!
    const { start } = await conn.prepareCdc({ resources: {} })
    const got: CdcTransaction[] = []
    const stream = await conn.streamChanges({ from: start, tables: [people], resources: {}, onTransaction: async (tx) => void got.push(tx) })
    const coll = db.collection<any>("people")
    await coll.insertOne({ _id: 100001, name: "baru", email: "baru@contoh.id" })
    await coll.updateOne({ _id: 100001 }, { $set: { name: "diubah", "address.city": "Bandung" } })
    await coll.replaceOne({ _id: 100001 }, { name: "diganti", email: "baru@contoh.id" })
    await coll.deleteOne({ _id: 100001 })
    const t0 = Date.now()
    while (got.length < 4 && Date.now() - t0 < 20_000) await new Promise((r) => setTimeout(r, 200))
    await stream.stop()
    const ops = got.flatMap((g) => g.events.map((e) => e.op))
    check(ops.join(",") === "insert,update,update,delete", `urutan event: ${ops.join(",")}`)
    const last = got[got.length - 1]
    check(last.position.token, "tidak ada resume token")
    return `event: ${ops.join(" → ")}`
  })

  await step("CDC: lanjut dari resume token tanpa kehilangan event saat 'mati'", async () => {
    const people = tables.find((t) => t.name === "people")!
    const { start } = await conn.prepareCdc({ resources: {} })
    const a: CdcTransaction[] = []
    const s1 = await conn.streamChanges({ from: start, tables: [people], resources: {}, onTransaction: async (tx) => void a.push(tx) })
    await db.collection<any>("people").insertOne({ _id: 200001, name: "satu" })
    const t0 = Date.now()
    // startAtOperationTime bersifat inklusif: event terakhir dari langkah sebelumnya (delete) bisa ikut terkirim
    // ulang di awal stream. Karena itu cari event 200001 secara spesifik, bukan menganggap event pertama = 200001.
    const first = () => a.find((x) => String(x.events[0].key?._id) === "200001")
    while (!first() && Date.now() - t0 < 15_000) await new Promise((r) => setTimeout(r, 200))
    await s1.stop()
    const ev1 = first()
    check(Boolean(ev1), "event pertama (200001) tidak tertangkap")
    await db.collection<any>("people").insertOne({ _id: 200002, name: "dua (saat konsumer mati)" })
    const b: CdcTransaction[] = []
    const s2 = await conn.streamChanges({ from: ev1!.position, tables: [people], resources: {}, onTransaction: async (tx) => void b.push(tx) })
    const t1 = Date.now()
    while (!b.length && Date.now() - t1 < 15_000) await new Promise((r) => setTimeout(r, 200))
    await s2.stop()
    const tok = (p: unknown) => String((p as { token?: { _data?: unknown } })?.token?._data ?? "?")
    check(
      b.length === 1 && String(b[0].events[0].after?._id) === "200002",
      `setelah resume: ${JSON.stringify(b.map((x) => x.events[0].key))} | resume dari ${tok(ev1!.position)} | token diterima: ${b
        .map((x) => tok(x.position))
        .join(", ")}`
    )
    return "event kedua diterima setelah resume"
  })

  await step("target: ensureTables, tulis, ubah, hapus, hitung", async () => {
    const plan: TargetTablePlan = { id: `${dbName}.hasil`, kind: "collection", namespace: dbName, name: "hasil", columns: [], primaryKey: ["_id"], indexes: [{ name: "u_email", fields: ["email"], unique: true }], action: "create" }
    console.log("   DDL:", (await conn.describeEnsure([plan])).join(" | "))
    await conn.ensureTables([plan])
    await conn.write([
      { kind: "insertDoc", table: "hasil", doc: { _id: 1, email: "a@x.id", n: 1 } },
      { kind: "insertDoc", table: "hasil", doc: { _id: 2, email: "b@x.id", n: 2 } },
      { kind: "replaceDoc", table: "hasil", id: 2, doc: { _id: 2, email: "b@x.id", n: 22 } },
      { kind: "setFields", table: "hasil", id: 1, fields: { n: 11, extra: true }, unset: [] },
      { kind: "deleteDoc", table: "hasil", id: 99 },
    ])
    check((await conn.countRows(plan)) === 2, "jumlah target salah")
    const rows = await conn.readTargetByKeys(plan, ["_id"], [{ _id: 1 }, { _id: 2 }])
    // the connector keeps BSON wrappers (Int32/Long), so compare as numbers
    const n = (id: number) => Number(rows.find((r) => Number(r._id) === id)?.n)
    check(n(1) === 11 && n(2) === 22, `isi: ${JSON.stringify(rows)}`)
    // unique index harus ditegakkan
    let dup = false
    try {
      await conn.write([{ kind: "insertDoc", table: "hasil", doc: { _id: 3, email: "a@x.id" } }])
    } catch {
      dup = true
    }
    check(dup, "unique index tidak menolak duplikat")
    await conn.clearTable(plan)
    check((await conn.countRows(plan)) === 0, "clearTable gagal")
    return "ok"
  })

  await step("target: embed array & objek (induk + anak)", async () => {
    await conn.write([
      { kind: "insertDoc", table: "induk", doc: { _id: 1, nama: "induk" } },
      { kind: "embedArrayUpsert", table: "induk", parentId: 1, field: "baris", elementKey: { line: 1 }, element: { line: 1, sku: "A" }, pullFirst: false },
      { kind: "embedArrayUpsert", table: "induk", parentId: 1, field: "baris", elementKey: { line: 2 }, element: { line: 2, sku: "B" }, pullFirst: false },
      { kind: "embedArrayUpsert", table: "induk", parentId: 1, field: "baris", elementKey: { line: 1 }, element: { line: 1, sku: "A2" }, pullFirst: true },
      { kind: "embedArrayPull", table: "induk", field: "baris", elementKey: { line: 2 } },
    ])
    const doc = await db.collection<any>("induk").findOne({ _id: 1 })
    check(JSON.stringify(doc?.baris) === JSON.stringify([{ line: 1, sku: "A2" }]), `hasil embed: ${JSON.stringify(doc?.baris)}`)
    return "ok"
  })

  await step("beban: 100.000 dokumen dibaca dalam batch 1.000", async () => {
    const big = db.collection<any>("besar")
    for (let b = 0; b < 100; b++) await big.insertMany(Array.from({ length: 1000 }, (_, i) => ({ _id: b * 1000 + i, v: "x".repeat(50), n: i })))
    const t = (await conn.introspect()).find((x) => x.name === "besar")!
    const reader = await conn.openTableReader(t, ["_id"], { consistent: true })
    let n = 0
    const t0 = Date.now()
    await reader.readChunk((await conn.planChunks())[0], 1000, async (rows) => void (n += rows.length), new AbortController().signal)
    await reader.close()
    check(n === 100000, `terbaca ${n}`)
    return `${n} dok, ${Math.round(n / ((Date.now() - t0) / 1000))} dok/detik`
  })
}

main()
  .catch((err) => console.error("FATAL", err))
  .finally(async () => {
    try {
      await raw.db(dbName).dropDatabase()
      console.log(`\nDatabase uji ${dbName} dihapus.`)
    } catch (err) {
      console.log(`PERINGATAN: gagal menghapus ${dbName}: ${(err as Error).message}`)
    }
    await raw.close().catch(() => {})
    await conn.close().catch(() => {})
    const fail = results.filter((r) => !r.ok)
    console.log(`\n${results.length - fail.length}/${results.length} langkah lolos`)
    for (const f of fail) console.log(`  GAGAL: ${f.name} → ${f.detail}`)
    process.exit(fail.length ? 1 : 0)
  })
