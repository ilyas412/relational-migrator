// Gladi migrasi di Portage terpasang (API produksi :4000), satu arah per pemanggilan:
//   npx tsx gladi.mts <n> <sumber> <target> <berkas-hasil.json>
// sumber: my|pg|sql|ora|mg, target: pg|my. Database/schema rm_gladi_<n>; koneksi/pipeline/job "gladi-<n>-…".
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync, appendFileSync } from "node:fs"
import pg from "pg"
import mysql from "mysql2/promise"
import { MongoClient } from "mongodb"
import * as HP from "../test/integration/helpers.ts"

type E = "my" | "pg" | "sql" | "ora" | "mg"
const [N, SRC, TGT, OUT] = [process.argv[2], process.argv[3] as E, process.argv[4] as E, process.argv[5]]
const DB = `rm_gladi_${N}`
const ORA_SCHEMA = DB.toUpperCase()
const API = "http://127.0.0.1:4000"
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const T0 = Date.now()
const el = () => `${Math.round((Date.now() - T0) / 1000)}s`
const LOG = OUT.replace(/\.json$/, ".log")
const say = (s: string) => { const l = `[gladi-${N} ${el()}] ${s}`; console.log(l); appendFileSync(LOG, l + "\n") }
const res: any = { gladi: Number(N), arah: `${SRC}→${TGT}`, langkah: {}, catatan: [] as string[], mulai: new Date().toISOString() }
const note = (s: string) => { res.catatan.push(s); say(`CATATAN: ${s}`) }
const PGPW = readFileSync(process.env.HOME + "/.pgpass", "utf8").split("\n")[0].split(":")[4]
const TABLES = ["pelanggan", "produk", "pesanan", "item_pesanan"]
const SIZE = { pelanggan: 10_000, produk: 2_000, pesanan: 30_000, item_pesanan: 60_000 }

// ---------- API produksi ----------
let cookie = ""
async function api(method: string, url: string, body?: unknown): Promise<any> {
  // POST/DELETE tanpa isi tetap mengirim {} karena API menolak body kosong dengan content-type JSON
  const r = await fetch(API + url, { method, headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body ?? {}), ...(method === "GET" ? { body: undefined } : {}) })
  const sc = r.headers.getSetCookie?.() ?? []
  if (sc.length) cookie = sc.map((c) => c.split(";")[0]).join("; ")
  const t = await r.text()
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status}: ${t.slice(0, 600)}`)
  return t ? JSON.parse(t) : null
}

// ---------- adaptor database ----------
interface Side {
  e: E
  conf: any
  ns: string
  key: (t: string) => string
  sql?: (q: string, p?: any[]) => Promise<any[]>
  many?: (q: string, rows: any[][]) => Promise<void>
  close: () => Promise<void>
}
const mongoUri = () => readFileSync(process.env.HOME + "/mongo-rm.uri", "utf8").trim()
let mongo: MongoClient | null = null
async function mg() { if (!mongo) { mongo = new MongoClient(mongoUri(), { promoteLongs: true }); await mongo.connect() } return mongo.db(DB) }

async function makeSide(e: E, role: "src" | "tgt"): Promise<Side> {
  if (e === "pg") {
    await HP.dropTestSlots([DB]).catch(() => {})
    await HP.recreatePgDb(DB)
    const pool = new pg.Pool({ host: "127.0.0.1", port: 5432, user: "postgres", password: PGPW, database: DB, max: 4 })
    pool.on("error", () => {})
    return { e, ns: "public", key: (t) => `public.${t}`, conf: { type: "postgresql", host: "127.0.0.1", port: 5432, database: DB, username: "postgres", password: PGPW, options: {} },
      sql: async (q, p = []) => (await pool.query(q, p)).rows, close: () => pool.end() }
  }
  if (e === "my") {
    await HP.recreateMyDb(DB)
    const pool = mysql.createPool({ host: "127.0.0.1", port: 3306, user: "root", password: "rootpw", database: DB, connectionLimit: 4, multipleStatements: true, dateStrings: false, decimalNumbers: false, supportBigNumbers: true, bigNumberStrings: true })
    return { e, ns: DB, key: (t) => `${DB}.${t}`, conf: { type: "mysql", host: "127.0.0.1", port: 3306, database: DB, username: "root", password: "rootpw", options: {} },
      sql: async (q, p = []) => (await pool.query(q, p))[0] as any[], close: () => pool.end() }
  }
  if (e === "sql") {
    const H = await import("../test/integration/sqlserver-helpers.ts")
    await H.recreateMsDb(DB)
    const msql = (await import("mssql")).default
    const a = H.parseSqlServerUrl(process.env.SQLSERVER_ADMIN_URL!)
    const pool = new msql.ConnectionPool({ server: a.host, port: a.port, user: a.user, password: a.password, database: DB, options: { encrypt: true, trustServerCertificate: true }, requestTimeout: 300_000, pool: { max: 4 } })
    pool.on("error", () => {})
    await pool.connect()
    return { e, ns: "dbo", key: (t) => `dbo.${t}`, conf: H.sqlServerConfig(DB),
      sql: async (q) => (await pool.request().query(q)).recordset ?? [], close: () => pool.close() }
  }
  if (e === "ora") {
    const H = await import("../test/integration/oracle-helpers.ts")
    const owner = await H.recreateOraSchema(ORA_SCHEMA)
    await H.oraAdmin((c) => c.execute(`GRANT CREATE SEQUENCE TO ${ORA_SCHEMA}`))
    const oracledb = (await import("oracledb")).default
    const pool = await oracledb.createPool({ user: owner.username!, password: owner.password!, connectString: `${owner.host}:${owner.port}/${owner.database}`, poolMax: 4 })
    return { e, ns: ORA_SCHEMA, key: (t) => `${ORA_SCHEMA}.${t.toUpperCase()}`, conf: H.oracleConfig({}, { options: { ...H.oracleConfig().options, schemas: [ORA_SCHEMA] } }),
      sql: async (q, p = []) => { const c = await pool.getConnection(); try { const r = await c.execute(q, p, { outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit: true }); return (r.rows ?? []) as any[] } finally { await c.close() } },
      many: async (q, rows) => { const c = await pool.getConnection(); try { await c.executeMany(q, rows, { autoCommit: true }) } finally { await c.close() } },
      close: () => pool.close(0) }
  }
  // mg
  const d = await mg()
  await d.dropDatabase()
  const m = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@([^/?]*)(.*)$/.exec(mongoUri())!
  const [u, p] = m[2].split(":")
  return { e, ns: DB, key: (t) => `${DB}.${t}`, conf: { type: "mongodb", host: m[3].split(",")[0].split(":")[0], port: 27017, database: DB, username: decodeURIComponent(u), password: decodeURIComponent(p ?? ""), options: { uri: m[1] + m[3] + m[4] } },
    close: async () => {} }
}

// ---------- skema dan data toko ----------
function ddl(e: E): string[] {
  const id = { pg: "bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY", my: "BIGINT AUTO_INCREMENT PRIMARY KEY", sql: "BIGINT IDENTITY(1,1) PRIMARY KEY", ora: "NUMBER(19) GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY" }[e as "pg"]
  const ts = { pg: "timestamp(3) NOT NULL DEFAULT now()", my: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)", sql: "DATETIME2(3) NOT NULL DEFAULT SYSDATETIME()", ora: "TIMESTAMP(3) DEFAULT SYSTIMESTAMP NOT NULL" }[e as "pg"]
  const vc = (n: number) => (e === "sql" ? `NVARCHAR(${n})` : e === "ora" ? `VARCHAR2(${n} CHAR)` : `VARCHAR(${n})`)
  const num = (p: number) => (e === "ora" ? `NUMBER(${p},2)` : `DECIMAL(${p},2)`)
  const int = e === "ora" ? "NUMBER(10)" : "INT"
  const big = e === "ora" ? "NUMBER(19)" : "BIGINT"
  return [
    `CREATE TABLE pelanggan (id ${id}, email ${vc(120)} NOT NULL UNIQUE, nama ${vc(100)} NOT NULL, kota ${vc(60)}, dibuat ${ts})`,
    `CREATE TABLE produk (id ${id}, sku ${vc(30)} NOT NULL UNIQUE, nama ${vc(120)} NOT NULL, harga ${num(12)} NOT NULL, stok ${int} DEFAULT 0 NOT NULL)`,
    `CREATE TABLE pesanan (id ${id}, pelanggan_id ${big} NOT NULL REFERENCES pelanggan(id), tanggal ${ts}, status ${vc(20)} DEFAULT 'baru' NOT NULL, total ${num(14)} DEFAULT 0 NOT NULL)`,
    `CREATE TABLE item_pesanan (id ${id}, pesanan_id ${big} NOT NULL REFERENCES pesanan(id), produk_id ${big} NOT NULL REFERENCES produk(id), qty ${int} NOT NULL, harga ${num(12)} NOT NULL)`,
  ]
}
const KOTA = ["Jakarta", "Bandung", "Surabaya", "Medan", "Makassar", "Denpasar", "Yogyakarta", null]
const rnd = (n: number) => 1 + Math.floor(Math.random() * n)
const seedRow = {
  pelanggan: (i: number) => ({ email: `pelanggan${i}@toko.id`, nama: `Pelanggan ${i} 'Ñ'`, kota: KOTA[i % KOTA.length] }),
  produk: (i: number) => ({ sku: `SKU-${String(i).padStart(6, "0")}`, nama: `Produk ${i} ✓`, harga: ((i * 7919) % 990000 / 100 + 1).toFixed(2), stok: i % 500 }),
  pesanan: (i: number) => ({ pelanggan_id: 1 + ((i * 31) % SIZE.pelanggan), status: ["baru", "dibayar", "dikirim", "selesai"][i % 4], total: ((i * 104729) % 5000000 / 100).toFixed(2) }),
  item_pesanan: (i: number) => ({ pesanan_id: 1 + (i % SIZE.pesanan), produk_id: 1 + ((i * 13) % SIZE.produk), qty: 1 + (i % 5), harga: ((i * 7919) % 990000 / 100 + 1).toFixed(2) }),
}
const lit = (e: E, v: unknown) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : (e === "sql" ? "N" : "") + `'${String(v).replace(/'/g, "''")}'`)

async function seed(S: Side) {
  if (S.e === "mg") {
    const d = await mg()
    for (const t of TABLES) await d.createCollection(t)
    await d.collection("pelanggan").createIndex({ email: 1 }, { unique: true })
    await d.collection("produk").createIndex({ sku: 1 }, { unique: true })
    const now = new Date()
    for (const t of TABLES) {
      for (let i = 1; i <= SIZE[t as keyof typeof SIZE]; i += 2000) {
        const docs = []
        for (let k = i; k < Math.min(i + 2000, SIZE[t as keyof typeof SIZE] + 1); k++) {
          const r: any = { _id: k, ...seedRow[t as keyof typeof seedRow](k) }
          if (r.harga) r.harga = Number(r.harga)
          if (r.total) r.total = Number(r.total)
          if (t === "pelanggan") r.dibuat = now
          if (t === "pesanan") r.tanggal = now
          docs.push(r)
        }
        await d.collection(t).insertMany(docs)
      }
    }
    return
  }
  for (const q of ddl(S.e)) await S.sql!(q)
  if (S.e === "ora") {
    const H = await import("../test/integration/oracle-helpers.ts")
    for (const t of TABLES) await H.oraSupplemental(ORA_SCHEMA, t.toUpperCase())
  }
  if (S.e === "sql") {
    const H = await import("../test/integration/sqlserver-helpers.ts")
    for (const t of TABLES) await H.enableTableCdc(DB, "dbo", t)
  }
  for (const t of TABLES) {
    const n = SIZE[t as keyof typeof SIZE]
    const batch = S.e === "sql" ? 1000 : S.e === "ora" ? 500 : 2000
    for (let i = 1; i <= n; i += batch) {
      const rows = []
      for (let k = i; k < Math.min(i + batch, n + 1); k++) rows.push(seedRow[t as keyof typeof seedRow](k))
      const cols = Object.keys(rows[0])
      if (S.e === "ora") {
        // INSERT ALL memberi id identity yang sama untuk semua baris satu pernyataan: executeMany
        await S.many!(`INSERT INTO ${t} (${cols.join(", ")}) VALUES (${cols.map((_, k) => `:${k + 1}`).join(", ")})`, rows.map((r: any) => cols.map((c) => (c === "harga" || c === "total" ? Number(r[c]) : r[c]))))
      } else await S.sql!(`INSERT INTO ${t} (${cols.join(", ")}) VALUES ${rows.map((r: any) => `(${cols.map((c) => lit(S.e, r[c])).join(", ")})`).join(", ")}`)
    }
  }
  // identity mulai sesudah data awal (diisi tanpa id: 1..n berurutan); dicek
  for (const t of TABLES) {
    const r = await S.sql!(`SELECT COUNT(*) AS n, MAX(id) AS m FROM ${t}`)
    const row = Object.fromEntries(Object.entries(r[0]).map(([k, v]) => [k.toLowerCase(), Number(v)]))
    if (row.n !== row.m) note(`data awal ${t}: ${row.n} baris tetapi id maksimum ${row.m}`)
  }
}

// ---------- aplikasi toko ----------
interface Names { t: (t: string) => string; c: (t: string, c: string) => string }
const plain: Names = { t: (t) => t, c: (_t, c) => c }
function toko(e: E, names: Names, idMode: "db" | "app", label: string) {
  const stats = { ops: 0, galat: 0, contohGalat: [] as string[], idBaru: {} as Record<string, number[]> }
  let stop = false
  let side: Side | null = null
  const q = (s: string) => side!.sql!(s)
  const T = (t: string) => names.t(t)
  const C = (t: string, c: string) => names.c(t, c)
  const counters: Record<string, number> = {}
  const nextId = async (t: string) => {
    if (counters[t] === undefined) {
      if (e === "mg") counters[t] = Number((await (await mg()).collection(t).find().sort({ _id: -1 }).limit(1).toArray())[0]?._id ?? 0)
      else counters[t] = Number(Object.values((await q(`SELECT MAX(${C(t, "id")}) AS m FROM ${T(t)}`))[0])[0] ?? 0)
    }
    return ++counters[t]
  }
  const remember = (t: string, id: number) => { (stats.idBaru[t] ??= []).push(id) }
  async function insert(t: string, row: Record<string, unknown>): Promise<number> {
    if (e === "mg") { const id = await nextId(t); await (await mg()).collection(t).insertOne({ _id: id, ...row } as any); remember(t, id); return id }
    let r = { ...row }
    if (idMode === "app") r = { id: await nextId(t), ...r }
    const cols = Object.keys(r)
    const list = cols.map((c) => C(t, c)).join(", ")
    const vals = cols.map((c) => lit(e, (r as any)[c])).join(", ")
    let id: number
    if (idMode === "app") { await q(`INSERT INTO ${T(t)} (${list}) VALUES (${vals})`); id = Number(r.id) }
    else if (e === "pg") id = Number((await q(`INSERT INTO ${T(t)} (${list}) VALUES (${vals}) RETURNING ${C(t, "id")} AS id`))[0].id)
    else if (e === "my") id = Number(((await q(`INSERT INTO ${T(t)} (${list}) VALUES (${vals})`)) as any).insertId)
    else if (e === "sql") id = Number((await q(`INSERT INTO ${T(t)} (${list}) OUTPUT INSERTED.id AS id VALUES (${vals})`))[0].id)
    else {
      await q(`INSERT INTO ${T(t)} (${list}) VALUES (${vals})`)
      id = Number(Object.values((await q(`SELECT MAX(id) AS m FROM ${T(t)}`))[0])[0])
    }
    remember(t, id)
    return id
  }
  async function update(t: string, id: number, set: Record<string, unknown>) {
    if (e === "mg") return void (await (await mg()).collection(t).updateOne({ _id: id } as any, { $set: set }))
    await q(`UPDATE ${T(t)} SET ${Object.entries(set).map(([c, v]) => `${C(t, c)} = ${lit(e, v)}`).join(", ")} WHERE ${C(t, "id")} = ${id}`)
  }
  async function del(t: string, where: string, id: number) {
    if (e === "mg") return void (await (await mg()).collection(t).deleteMany({ [where === "id" ? "_id" : where]: id } as any))
    await q(`DELETE FROM ${T(t)} WHERE ${C(t, where)} = ${id}`)
  }
  const extra = (t: string) => (e === "mg" || idMode === "app" ? (t === "pelanggan" ? { dibuat: e === "mg" ? new Date() : undefined } : t === "pesanan" ? { tanggal: e === "mg" ? new Date() : undefined, status: "baru" } : t === "produk" ? { stok: 0 } : {}) : {})
  const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
  const mine: number[] = []
  async function tick() {
    const x = Math.random()
    if (x < 0.25) await insert("pelanggan", clean({ email: `baru-${label}-${Date.now()}-${rnd(1e9)}@toko.id`, nama: `Baru ${rnd(1e6)}`, kota: KOTA[rnd(7)], ...extra("pelanggan") }))
    else if (x < 0.6) {
      const pid = await insert("pesanan", clean({ pelanggan_id: rnd(SIZE.pelanggan), total: 0, ...extra("pesanan") }))
      let total = 0
      for (let k = 0; k < rnd(3); k++) {
        const h = Number((rnd(99999) / 100).toFixed(2)), n = rnd(4)
        total += h * n
        await insert("item_pesanan", { pesanan_id: pid, produk_id: rnd(SIZE.produk), qty: n, harga: e === "mg" ? h : h.toFixed(2) })
      }
      await update("pesanan", pid, { total: e === "mg" ? Number(total.toFixed(2)) : total.toFixed(2) })
      mine.push(pid)
    } else if (x < 0.75) await update("produk", rnd(SIZE.produk), { stok: rnd(900), harga: e === "mg" ? Number((rnd(99999) / 100).toFixed(2)) : (rnd(99999) / 100).toFixed(2) })
    else if (x < 0.9) await update("pesanan", rnd(SIZE.pesanan), { status: ["dibayar", "dikirim", "selesai", "batal"][rnd(4) - 1] })
    else {
      const pid = mine.length > 5 ? mine.splice(rnd(mine.length) - 1, 1)[0] : rnd(SIZE.pesanan)
      await del("item_pesanan", "pesanan_id", pid)
      await del("pesanan", "id", pid)
    }
  }
  return {
    stats,
    async start(s: Side | null, rate = 12) {
      side = s
      ;(async () => {
        while (!stop) {
          const t0 = Date.now()
          try { await tick(); stats.ops++ } catch (err) { stats.galat++; if (stats.contohGalat.length < 5) stats.contohGalat.push(String((err as Error).message).slice(0, 300)) }
          await sleep(Math.max(0, 1000 / rate - (Date.now() - t0)))
        }
      })()
    },
    async halt() { stop = true; await sleep(1500) },
  }
}

// ---------- pembacaan langsung dan checksum ----------
const MONEY = new Set(["harga", "total"])
const INTS = new Set(["id", "pelanggan_id", "pesanan_id", "produk_id", "qty", "stok"])
/** bentuk pembanding per kolom: uang 2 desimal, bilangan bulat tanpa desimal, tanggal ms epoch (proses berjalan dengan TZ=UTC) */
function norm(v: unknown, col: string): string | null {
  if (v === null || v === undefined) return null
  if (v instanceof Date) return String(v.getTime())
  if (MONEY.has(col)) return Number(String(v)).toFixed(2)
  if (INTS.has(col)) return BigInt(String(v).replace(/\.0+$/, "")).toString()
  return String(v)
}
const COLS: Record<string, string[]> = {
  pelanggan: ["id", "email", "nama", "kota", "dibuat"],
  produk: ["id", "sku", "nama", "harga", "stok"],
  pesanan: ["id", "pelanggan_id", "tanggal", "status", "total"],
  item_pesanan: ["id", "pesanan_id", "produk_id", "qty", "harga"],
}
async function readTable(s: Side, t: string, names: Names): Promise<string[][]> {
  if (s.e === "mg") {
    const docs = await (await mg()).collection(t).find().sort({ _id: 1 }).toArray()
    return docs.map((d: any) => COLS[t].map((c) => norm(c === "id" ? d._id : d[c], c)) as string[])
  }
  const cols = COLS[t].map((c) => `${names.c(t, c)} AS ${s.e === "ora" ? `"${c}"` : c}`).join(", ")
  const rows = await s.sql!(`SELECT ${cols} FROM ${names.t(t)} ORDER BY ${names.c(t, "id")}`)
  return rows.map((r: any) => COLS[t].map((c) => norm(r[c] ?? r[c.toUpperCase()], c)) as string[])
}
async function compare(S: Side, Tg: Side, tn: Names) {
  const out: any[] = []
  for (const t of TABLES) {
    const a = await readTable(S, t, plain)
    const b = await readTable(Tg, t, tn)
    const h = (rows: string[][]) => createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 16)
    const byIdA = new Map(a.map((r) => [r[0], JSON.stringify(r)]))
    const byIdB = new Map(b.map((r) => [r[0], JSON.stringify(r)]))
    const diff: string[] = []
    for (const [id, r] of byIdA) if (byIdB.get(id) !== r) diff.push(`sumber ${r} | target ${byIdB.get(id) ?? "(tidak ada)"}`)
    for (const [id, r] of byIdB) if (!byIdA.has(id)) diff.push(`hanya di target ${r}`)
    out.push({ tabel: t, sumber: a.length, target: b.length, checksumSumber: h(a), checksumTarget: h(b), sama: !diff.length, selisih: diff.length, contoh: diff.slice(0, 3) })
  }
  return out
}

// ---------- jalannya gladi ----------
let ok = true
const fail = (s: string) => { ok = false; say(`GAGAL: ${s}`); throw new Error(s) }
let jobId = ""
let maxLag = 0
async function job() { return (await api("GET", `/api/jobs/${jobId}`)).job }
async function until(pred: (j: any) => boolean, ms: number, label: string) {
  const t0 = Date.now(); let j: any
  while (Date.now() - t0 < ms) {
    j = await job().catch(() => null)
    if (j?.lagMs != null) maxLag = Math.max(maxLag, Number(j.lagMs))
    if (j && pred(j)) return j
    if (j && ["failed", "cancelled"].includes(j.status)) fail(`${label}: job ${j.status}: ${j.error ?? ""}`)
    await sleep(2000)
  }
  fail(`timeout ${label}: status=${j?.status} lag=${j?.lagMs} err=${j?.error ?? ""}`)
}
const step = async (name: string, fn: () => Promise<any>) => {
  const t0 = Date.now()
  say(`mulai: ${name}`)
  try { const r = await fn(); res.langkah[name] = { detik: Math.round((Date.now() - t0) / 1000), ...(r ?? {}) }; say(`selesai: ${name} ${JSON.stringify(r ?? {}).slice(0, 400)}`) }
  catch (e) { res.langkah[name] = { detik: Math.round((Date.now() - t0) / 1000), galat: String((e as Error).message).slice(0, 1500) }; throw e }
}

let S!: Side, Tg!: Side
let app: ReturnType<typeof toko> | null = null
try {
  const s = readFileSync(process.env.HOME + "/rahasia.txt", "utf8").split("\n")
  const g = (k: string) => s.find((l) => l.startsWith(k + "="))?.slice(k.length + 1).trim()
  await api("POST", "/api/auth/login", { email: g("app_admin_email"), password: g("app_admin_password") })
  const list = await api("GET", "/api/jobs")
  const pref0 = new RegExp(`^gladi-${N}(-|$)`)
  const aktif0 = ((Array.isArray(list) ? list : list.jobs ?? list.items ?? []) as any[]).filter((j: any) => ["running", "queued", "paused"].includes(j.status))
  for (const j of aktif0.filter((j) => pref0.test(j.name))) {
    await api("POST", `/api/jobs/${j.id}/stop`)
    for (let k = 0; k < 60 && ["running", "queued", "paused"].includes((await api("GET", `/api/jobs/${j.id}`)).job.status); k++) await sleep(2000)
    note(`job ${j.name} dari run sebelumnya masih aktif: dihentikan`)
  }
  const aktif = aktif0.filter((j) => !pref0.test(j.name))
  if (aktif.length) fail(`ada job produksi aktif: ${aktif.map((j: any) => j.name).join(", ")}`)
  // sisa run gladi ini yang gagal sebelumnya (objek bernama gladi-<n>) dihapus lewat API agar nama tidak ganda
  const pref = new RegExp(`^gladi-${N}(-|$)`)
  const all = (x: any, k: string) => (Array.isArray(x) ? x : x[k] ?? x.items ?? []) as any[]
  const old = { jobs: all(list, "jobs").filter((j) => pref.test(j.name)), pipes: all(await api("GET", "/api/pipelines"), "pipelines").filter((p) => pref.test(p.name)), conns: all(await api("GET", "/api/connections"), "connections").filter((c) => pref.test(c.name)) }
  for (const j of old.jobs) await api("DELETE", `/api/jobs/${j.id}`)
  for (const p of old.pipes) await api("DELETE", `/api/pipelines/${p.id}`)
  for (const c of old.conns) await api("DELETE", `/api/connections/${c.id}`)
  if (old.jobs.length + old.pipes.length + old.conns.length) note(`sisa run sebelumnya dihapus lewat API: ${old.jobs.length} job, ${old.pipes.length} pipeline, ${old.conns.length} koneksi`)

  await step("1-data-toko", async () => {
    S = await makeSide(SRC, "src")
    Tg = await makeSide(TGT, "tgt")
    await seed(S)
    return { baris: Object.values(SIZE).reduce((a, b) => a + b, 0) }
  })
  await step("2-aplikasi-toko-mulai", async () => {
    app = toko(SRC, plain, SRC === "mg" ? "app" : "db", `s${N}`)
    await app.start(S.e === "mg" ? null : S)
    await sleep(5000)
    if (app.stats.galat) fail(`aplikasi toko di sumber galat: ${app.stats.contohGalat.join(" | ")}`)
    return { ops: app.stats.ops }
  })
  let src = "", tgt = "", keys: string[] = []
  await step("3-prasyarat-dan-job", async () => {
    src = (await api("POST", "/api/connections", { name: `gladi-${N}-sumber`, ...S.conf, maxConcurrentJobs: 2 })).connection.id
    tgt = (await api("POST", "/api/connections", { name: `gladi-${N}-target`, ...Tg.conf, maxConcurrentJobs: 2 })).connection.id
    keys = TABLES.map((t) => S.key(t))
    const { checks } = await api("POST", `/api/connections/${src}/prerequisites`, { tables: keys, cdc: true })
    res.prasyarat = (checks as any[]).map((c) => ({ key: c.key, ok: c.ok, severity: c.severity, detail: String(c.detail ?? "").slice(0, 200) }))
    const blocking = (checks as any[]).filter((c) => !c.ok && c.severity === "error")
    if (blocking.length) fail(`prasyarat CDC belum terpenuhi: ${blocking.map((c) => `${c.key}: ${c.detail}`).join("; ")}`)
    for (const c of (checks as any[]).filter((c) => !c.ok)) note(`prasyarat ${c.key} (${c.severity}): ${String(c.detail).slice(0, 200)}`)
    const { definition } = await api("POST", "/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: keys, targetNamespace: Tg.ns })
    res.pemetaan = definition.tables.map((d: any) => ({ sumber: d.source, target: `${d.target.namespace ?? ""}.${d.target.name}`, kolom: d.columns.map((c: any) => `${c.source}→${c.target}:${c.targetType ?? c.type ?? ""}`) }))
    const pipeline = (await api("POST", "/api/pipelines", { name: `gladi-${N}`, sourceConnectionId: src, targetConnectionId: tgt, definition })).pipeline.id
    jobId = (await api("POST", "/api/jobs", { name: `gladi-${N}`, pipelineId: pipeline, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })).job.id
    res.jobId = jobId
    // nama tabel/kolom di target menurut pemetaan
    const tmap = new Map<string, any>()
    for (const t of TABLES) tmap.set(t, definition.tables.find((d: any) => d.source.toLowerCase() === S.key(t).toLowerCase()))
    const qi = (x: string) => (Tg.e === "my" ? `\`${x}\`` : `"${x}"`)
    ;(globalThis as any).TN = {
      t: (t: string) => { const d = tmap.get(t); return `${qi(d.target.namespace ?? Tg.ns)}.${qi(d.target.name)}` },
      c: (t: string, c: string) => { const d = tmap.get(t); const src = SRC === "mg" && c === "id" ? "_id" : SRC === "ora" ? c.toUpperCase() : c; const m = d.columns.find((x: any) => x.source === src); if (!m) throw new Error(`kolom ${t}.${c} tidak dipetakan`); return qi(m.target) },
    } as Names
    const j = await until((j) => j.status === "running" && !!j.snapshotCompletedAt, 1_800_000, "snapshot")
    const t1 = Date.now()
    await until((j) => j.lagMs != null && j.lagMs < 5000, 900_000, "lag mendekati 0")
    return { job: jobId, snapshotSelesai: j.snapshotCompletedAt, detikSampaiLagKecil: Math.round((Date.now() - t1) / 1000), prasyaratTidakOk: (checks as any[]).filter((c) => !c.ok).length }
  })
  await step("4-putus-koneksi-target", async () => {
    await sleep(15_000)
    let n = 0
    if (Tg.e === "pg") n = Number((await HP.pgAdmin((c) => c.query("SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE datname = $1 AND application_name = 'universal-db-migrator'", [DB]), "postgres")).rows[0].n)
    else n = await HP.myAdmin(async (c) => {
      const [rows] = (await c.query("SELECT ID AS id FROM information_schema.PROCESSLIST WHERE DB = ? AND ID <> CONNECTION_ID() AND COMMAND <> 'Daemon'", [DB])) as any
      let k = 0
      for (const r of rows) await c.query(`KILL ${Number(r.id)}`).then(() => k++, () => {})
      return k
    })
    note(`target tidak di-restart (server yang sama dengan database metadata produksi); ${n} sesi database milik job di target diputus`)
    if (!n) note("tidak ada sesi job di target saat pemutusan (penulis sedang tidak memegang koneksi)")
    await sleep(20_000)
    const j = await until((j) => j.status === "running" && j.lagMs != null && j.lagMs < 10_000, 900_000, "pulih setelah putus")
    const logs = ((await api("GET", `/api/jobs/${jobId}/logs?limit=200`)).logs ?? []).map((l: any) => String(l.message))
    return { sesiDiputus: n, pesanGangguan: logs.filter((m: string) => /terputus|gangguan|Menyambung/.test(m)).slice(0, 3), status: j.status }
  })
  await step("5-selesai-dan-validasi-full", async () => {
    await app!.halt()
    const st = { ...app!.stats, idBaru: undefined }
    res.aplikasiSumber = st
    if (app!.stats.galat) note(`aplikasi toko di sumber: ${app!.stats.galat} galat dari ${app!.stats.ops}: ${app!.stats.contohGalat.join(" | ")}`)
    await sleep(5000)
    await until((j) => j.lagMs != null && j.lagMs < 1000, 600_000, "lag 0")
    await sleep(10_000)
    await api("POST", `/api/jobs/${jobId}/stop`)
    const j = await until((j) => j.status === "completed", 600_000, "job selesai")
    if (j.openErrors) fail(`job selesai dengan ${j.openErrors} baris gagal`)
    const { id } = await api("POST", `/api/jobs/${jobId}/validations`, { mode: "full" })
    let v: any
    const t0 = Date.now()
    while (Date.now() - t0 < 1_800_000) { v = (await api("GET", `/api/validations/${id}`)).validation; if (v.status !== "running") break; await sleep(3000) }
    res.validasi = { status: v.status, ringkas: JSON.stringify(v.summary ?? v.result ?? v).slice(0, 1200) }
    if (v.status !== "passed") fail(`validasi full ${v.status}: ${JSON.stringify(v).slice(0, 1500)}`)
    return { opsAplikasi: st.ops, galatAplikasi: st.galat, validasi: v.status, status: j.status }
  })
  let banding: any[] = []
  await step("8-banding-langsung", async () => {
    // dibandingkan sebelum aplikasi toko menulis ke target (langkah 7), selagi sumber dan target seharusnya sama
    banding = await compare(S, Tg, (globalThis as any).TN)
    res.banding = banding
    const beda = banding.filter((b) => !b.sama)
    if (beda.length) fail(`pembacaan langsung berbeda: ${JSON.stringify(beda).slice(0, 1500)}`)
    return { tabel: banding.map((b) => `${b.tabel} ${b.sumber}/${b.target} ${b.checksumSumber}`) }
  })
  await step("6-siap-pindah", async () => {
    const script: string = (await api("GET", `/api/jobs/${jobId}/cutover`)).sql
    writeFileSync(OUT.replace(/\.json$/, "-siap-pindah.sql"), script)
    const code = script.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n")
    const failed: string[] = []
    // target pg/my: satu batch, seperti qa/x.ts (pool MySQL multipleStatements)
    await Tg.sql!(code).catch((e) => failed.push(String(e.message)))
    if (failed.length) fail(`skrip Siap pindah gagal: ${failed.join(" | ").slice(0, 1500)}`)
    return { baris: script.split("\n").length, pernyataan: (code.match(/;/g) ?? []).length }
  })
  await step("7-aplikasi-di-target", async () => {
    const tn = (globalThis as any).TN as Names
    const before: Record<string, number> = {}
    for (const t of TABLES) before[t] = Number(Object.values((await Tg.sql!(`SELECT MAX(${tn.c(t, "id")}) AS m FROM ${tn.t(t)}`))[0])[0] ?? 0)
    const ta = toko(TGT, tn, SRC === "mg" ? "app" : "db", `t${N}`)
    await ta.start(Tg)
    await sleep(60_000)
    await ta.halt()
    const st = ta.stats
    const ids = Object.fromEntries(Object.entries(st.idBaru).map(([t, a]) => [t, { jumlah: a.length, min: Math.min(...a), max: Math.max(...a), diAtasLama: a.every((x) => x > before[t]) }]))
    res.aplikasiTarget = { ops: st.ops, galat: st.galat, contohGalat: st.contohGalat, idBaru: ids, idMaksSebelum: before }
    if (st.galat) fail(`aplikasi toko di target: ${st.galat} galat dari ${st.ops + st.galat}: ${st.contohGalat.join(" | ")}`)
    if (Object.values(ids).some((x: any) => !x.diAtasLama)) fail(`id baru di target bentrok/di bawah id lama: ${JSON.stringify(ids)}`)
    if (SRC === "mg") note("sumber MongoDB tidak punya identity: aplikasi toko (versi MongoDB) memberi id sendiri (max+1), juga saat diarahkan ke target")
    return { ops: st.ops, galat: st.galat, idBaru: ids }
  })
} catch (e) {
  ok = false
  if (!res.galat) res.galat = String((e as Error).message).slice(0, 2000)
} finally {
  await (app as any)?.halt?.().catch(() => {})
  if (jobId) {
    const j = await job().catch(() => null)
    if (j && ["running", "queued", "paused"].includes(j.status)) { await api("POST", `/api/jobs/${jobId}/stop`).catch(() => {}); note(`job masih ${j.status} saat gladi berakhir: dihentikan`) }
  }
  res.lagTertinggiMs = maxLag
  res.durasiDetik = Math.round((Date.now() - T0) / 1000)
  res.hasil = ok ? "LOLOS" : "GAGAL"
  writeFileSync(OUT, JSON.stringify(res, null, 2))
  say(`HASIL ${res.hasil} (durasi ${res.durasiDetik}s, lag tertinggi ${maxLag} ms)`)
  await S?.close().catch(() => {}); await Tg?.close().catch(() => {}); await mongo?.close().catch(() => {})
  process.exit(ok ? 0 : 1)
}
