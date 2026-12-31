/**
 * Uji stres migrator lewat API aplikasi: beban, batas, ketahanan jangka panjang.
 *
 *   npx tsx scripts/stress.ts <tahap> [--dirs=pg-pg,pg-my] [opsi tahap] [--keep]
 *
 * Tahap: env, t1, t2, t3a, t3b, t3c, t4, t5, t6, t7, t8, cleanup. Satu tahap per pemanggilan, bisa diulang.
 * Database uji: st_* (PostgreSQL/MySQL) dan rm_st_* (MongoDB); dihapus di akhir tahap kecuali --keep.
 * Tiap 5 dtk sampel (RSS/CPU rm-api, koneksi, WAL tertahan slot, binlog, disk, lag, baris/dtk, error records)
 * ditulis bersama hasil ke laporan/stres/hasil/<tahap>[-<label>].json (tersensor; kredensial tidak pernah dicetak).
 * Penjaga sumber daya: tahap dihentikan bila disk kosong < 25%, swap > 50%, atau load > 3× core selama > 2 menit.
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import mysql from "mysql2/promise"
import { Decimal128, Int32, MongoClient } from "mongodb"

type Eng = "pg" | "my" | "mg"
type Row = Record<string, any>
const ALL_DIRS = ["pg-pg", "pg-my", "my-pg", "my-my", "pg-mg", "mg-pg", "my-mg", "mg-my", "mg-mg"]

// ───────────────────────── argumen ─────────────────────────
const stage = process.argv[2] ?? ""
const argv = process.argv.slice(3)
const opt = (name: string, def?: string) => {
  const a = argv.find((x) => x.startsWith(`--${name}=`))
  return a ? a.slice(name.length + 3) : def
}
const flag = (name: string) => argv.includes(`--${name}`)
const keep = flag("keep")
const label = opt("label")

// ───────────────────────── kredensial (tidak pernah dicetak) ─────────────────────────
const home = os.homedir()
const secretsFile = readFileSync(path.join(home, "rahasia.txt"), "utf8")
const secret = (k: string) => {
  const line = secretsFile.split("\n").find((l) => l.startsWith(`${k}=`))
  if (!line) throw new Error(`kunci ${k} tidak ada di ~/rahasia.txt`)
  return line.slice(k.length + 1).trim()
}
const S = {
  pgUser: secret("postgres_rm_user"),
  pgPass: secret("postgres_rm_password"),
  pgSuper: secret("postgres_superuser"),
  pgSuperPass: secret("postgres_superuser_password"),
  myRootPass: secret("mysql_root_password").split(/\s+/)[0],
  adminEmail: secret("app_admin_email"),
  adminPass: secret("app_admin_password"),
}
let mongoUri = ""
let mongoUser = ""
let mongoPass = ""
let mongoUriNoCred = ""
let mongoHost = ""
const mongoAvailable = !process.argv.includes("--no-mongo") && existsSync(path.join(home, "mongo-rm.uri"))
if (mongoAvailable) {
  const raw = readFileSync(path.join(home, "mongo-rm.uri"), "utf8").trim()
  const m = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@([^/?]*)(.*)$/.exec(raw)
  if (!m) throw new Error("format ~/mongo-rm.uri tidak dikenali")
  const [u, p] = m[2].split(":")
  mongoUri = raw
  mongoUser = decodeURIComponent(u)
  mongoPass = decodeURIComponent(p ?? "")
  mongoUriNoCred = m[1] + m[3] + m[4]
  mongoHost = m[3].split(",")[0].split(":")[0]
}
function redact(s: string): string {
  let out = s.replace(/(mongodb(?:\+srv)?:\/\/)[^@/\s]+@/g, "$1***@")
  const vals = [S.pgPass, S.pgSuperPass, S.myRootPass, S.adminPass, secret("rm_secret_key"), secret("mysql_rm_password"), mongoPass, mongoUri]
    .filter((v) => v && v.length >= 4)
    .flatMap((v) => [v, encodeURIComponent(v)])
  for (const v of vals) out = out.split(v).join("***")
  return out
}
const jsonSafe = (v: unknown) => JSON.stringify(v ?? null, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 1)

const t0 = Date.now()
const say = (msg: string) => console.log(redact(`[${stage} +${((Date.now() - t0) / 1000).toFixed(0)}s] ${msg}`))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const sec = (ms: number) => Math.round(ms / 100) / 10

// ───────────────────────── klien DB ─────────────────────────
const rawPgTypes = { getTypeParser: (oid: number, fmt?: any) => ([1082, 1114, 1184, 1700, 20].includes(oid) ? (v: string) => v : pg.types.getTypeParser(oid, fmt)) }
async function pgClient(database: string, superuser = false) {
  const c = new pg.Client({
    host: "127.0.0.1",
    port: 5432,
    database,
    user: superuser ? S.pgSuper : S.pgUser,
    password: superuser ? S.pgSuperPass : S.pgPass,
    types: rawPgTypes as any,
    connectionTimeoutMillis: 15_000,
    application_name: "rm-stress",
  })
  c.on("error", () => {})
  await c.connect()
  return c
}
async function pgDo<T>(database: string, fn: (c: pg.Client) => Promise<T>, superuser = false): Promise<T> {
  const c = await pgClient(database, superuser)
  try {
    return await fn(c)
  } finally {
    await c.end().catch(() => {})
  }
}
async function myConn(database?: string) {
  const c = await mysql.createConnection({ allowPublicKeyRetrieval: true,
    host: "127.0.0.1",
    port: 3306,
    user: "root",
    password: S.myRootPass,
    database,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    charset: "utf8mb4",
    connectTimeout: 15_000,
  })
  c.on("error", () => {})
  return c
}
async function myDo<T>(database: string | undefined, fn: (c: mysql.Connection) => Promise<T>): Promise<T> {
  const c = await myConn(database)
  try {
    return await fn(c)
  } finally {
    await c.end().catch(() => {})
  }
}
let mongoClient: MongoClient | null = null
async function mongo() {
  if (!mongoAvailable) throw new Error("~/mongo-rm.uri tidak ada")
  if (!mongoClient) {
    mongoClient = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 20_000, maxPoolSize: 30 })
    await mongoClient.connect()
  }
  return mongoClient
}
const isTestDb = (eng: Eng, db: string) => (eng === "mg" ? /^rm_st_[a-z0-9_]+$/.test(db) : /^st_[a-z0-9_]+$/.test(db))
async function createDb(eng: Eng, db: string) {
  if (!isTestDb(eng, db)) throw new Error(`nama DB uji tidak sah: ${db}`)
  await dropDb(eng, db)
  if (eng === "pg") await pgDo("postgres", (c) => c.query(`CREATE DATABASE ${db} OWNER ${S.pgUser}`), true)
  else if (eng === "my") await myDo(undefined, (c) => c.query(`CREATE DATABASE \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`))
}
async function dropDb(eng: Eng, db: string) {
  if (!isTestDb(eng, db)) throw new Error(`menolak menghapus DB ${db}`)
  if (eng === "pg") {
    await pgDo(
      "postgres",
      async (c) => {
        await c.query(`SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE database = $1 AND active_pid IS NOT NULL`, [db])
        await sleep(300)
        await c.query(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND NOT active`, [db])
        await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [db])
        await c.query(`DROP DATABASE IF EXISTS ${db}`)
      },
      true
    )
  } else if (eng === "my") await myDo(undefined, (c) => c.query(`DROP DATABASE IF EXISTS \`${db}\``))
  else await (await mongo()).db(db).dropDatabase()
}

// ───────────────────────── data uji ─────────────────────────
const STATUSES = ["baru", "bayar", "kirim", "selesai", "batal"]
const BASE_TS = Date.UTC(2026, 0, 1)
const PG_ORDERS = `CREATE TABLE st_orders (id bigint PRIMARY KEY, customer_id int, status text, amount numeric(12,2), note text, created_at timestamp)`
const MY_ORDERS = `CREATE TABLE st_orders (id bigint PRIMARY KEY, customer_id int, status text, amount decimal(12,2), note text, created_at datetime) ENGINE=InnoDB`
const PG_CUST = `CREATE TABLE st_customers (id int PRIMARY KEY, name text, email text, created_at timestamp)`
const MY_CUST = `CREATE TABLE st_customers (id int PRIMARY KEY, name text, email text, created_at datetime) ENGINE=InnoDB`
const amountOf = (i: number) => {
  const c = (i * 37) % 1_000_000
  return `${Math.floor(c / 100)}.${String(c % 100).padStart(2, "0")}`
}
function orderRow(i: number, rev = 0): Row {
  return { id: i, customer_id: (i % 5000) + 1, status: STATUSES[(i + rev) % 5], amount: amountOf(i + rev), note: `catatan ${i} r${rev}`, created_at: new Date(BASE_TS + i * 1000) }
}
const orderDoc = (r: Row) => ({ _id: new Int32(r.id), customer_id: new Int32(r.customer_id), status: r.status, amount: Decimal128.fromString(r.amount), note: r.note, created_at: r.created_at })
const tsStr = (d: Date) => d.toISOString().replace("T", " ").slice(0, 19)

/** Membuat tabel dan mengisi st_orders [from..to] + st_customers (5.000) secepat mungkin (di sisi server DB). */
async function seedOrders(eng: Eng, db: string, from: number, to: number, opts: { customers?: boolean; createTables?: boolean } = {}) {
  const createTables = opts.createTables !== false
  const customers = opts.customers !== false
  const s = Date.now()
  if (eng === "pg") {
    await pgDo(db, async (c) => {
      if (createTables) {
        await c.query(PG_ORDERS)
        if (customers) await c.query(PG_CUST)
      }
      for (let a = from; a <= to; a += 500_000) {
        const b = Math.min(to, a + 499_999)
        await c.query(
          `INSERT INTO st_orders SELECT g, (g % 5000) + 1, (ARRAY['baru','bayar','kirim','selesai','batal'])[(g % 5) + 1], ((g * 37) % 1000000) / 100.0,
                  'catatan ' || g || ' r0', timestamp '2026-01-01' + g * interval '1 second' FROM generate_series($1::bigint, $2::bigint) g`,
          [a, b]
        )
      }
      if (customers && createTables)
        await c.query(`INSERT INTO st_customers SELECT g, 'pelanggan ' || g, 'p' || g || '@contoh.id', timestamp '2025-01-01' + g * interval '1 minute' FROM generate_series(1, 5000) g`)
      await c.query("ANALYZE")
    })
  } else if (eng === "my") {
    await myDo(db, async (c) => {
      if (createTables) {
        await c.query(MY_ORDERS)
        if (customers) await c.query(MY_CUST)
      }
      await c.query("SET SESSION cte_max_recursion_depth = 1000000")
      for (let a = from; a <= to; a += 100_000) {
        const b = Math.min(to, a + 99_999)
        await c.query(
          `INSERT INTO st_orders WITH RECURSIVE s(n) AS (SELECT CAST(? AS UNSIGNED) UNION ALL SELECT n + 1 FROM s WHERE n < ?)
           SELECT n, (n % 5000) + 1, ELT((n % 5) + 1, 'baru','bayar','kirim','selesai','batal'), ((n * 37) % 1000000) / 100,
                  CONCAT('catatan ', n, ' r0'), TIMESTAMP('2026-01-01') + INTERVAL n SECOND FROM s`,
          [a, b]
        )
      }
      if (customers && createTables)
        await c.query(
          `INSERT INTO st_customers WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 5000)
           SELECT n, CONCAT('pelanggan ', n), CONCAT('p', n, '@contoh.id'), TIMESTAMP('2025-01-01') + INTERVAL n MINUTE FROM s`
        )
      await c.query("ANALYZE TABLE st_orders")
    })
  } else {
    const d = (await mongo()).db(db)
    const coll = d.collection<any>("st_orders")
    const batch = 5000
    const jobs: Promise<unknown>[] = []
    for (let a = from; a <= to; a += batch) {
      const docs = []
      for (let i = a; i <= Math.min(to, a + batch - 1); i++) docs.push(orderDoc(orderRow(i)))
      jobs.push(coll.insertMany(docs, { ordered: false }))
      if (jobs.length >= 4) await Promise.all(jobs.splice(0))
    }
    await Promise.all(jobs)
    if (customers && createTables) {
      const docs = []
      for (let i = 1; i <= 5000; i++) docs.push({ _id: new Int32(i), name: `pelanggan ${i}`, email: `p${i}@contoh.id`, created_at: new Date(Date.UTC(2025, 0, 1) + i * 60_000) })
      await d.collection<any>("st_customers").insertMany(docs, { ordered: false })
    }
  }
  return (Date.now() - s) / 1000
}

// ───────────────────────── penulis berlaju tetap ─────────────────────────
interface Mix {
  ins: number
  upd: number
  del: number
}
const MIX_DEFAULT: Mix = { ins: 0.6, upd: 0.3, del: 0.1 }
/** Kumpulan id yang (diyakini) ada di sumber, untuk memilih baris yang diubah/dihapus. */
class IdPool {
  ids: number[] = []
  next: number
  constructor(from: number, to: number) {
    for (let i = from; i <= to; i++) this.ids.push(i)
    this.next = to + 1
  }
  take(n: number) {
    const out: number[] = []
    for (let k = 0; k < n && this.ids.length; k++) {
      const j = Math.floor(Math.random() * this.ids.length)
      out.push(this.ids[j])
      this.ids[j] = this.ids[this.ids.length - 1]
      this.ids.pop()
    }
    return out
  }
  pick(n: number) {
    const out = new Set<number>()
    for (let k = 0; k < n * 3 && out.size < n && this.ids.length; k++) out.add(this.ids[Math.floor(Math.random() * this.ids.length)])
    return [...out]
  }
  fresh(n: number) {
    const out: number[] = []
    for (let k = 0; k < n; k++) out.push(this.next++)
    return out
  }
}
interface WriterStats {
  ops: number
  ins: number
  upd: number
  del: number
  batches: number
  errors: number
  lastError?: string
  maxBatchMs: number
}
/** Satu penulis: koneksi sendiri, transaksi kecil berisi INSERT/UPDATE/DELETE campuran, mengejar laju target. */
class Writer {
  rate = 0
  stats: WriterStats = { ops: 0, ins: 0, upd: 0, del: 0, batches: 0, errors: 0, maxBatchMs: 0 }
  private stopFlag = false
  private loop: Promise<void> | null = null
  private pgc: pg.Client | null = null
  private myc: mysql.Connection | null = null
  private carry = 0
  constructor(
    readonly eng: Eng,
    readonly db: string,
    readonly pool: IdPool,
    readonly mix: Mix = MIX_DEFAULT,
    readonly maxBatch = eng === "mg" ? 3000 : 1000,
    readonly table = "st_orders"
  ) {}
  async open() {
    if (this.eng === "pg") this.pgc = await pgClient(this.db)
    else if (this.eng === "my") this.myc = await myConn(this.db)
    else await mongo()
  }
  async close() {
    await this.pgc?.end().catch(() => {})
    await this.myc?.end().catch(() => {})
    this.pgc = this.myc = null
  }
  start(rate: number) {
    this.rate = rate
    if (this.loop) return
    this.stopFlag = false
    this.loop = this.run()
  }
  setRate(rate: number) {
    this.rate = rate
  }
  async stop() {
    this.stopFlag = true
    await this.loop
    this.loop = null
  }
  private async run() {
    let last = Date.now()
    while (!this.stopFlag) {
      const now = Date.now()
      this.carry += ((now - last) / 1000) * this.rate
      last = now
      // jangan menumpuk utang lebih dari 3 dtk bila penulis tertinggal (laju tercapai dilaporkan apa adanya)
      this.carry = Math.min(this.carry, Math.max(this.rate * 3, 1))
      const n = Math.min(Math.floor(this.carry), this.maxBatch)
      if (n < 1 || this.rate <= 0) {
        await sleep(this.eng === "mg" ? 200 : 50)
        continue
      }
      const s = Date.now()
      try {
        await this.batch(n)
        this.carry -= n
        this.stats.batches++
      } catch (err) {
        this.stats.errors++
        this.stats.lastError = (err as Error).message.slice(0, 300)
        await sleep(1000)
        if (this.stats.errors % 5 === 0) {
          await this.close()
          await this.open().catch(() => {})
        }
      }
      this.stats.maxBatchMs = Math.max(this.stats.maxBatchMs, Date.now() - s)
    }
  }
  private split(n: number) {
    let ins = Math.round(n * this.mix.ins)
    let del = Math.round(n * this.mix.del)
    let upd = n - ins - del
    if (upd < 0) {
      upd = 0
      ins = n - del
    }
    // jangan mengosongkan tabel
    if (this.pool.ids.length < 1000) {
      ins += del
      del = 0
    }
    return { ins, upd, del }
  }
  async batch(n: number) {
    const k = this.split(n)
    const delIds = this.pool.take(k.del)
    const updIds = this.pool.pick(k.upd)
    const insIds = this.pool.fresh(k.ins)
    const rev = 1 + (this.stats.batches % 1000)
    try {
      await this.apply(insIds, updIds, delIds, rev)
    } catch (err) {
      // baris yang mungkin tidak tersisip/terhapus: kembalikan ke kumpulan dengan konservatif
      for (const id of delIds) this.pool.ids.push(id)
      throw err
    }
    for (const id of insIds) this.pool.ids.push(id)
    this.stats.ins += insIds.length
    this.stats.upd += updIds.length
    this.stats.del += delIds.length
    this.stats.ops += insIds.length + updIds.length + delIds.length
  }
  private async apply(insIds: number[], updIds: number[], delIds: number[], rev: number) {
    const t = this.table
    if (this.eng === "pg") {
      const c = this.pgc!
      await c.query("BEGIN")
      try {
        if (insIds.length)
          await c.query(
            `INSERT INTO ${t} SELECT g, (g % 5000) + 1, 'baru', ((g * 37) % 1000000) / 100.0, 'baru ' || g, now()::timestamp(0) FROM unnest($1::bigint[]) g`,
            [insIds]
          )
        if (updIds.length)
          await c.query(`UPDATE ${t} SET status = $2, amount = ((id * 37 + $3) % 1000000) / 100.0, note = 'ubah ' || id || ' r' || $3 WHERE id = ANY($1::bigint[])`, [
            updIds,
            STATUSES[rev % 5],
            rev,
          ])
        if (delIds.length) await c.query(`DELETE FROM ${t} WHERE id = ANY($1::bigint[])`, [delIds])
        await c.query("COMMIT")
      } catch (err) {
        await c.query("ROLLBACK").catch(() => {})
        throw err
      }
    } else if (this.eng === "my") {
      const c = this.myc!
      await c.beginTransaction()
      try {
        if (insIds.length)
          await c.query(
            `INSERT INTO ${t} (id, customer_id, status, amount, note, created_at) VALUES ${insIds.map(() => "(?,?,'baru',?,?,UTC_TIMESTAMP())").join(",")}`,
            insIds.flatMap((i) => [i, (i % 5000) + 1, amountOf(i), `baru ${i}`])
          )
        if (updIds.length)
          await c.query(`UPDATE ${t} SET status = ?, amount = ((id * 37 + ?) % 1000000) / 100, note = CONCAT('ubah ', id, ' r', ?) WHERE id IN (?)`, [STATUSES[rev % 5], rev, rev, updIds])
        if (delIds.length) await c.query(`DELETE FROM ${t} WHERE id IN (?)`, [delIds])
        await c.commit()
      } catch (err) {
        await c.rollback().catch(() => {})
        throw err
      }
    } else {
      const coll = (await mongo()).db(this.db).collection<any>(t)
      const ops: Promise<unknown>[] = []
      if (insIds.length)
        ops.push(
          coll.insertMany(
            insIds.map((i) => ({ _id: new Int32(i), customer_id: new Int32((i % 5000) + 1), status: "baru", amount: Decimal128.fromString(amountOf(i)), note: `baru ${i}`, created_at: new Date(Math.floor(Date.now() / 1000) * 1000) })),
            { ordered: false }
          )
        )
      if (updIds.length)
        ops.push(coll.updateMany({ _id: { $in: updIds.map((i) => new Int32(i)) } } as any, { $set: { status: STATUSES[rev % 5], amount: Decimal128.fromString(amountOf(rev)), note: `ubah r${rev}` } }))
      if (delIds.length) ops.push(coll.deleteMany({ _id: { $in: delIds.map((i) => new Int32(i)) } } as any))
      await Promise.all(ops)
    }
  }
}

// ───────────────────────── API aplikasi ─────────────────────────
// STRESS_API / STRESS_API_UNIT / STRESS_META_DB: instans uji lain (unit systemd sementara, meta DB sendiri); bawaan produksi.
// Ketiganya wajib bersama supaya RSS, journal, restart, dan ukuran meta tidak diambil dari produksi.
const API = process.env.STRESS_API ?? "http://127.0.0.1:4000"
const API_UNIT = process.env.STRESS_API_UNIT ?? "rm-api"
const META_DB = process.env.STRESS_META_DB ?? "universal_migrator"
if (process.env.STRESS_API && !(process.env.STRESS_API_UNIT && process.env.STRESS_META_DB))
  throw new Error("STRESS_API butuh STRESS_API_UNIT dan STRESS_META_DB")
let cookie = ""
async function api<T = any>(method: string, url: string, body?: unknown, timeoutMs = 120_000): Promise<T> {
  const res = await fetch(`${API}${url}`, {
    method,
    headers: method === "GET" || method === "DELETE" ? { cookie } : { "content-type": "application/json", cookie },
    body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const sc = res.headers.get("set-cookie")
  if (sc) cookie = sc.split(";")[0]
  const text = await res.text()
  if (res.status === 401 && url !== "/api/auth/login") {
    await login()
    return api(method, url, body, timeoutMs)
  }
  if (!res.ok) throw new Error(redact(`${method} ${url} → ${res.status}: ${text.slice(0, 1000)}`))
  return (text ? JSON.parse(text) : null) as T
}
async function login() {
  await api("POST", "/api/auth/login", { email: S.adminEmail, password: S.adminPass })
}
/** guard=false: tidak berhenti saat penjaga sumber daya aktif (teardown harus tetap menunggu Batalkan selesai) */
async function waitFor<T>(what: string, timeoutMs: number, fn: () => Promise<T | null | undefined | false>, everyMs = 2000, guard = true): Promise<T> {
  const start = Date.now()
  let last: unknown
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn()
      if (v) return v as T
    } catch (err) {
      last = err
      if ((err as any).fatal) throw err
    }
    if (guard) guardCheck()
    await sleep(everyMs)
  }
  throw new Error(`timeout ${Math.round(timeoutMs / 1000)} dtk menunggu ${what}${last ? `: ${(last as Error).message}` : ""}`)
}
const fatal = (msg: string) => Object.assign(new Error(msg), { fatal: true })
async function waitHealth(timeoutMs = 180_000) {
  return waitFor("API sehat", timeoutMs, async () => ((await fetch(`${API}/api/health`).catch(() => null))?.ok ? true : null), 1000)
}

const tableKey = (eng: Eng, db: string, t: string) => (eng === "pg" ? `public.${t}` : `${db}.${t}`)
function connBody(name: string, eng: Eng, db: string) {
  const base = { name, maxConcurrentJobs: 50, maxParallelReaders: 4 }
  if (eng === "pg") return { ...base, type: "postgresql", host: "127.0.0.1", port: 5432, database: db, username: S.pgUser, password: S.pgPass, options: {} }
  if (eng === "my") return { ...base, type: "mysql", host: "127.0.0.1", port: 3306, database: db, username: "root", password: S.myRootPass, options: {} }
  return { ...base, type: "mongodb", host: mongoHost, port: 27017, database: db, username: mongoUser, password: mongoPass, options: { uri: mongoUriNoCred } }
}

/** Satu arah uji: DB sumber/target, koneksi, pipeline, job. */
class Dir {
  readonly src: Eng
  readonly tgt: Eng
  readonly srcDb: string
  readonly tgtDb: string
  ids: { src?: string; tgt?: string; pipeline?: string; job?: string } = {}
  timings: Row = {}
  writer: Writer | null = null
  pool: IdPool | null = null
  constructor(
    readonly dir: string,
    readonly tag: string
  ) {
    ;[this.src, this.tgt] = dir.split("-") as [Eng, Eng]
    const n = `${tag}_${dir.replace("-", "_")}`
    this.srcDb = this.src === "mg" ? `rm_st_${n}_src` : `st_${n}_src`
    this.tgtDb = this.tgt === "mg" ? `rm_st_${n}_tgt` : `st_${n}_tgt`
  }
  get usesMongo() {
    return this.src === "mg" || this.tgt === "mg"
  }
  async createDbs() {
    await createDb(this.src, this.srcDb)
    await createDb(this.tgt, this.tgtDb)
  }
  async connect() {
    const s = Date.now()
    for (const [role, eng, db] of [["src", this.src, this.srcDb], ["tgt", this.tgt, this.tgtDb]] as const) {
      const { connection } = await api("POST", "/api/connections", connBody(`st ${this.tag} ${this.dir} ${role}`, eng, db))
      this.ids[role] = connection.id
      const t = await api("POST", `/api/connections/${connection.id}/test`)
      if (!t.ok) throw new Error(`tes koneksi ${role} gagal: ${t.error}`)
    }
    this.timings.connectS = sec(Date.now() - s)
  }
  /** Pipeline + job. tables: nama tabel sumber. */
  async createJob(tables: string[], mode: "snapshot" | "snapshot_cdc", settings: Row = {}, start = true) {
    const keys = tables.map((t) => tableKey(this.src, this.srcDb, t))
    let s = Date.now()
    await api("GET", `/api/connections/${this.ids.src}/schema?tables=${encodeURIComponent(keys.join(","))}&refresh=1`, undefined, 600_000)
    this.timings.schemaS = sec(Date.now() - s)
    s = Date.now()
    const draft = await api("POST", "/api/pipelines/draft", { sourceConnectionId: this.ids.src, targetConnectionId: this.ids.tgt, tables: keys, targetNamespace: this.tgt === "pg" ? "public" : this.tgtDb }, 600_000)
    this.timings.draftS = sec(Date.now() - s)
    s = Date.now()
    const plan = await api("POST", "/api/pipelines/plan", { sourceConnectionId: this.ids.src, targetConnectionId: this.ids.tgt, definition: draft.definition }, 600_000)
    this.timings.planS = sec(Date.now() - s)
    if (plan.errors?.length) throw new Error(`rencana pipeline error: ${JSON.stringify(plan.errors).slice(0, 800)}`)
    s = Date.now()
    const { pipeline } = await api("POST", "/api/pipelines", { name: `st ${this.tag} ${this.dir}`, sourceConnectionId: this.ids.src, targetConnectionId: this.ids.tgt, definition: draft.definition }, 600_000)
    this.ids.pipeline = pipeline.id
    const created = await api("POST", "/api/jobs", { name: `st ${this.tag} ${this.dir}`, pipelineId: pipeline.id, mode, start, settings: { autoValidate: "none", ...settings } }, 600_000)
    this.timings.pipelineJobS = sec(Date.now() - s)
    this.ids.job = created.job.id
    this.timings.jobCreatedAt = Date.now()
    tracked.set(this.ids.job!, this)
    return this.ids.job!
  }
  async detail() {
    return api("GET", `/api/jobs/${this.ids.job}`)
  }
  /** Menunggu snapshot selesai (dan fase CDC bila snapshot_cdc). */
  async waitSnapshot(timeoutMs: number, wantCdc: boolean) {
    let lastRows = -1
    let lastProgress = Date.now()
    const d = await waitFor(`snapshot ${this.dir}`, timeoutMs, async () => {
      const d = await this.detail()
      const j = d.job
      if (j.status === "failed") throw fatal(`job gagal: ${j.error}`)
      const rows = d.tables.reduce((a: number, t: any) => a + t.rowsWritten, 0)
      if (rows !== lastRows) {
        lastRows = rows
        lastProgress = Date.now()
      } else if (Date.now() - lastProgress > 10 * 60_000 && j.status === "running") throw fatal(`snapshot macet 10 menit (${rows} baris)`)
      if (wantCdc) return j.snapshotCompletedAt && j.phase === "cdc" && j.status === "running" ? d : null
      return j.status === "completed" ? d : null
    })
    const j = d.job
    const started = Date.parse(j.startedAt)
    const done = Date.parse(j.snapshotCompletedAt ?? j.finishedAt)
    const rows = d.tables.reduce((a: number, t: any) => a + t.rowsWritten, 0)
    this.timings.queuedToStartS = sec(started - Date.parse(j.queuedAt))
    this.timings.snapshotS = sec(done - started)
    this.timings.snapshotRows = rows
    this.timings.rowsPerSec = Math.round(rows / Math.max(0.001, (done - started) / 1000))
    return d
  }
  async validateFull(timeoutMs = 60 * 60_000) {
    const s = Date.now()
    let id = ""
    await waitFor("mulai validasi", 120_000, async () => {
      id = (await api("POST", `/api/jobs/${this.ids.job}/validations`, { mode: "full" })).id
      return true
    })
    const v = await waitFor(
      `validasi full ${this.dir}`,
      timeoutMs,
      async () => {
        const v = (await api("GET", `/api/validations/${id}`)).validation
        return v.status === "running" ? null : v
      },
      3000
    )
    const res = {
      status: v.status,
      seconds: sec(Date.now() - s),
      summary: v.summary,
      error: v.error,
      tables: (v.results ?? []).map((r: any) => ({ table: r.table ?? r.tableKey, status: r.status, src: r.sourceCount, tgt: r.targetCount, mismatched: r.mismatched, missing: r.missing, extra: r.extra })),
    }
    const diff = res.tables.reduce((a: number, t: any) => a + (t.mismatched ?? 0) + (t.missing ?? 0) + (t.extra ?? 0), 0)
    return { ...res, diff }
  }
  async lag() {
    const d = await this.detail()
    return { lagMs: d.metrics?.cdc?.lagMs ?? d.job.lagMs ?? null, state: d.metrics?.cdc?.state ?? d.job.cdcState, status: d.job.status, applied: d.metrics?.cdc?.writer?.events ?? null, read: d.metrics?.cdc?.reader?.events ?? null }
  }
  /** Menunggu lag CDC ~0 (≤ 1 dtk dua sampel berturut-turut, pembaca == penulis). */
  /** minApplied: penghitung applied CDC harus sudah mencapai nilai ini (lag 0 belum tentu berarti selesai:
   *  transaksi PG besar baru dikirim slot setelah selesai di-decode, selama itu job melaporkan lag 0/idle). */
  async waitCaughtUp(timeoutMs: number, minApplied?: number) {
    const s = Date.now()
    let ok = 0
    let lastApplied = -1
    let stable = 0
    await waitFor(
      `lag ~0 ${this.dir}`,
      timeoutMs,
      async () => {
        const l = await this.lag()
        if (l.status === "failed") throw fatal(`job gagal saat mengejar`)
        const appliedStable = l.applied !== null && l.applied === lastApplied
        lastApplied = l.applied
        stable = appliedStable ? stable + 1 : 0
        const lagOk = l.lagMs !== null && l.lagMs <= 1000
        const enough = minApplied === undefined || (l.applied ?? 0) >= minApplied
        ok = lagOk && enough && (l.read === null || l.read === l.applied) && stable >= 1 ? ok + 1 : 0
        return ok >= 2
      },
      2000
    )
    return sec(Date.now() - s)
  }
  async pause() {
    await api("POST", `/api/jobs/${this.ids.job}/pause`)
    await waitFor("job dijeda", 120_000, async () => (await this.detail()).job.status === "paused")
  }
  async resume() {
    await api("POST", `/api/jobs/${this.ids.job}/resume`)
    await waitFor("job berjalan lagi", 300_000, async () => (await this.detail()).job.status === "running")
  }
  async errorRecords() {
    const e = await api("GET", `/api/jobs/${this.ids.job}/errors?limit=5`)
    return { total: e.total as number, samples: (e.errors ?? []).slice(0, 3).map((x: any) => String(x.error).slice(0, 300)) }
  }
  async warnLogs() {
    const l = await api("GET", `/api/jobs/${this.ids.job}/logs?level=warn,error&limit=50`)
    return (l.logs ?? []).map((x: any) => `${x.level}: ${String(x.message).slice(0, 300)}`)
  }
  async teardown() {
    const notes: string[] = []
    await this.writer?.stop().catch(() => {})
    await this.writer?.close().catch(() => {})
    if (this.ids.job) {
      try {
        const st = (await this.detail()).job.status
        if (["running", "queued", "paused", "retrying"].includes(st)) {
          const c0 = Date.now()
          await api("POST", `/api/jobs/${this.ids.job}/cancel`).catch(() => {})
          await waitFor("job berhenti", 180_000, async () => ["completed", "failed", "cancelled"].includes((await this.detail()).job.status), 1000, false)
            .then(() => notes.push(`Batalkan ${this.dir} (${st}): berhenti dalam ${sec(Date.now() - c0)} dtk`))
            .catch(() => notes.push(`job ${this.dir} tidak berhenti dalam 180 dtk setelah Batalkan`))
        }
        await api("DELETE", `/api/jobs/${this.ids.job}`)
      } catch (err) {
        notes.push(`hapus job ${this.dir}: ${(err as Error).message}`)
      }
      tracked.delete(this.ids.job)
    }
    if (this.ids.pipeline) await api("DELETE", `/api/pipelines/${this.ids.pipeline}`).catch((e) => notes.push(`hapus pipeline: ${e.message}`))
    for (const r of ["src", "tgt"] as const) if (this.ids[r]) await api("DELETE", `/api/connections/${this.ids[r]}`).catch((e) => notes.push(`hapus koneksi: ${e.message}`))
    if (this.src === "pg") {
      const slots = await pgDo("postgres", async (c) => (await c.query(`SELECT slot_name FROM pg_replication_slots WHERE database = $1`, [this.srcDb])).rows, true).catch(() => [])
      if (slots.length) notes.push(`sisa slot ${this.dir}: ${slots.map((s: any) => s.slot_name).join(",")}`)
    }
    if (!keep) {
      await dropDb(this.src, this.srcDb).catch((e) => notes.push(`drop src: ${e.message}`))
      await dropDb(this.tgt, this.tgtDb).catch((e) => notes.push(`drop tgt: ${e.message}`))
    }
    this.ids = {}
    return notes
  }
}
const tracked = new Map<string, Dir>()

// ───────────────────────── sampler + penjaga sumber daya ─────────────────────────
interface Sample {
  t: number
  el: number
  api: { pid: number; rssMB: number; cpuPct: number } | null
  load1: number
  swapUsedPct: number
  memAvailMB: number
  diskFreePct: number
  diskFreeGB: number
  pgConns: Record<string, number>
  myConns: Record<string, number>
  mgConns: number | null
  slots: { slot: string; db: string; active: boolean; retainedMB: number }[]
  binlogMB: number | null
  jobs: Row[]
  writers: Row[]
  note?: string
}
const samples: Sample[] = []
let guardReason: string | null = null
let loadHighSince: number | null = null
let apiPid = 0
let apiPidChanges: { t: number; from: number; to: number }[] = []
let lastCpu: { t: number; ticks: number; pid: number } | null = null
let samplerSuper: pg.Client | null = null
let samplerMy: mysql.Connection | null = null
let samplerTimer: NodeJS.Timeout | null = null
let samplerBusy = false
const writersForSampling: { name: string; w: Writer }[] = []
const jobRowsPrev = new Map<string, { t: number; rows: number; applied: number }>()
let sampleNote: string | undefined
const CORES = os.cpus().length

function resources() {
  const st = statfsSync("/")
  const diskFreePct = (st.bavail / st.blocks) * 100
  const mi = readFileSync("/proc/meminfo", "utf8")
  const kv = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(mi)?.[1] ?? 0)
  const swapTotal = kv("SwapTotal")
  const swapUsedPct = swapTotal ? ((swapTotal - kv("SwapFree")) / swapTotal) * 100 : 0
  return { diskFreePct, diskFreeGB: (st.bavail * st.bsize) / 1e9, swapUsedPct, memAvailMB: kv("MemAvailable") / 1024, load1: os.loadavg()[0] }
}
function guardEval(r = resources()) {
  if (r.diskFreePct < 25) return `disk kosong ${r.diskFreePct.toFixed(1)}% < 25%`
  if (r.swapUsedPct > 50) return `swap terpakai ${r.swapUsedPct.toFixed(1)}% > 50%`
  if (r.load1 > 3 * CORES) {
    loadHighSince ??= Date.now()
    if (Date.now() - loadHighSince > 120_000) return `load ${r.load1.toFixed(1)} > ${3 * CORES} selama > 2 menit`
  } else loadHighSince = null
  return null
}
class GuardError extends Error {}
function guardCheck() {
  if (guardReason) throw new GuardError(`penjaga sumber daya: ${guardReason}`)
}
function apiProc() {
  try {
    const pid = Number(execFileSync("systemctl", ["show", "-p", "MainPID", "--value", API_UNIT], { encoding: "utf8" }).trim())
    if (!pid) return null
    if (apiPid && pid !== apiPid) apiPidChanges.push({ t: Date.now(), from: apiPid, to: pid })
    apiPid = pid
    const status = readFileSync(`/proc/${pid}/status`, "utf8")
    const rssMB = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")
    const ticks = Number(stat[11]) + Number(stat[12])
    const now = Date.now()
    let cpuPct = 0
    if (lastCpu && lastCpu.pid === pid) cpuPct = ((ticks - lastCpu.ticks) / 100 / ((now - lastCpu.t) / 1000)) * 100
    lastCpu = { t: now, ticks, pid }
    return { pid, rssMB: Math.round(rssMB), cpuPct: Math.round(cpuPct) }
  } catch {
    return null
  }
}
async function takeSample() {
  if (samplerBusy) return
  samplerBusy = true
  const t = Date.now()
  const r = resources()
  const s: Sample = {
    t,
    el: sec(t - t0),
    api: apiProc(),
    load1: Math.round(r.load1 * 100) / 100,
    swapUsedPct: Math.round(r.swapUsedPct * 10) / 10,
    memAvailMB: Math.round(r.memAvailMB),
    diskFreePct: Math.round(r.diskFreePct * 10) / 10,
    diskFreeGB: Math.round(r.diskFreeGB * 10) / 10,
    pgConns: {},
    myConns: {},
    mgConns: null,
    slots: [],
    binlogMB: null,
    jobs: [],
    writers: writersForSampling.map(({ name, w }) => ({ name, rate: w.rate, ops: w.stats.ops, errors: w.stats.errors })),
    note: sampleNote,
  }
  sampleNote = undefined
  try {
    samplerSuper ??= await pgClient("postgres", true)
    const a = await samplerSuper.query(`SELECT coalesce(datname, '-') AS d, count(*)::int AS n FROM pg_stat_activity WHERE backend_type IN ('client backend', 'walsender') GROUP BY 1`)
    for (const x of a.rows) s.pgConns[x.d] = x.n
    const sl = await samplerSuper.query(`SELECT slot_name, database, active, pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint AS b FROM pg_replication_slots`)
    s.slots = sl.rows.map((x: any) => ({ slot: x.slot_name, db: x.database, active: x.active, retainedMB: Math.round(Number(x.b ?? 0) / 1e5) / 10 }))
  } catch {
    await samplerSuper?.end().catch(() => {})
    samplerSuper = null
  }
  try {
    samplerMy ??= await myConn()
    const [p] = (await samplerMy.query(`SELECT coalesce(DB, '-') AS d, COUNT(*) AS n FROM information_schema.PROCESSLIST GROUP BY 1`)) as any
    for (const x of p) s.myConns[x.d] = Number(x.n)
    const [b] = (await samplerMy.query("SHOW BINARY LOGS")) as any
    s.binlogMB = Math.round(b.reduce((a: number, x: any) => a + Number(x.File_size), 0) / 1e5) / 10
  } catch {
    await samplerMy?.end().catch(() => {})
    samplerMy = null
  }
  if (mongoClient) {
    try {
      const st = await mongoClient.db("admin").command({ serverStatus: 1, repl: 0, metrics: 0, locks: 0, wiredTiger: 0 })
      s.mgConns = st.connections?.current ?? null
    } catch {
      s.mgConns = null
    }
  }
  for (const [id, d] of tracked) {
    try {
      const x = await api("GET", `/api/jobs/${id}`, undefined, 20_000)
      const rows = x.tables.reduce((a: number, tb: any) => a + tb.rowsWritten, 0)
      const applied = x.metrics?.cdc?.writer?.events ?? 0
      const prev = jobRowsPrev.get(id)
      const dt = prev ? (t - prev.t) / 1000 : 0
      jobRowsPrev.set(id, { t, rows, applied })
      s.jobs.push({
        dir: d.dir,
        tag: d.tag,
        status: x.job.status,
        phase: x.job.phase,
        lagMs: x.metrics?.cdc?.lagMs ?? x.job.lagMs ?? null,
        cdcState: x.metrics?.cdc?.state ?? x.job.cdcState ?? null,
        rows,
        rowsPerSec: prev && dt > 0 ? Math.round((rows - prev.rows) / dt) : null,
        applied,
        appliedPerSec: prev && dt > 0 ? Math.round((applied - prev.applied) / dt) : null,
        read: x.metrics?.cdc?.reader?.events ?? null,
        rowsError: x.job.rowsError,
        openErrors: x.job.openErrors,
        retry: x.job.retryCount,
      })
    } catch (err) {
      s.jobs.push({ dir: d.dir, tag: d.tag, error: (err as Error).message.slice(0, 200) })
    }
  }
  samples.push(s)
  const g = guardEval(r)
  if (g && !guardReason) {
    guardReason = g
    say(`PENJAGA SUMBER DAYA AKTIF: ${g}`)
  }
  samplerBusy = false
}
function startSampler() {
  if (samplerTimer) return
  void takeSample()
  samplerTimer = setInterval(() => void takeSample(), 5000)
}
async function stopSampler() {
  if (samplerTimer) clearInterval(samplerTimer)
  samplerTimer = null
  while (samplerBusy) await sleep(100)
  await samplerSuper?.end().catch(() => {})
  await samplerMy?.end().catch(() => {})
  samplerSuper = null
  samplerMy = null
}

// ───────────────────────── hasil ─────────────────────────
const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "laporan", "stres", "hasil")
mkdirSync(outDir, { recursive: true })
const result: Row = { stage, label: label ?? null, startedAt: new Date(t0).toISOString(), args: argv.filter((a) => !a.includes("=") || !/pass|uri/i.test(a)) }
function save() {
  result.finishedAt = new Date().toISOString()
  result.durationS = sec(Date.now() - t0)
  result.guard = guardReason
  result.apiPidChanges = apiPidChanges
  result.samples = samples
  const f = path.join(outDir, `${stage}${label ? `-${label}` : ""}.json`)
  writeFileSync(f, redact(jsonSafe(result)) + "\n")
  return f
}
function summarizeSamples(from = 0, to = Infinity, dir?: string) {
  const ss = samples.filter((s) => s.t >= from && s.t <= to)
  const rss = ss.map((s) => s.api?.rssMB ?? 0).filter(Boolean)
  const cpu = ss.map((s) => s.api?.cpuPct ?? 0)
  const lags = ss.flatMap((s) => s.jobs.filter((j) => !dir || j.dir === dir).map((j) => j.lagMs)).filter((x) => typeof x === "number") as number[]
  const pgTotal = ss.map((s) => Object.values(s.pgConns).reduce((a, b) => a + b, 0))
  const myTotal = ss.map((s) => Object.values(s.myConns).reduce((a, b) => a + b, 0))
  const wal = ss.map((s) => s.slots.reduce((a, x) => a + x.retainedMB, 0))
  const max = (a: number[]) => (a.length ? Math.max(...a) : null)
  const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null)
  return {
    n: ss.length,
    rssMB: { start: rss[0] ?? null, max: max(rss), end: rss.at(-1) ?? null },
    cpuPct: { avg: avg(cpu), max: max(cpu) },
    lagMs: { max: max(lags), end: lags.at(-1) ?? null },
    pgConnsMax: max(pgTotal),
    myConnsMax: max(myTotal),
    mgConnsMax: max(ss.map((s) => s.mgConns ?? 0)),
    walRetainedMBMax: max(wal),
    binlogMB: { start: ss[0]?.binlogMB ?? null, end: ss.at(-1)?.binlogMB ?? null },
    diskFreeGBMin: max(ss.map((s) => -s.diskFreeGB)) === null ? null : -max(ss.map((s) => -s.diskFreeGB))!,
    load1Max: max(ss.map((s) => s.load1)),
  }
}
async function journalTail(sinceIso: string, lines = 200) {
  try {
    return redact(execFileSync("sudo", ["-n", "journalctl", "-u", API_UNIT, "--since", `@${Math.floor(Date.parse(sinceIso) / 1000)}`, "-p", "warning", "--no-pager", "-o", "cat", "-n", String(lines)], { encoding: "utf8" }))
      .split("\n")
      .filter(Boolean)
      .slice(-lines)
  } catch (err) {
    return [`journalctl gagal: ${(err as Error).message.slice(0, 200)}`]
  }
}
const isoLocal = (ms: number) => new Date(ms).toISOString()

/** Ukuran tabel metadata aplikasi (job_logs, job_metrics, dst.). */
async function metaSizes() {
  return pgDo(
    META_DB,
    async (c) =>
      (
        await c.query(
          `SELECT relname AS t, n_live_tup::bigint AS rows, pg_total_relation_size(relid)::bigint AS bytes FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 15`
        )
      ).rows.map((r: any) => ({ t: r.t, rows: Number(r.rows), MB: Math.round(Number(r.bytes) / 1e5) / 10 }))
  )
}

// ───────────────────────── kebijakan arah ─────────────────────────
function dirsArg(def: string[]) {
  const v = opt("dirs")
  const list = v ? v.split(",") : def
  for (const d of list) if (!ALL_DIRS.includes(d)) throw new Error(`arah tidak dikenal: ${d}`)
  const skipped: Row[] = []
  const ok = list.filter((d) => {
    if (d.includes("mg") && !mongoAvailable) {
      skipped.push({ dir: d, reason: "~/mongo-rm.uri tidak ada" })
      return false
    }
    return true
  })
  if (skipped.length) result.skipped = skipped
  return ok
}
/** Batas cluster Mongo bersama: maks. 200.000 dokumen per DB uji. */
const MG_MAX_DOCS = 200_000

async function preflight() {
  const r = resources()
  guardReason = null
  const g = guardEval(r)
  result.preflight = { ...r, guard: g }
  if (g) throw new GuardError(`penjaga sumber daya sebelum tahap: ${g}`)
  await waitHealth(60_000)
  await login()
  const running = (await api("GET", "/api/jobs")).jobs.filter((j: any) => ["running", "queued", "retrying", "paused"].includes(j.status))
  if (running.length) throw new Error(`ada job lain aktif: ${running.map((j: any) => `${j.name}(${j.status})`).join(", ")}; jangan jalankan uji bersamaan`)
}

// ───────────────────────── tahap ─────────────────────────
async function stageEnv() {
  const env: Row = {
    host: os.hostname(),
    cpu: `${os.cpus()[0]?.model} × ${CORES}`,
    memGB: Math.round(os.totalmem() / 1e8) / 10,
    ...resources(),
    kernel: os.release(),
    node: process.version,
  }
  env.pg = await pgDo("postgres", async (c) => (await c.query("SHOW server_version")).rows[0].server_version, true)
  env.pgSettings = await pgDo(
    "postgres",
    async (c) =>
      (await c.query(`SELECT name, setting FROM pg_settings WHERE name IN ('max_connections','shared_buffers','wal_level','max_replication_slots','max_wal_senders','synchronous_commit','max_slot_wal_keep_size','work_mem')`)).rows,
    true
  )
  env.mysql = await myDo(undefined, async (c) => ((await c.query("SELECT VERSION() AS v")) as any)[0][0].v)
  env.mysqlSettings = await myDo(
    undefined,
    async (c) =>
      ((await c.query(`SHOW VARIABLES WHERE Variable_name IN ('max_connections','innodb_buffer_pool_size','binlog_format','innodb_flush_log_at_trx_commit','sync_binlog','binlog_expire_logs_seconds','max_allowed_packet')`)) as any)[0]
  )
  if (mongoAvailable) {
    try {
      const b = await (await mongo()).db("admin").command({ buildInfo: 1 })
      const h = await (await mongo()).db("admin").command({ hello: 1 })
      env.mongo = { version: b.version, setName: h.setName, hosts: h.hosts?.length }
    } catch (err) {
      env.mongo = { error: (err as Error).message.slice(0, 200) }
    }
  } else env.mongo = "LEWAT: ~/mongo-rm.uri tidak ada"
  const envFile = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".env"), "utf8")
  env.WORKER_SLOTS = /^WORKER_SLOTS=(\d+)/m.exec(envFile)?.[1] ?? "8 (bawaan)"
  env.appCommit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim()
  await login()
  env.workers = (await api("GET", "/api/workers")).workers.map((w: any) => ({ id: w.id, slots: w.slots }))
  result.env = env
  say(JSON.stringify({ cpu: env.cpu, memGB: env.memGB, diskFreeGB: Math.round(env.diskFreeGB), pg: env.pg, mysql: env.mysql, mongo: env.mongo, WORKER_SLOTS: env.WORKER_SLOTS }))
}

/** T1: snapshot membesar. --sizes=100000,1000000 --dirs=... */
async function stageT1() {
  const dirs = dirsArg(["pg-pg", "pg-my", "my-pg", "my-my", "pg-mg", "mg-pg", "my-mg", "mg-my", "mg-mg"])
  const sizes = (opt("sizes") ?? "100000").split(",").map(Number)
  result.runs = []
  for (const size of sizes) {
    for (const dirName of dirs) {
      const d = new Dir(dirName, `t1`)
      const n = d.usesMongo ? Math.min(size, MG_MAX_DOCS) : size
      if (d.usesMongo && size > MG_MAX_DOCS && sizes.includes(MG_MAX_DOCS)) continue
      const run: Row = { dir: dirName, size: n }
      result.runs.push(run)
      const from = Date.now()
      try {
        guardCheck()
        await d.createDbs()
        run.seedS = await seedOrders(d.src, d.srcDb, 1, n)
        say(`${dirName} ${n} baris di-seed dalam ${run.seedS} dtk`)
        await d.connect()
        await d.createJob(["st_orders", "st_customers"], "snapshot", {})
        const det = await d.waitSnapshot(4 * 3600_000, false)
        run.timings = d.timings
        run.tables = det.tables.map((t: any) => ({ t: t.tableKey, rows: t.rowsWritten, err: t.rowsError, chunks: t.chunks.length }))
        run.samples = summarizeSamples(from, Date.now(), dirName)
        const rates = samples.filter((s) => s.t >= from).flatMap((s) => s.jobs.filter((j) => j.dir === dirName && j.rowsPerSec > 0).map((j) => j.rowsPerSec as number))
        const half = Math.floor(rates.length / 2)
        const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null)
        run.rateFirstHalf = avg(rates.slice(0, half))
        run.rateSecondHalf = avg(rates.slice(half))
        say(`${dirName} ${n}: snapshot ${d.timings.snapshotS} dtk, ${d.timings.rowsPerSec} baris/dtk, RSS puncak ${run.samples.rssMB.max} MB`)
        run.validation = await d.validateFull()
        run.errorRecords = await d.errorRecords()
        run.warnLogs = await d.warnLogs()
        say(`${dirName} ${n}: validasi ${run.validation.status}, beda ${run.validation.diff}, ${run.validation.seconds} dtk`)
      } catch (err) {
        run.error = (err as Error).message
        say(`${dirName} ${n}: GAGAL ${run.error}`)
        if (err instanceof GuardError) {
          run.notes = await d.teardown()
          break
        }
      }
      run.notes = await d.teardown()
      save()
    }
    if (guardReason) break
  }
}

/** T2: tangga laju CDC. --rates=200,500,1000,2000,5000 --stepMin=3 --seed=200000 */
async function stageT2() {
  const dirs = dirsArg(["pg-pg"])
  const rates = (opt("rates") ?? "200,500,1000,2000,5000").split(",").map(Number)
  const stepMs = Number(opt("stepMin") ?? 3) * 60_000
  result.runs = []
  for (const dirName of dirs) {
    const d = new Dir(dirName, "t2")
    const seedN = d.usesMongo ? Number(opt("mgSeed") ?? 50_000) : Number(opt("seed") ?? 200_000)
    const run: Row = { dir: dirName, seed: seedN, steps: [] }
    result.runs.push(run)
    try {
      await d.createDbs()
      await seedOrders(d.src, d.srcDb, 1, seedN)
      await d.connect()
      await d.createJob(["st_orders", "st_customers"], "snapshot_cdc")
      await d.waitSnapshot(3600_000, true)
      run.snapshot = { ...d.timings }
      d.pool = new IdPool(1, seedN)
      d.writer = new Writer(d.src, d.srcDb, d.pool)
      await d.writer.open()
      writersForSampling.push({ name: dirName, w: d.writer })
      let sustainable: number | null = null
      for (const rate of rates) {
        guardCheck()
        // batas dokumen Mongo bersama: hentikan tangga bila sisipan berikutnya melewati batas
        if (d.usesMongo && d.pool.next - 1 + rate * MIX_DEFAULT.ins * (stepMs / 1000) > MG_MAX_DOCS * 0.95) {
          run.steps.push({ rate, skipped: `batas ${MG_MAX_DOCS} dokumen Mongo bersama` })
          say(`${dirName}: laju ${rate} dilewati (batas dokumen Mongo)`)
          break
        }
        const sFrom = Date.now()
        const ops0 = d.writer.stats.ops
        d.writer.start(rate)
        d.writer.setRate(rate)
        sampleNote = `laju ${rate}/dtk`
        while (Date.now() - sFrom < stepMs) {
          await sleep(5000)
          guardCheck()
        }
        const ss = samples.filter((s) => s.t >= sFrom)
        const lagSeries = ss.map((s) => ({ el: sec(s.t - sFrom), lag: s.jobs.find((j) => j.dir === dirName)?.lagMs ?? null, applied: s.jobs.find((j) => j.dir === dirName)?.appliedPerSec ?? null }))
        const lags = lagSeries.map((x) => x.lag).filter((x): x is number => typeof x === "number")
        const third = Math.max(1, Math.floor(lags.length / 3))
        const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0)
        const firstThird = avg(lags.slice(0, third))
        const lastThird = avg(lags.slice(-third))
        const applied = lagSeries.map((x) => x.applied).filter((x): x is number => typeof x === "number" && x >= 0)
        const achieved = Math.round((d.writer.stats.ops - ops0) / ((Date.now() - sFrom) / 1000))
        const growing = lastThird > 5000 && lastThird > firstThird * 1.5
        const step: Row = {
          rate,
          achievedWriteRate: achieved,
          appliedAvg: Math.round(avg(applied)),
          lagFirstThirdMs: Math.round(firstThird),
          lagLastThirdMs: Math.round(lastThird),
          lagMaxMs: lags.length ? Math.max(...lags) : null,
          growing,
          writerMaxBatchMs: d.writer.stats.maxBatchMs,
          writerErrors: d.writer.stats.errors,
          res: summarizeSamples(sFrom, Date.now(), dirName),
          lagSeries,
        }
        run.steps.push(step)
        say(`${dirName} laju ${rate}: tulis ${achieved}/dtk, terapan rata ${step.appliedAvg}/dtk, lag ${Math.round(firstThird)}→${Math.round(lastThird)} ms ${growing ? "TUMBUH" : "stabil"}`)
        save()
        if (!growing && achieved >= rate * 0.9) sustainable = rate
        if (growing) break
        if (achieved < rate * 0.7) {
          say(`${dirName}: penulis sumber hanya mencapai ${achieved}/dtk (target ${rate}); tangga dihentikan`)
          step.writerLimited = true
          break
        }
      }
      await d.writer.stop()
      run.sustainable = sustainable
      run.writer = d.writer.stats
      const stopAt = Date.now()
      sampleNote = "penulisan berhenti"
      run.catchUpS = await d.waitCaughtUp(60 * 60_000)
      run.lagAtStop = samples.filter((s) => s.t <= stopAt).at(-1)?.jobs.find((j) => j.dir === dirName)?.lagMs ?? null
      say(`${dirName}: lag ~0 ${run.catchUpS} dtk setelah penulisan berhenti`)
      run.validation = await d.validateFull()
      run.errorRecords = await d.errorRecords()
      run.warnLogs = await d.warnLogs()
      say(`${dirName}: validasi ${run.validation.status}, beda ${run.validation.diff}`)
      if (flag("stopCdc")) {
        // hentikan CDC lewat /stop (job selesai, slot dan publication dihapus), lalu periksa sisa di sumber PG
        const t = Date.now()
        await api("POST", `/api/jobs/${d.ids.job}/stop`)
        const st = await waitFor("CDC berhenti", 180_000, async () => {
          const s = (await d.detail()).job.status
          return ["completed", "failed", "cancelled"].includes(s) ? s : null
        }, 1000, false)
        run.stopCdc = { status: st, s: sec(Date.now() - t) }
        if (d.src === "pg") {
          run.stopCdc.slotsLeft = (await pgDo("postgres", async (c) => (await c.query(`SELECT slot_name FROM pg_replication_slots WHERE database = $1`, [d.srcDb])).rows, true)).map((r: any) => r.slot_name)
          run.stopCdc.publicationsLeft = (await pgDo(d.srcDb, async (c) => (await c.query(`SELECT pubname FROM pg_publication`)).rows, true)).map((r: any) => r.pubname)
        }
        say(`${dirName}: CDC dihentikan → ${st} dalam ${run.stopCdc.s} dtk; slot tersisa ${JSON.stringify(run.stopCdc.slotsLeft)}, publication tersisa ${JSON.stringify(run.stopCdc.publicationsLeft)}`)
      }
    } catch (err) {
      run.error = (err as Error).message
      say(`${dirName}: GAGAL ${run.error}`)
      if (d.writer) run.writer = d.writer.stats
      if (d.ids.job) {
        run.errorRecords = await d.errorRecords().catch(() => null)
        run.warnLogs = await d.warnLogs().catch(() => null)
      }
    }
    writersForSampling.length = 0
    run.notes = await d.teardown()
    save()
    guardReason = null
  }
}

/** T3a: satu transaksi besar. --rows=1000000 (Mongo: 100000) */
async function stageT3a() {
  const dirs = dirsArg(["pg-pg", "pg-my", "my-pg"])
  result.runs = []
  for (const dirName of dirs) {
    const d = new Dir(dirName, "t3a")
    const n = d.usesMongo ? 100_000 : Number(opt("rows") ?? 1_000_000)
    const run: Row = { dir: dirName, txRows: n }
    result.runs.push(run)
    try {
      await d.createDbs()
      await seedOrders(d.src, d.srcDb, 1, 10_000)
      await d.connect()
      await d.createJob(["st_orders", "st_customers"], "snapshot_cdc")
      await d.waitSnapshot(3600_000, true)
      const applied0 = (await d.lag()).applied ?? 0
      const from = Date.now()
      const binlog0 = samples.at(-1)?.binlogMB
      // satu transaksi berisi n insert
      if (d.src === "pg")
        await pgDo(d.srcDb, async (c) => {
          await c.query("BEGIN")
          await c.query(
            `INSERT INTO st_orders SELECT g, (g % 5000) + 1, 'besar', ((g * 37) % 1000000) / 100.0, 'tx ' || g, timestamp '2026-06-01' FROM generate_series(1000001::bigint, $1::bigint) g`,
            [1_000_000 + n]
          )
          await c.query("COMMIT")
        })
      else if (d.src === "my")
        await myDo(d.srcDb, async (c) => {
          await c.query("SET SESSION cte_max_recursion_depth = 2000000")
          await c.beginTransaction()
          for (let a = 1_000_001; a <= 1_000_000 + n; a += 250_000)
            await c.query(
              `INSERT INTO st_orders WITH RECURSIVE s(n) AS (SELECT CAST(? AS UNSIGNED) UNION ALL SELECT n + 1 FROM s WHERE n < ?)
               SELECT n, (n % 5000) + 1, 'besar', ((n * 37) % 1000000) / 100, CONCAT('tx ', n), '2026-06-01' FROM s`,
              [a, Math.min(1_000_000 + n, a + 249_999)]
            )
          await c.commit()
        })
      else {
        const cl = await mongo()
        const session = cl.startSession()
        await session.withTransaction(async () => {
          const coll = cl.db(d.srcDb).collection<any>("st_orders")
          for (let a = 1_000_001; a <= 1_000_000 + n; a += 10_000) {
            const docs = []
            for (let i = a; i < a + 10_000 && i <= 1_000_000 + n; i++) docs.push({ ...orderDoc(orderRow(i)), status: "besar" })
            await coll.insertMany(docs, { session })
          }
        })
        await session.endSession()
      }
      run.commitS = sec(Date.now() - from)
      say(`${dirName}: transaksi ${n} baris di-commit dalam ${run.commitS} dtk`)
      const committed = Date.now()
      run.catchUpS = await d.waitCaughtUp(2 * 3600_000, applied0 + n)
      run.fromCommitToCaughtUpS = sec(Date.now() - committed)
      // detik pertama setelah commit saat job masih melaporkan lag 0 padahal transaksi belum diterapkan
      run.falseZeroLagS = sec(Math.max(0, (samples.find((x) => x.t >= committed && (x.jobs.find((j) => j.dir === dirName)?.lagMs ?? 0) > 0)?.t ?? committed) - committed))
      run.res = summarizeSamples(from, Date.now(), dirName)
      run.binlogGrowthMB = binlog0 != null && samples.at(-1)?.binlogMB != null ? Math.round((samples.at(-1)!.binlogMB! - binlog0) * 10) / 10 : null
      say(`${dirName}: lag ~0 ${run.fromCommitToCaughtUpS} dtk setelah commit, RSS puncak ${run.res.rssMB.max} MB`)
      run.validation = await d.validateFull()
      run.errorRecords = await d.errorRecords()
      run.warnLogs = await d.warnLogs()
      say(`${dirName}: validasi ${run.validation.status}, beda ${run.validation.diff}`)
    } catch (err) {
      run.error = (err as Error).message
      say(`${dirName}: GAGAL ${run.error}`)
      if (d.ids.job) run.warnLogs = await d.warnLogs().catch(() => null)
    }
    run.notes = await d.teardown()
    save()
    if (guardReason) break
  }
}

/** T3b: jeda job N menit sambil menulis R/dtk, lalu lanjutkan. --pauseMin=10 --rate=1000 */
async function stageT3b() {
  const dirs = dirsArg(["pg-my", "my-pg"])
  const pauseMs = Number(opt("pauseMin") ?? 10) * 60_000
  result.runs = []
  for (const dirName of dirs) {
    const d = new Dir(dirName, "t3b")
    const rate = d.usesMongo ? Number(opt("mgRate") ?? 150) : Number(opt("rate") ?? 1000)
    const seedN = d.usesMongo ? 50_000 : 200_000
    const run: Row = { dir: dirName, rate, pauseMin: pauseMs / 60_000 }
    result.runs.push(run)
    try {
      await d.createDbs()
      await seedOrders(d.src, d.srcDb, 1, seedN)
      await d.connect()
      await d.createJob(["st_orders", "st_customers"], "snapshot_cdc")
      await d.waitSnapshot(3600_000, true)
      d.pool = new IdPool(1, seedN)
      d.writer = new Writer(d.src, d.srcDb, d.pool)
      await d.writer.open()
      writersForSampling.push({ name: dirName, w: d.writer })
      await d.pause()
      const pFrom = Date.now()
      const disk0 = resources().diskFreeGB
      sampleNote = "jeda + tulis"
      d.writer.start(rate)
      while (Date.now() - pFrom < pauseMs) {
        await sleep(5000)
        guardCheck()
      }
      await d.writer.stop()
      run.writtenDuringPause = d.writer.stats.ops
      run.achievedRate = Math.round(d.writer.stats.ops / (pauseMs / 1000))
      const last = samples.at(-1)!
      run.atResume = { walRetainedMB: last.slots.filter((s) => s.db === d.srcDb).reduce((a, s) => a + s.retainedMB, 0), binlogMB: last.binlogMB, diskUsedGB: Math.round((disk0 - resources().diskFreeGB) * 10) / 10 }
      const rFrom = Date.now()
      sampleNote = "lanjutkan"
      await d.resume()
      run.catchUpS = await d.waitCaughtUp(2 * 3600_000)
      run.resumeToCaughtUpS = sec(Date.now() - rFrom)
      run.catchUpRate = Math.round(run.writtenDuringPause / Math.max(1, run.resumeToCaughtUpS))
      run.res = summarizeSamples(pFrom, Date.now(), dirName)
      say(`${dirName}: ${run.writtenDuringPause} perubahan selama jeda; kejar ${run.resumeToCaughtUpS} dtk (${run.catchUpRate}/dtk); WAL tertahan ${run.atResume.walRetainedMB} MB, binlog ${run.atResume.binlogMB} MB`)
      run.validation = await d.validateFull()
      run.errorRecords = await d.errorRecords()
      run.warnLogs = await d.warnLogs()
      say(`${dirName}: validasi ${run.validation.status}, beda ${run.validation.diff}`)
    } catch (err) {
      run.error = (err as Error).message
      say(`${dirName}: GAGAL ${run.error}`)
      if (d.ids.job) run.warnLogs = await d.warnLogs().catch(() => null)
    }
    writersForSampling.length = 0
    run.notes = await d.teardown()
    save()
    guardReason = null
  }
}

/** T3c: baris besar (teks 1 MB × 2.000) dan tabel lebar (200 kolom × 50.000). --part=big|wide */
async function stageT3c() {
  const dirs = dirsArg(["pg-pg", "pg-my", "my-pg"])
  const part = opt("part") ?? "big"
  result.runs = []
  for (const dirName of dirs) {
    const d = new Dir(dirName, `t3c${part === "big" ? "b" : "w"}`)
    const run: Row = { dir: dirName, part }
    result.runs.push(run)
    const from = Date.now()
    try {
      await d.createDbs()
      const s0 = Date.now()
      let table: string
      if (part === "big") {
        table = "st_big"
        const n = d.usesMongo ? Number(opt("mgBigRows") ?? 200) : Number(opt("bigRows") ?? 2000)
        const mb = Number(opt("mb") ?? 1)
        run.rows = n
        run.mbPerRow = mb
        const text = (i: number) => (`baris ${i} ` + "x".repeat(mb * 1024 * 1024)).slice(0, mb * 1024 * 1024)
        if (d.src === "pg")
          await pgDo(d.srcDb, async (c) => {
            await c.query(`CREATE TABLE st_big (id bigint PRIMARY KEY, body text, n int)`)
            // isi unik per baris tetapi tidak mudah dikompresi TOAST? pakai md5 berulang agar realistis
            await c.query(`INSERT INTO st_big SELECT g, (SELECT string_agg(md5(g::text || ':' || k), '') FROM generate_series(1, $2::int) k), g FROM generate_series(1, $1::int) g`, [
              n,
              Math.floor((mb * 1024 * 1024) / 32),
            ])
            // --hugeRows=K: K baris terakhir dibuat lebih besar dari max_allowed_packet MySQL (--hugeMb, bawaan 70)
            const huge = Number(opt("hugeRows") ?? 0)
            if (huge > 0) {
              const hugeMb = Number(opt("hugeMb") ?? 70)
              await c.query(`UPDATE st_big SET body = repeat(md5(id::text), $2::int) WHERE id > $1`, [n - huge, Math.floor((hugeMb * 1024 * 1024) / 32)])
              run.hugeRows = huge
              run.hugeMb = hugeMb
            }
          })
        else if (d.src === "my")
          await myDo(d.srcDb, async (c) => {
            await c.query(`CREATE TABLE st_big (id bigint PRIMARY KEY, body longtext, n int) ENGINE=InnoDB`)
            for (let i = 1; i <= n; i++) await c.query(`INSERT INTO st_big VALUES (?, ?, ?)`, [i, text(i), i])
          })
        else {
          const coll = (await mongo()).db(d.srcDb).collection<any>("st_big")
          for (let i = 1; i <= n; i += 10) {
            const docs = []
            for (let k = i; k < i + 10 && k <= n; k++) docs.push({ _id: new Int32(k), body: text(k), n: new Int32(k) })
            await coll.insertMany(docs)
          }
        }
      } else {
        table = "st_wide"
        const n = Number(opt("wideRows") ?? 50_000)
        const cols = 200
        run.rows = n
        run.cols = cols
        const colDefs = (t: (k: number) => string) => Array.from({ length: cols - 1 }, (_, k) => `c${k + 1} ${t(k)}`).join(", ")
        const ty = (eng: Eng) => (k: number) => (k % 4 === 0 ? "int" : k % 4 === 1 ? (eng === "pg" ? "numeric(12,2)" : "decimal(12,2)") : k % 4 === 2 ? (eng === "my" ? "varchar(20)" /* 50 × varchar(50) utf8mb4 melewati batas baris InnoDB 8126 byte */ : "varchar(50)") : eng === "pg" ? "timestamp" : "datetime")
        const valExpr = (eng: Eng, v: string) => (k: number) =>
          k % 4 === 0 ? `(${v} + ${k})` : k % 4 === 1 ? `((${v} * ${k}) % 100000) / 100` : k % 4 === 2 ? (eng === "pg" ? `'v' || ${v} || '_${k}'` : `CONCAT('v', ${v}, '_${k}')`) : eng === "pg" ? `timestamp '2026-01-01' + (${v} + ${k}) * interval '1 second'` : `TIMESTAMP('2026-01-01') + INTERVAL (${v} + ${k}) SECOND`
        if (d.src === "pg")
          await pgDo(d.srcDb, async (c) => {
            await c.query(`CREATE TABLE st_wide (id bigint PRIMARY KEY, ${colDefs(ty("pg"))})`)
            const ex = valExpr("pg", "g")
            await c.query(`INSERT INTO st_wide SELECT g, ${Array.from({ length: cols - 1 }, (_, k) => ex(k)).join(", ")} FROM generate_series(1, $1::int) g`, [n])
          })
        else if (d.src === "my")
          await myDo(d.srcDb, async (c) => {
            await c.query(`CREATE TABLE st_wide (id bigint PRIMARY KEY, ${colDefs(ty("my"))}) ENGINE=InnoDB`)
            await c.query("SET SESSION cte_max_recursion_depth = 1000000")
            const ex = valExpr("my", "n")
            for (let a = 1; a <= n; a += 10_000)
              await c.query(
                `INSERT INTO st_wide WITH RECURSIVE s(n) AS (SELECT CAST(? AS UNSIGNED) UNION ALL SELECT n + 1 FROM s WHERE n < ?) SELECT n, ${Array.from({ length: cols - 1 }, (_, k) => ex(k)).join(", ")} FROM s`,
                [a, Math.min(n, a + 9_999)]
              )
          })
        else {
          const coll = (await mongo()).db(d.srcDb).collection<any>("st_wide")
          for (let a = 1; a <= n; a += 2000) {
            const docs = []
            for (let i = a; i < a + 2000 && i <= n; i++) {
              const doc: Row = { _id: new Int32(i) }
              for (let k = 0; k < cols - 1; k++)
                doc[`c${k + 1}`] = k % 4 === 0 ? new Int32(i + k) : k % 4 === 1 ? Decimal128.fromString(((((i * k) % 100000) / 100).toFixed(2))) : k % 4 === 2 ? `v${i}_${k}` : new Date(BASE_TS + (i + k) * 1000)
              docs.push(doc)
            }
            await coll.insertMany(docs, { ordered: false })
          }
        }
      }
      run.seedS = sec(Date.now() - s0)
      say(`${dirName} ${part}: seed ${run.seedS} dtk`)
      await d.connect()
      await d.createJob([table], "snapshot_cdc", {})
      const sFrom = Date.now()
      // --cancelAfterS=N: Batalkan N dtk setelah job dibuat, di tengah snapshot (B4); sisanya dilewati
      if (opt("cancelAfterS")) {
        await sleep(Number(opt("cancelAfterS")) * 1000)
        const det = await d.detail()
        const c0 = Date.now()
        await api("POST", `/api/jobs/${d.ids.job}/cancel`)
        let st = ""
        while (Date.now() - c0 < 900_000) {
          st = (await d.detail()).job.status
          if (["completed", "failed", "cancelled"].includes(st)) break
          await sleep(500)
        }
        run.cancelMidSnapshot = { status: st, seconds: sec(Date.now() - c0), rowsWrittenAtCancel: det.tables?.[0]?.rowsWritten ?? null, load1: os.loadavg()[0] }
        say(`${dirName} ${part}: Batalkan di tengah snapshot: ${st} dalam ${run.cancelMidSnapshot.seconds} dtk (${run.cancelMidSnapshot.rowsWrittenAtCancel} baris tertulis, load1 ${os.loadavg()[0].toFixed(1)})`)
        throw new Error("dibatalkan sesuai --cancelAfterS")
      }
      await d.waitSnapshot(3 * 3600_000, true)
      run.timings = d.timings
      run.snapshotRes = summarizeSamples(sFrom, Date.now(), dirName)
      say(`${dirName} ${part}: snapshot ${d.timings.snapshotS} dtk (${d.timings.rowsPerSec} baris/dtk), RSS puncak ${run.snapshotRes.rssMB.max} MB`)
      // CDC: ubah sebagian baris besar/lebar
      const cFrom = Date.now()
      const nUpd = part === "big" ? Math.min(100, run.rows) : 5000
      const cdcApplied0 = (await d.lag()).applied ?? 0
      if (d.src === "pg") await pgDo(d.srcDb, (c) => c.query(part === "big" ? `UPDATE st_big SET body = body || ' ubah', n = n + 1 WHERE id <= $1` : `UPDATE st_wide SET c1 = c1 + 1, c3 = 'ubah' WHERE id <= $1`, [nUpd]))
      else if (d.src === "my") await myDo(d.srcDb, (c) => c.query(part === "big" ? `UPDATE st_big SET body = CONCAT(body, ' ubah'), n = n + 1 WHERE id <= ?` : `UPDATE st_wide SET c1 = c1 + 1, c3 = 'ubah' WHERE id <= ?`, [nUpd]))
      else {
        const coll = (await mongo()).db(d.srcDb).collection<any>(table)
        if (part === "big") for (let i = 1; i <= nUpd; i++) await coll.updateOne({ _id: new Int32(i) } as any, { $set: { n: new Int32(i + 1), body: text2(i) } })
        else await coll.updateMany({ _id: { $lte: nUpd } } as any, { $inc: { c1: 1 }, $set: { c3: "ubah" } })
      }
      run.cdcUpdated = nUpd
      run.cdcCatchUpS = await d.waitCaughtUp(3600_000, cdcApplied0 + nUpd)
      run.cdcRes = summarizeSamples(cFrom, Date.now(), dirName)
      say(`${dirName} ${part}: CDC ${nUpd} update diterapkan, lag ~0 setelah ${run.cdcCatchUpS} dtk, RSS puncak ${run.cdcRes.rssMB.max} MB`)
      run.validation = await d.validateFull()
      run.errorRecords = await d.errorRecords()
      run.warnLogs = await d.warnLogs()
      say(`${dirName} ${part}: validasi ${run.validation.status}, beda ${run.validation.diff}`)
    } catch (err) {
      run.error = (err as Error).message
      say(`${dirName} ${part}: GAGAL ${run.error}`)
      if (d.ids.job) {
        run.warnLogs = await d.warnLogs().catch(() => null)
        run.errorRecords = await d.errorRecords().catch(() => null)
      }
    }
    run.res = summarizeSamples(from, Date.now(), dirName)
    run.journal = apiPidChanges.length ? await journalTail(isoLocal(from)) : undefined
    run.notes = await d.teardown()
    save()
    if (guardReason) break
  }
}
const text2 = (i: number) => (`ubah ${i} ` + "y".repeat(1024 * 1024)).slice(0, 1024 * 1024)

/** T4: banyak job paralel. --levels=4,8,16 --rows=100000 --writeMin=5 --rate=100 */
async function stageT4() {
  const levels = (opt("levels") ?? "4,8,16").split(",").map(Number)
  const rows = Number(opt("rows") ?? 100_000)
  const writeMs = Number(opt("writeMin") ?? 5) * 60_000
  const rate = Number(opt("rate") ?? 100)
  // arah campuran; Mongo hanya di sebagian kecil job agar cluster bersama tidak terbebani
  const cycle = ["pg-pg", "pg-my", "my-pg", "my-my", "pg-pg", "my-pg", "pg-my", "pg-mg", "pg-pg", "pg-my", "my-pg", "my-my", "pg-pg", "my-pg", "pg-my", "mg-pg"].filter(
    (x) => mongoAvailable || !x.includes("mg")
  )
  const all: Dir[] = []
  result.levels = []
  try {
    for (const level of levels) {
      guardCheck()
      const add: Dir[] = []
      while (all.length + add.length < level) {
        const i = all.length + add.length
        add.push(new Dir(cycle[i % cycle.length], `t4_${String(i + 1).padStart(2, "0")}`))
      }
      const lv: Row = { level, added: add.map((d) => d.dir) }
      result.levels.push(lv)
      const s0 = Date.now()
      await Promise.all(
        add.map(async (d) => {
          await d.createDbs()
          await seedOrders(d.src, d.srcDb, 1, d.usesMongo ? Math.min(rows, 50_000) : rows)
          await d.connect()
        })
      )
      lv.seedS = sec(Date.now() - s0)
      const from = Date.now()
      sampleNote = `tingkat ${level}`
      // semua job tingkat ini dibuat hampir serentak
      for (const d of add) await d.createJob(["st_orders", "st_customers"], "snapshot_cdc")
      all.push(...add)
      // tunggu sampai semua job yang mendapat slot sudah CDC dan sisanya antre stabil
      const deadline = Date.now() + 30 * 60_000
      let snap: Row[] = []
      while (Date.now() < deadline) {
        guardCheck()
        snap = await Promise.all(
          all.map(async (d) => {
            const x = await d.detail()
            return { dir: d.dir, tag: d.tag, status: x.job.status, phase: x.job.phase, snapshotDone: !!x.job.snapshotCompletedAt, waitingReason: x.job.waitingReason, startedAt: x.job.startedAt, queuedAt: x.job.queuedAt, error: x.job.error }
          })
        )
        const running = snap.filter((s) => s.status === "running")
        const settled = snap.every((s) => (s.status === "running" && s.snapshotDone) || s.status === "queued" || s.status === "failed")
        if (settled && running.length) break
        await sleep(5000)
      }
      lv.settleS = sec(Date.now() - from)
      lv.jobs = await Promise.all(
        snap.map(async (s) => {
          const d = all.find((x) => x.tag === s.tag)!
          const x = await d.detail()
          const j = x.job
          return {
            ...s,
            snapshotS: j.snapshotCompletedAt && j.startedAt ? sec(Date.parse(j.snapshotCompletedAt) - Date.parse(j.startedAt)) : null,
            waitS: j.startedAt ? sec(Date.parse(j.startedAt) - Date.parse(j.queuedAt)) : sec(Date.now() - Date.parse(j.queuedAt)),
          }
        })
      )
      lv.res = summarizeSamples(from, Date.now())
      const st = lv.jobs.reduce((a: Row, j: Row) => ((a[j.status] = (a[j.status] ?? 0) + 1), a), {})
      say(`tingkat ${level}: ${JSON.stringify(st)} dalam ${lv.settleS} dtk; RSS puncak ${lv.res.rssMB.max} MB; koneksi PG ${lv.res.pgConnsMax}, MySQL ${lv.res.myConnsMax}`)
      save()
    }
    // tulis ke semua sumber bersamaan
    const wFrom = Date.now()
    sampleNote = `tulis ${rate}/dtk ke ${all.length} sumber`
    for (const d of all) {
      d.pool = new IdPool(1, d.usesMongo ? Math.min(rows, 50_000) : rows)
      d.writer = new Writer(d.src, d.srcDb, d.pool)
      await d.writer.open()
      writersForSampling.push({ name: d.tag, w: d.writer })
      d.writer.start(d.usesMongo ? Math.min(rate, 50) : rate)
    }
    while (Date.now() - wFrom < writeMs) {
      await sleep(5000)
      guardCheck()
    }
    for (const d of all) await d.writer!.stop()
    result.write = { seconds: sec(Date.now() - wFrom), perSource: all.map((d) => ({ tag: d.tag, dir: d.dir, ops: d.writer!.stats.ops, errors: d.writer!.stats.errors })), res: summarizeSamples(wFrom, Date.now()) }
    // tiap job berjalan: tunggu lag ~0 lalu validasi; yang antre dicatat
    result.final = []
    for (const d of all) {
      const x = await d.detail()
      const f: Row = { tag: d.tag, dir: d.dir, status: x.job.status, waitingReason: x.job.waitingReason }
      result.final.push(f)
      if (x.job.status === "running") {
        try {
          f.catchUpS = await d.waitCaughtUp(30 * 60_000)
          f.validation = await d.validateFull()
          f.errorRecords = await d.errorRecords()
          say(`${d.tag} ${d.dir}: kejar ${f.catchUpS} dtk, validasi ${f.validation.status} beda ${f.validation.diff}`)
        } catch (err) {
          f.error = (err as Error).message
          say(`${d.tag} ${d.dir}: GAGAL ${f.error}`)
        }
      } else say(`${d.tag} ${d.dir}: ${x.job.status} (${x.job.waitingReason ?? x.job.error ?? ""})`)
      save()
    }
    // job yang antre: setelah job lain dibatalkan, apakah mereka mengambil slot dan selesai benar?
    const queued = all.filter((d) => result.final.find((f: Row) => f.tag === d.tag)?.status === "queued")
    if (queued.length) {
      const freed = all.filter((d) => !queued.includes(d)).slice(0, queued.length)
      say(`membatalkan ${freed.length} job berjalan agar ${queued.length} job antre mendapat slot`)
      const qFrom = Date.now()
      for (const d of freed) result.final.find((f: Row) => f.tag === d.tag).teardownNotes = await d.teardown()
      result.queuedAfterFree = []
      for (const d of queued) {
        const q: Row = { tag: d.tag, dir: d.dir }
        result.queuedAfterFree.push(q)
        try {
          await d.waitSnapshot(30 * 60_000, true)
          q.startedAfterS = sec(Date.parse((await d.detail()).job.startedAt) - qFrom)
          q.timings = { ...d.timings }
          q.catchUpS = await d.waitCaughtUp(30 * 60_000)
          q.validation = await d.validateFull()
          say(`${d.tag} ${d.dir} (antre): mulai ${q.startedAfterS} dtk setelah slot bebas, validasi ${q.validation.status} beda ${q.validation.diff}`)
        } catch (err) {
          q.error = (err as Error).message
          say(`${d.tag} ${d.dir} (antre): GAGAL ${q.error}`)
        }
        save()
      }
    }
  } finally {
    writersForSampling.length = 0
    const notes: string[] = []
    for (const d of all) notes.push(...(await d.teardown()))
    result.teardownNotes = notes
  }
}

/** T5: banyak tabel. --part=small200|empty2000|mongo200 --dirs=... */
async function stageT5() {
  const part = opt("part") ?? "small200"
  const dirs = dirsArg(part === "mongo200" ? ["mg-pg"] : ["pg-pg", "my-pg"])
  const nTables = Number(opt("tables") ?? (part === "empty2000" ? 2000 : 200))
  const perTable = part === "empty2000" ? 0 : Number(opt("rowsPerTable") ?? (part === "mongo200" ? 200 : 1000))
  result.runs = []
  for (const dirName of dirs) {
    const d = new Dir(dirName, `t5${part === "empty2000" ? "e" : "s"}`)
    const run: Row = { dir: dirName, part, tables: nTables, rowsPerTable: perTable }
    result.runs.push(run)
    const from = Date.now()
    try {
      await d.createDbs()
      const s0 = Date.now()
      const names = Array.from({ length: nTables }, (_, i) => `st_t${String(i + 1).padStart(4, "0")}`)
      if (d.src === "pg")
        await pgDo(d.srcDb, async (c) => {
          for (const t of names) {
            await c.query(`CREATE TABLE ${t} (id int PRIMARY KEY, name text, amount numeric(12,2), created_at timestamp)`)
            if (perTable) await c.query(`INSERT INTO ${t} SELECT g, 'n' || g, g / 100.0, timestamp '2026-01-01' + g * interval '1 second' FROM generate_series(1, $1::int) g`, [perTable])
          }
          await c.query("ANALYZE")
        })
      else if (d.src === "my")
        await myDo(d.srcDb, async (c) => {
          for (const t of names) {
            await c.query(`CREATE TABLE ${t} (id int PRIMARY KEY, name text, amount decimal(12,2), created_at datetime) ENGINE=InnoDB`)
            if (perTable)
              await c.query(
                `INSERT INTO ${t} WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < ?) SELECT n, CONCAT('n', n), n / 100, TIMESTAMP('2026-01-01') + INTERVAL n SECOND FROM s`,
                [perTable]
              )
          }
        })
      else {
        const db = (await mongo()).db(d.srcDb)
        for (const t of names) {
          const docs = []
          for (let i = 1; i <= perTable; i++) docs.push({ _id: new Int32(i), name: `n${i}`, amount: Decimal128.fromString((i / 100).toFixed(2)), created_at: new Date(BASE_TS + i * 1000) })
          if (docs.length) await db.collection<any>(t).insertMany(docs, { ordered: false })
          else await db.createCollection(t)
        }
      }
      run.seedS = sec(Date.now() - s0)
      say(`${dirName} ${part}: ${nTables} tabel dibuat dalam ${run.seedS} dtk`)
      await d.connect()
      // katalog (halaman Koneksi) dan dialog tambah tabel
      let s = Date.now()
      const cat = await api("GET", `/api/connections/${d.ids.src}/schema`, undefined, 900_000)
      run.catalogS = sec(Date.now() - s)
      run.catalogTables = cat.tables?.length ?? null
      run.catalogBytes = JSON.stringify(cat).length
      s = Date.now()
      await api("GET", `/api/connections/${d.ids.src}/schema?refresh=1`, undefined, 900_000)
      run.catalogRefreshS = sec(Date.now() - s)
      s = Date.now()
      await api("GET", `/api/connections/${d.ids.src}/schema`, undefined, 900_000)
      run.catalogCachedS = sec(Date.now() - s)
      s = Date.now()
      await api("GET", `/api/connections`)
      run.connectionsListS = sec(Date.now() - s)
      s = Date.now()
      await api("GET", `/api/connections/${d.ids.tgt}/schema`, undefined, 900_000)
      run.targetCatalogS = sec(Date.now() - s)
      say(`${dirName} ${part}: katalog ${run.catalogS} dtk (${run.catalogTables} tabel, ${Math.round(run.catalogBytes / 1024)} KB), refresh ${run.catalogRefreshS} dtk, cache ${run.catalogCachedS} dtk`)
      const jFrom = Date.now()
      await d.createJob(names, "snapshot_cdc", {})
      run.prep = { ...d.timings }
      say(`${dirName} ${part}: skema ${d.timings.schemaS} dtk, draf ${d.timings.draftS} dtk, rencana ${d.timings.planS} dtk, pipeline+job ${d.timings.pipelineJobS} dtk`)
      await d.waitSnapshot(3 * 3600_000, true)
      run.timings = { ...d.timings }
      run.createToCdcS = sec(Date.now() - jFrom)
      const det = await d.detail()
      run.jobDetailBytes = JSON.stringify(det).length
      s = Date.now()
      await api("GET", `/api/jobs/${d.ids.job}`)
      run.jobDetailS = sec(Date.now() - s)
      s = Date.now()
      await api("GET", `/api/jobs`)
      run.jobsListS = sec(Date.now() - s)
      say(`${dirName} ${part}: job → CDC ${run.createToCdcS} dtk (snapshot ${d.timings.snapshotS} dtk); detail job ${run.jobDetailS} dtk (${Math.round(run.jobDetailBytes / 1024)} KB)`)
      // CDC ringan menyebar di semua tabel
      if (perTable && d.src !== "mg") {
        const cFrom = Date.now()
        const applied0 = (await d.lag()).applied ?? 0
        if (d.src === "pg") await pgDo(d.srcDb, async (c) => { for (const t of names) await c.query(`UPDATE ${t} SET name = name || '+' WHERE id <= 5`) })
        else await myDo(d.srcDb, async (c) => { for (const t of names) await c.query(`UPDATE ${t} SET name = CONCAT(name, '+') WHERE id <= 5`) })
        // tunggu sampai kelima update per tabel benar-benar diterapkan (lag 0 saja tidak cukup); batas --cdcWaitMin
        run.cdcCatchUpS = await d.waitCaughtUp(Number(opt("cdcWaitMin") ?? 30) * 60_000, applied0 + names.length * 5).catch((e) => {
          run.cdcWaitError = (e as Error).message
          return null
        })
        run.cdcSpreadS = sec(Date.now() - cFrom)
      } else if (d.src === "mg" && perTable) {
        const cFrom = Date.now()
        const db = (await mongo()).db(d.srcDb)
        for (const t of names.slice(0, 50)) await db.collection<any>(t).updateMany({ _id: { $lte: 5 } } as any, { $set: { name: "ubah" } })
        run.cdcCatchUpS = await d.waitCaughtUp(1800_000)
        run.cdcSpreadS = sec(Date.now() - cFrom)
      }
      run.validation = await d.validateFull()
      run.validation.tables = `${run.validation.tables.length} tabel` as any
      run.errorRecords = await d.errorRecords()
      run.warnLogs = await d.warnLogs()
      say(`${dirName} ${part}: validasi ${run.validation.status}, beda ${run.validation.diff}, ${run.validation.seconds} dtk`)
    } catch (err) {
      run.error = (err as Error).message
      say(`${dirName} ${part}: GAGAL ${run.error}`)
      if (d.ids.job) run.warnLogs = await d.warnLogs().catch(() => null)
    }
    run.res = summarizeSamples(from, Date.now())
    run.notes = await d.teardown()
    save()
    if (guardReason) break
  }
}

/** T6: API di bawah beban selama CDC 1.000/dtk. --dir=pg-pg --minutes=3 --concurrency=50 */
async function stageT6() {
  const dirName = opt("dir") ?? "pg-pg"
  const ms = Number(opt("minutes") ?? 3) * 60_000
  const conc = Number(opt("concurrency") ?? 50)
  const rate = Number(opt("rate") ?? 1000)
  const d = new Dir(dirName, "t6")
  const run: Row = { dir: dirName, rate, concurrency: conc }
  result.run = run
  try {
    await d.createDbs()
    await seedOrders(d.src, d.srcDb, 1, 200_000)
    await d.connect()
    await d.createJob(["st_orders", "st_customers"], "snapshot_cdc")
    await d.waitSnapshot(3600_000, true)
    // job kedua (selesai) supaya /api/jobs berisi lebih dari satu job
    d.pool = new IdPool(1, 200_000)
    d.writer = new Writer(d.src, d.srcDb, d.pool)
    await d.writer.open()
    writersForSampling.push({ name: dirName, w: d.writer })
    d.writer.start(rate)
    await sleep(30_000)
    // jendela dasar tanpa beban API
    const bFrom = Date.now()
    const ops0 = d.writer.stats.ops
    sampleNote = "dasar (tanpa beban API)"
    while (Date.now() - bFrom < ms) await sleep(5000)
    run.baseline = { writeRate: Math.round((d.writer.stats.ops - ops0) / (ms / 1000)), ...summarizeSamples(bFrom, Date.now(), dirName) }
    run.baselineApplied = avgApplied(bFrom, Date.now(), dirName)
    // beban API
    const urls = [
      `/api/jobs`,
      `/api/jobs/${d.ids.job}`,
      `/api/jobs/${d.ids.job}/logs?limit=200`,
      `/api/jobs/${d.ids.job}/throughput?hours=1`,
      `/api/connections`,
      `/api/jobs/${d.ids.job}/errors?limit=50`,
      `/api/dashboard`,
    ]
    const lat: Record<string, number[]> = {}
    const errs: Record<string, number> = {}
    const errSamples: string[] = []
    const lFrom = Date.now()
    const ops1 = d.writer.stats.ops
    sampleNote = `beban API ${conc} paralel`
    let k = 0
    const worker = async () => {
      while (Date.now() - lFrom < ms) {
        const u = urls[k++ % urls.length]
        const key = u.replace(d.ids.job!, ":id").split("?")[0]
        const s = performance.now()
        try {
          const res = await fetch(`${API}${u}`, { headers: { cookie }, signal: AbortSignal.timeout(30_000) })
          await res.arrayBuffer()
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          ;(lat[key] ??= []).push(performance.now() - s)
        } catch (err) {
          errs[key] = (errs[key] ?? 0) + 1
          if (errSamples.length < 10) errSamples.push(`${key}: ${(err as Error).message}`)
        }
      }
    }
    // --cancelUnderLoad: Batalkan 60 dtk sebelum beban selesai, diukur sementara penulis dan 50 permintaan API masih jalan (B4)
    const cancelUnderLoad = flag("cancelUnderLoad")
      ? (async () => {
          await sleep(Math.max(0, ms - 60_000))
          const c0 = Date.now()
          await api("POST", `/api/jobs/${d.ids.job}/cancel`)
          let st = ""
          while (Date.now() - c0 < 600_000) {
            st = (await d.detail()).job.status
            if (["completed", "failed", "cancelled"].includes(st)) break
            await sleep(500)
          }
          run.cancelUnderLoad = { status: st, seconds: sec(Date.now() - c0), load1: os.loadavg()[0] }
          say(`Batalkan saat beban: ${st} dalam ${run.cancelUnderLoad.seconds} dtk (load1 ${os.loadavg()[0].toFixed(1)})`)
        })()
      : null
    await Promise.all(Array.from({ length: conc }, worker))
    await cancelUnderLoad
    const pct = (a: number[], p: number) => {
      const s = [...a].sort((x, y) => x - y)
      return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]) : null
    }
    const allLat = Object.values(lat).flat()
    run.api = {
      seconds: sec(Date.now() - lFrom),
      requests: allLat.length + Object.values(errs).reduce((a, b) => a + b, 0),
      rps: Math.round(allLat.length / ((Date.now() - lFrom) / 1000)),
      errors: errs,
      errSamples,
      overall: { p50: pct(allLat, 50), p95: pct(allLat, 95), p99: pct(allLat, 99), max: pct(allLat, 100) },
      perEndpoint: Object.fromEntries(Object.entries(lat).map(([kk, v]) => [kk, { n: v.length, p50: pct(v, 50), p95: pct(v, 95), p99: pct(v, 99) }])),
    }
    run.underLoad = { writeRate: Math.round((d.writer.stats.ops - ops1) / (ms / 1000)), ...summarizeSamples(lFrom, Date.now(), dirName) }
    run.underLoadApplied = avgApplied(lFrom, Date.now(), dirName)
    say(`API: ${run.api.requests} permintaan, ${run.api.rps}/dtk, p50/p95/p99 ${run.api.overall.p50}/${run.api.overall.p95}/${run.api.overall.p99} ms, galat ${JSON.stringify(errs)}`)
    say(`job: terapan rata dasar ${run.baselineApplied}/dtk vs saat beban ${run.underLoadApplied}/dtk; lag maks dasar ${run.baseline.lagMs.max} vs ${run.underLoad.lagMs.max} ms`)
    await d.writer.stop()
    if (!cancelUnderLoad) {
      run.catchUpS = await d.waitCaughtUp(1800_000)
      run.validation = await d.validateFull()
      run.errorRecords = await d.errorRecords()
      say(`validasi ${run.validation.status}, beda ${run.validation.diff}`)
    }
  } catch (err) {
    run.error = (err as Error).message
    say(`GAGAL ${run.error}`)
  }
  writersForSampling.length = 0
  run.notes = await d.teardown()
}
function avgApplied(from: number, to: number, dir: string) {
  const v = samples.filter((s) => s.t >= from && s.t <= to).flatMap((s) => s.jobs.filter((j) => j.dir === dir && typeof j.appliedPerSec === "number").map((j) => j.appliedPerSec as number))
  return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null
}

/** T7: soak. --dirs=pg-my,mg-pg --minutes=60 --rate=300 */
async function stageT7() {
  const dirs = dirsArg(["pg-my", "my-pg"])
  const totalMs = Number(opt("minutes") ?? 60) * 60_000
  const rate = Number(opt("rate") ?? 300)
  const all = dirs.map((x) => new Dir(x, "t7"))
  result.runs = all.map((d) => ({ dir: d.dir }))
  const events: Row[] = []
  result.events = events
  try {
    result.metaBefore = await metaSizes()
    await Promise.all(
      all.map(async (d) => {
        const n = d.usesMongo ? 50_000 : 200_000
        await d.createDbs()
        await seedOrders(d.src, d.srcDb, 1, n)
        await d.connect()
        await d.createJob(["st_orders", "st_customers"], "snapshot_cdc")
        d.pool = new IdPool(1, n)
      })
    )
    for (const d of all) await d.waitSnapshot(3600_000, true)
    for (const d of all) {
      // Mongo: campuran seimbang (sisip = hapus) agar jumlah dokumen tetap di bawah batas cluster bersama
      d.writer = new Writer(d.src, d.srcDb, d.pool!, d.usesMongo ? { ins: 0.35, upd: 0.3, del: 0.35 } : MIX_DEFAULT)
      await d.writer.open()
      writersForSampling.push({ name: d.dir, w: d.writer })
    }
    const sFrom = Date.now()
    result.soakStartedAt = isoLocal(sFrom)
    for (const d of all) d.writer!.start(rate)
    const marks = [15, 30, 45].map((m) => sFrom + m * 60_000).filter((t) => t < sFrom + totalMs)
    const done = new Set<number>()
    while (Date.now() - sFrom < totalMs) {
      await sleep(5000)
      guardCheck()
      for (const m of marks) {
        if (done.has(m) || Date.now() < m) continue
        done.add(m)
        const minute = Math.round((m - sFrom) / 60_000)
        if (minute === 30) {
          const at = Date.now()
          sampleNote = `restart ${API_UNIT}`
          const pidBefore = apiPid
          execFileSync("sudo", ["-n", "systemctl", "restart", API_UNIT])
          await waitHealth(180_000)
          await login()
          const back: Row = {}
          for (const d of all) {
            await waitFor(`${d.dir} berjalan lagi`, 300_000, async () => (await d.detail()).job.status === "running" && (await d.detail()).job.phase === "cdc")
            back[d.dir] = sec(Date.now() - at)
          }
          events.push({ minute, type: "restart", pidBefore, apiBackS: sec(Date.now() - at), jobsRunningAfterS: back })
          say(`menit ${minute}: restart ${API_UNIT}; job berjalan lagi ${JSON.stringify(back)} dtk`)
        }
        // jeda/lanjutkan setiap 15 menit (juga setelah restart di menit 30)
        const at = Date.now()
        sampleNote = "jeda"
        for (const d of all) await d.pause()
        await sleep(60_000)
        sampleNote = "lanjutkan"
        for (const d of all) await d.resume()
        events.push({ minute, type: "pause60s+resume", seconds: sec(Date.now() - at) })
        say(`menit ${minute}: jeda 60 dtk lalu lanjutkan`)
        save()
      }
      if ((Date.now() - sFrom) % (5 * 60_000) < 5000) {
        const s = summarizeSamples(Date.now() - 5 * 60_000, Date.now())
        say(`menit ${Math.round((Date.now() - sFrom) / 60_000)}: RSS ${s.rssMB.end} MB, lag maks ${s.lagMs.max} ms, koneksi PG ${s.pgConnsMax} MySQL ${s.myConnsMax}, WAL ${s.walRetainedMBMax} MB`)
        save()
      }
    }
    for (const d of all) await d.writer!.stop()
    result.soakEndedAt = isoLocal(Date.now())
    result.metaAfter = await metaSizes()
    // tren RSS (regresi linier, per segmen PID)
    const ss = samples.filter((s) => s.t >= sFrom && s.api)
    const segs = new Map<number, { x: number; y: number }[]>()
    for (const s of ss) (segs.get(s.api!.pid) ?? segs.set(s.api!.pid, []).get(s.api!.pid)!).push({ x: (s.t - sFrom) / 60_000, y: s.api!.rssMB })
    result.rssTrend = [...segs.entries()].map(([pid, pts]) => {
      const n = pts.length
      const mx = pts.reduce((a, p) => a + p.x, 0) / n
      const my = pts.reduce((a, p) => a + p.y, 0) / n
      const slope = pts.reduce((a, p) => a + (p.x - mx) * (p.y - my), 0) / Math.max(1e-9, pts.reduce((a, p) => a + (p.x - mx) ** 2, 0))
      return { pid, minutes: Math.round((pts.at(-1)!.x - pts[0].x) * 10) / 10, startMB: pts[0].y, endMB: pts.at(-1)!.y, maxMB: Math.max(...pts.map((p) => p.y)), slopeMBPerMin: Math.round(slope * 100) / 100 }
    })
    result.connTrend = [0, 0.25, 0.5, 0.75, 1].map((f) => {
      const s = ss[Math.min(ss.length - 1, Math.floor(f * (ss.length - 1)))]
      return { minute: Math.round((s.t - sFrom) / 60_000), pg: s.pgConns, my: s.myConns, mg: s.mgConns, walMB: s.slots.reduce((a, x) => a + x.retainedMB, 0), binlogMB: s.binlogMB }
    })
    for (const [i, d] of all.entries()) {
      const r = result.runs[i]
      r.writer = d.writer!.stats
      r.achievedRate = Math.round(d.writer!.stats.ops / (totalMs / 1000))
      try {
        r.catchUpS = await d.waitCaughtUp(1800_000)
        r.res = summarizeSamples(sFrom, Date.now(), d.dir)
        r.validation = await d.validateFull()
        r.errorRecords = await d.errorRecords()
        r.warnLogs = await d.warnLogs()
        say(`${d.dir}: ${r.writer.ops} perubahan, kejar ${r.catchUpS} dtk, validasi ${r.validation.status} beda ${r.validation.diff}`)
      } catch (err) {
        r.error = (err as Error).message
        say(`${d.dir}: GAGAL ${r.error}`)
      }
      save()
    }
    result.journal = await journalTail(isoLocal(sFrom), 100)
  } finally {
    writersForSampling.length = 0
    const notes: string[] = []
    for (const d of all) notes.push(...(await d.teardown()))
    result.teardownNotes = notes
  }
}

/** T8: titik panas. 1.000 baris diubah berulang oleh 8 penulis paralel, plus hapus-sisip ulang kunci yang sama. */
async function stageT8() {
  const dirs = dirsArg(["pg-pg", "pg-my", "my-pg", "pg-mg", "mg-pg"])
  const ms = Number(opt("minutes") ?? 3) * 60_000
  const nWriters = Number(opt("writers") ?? 8)
  result.runs = []
  for (const dirName of dirs) {
    const d = new Dir(dirName, "t8")
    const run: Row = { dir: dirName, writers: nWriters }
    result.runs.push(run)
    const from = Date.now()
    try {
      await d.createDbs()
      await seedOrders(d.src, d.srcDb, 1, 1000)
      await d.connect()
      await d.createJob(["st_orders", "st_customers"], "snapshot_cdc")
      await d.waitSnapshot(3600_000, true)
      const stats = Array.from({ length: nWriters }, () => ({ upd: 0, delins: 0, errors: 0, lastError: "" }))
      const hFrom = Date.now()
      sampleNote = `titik panas ${nWriters} penulis`
      await Promise.all(
        stats.map(async (st, w) => {
          let pgc: pg.Client | null = null
          let myc: mysql.Connection | null = null
          if (d.src === "pg") pgc = await pgClient(d.srcDb)
          else if (d.src === "my") myc = await myConn(d.srcDb)
          const coll = d.src === "mg" ? (await mongo()).db(d.srcDb).collection<any>("st_orders") : null
          let i = 0
          while (Date.now() - hFrom < ms) {
            i++
            // kunci panas: 1..1000, tiap penulis menyentuh 20 kunci acak per transaksi
            const keys = [...new Set(Array.from({ length: 20 }, () => 1 + Math.floor(Math.random() * 1000)))].sort((a, b) => a - b)
            const delins = i % 5 === 0
            try {
              if (pgc) {
                await pgc.query("BEGIN")
                if (delins) {
                  await pgc.query(`DELETE FROM st_orders WHERE id = ANY($1::bigint[])`, [keys])
                  await pgc.query(`INSERT INTO st_orders SELECT g, (g % 5000) + 1, 'sisip ulang', 1.00, 'w${w} i${i}', now()::timestamp(0) FROM unnest($1::bigint[]) g ON CONFLICT (id) DO NOTHING`, [keys])
                } else await pgc.query(`UPDATE st_orders SET amount = amount + 0.01, note = 'w${w} i${i}', status = $2 WHERE id = ANY($1::bigint[])`, [keys, STATUSES[i % 5]])
                await pgc.query("COMMIT")
              } else if (myc) {
                await myc.beginTransaction()
                if (delins) {
                  await myc.query(`DELETE FROM st_orders WHERE id IN (?)`, [keys])
                  await myc.query(`INSERT IGNORE INTO st_orders VALUES ${keys.map(() => "(?, ?, 'sisip ulang', 1.00, ?, UTC_TIMESTAMP())").join(",")}`, keys.flatMap((k) => [k, (k % 5000) + 1, `w${w} i${i}`]))
                } else await myc.query(`UPDATE st_orders SET amount = amount + 0.01, note = ?, status = ? WHERE id IN (?)`, [`w${w} i${i}`, STATUSES[i % 5], keys])
                await myc.commit()
              } else if (coll) {
                const ids = keys.map((k) => new Int32(k))
                if (delins) {
                  await coll.deleteMany({ _id: { $in: ids } } as any)
                  await coll.bulkWrite(
                    keys.map((k) => ({ updateOne: { filter: { _id: new Int32(k) } as any, update: { $setOnInsert: { customer_id: new Int32((k % 5000) + 1), status: "sisip ulang", amount: Decimal128.fromString("1.00"), note: `w${w} i${i}`, created_at: new Date(Math.floor(Date.now() / 1000) * 1000) } }, upsert: true } })),
                    { ordered: false }
                  )
                } else await coll.updateMany({ _id: { $in: ids } } as any, { $set: { note: `w${w} i${i}`, status: STATUSES[i % 5] } })
              }
              if (delins) st.delins++
              else st.upd++
            } catch (err) {
              st.errors++
              st.lastError = (err as Error).message.slice(0, 200)
              if (pgc) await pgc.query("ROLLBACK").catch(() => {})
              if (myc) await myc.rollback().catch(() => {})
            }
          }
          await pgc?.end().catch(() => {})
          await myc?.end().catch(() => {})
        })
      )
      run.hotSeconds = sec(Date.now() - hFrom)
      run.writersStats = stats
      run.txTotal = stats.reduce((a, s) => a + s.upd + s.delins, 0)
      run.txPerSec = Math.round(run.txTotal / run.hotSeconds)
      run.deadlocksOrErrors = stats.reduce((a, s) => a + s.errors, 0)
      run.res = summarizeSamples(hFrom, Date.now(), dirName)
      run.catchUpS = await d.waitCaughtUp(1800_000)
      say(`${dirName}: ${run.txTotal} transaksi panas (${run.txPerSec}/dtk, ${run.deadlocksOrErrors} galat penulis), lag maks ${run.res.lagMs.max} ms, kejar ${run.catchUpS} dtk`)
      run.validation = await d.validateFull()
      run.errorRecords = await d.errorRecords()
      run.warnLogs = await d.warnLogs()
      say(`${dirName}: validasi ${run.validation.status}, beda ${run.validation.diff}`)
    } catch (err) {
      run.error = (err as Error).message
      say(`${dirName}: GAGAL ${run.error}`)
      if (d.ids.job) run.warnLogs = await d.warnLogs().catch(() => null)
    }
    run.notes = await d.teardown()
    run.resAll = summarizeSamples(from, Date.now(), dirName)
    save()
    if (guardReason) break
  }
}

/** Hapus semua sisa st_* / rm_st_* (DB, job, pipeline, koneksi uji). */
async function stageCleanup() {
  await login()
  const out: Row = {}
  const jobs = (await api("GET", "/api/jobs")).jobs.filter((j: any) => j.name.startsWith("st "))
  for (const j of jobs) {
    if (["running", "queued", "paused", "retrying"].includes(j.status)) {
      await api("POST", `/api/jobs/${j.id}/cancel`).catch(() => {})
      await waitFor("batal", 120_000, async () => ["completed", "failed", "cancelled"].includes((await api("GET", `/api/jobs/${j.id}`)).job.status)).catch(() => {})
    }
    await api("DELETE", `/api/jobs/${j.id}`).catch(() => {})
  }
  out.jobs = jobs.length
  const pls = (await api("GET", "/api/pipelines")).pipelines.filter((p: any) => p.name.startsWith("st "))
  for (const p of pls) await api("DELETE", `/api/pipelines/${p.id}`).catch(() => {})
  out.pipelines = pls.length
  const cs = (await api("GET", "/api/connections")).connections.filter((c: any) => c.name.startsWith("st "))
  for (const c of cs) await api("DELETE", `/api/connections/${c.id}`).catch(() => {})
  out.connections = cs.length
  const pgDbs = await pgDo("postgres", async (c) => (await c.query(`SELECT datname FROM pg_database WHERE datname LIKE 'st\\_%'`)).rows.map((r: any) => r.datname as string), true)
  for (const db of pgDbs) await dropDb("pg", db)
  const myDbs = await myDo(undefined, async (c) => (((await c.query(`SHOW DATABASES LIKE 'st\\_%'`)) as any)[0] as Row[]).map((r) => Object.values(r)[0] as string))
  for (const db of myDbs) await dropDb("my", db)
  let mgDbs: string[] = []
  if (mongoAvailable) {
    try {
      mgDbs = (await (await mongo()).db("admin").admin().listDatabases({ nameOnly: true })).databases.map((x) => x.name).filter((n) => n.startsWith("rm_st_"))
      for (const db of mgDbs) await dropDb("mg", db)
    } catch (err) {
      out.mongoError = (err as Error).message
      say(`Mongo tidak bisa dibersihkan: ${out.mongoError}`)
    }
  }
  out.dropped = { pg: pgDbs, my: myDbs, mg: mgDbs }
  const slots = await pgDo("postgres", async (c) => (await c.query(`SELECT slot_name, database FROM pg_replication_slots`)).rows, true)
  out.slotsLeft = slots
  result.cleanup = out
  say(JSON.stringify(out))
}

// ───────────────────────── main ─────────────────────────
const STAGES: Record<string, () => Promise<void>> = { env: stageEnv, t1: stageT1, t2: stageT2, t3a: stageT3a, t3b: stageT3b, t3c: stageT3c, t4: stageT4, t5: stageT5, t6: stageT6, t7: stageT7, t8: stageT8, cleanup: stageCleanup }
async function main() {
  const fn = STAGES[stage]
  if (!fn) {
    console.error(`Pakai: npx tsx scripts/stress.ts <${Object.keys(STAGES).join("|")}> [--dirs=..] [opsi]`)
    process.exit(2)
  }
  if (stage !== "env" && stage !== "cleanup") {
    await preflight()
    startSampler()
  }
  try {
    await fn()
  } catch (err) {
    result.error = (err as Error).message
    say(`TAHAP GAGAL: ${result.error}`)
  } finally {
    await stopSampler()
    if (apiPidChanges.length) result.journalOnRestart = await journalTail(new Date(t0).toISOString(), 200)
    const f = save()
    say(`hasil: ${path.relative(process.cwd(), f)} (guard: ${guardReason ?? "-"}, restart ${API_UNIT} terdeteksi: ${apiPidChanges.length})`)
    await mongoClient?.close().catch(() => {})
  }
}
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    result.error = `dihentikan (${sig})`
    save()
    process.exit(130)
  })
main().then(
  () => process.exit(0),
  (err) => {
    console.error(redact(String(err?.stack ?? err)))
    process.exit(1)
  }
)
