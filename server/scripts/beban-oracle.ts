/**
 * Uji beban besar arah Oracle lewat API aplikasi (job sungguhan di rm-api).
 *
 *   npx tsx scripts/beban-oracle.ts snap   <ora-pg|pg-ora|ora-my|my-ora> --baris=1000000
 *   npx tsx scripts/beban-oracle.ts tangga <ora-pg|pg-ora|ora-my|my-ora> [--laju=250,500,1000,2000] [--menit=3] [--awal=200000]
 *   npx tsx scripts/beban-oracle.ts soak   <ora-pg|pg-ora|ora-my|my-ora> [--laju=300] [--menit=120] [--jeda-pada=60] [--jeda-menit=10]
 *   npx tsx scripts/beban-oracle.ts bersih <ora-pg|pg-ora|ora-my|my-ora>
 *   opsi tangga/soak: --sesi=2 (sesi penulis) --tx=20 (operasi per transaksi) --campuran=60,30,10 (insert,update,delete %)
 *   opsi soak: --arsip-tiap=N --arsip-umur=M (tiap N menit hapus arsip redo lebih tua dari M menit, bawaan 60)
 *   opsi umum: --keep (database uji tidak dihapus), --label=x
 *
 * - snap: tabel N baris dibuat di sumber (di server: CONNECT BY / generate_series), job snapshot_cdc sampai fase CDC,
 *   lalu sidik jari agregat penuh + 5.000 baris acak dibandingkan persis.
 * - tangga: laju tulis sumber dinaikkan bertahap (campuran 60% insert / 30% update / 10% delete, transaksi 20 operasi);
 *   per anak tangga: laju tulis tercapai, laju terapan job, lag maks/akhir, waktu menyusul.
 * - soak: sumber sibuk berjam-jam pada laju tetap; opsional job dijeda di tengah (backlog) lalu dilanjutkan; di akhir
 *   seluruh tabel dibandingkan baris per baris.
 * Tiap 10 dtk sampel: RSS/CPU rm-api, lag, peristiwa terbaca/terapan, disk kosong; tiap 60 dtk ukuran arsip redo.
 * Penjaga: berhenti bila disk kosong < 10 GB. Database uji: st_beban_* (PostgreSQL/MySQL) dan RM_BEBAN_* (Oracle), dihapus
 * di akhir kecuali --keep. Kredensial dari ~/rahasia.txt dan ~/oracle-rm.env, tidak pernah dicetak.
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"
import pg from "pg"
import mysql from "mysql2/promise"
import oracledb from "oracledb"
import { Decimal128, MongoClient } from "mongodb"

type Row = Record<string, any>
const stage = process.argv[2] ?? ""
const arah = process.argv[3] ?? ""
const argv = process.argv.slice(4)
const opt = (n: string, d?: string) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d
const keep = argv.includes("--keep")
if (!["snap", "tangga", "soak", "bersih"].includes(stage) || !["ora-pg", "pg-ora", "ora-my", "my-ora", "ora-mg", "mg-ora"].includes(arah)) {
  console.error("Pakai: npx tsx scripts/beban-oracle.ts <snap|tangga|soak|bersih> <ora-pg|pg-ora|ora-my|my-ora|ora-mg|mg-ora> [opsi]")
  process.exit(2)
}
const oraSrc = arah.startsWith("ora-")
/** mitra Oracle: PostgreSQL, MySQL, atau MongoDB */
const isMy = arah.includes("my")
const isMg = arah.includes("mg")
/** MongoDB: cluster bersama, hanya database rm_mx_*, maks 20 rb dokumen per koleksi (aturan tugas) */
const MG_MAX_DOCS = 19_900

// ───────────── kredensial (tidak pernah dicetak) ─────────────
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
  adminEmail: secret("app_admin_email"),
  adminPass: secret("app_admin_password"),
  myRootPass: secret("mysql_root_password").split(/\s+/)[0],
}
const oraEnv = readFileSync(path.join(home, "oracle-rm.env"), "utf8")
const oenv = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(oraEnv)?.[1]?.trim() ?? ""
const ORA = { system: oenv("ORACLE_PASSWORD"), cdc: oenv("RM_CDC_PASSWORD"), host: "127.0.0.1", port: 1521, pdb: "FREEPDB1", cdb: "FREE" }
const ownerPass = "Rm" + randomBytes(9).toString("hex")
let mongoUri = ""
let mongoUser = ""
let mongoPass = ""
let mongoUriNoCred = ""
let mongoHost = ""
if (isMg) {
  const raw = readFileSync(path.join(home, "mongo-rm.uri"), "utf8").trim()
  const m = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@([^/?]*)(.*)$/.exec(raw)
  if (!m) throw new Error("format ~/mongo-rm.uri tidak dikenali")
  const [u, pw] = m[2].split(":")
  mongoUri = raw
  mongoUser = decodeURIComponent(u)
  mongoPass = decodeURIComponent(pw ?? "")
  mongoUriNoCred = m[1] + m[3] + m[4]
  mongoHost = m[3].split(",")[0].split(":")[0]
}
const secrets = [S.pgPass, S.pgSuperPass, S.adminPass, S.myRootPass, ORA.system, ORA.cdc, ownerPass, mongoPass, mongoUri].filter((v) => v.length >= 4)
const redact = (s: string) => secrets.reduce((acc, v) => acc.split(v).join("***"), s.replace(/(mongodb(?:\+srv)?:\/\/)[^@/\s]+@/g, "$1***@"))
const t0 = Date.now()
const say = (m: string) => console.log(redact(`[${stage} ${arah} +${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
oracledb.fetchAsString = [oracledb.NUMBER]

const X_DB = (isMg ? "rm_mx_beban_" : "st_beban_") + (oraSrc ? "tgt" : "src")
if (isMg && !X_DB.startsWith("rm_mx_")) throw new Error("database MongoDB uji harus berawalan rm_mx_")
let mongoClient: MongoClient | null = null
async function mongoDb() {
  if (!mongoClient) {
    mongoClient = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 15_000 })
    await mongoClient.connect()
  }
  return mongoClient.db(X_DB)
}
const ORA_USER = oraSrc ? "RM_BEBAN_SRC" : "RM_BEBAN_TGT"
const oraScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "oracle-uji.sh")

// ───────────── koneksi langsung ─────────────
const pgTypes = { getTypeParser: (oid: number, f?: any) => ([1082, 1114, 1184, 1700, 20].includes(oid) ? (v: string) => v : pg.types.getTypeParser(oid, f)) }
async function pgDo<T>(db: string, fn: (c: pg.Client) => Promise<T>, superuser = false): Promise<T> {
  const c = new pg.Client({ host: "127.0.0.1", port: 5432, database: db, user: superuser ? S.pgSuper : S.pgUser, password: superuser ? S.pgSuperPass : S.pgPass, types: pgTypes as any })
  c.on("error", () => {})
  await c.connect()
  try {
    await c.query("SET TimeZone = 'UTC'")
    return await fn(c)
  } finally {
    await c.end().catch(() => {})
  }
}
async function oraConn(who: "system" | "owner") {
  const c = await oracledb.getConnection({
    user: who === "system" ? "SYSTEM" : ORA_USER,
    password: who === "system" ? ORA.system : ownerPass,
    connectString: `${ORA.host}:${ORA.port}/${ORA.pdb}`,
  })
  await c.execute(`ALTER SESSION SET TIME_ZONE = '+00:00'`)
  return c
}
async function oraDo<T>(who: "system" | "owner", fn: (c: oracledb.Connection) => Promise<T>): Promise<T> {
  const c = await oraConn(who)
  try {
    return await fn(c)
  } finally {
    await c.close().catch(() => {})
  }
}

/** koneksi mitra (PG/MySQL) dengan satu bentuk: q(sql, params) → baris; placeholder $n (PG) atau ? (MySQL) */
interface XConn {
  q(sql: string, params?: unknown[]): Promise<Row[]>
  end(): Promise<void>
}
async function xConn(db: string | null = X_DB, admin = false): Promise<XConn> {
  if (isMy) {
    const c = await mysql.createConnection({ allowPublicKeyRetrieval: true, host: "127.0.0.1", port: 3306, user: "root", password: S.myRootPass, database: db ?? undefined, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, multipleStatements: false })
    c.on("error", () => {})
    await c.query("SET time_zone = '+00:00'")
    return { q: async (sql, params) => ((await c.query(sql, params))[0] as Row[]), end: () => c.end().catch(() => {}) }
  }
  const c = new pg.Client({ host: "127.0.0.1", port: 5432, database: db ?? "postgres", user: admin ? S.pgSuper : S.pgUser, password: admin ? S.pgSuperPass : S.pgPass, types: pgTypes as any })
  c.on("error", () => {})
  await c.connect()
  await c.query("SET TimeZone = 'UTC'")
  return { q: async (sql, params) => (await c.query(sql, params as any[])).rows, end: () => c.end().catch(() => {}) }
}
async function xDo<T>(db: string | null, fn: (c: XConn) => Promise<T>, admin = false): Promise<T> {
  const c = await xConn(db, admin)
  try {
    return await fn(c)
  } finally {
    await c.end()
  }
}

// ───────────── API aplikasi ─────────────
// BEBAN_API / BEBAN_API_UNIT: instans uji lain (unit systemd sementara); bawaan produksi. Keduanya wajib bersama
// supaya RSS/CPU diambil dari proses instans uji.
const API = process.env.BEBAN_API ?? "http://127.0.0.1:4000"
const API_UNIT = process.env.BEBAN_API_UNIT ?? "rm-api"
if (process.env.BEBAN_API && !process.env.BEBAN_API_UNIT) throw new Error("BEBAN_API butuh BEBAN_API_UNIT")
let cookie = ""
async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(API + url, {
    method,
    headers: method === "GET" || method === "DELETE" ? { cookie } : { "content-type": "application/json", cookie },
    body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body ?? {}),
  })
  const sc = res.headers.get("set-cookie")
  if (sc) cookie = sc.split(";")[0]
  const text = await res.text()
  if (!res.ok) throw new Error(redact(`${method} ${url} → ${res.status}: ${text.slice(0, 800)}`))
  return (text ? JSON.parse(text) : null) as T
}
const login = () => api("POST", "/api/auth/login", { email: S.adminEmail, password: S.adminPass })
const jobDetail = (id: string) => api("GET", `/api/jobs/${id}`)

// ───────────── database uji ─────────────
async function dropAll() {
  if (isMg) await (await mongoDb()).dropDatabase()
  else if (isMy) await xDo(null, (c) => c.q(`DROP DATABASE IF EXISTS \`${X_DB}\``))
  else await pgDo(
    "postgres",
    async (c) => {
      await c.query(`SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE database = $1 AND active_pid IS NOT NULL`, [X_DB])
      await sleep(300)
      await c.query(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND NOT active`, [X_DB])
      await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [X_DB])
      await c.query(`DROP DATABASE IF EXISTS ${X_DB}`)
    },
    true
  )
  await oraDo("system", async (c) => {
    const r = await c.execute<[string]>(`SELECT COUNT(*) FROM dba_users WHERE username = :u`, { u: ORA_USER })
    if (!Number(r.rows?.[0]?.[0])) return
    const ses = await c.execute<[string, string]>(`SELECT sid, serial# FROM v$session WHERE username = :u`, { u: ORA_USER })
    for (const [sid, serial] of ses.rows ?? []) await c.execute(`ALTER SYSTEM KILL SESSION '${sid},${serial}' IMMEDIATE`).catch(() => {})
    await c.execute(`DROP USER ${ORA_USER} CASCADE`)
  })
}
async function createAll() {
  await dropAll()
  if (isMg) {
    // MongoDB membuat database saat dokumen pertama ditulis
  } else if (isMy) await xDo(null, (c) => c.q(`CREATE DATABASE \`${X_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`))
  else await pgDo("postgres", (c) => c.query(`CREATE DATABASE ${X_DB} OWNER ${S.pgUser}`), true)
  await oraDo("system", async (c) => {
    await c.execute(`CREATE USER ${ORA_USER} IDENTIFIED BY "${ownerPass}" QUOTA UNLIMITED ON USERS`)
    await c.execute(`GRANT CREATE SESSION, CREATE TABLE TO ${ORA_USER}`)
  })
}

/** n baris deterministik di sumber, dibuat di server dalam potongan 500 rb */
const mgDoc = (i: number) => ({
  _id: i,
  name: `item-${i}`,
  qty: i % 1000,
  price: Decimal128.fromString((((i * 7919) % 1000000) / 100).toFixed(2)),
  note: i % 5 === 0 ? null : `catatan ${i}`,
  updated_at: new Date(Date.UTC(2021, 5, 1) + i * 1000),
})
async function seed(n: number) {
  const started = Date.now()
  if (isMg && n > 19_500) throw new Error(`MongoDB dibatasi 20 rb dokumen per koleksi: --baris/--awal maks 19500 (diminta ${n})`)
  if (oraSrc) {
    await oraDo("owner", async (c) => {
      await c.execute(`CREATE TABLE BB_ITEMS (ID NUMBER(12) PRIMARY KEY, NAME VARCHAR2(100 CHAR), QTY NUMBER(10), PRICE NUMBER(12,2), NOTE VARCHAR2(400 CHAR), UPDATED_AT TIMESTAMP(6))`)
      for (let a = 0; a < n; a += 500_000) {
        const b = Math.min(n, a + 500_000)
        await c.execute(
          `INSERT /*+ APPEND */ INTO BB_ITEMS
           SELECT r, 'item-' || r, MOD(r, 1000), MOD(r * 7919, 1000000) / 100, CASE WHEN MOD(r, 5) = 0 THEN NULL ELSE 'catatan ' || r END,
                  TIMESTAMP '2021-06-01 00:00:00' + NUMTODSINTERVAL(r, 'SECOND')
             FROM (SELECT ${a} + LEVEL AS r FROM dual CONNECT BY LEVEL <= ${b - a})`
        )
        await c.commit()
      }
    })
    await oraDo("system", (c) => c.execute(`ALTER TABLE ${ORA_USER}.BB_ITEMS ADD SUPPLEMENTAL LOG DATA (PRIMARY KEY) COLUMNS`))
    await oraDo("system", (c) => c.execute(`BEGIN DBMS_STATS.GATHER_TABLE_STATS('${ORA_USER}', 'BB_ITEMS'); END;`))
  } else if (isMg) {
    const col = (await mongoDb()).collection<any>("bb_items")
    for (let a = 1; a <= n; a += 5000) await col.insertMany(Array.from({ length: Math.min(5000, n - a + 1) }, (_, k) => mgDoc(a + k)), { ordered: false })
  } else if (isMy) {
    await xDo(X_DB, async (c) => {
      await c.q(`CREATE TABLE bb_items (id bigint PRIMARY KEY, name varchar(100), qty int, price decimal(12,2), note varchar(400), updated_at datetime(6))`)
      await c.q(`SET SESSION cte_max_recursion_depth = 1000000`)
      for (let a = 0; a < n; a += 500_000) {
        const b = Math.min(n, a + 500_000)
        await c.q(
          `INSERT INTO bb_items
           WITH RECURSIVE g(r) AS (SELECT ${a + 1} UNION ALL SELECT r + 1 FROM g WHERE r < ${b})
           SELECT r, CONCAT('item-', r), r % 1000, ((r * 7919) % 1000000) / 100, CASE WHEN r % 5 = 0 THEN NULL ELSE CONCAT('catatan ', r) END,
                  TIMESTAMP '2021-06-01 00:00:00' + INTERVAL r SECOND FROM g`
        )
      }
      await c.q(`ANALYZE TABLE bb_items`)
    })
  } else {
    await pgDo(X_DB, async (c) => {
      await c.query(`CREATE TABLE bb_items (id bigint PRIMARY KEY, name varchar(100), qty int, price numeric(12,2), note varchar(400), updated_at timestamp(6))`)
      for (let a = 0; a < n; a += 500_000) {
        const b = Math.min(n, a + 500_000)
        await c.query(
          `INSERT INTO bb_items SELECT r, 'item-' || r, r % 1000, ((r * 7919) % 1000000) / 100.0, CASE WHEN r % 5 = 0 THEN NULL ELSE 'catatan ' || r END,
                  timestamp '2021-06-01 00:00:00' + r * interval '1 second' FROM generate_series(${a + 1}::bigint, ${b}::bigint) r`
        )
      }
      await c.query(`ANALYZE bb_items`)
    })
  }
  say(`sumber diisi ${n.toLocaleString("id-ID")} baris dalam ${((Date.now() - started) / 1000).toFixed(0)} dtk`)
}

// ───────────── job ─────────────
interface Ctx {
  job?: string
  pipeline?: string
  src?: string
  tgt?: string
}
const ctx: Ctx = {}
function connBody(role: "src" | "tgt") {
  const name = `beban ${arah} ${role === "src" ? "sumber" : "target"}`
  const isOra = (role === "src") === oraSrc
  if (!isOra && isMg) return { name, type: "mongodb", host: mongoHost, port: 27017, database: X_DB, username: mongoUser, password: mongoPass, options: { uri: mongoUriNoCred }, maxConcurrentJobs: 2 }
  if (!isOra && isMy) return { name, type: "mysql", host: "127.0.0.1", port: 3306, database: X_DB, username: "root", password: S.myRootPass, options: {}, maxConcurrentJobs: 2 }
  if (!isOra) return { name, type: "postgresql", host: "127.0.0.1", port: 5432, database: X_DB, username: S.pgUser, password: S.pgPass, options: {}, maxConcurrentJobs: 2 }
  if (role === "src") return { name, type: "oracle", host: ORA.host, port: ORA.port, database: ORA.pdb, username: "C##RM_CDC", password: ORA.cdc, options: { cdbService: ORA.cdb, schemas: [ORA_USER] }, maxConcurrentJobs: 2 }
  return { name, type: "oracle", host: ORA.host, port: ORA.port, database: ORA.pdb, username: ORA_USER, password: ownerPass, options: {}, maxConcurrentJobs: 2 }
}
async function startJob(settings: Row = {}) {
  for (const role of ["src", "tgt"] as const) {
    const { connection } = await api("POST", "/api/connections", connBody(role))
    ctx[role] = connection.id
    const t = await api("POST", `/api/connections/${connection.id}/test`)
    if (!t.ok) throw new Error(`tes koneksi ${role} gagal: ${t.error}`)
  }
  const table = oraSrc ? `${ORA_USER}.BB_ITEMS` : isMy || isMg ? `${X_DB}.bb_items` : "public.bb_items"
  await api("GET", `/api/connections/${ctx.src}/schema?tables=${encodeURIComponent(table)}&refresh=1`)
  const draft = await api("POST", "/api/pipelines/draft", { sourceConnectionId: ctx.src, targetConnectionId: ctx.tgt, tables: [table], targetNamespace: oraSrc ? (isMy || isMg ? X_DB : "public") : ORA_USER })
  const { pipeline } = await api("POST", "/api/pipelines", { name: `beban ${arah} ${stage}`, sourceConnectionId: ctx.src, targetConnectionId: ctx.tgt, definition: draft.definition })
  ctx.pipeline = pipeline.id
  const created = await api("POST", "/api/jobs", { name: `beban ${arah} ${stage}`, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none", ...settings } })
  ctx.job = created.job.id
  return ctx.job as string
}
async function waitCdc(id: string, timeoutMs: number) {
  const until = Date.now() + timeoutMs
  for (;;) {
    const d = await jobDetail(id)
    if (d.job.status === "failed") throw new Error(`job gagal: ${d.job.error}`)
    if (d.job.snapshotCompletedAt && d.job.phase === "cdc" && d.job.status === "running") return d
    if (Date.now() > until) throw new Error("snapshot tidak selesai dalam batas waktu")
    await sleep(2000)
  }
}
async function teardown() {
  try {
    await login()
    if (ctx.job) {
      const st = (await jobDetail(ctx.job)).job.status
      if (["running", "queued", "paused", "retrying"].includes(st)) {
        await api("POST", `/api/jobs/${ctx.job}/cancel`).catch(() => {})
        for (let k = 0; k < 60; k++) {
          if (["completed", "failed", "cancelled"].includes((await jobDetail(ctx.job)).job.status)) break
          await sleep(2000)
        }
      }
      await api("DELETE", `/api/jobs/${ctx.job}`).catch((e) => say(`hapus job: ${e.message}`))
    }
    if (ctx.pipeline) await api("DELETE", `/api/pipelines/${ctx.pipeline}`).catch(() => {})
    for (const r of ["src", "tgt"] as const) if (ctx[r]) await api("DELETE", `/api/connections/${ctx[r]}`).catch(() => {})
  } catch (err) {
    say(`teardown: ${(err as Error).message}`)
  }
  if (!keep) {
    await dropAll().catch((e) => say(`hapus database uji: ${e.message}`))
    try {
      execFileSync("bash", [oraScript, "bersihkan-arsip", "0"], { stdio: "ignore" })
    } catch {
      say("pembersihan arsip redo gagal (tidak fatal)")
    }
  }
}

// ───────────── sampel sumber daya ─────────────
interface Sample {
  t: number
  rssMb: number | null
  rssAnonMb?: number | null
  cpuPct: number | null
  lagMs: number | null
  read: number | null
  applied: number | null
  status: string
  diskFreeGb: number
  archMb?: number | null
  written: number
}
const samples: Sample[] = []
let lastCpu: { t: number; ticks: number } | null = null
function apiProc(): { rssMb: number | null; rssAnonMb: number | null; cpuPct: number | null } {
  try {
    const pid = Number(execFileSync("systemctl", ["show", "-p", "MainPID", "--value", API_UNIT], { encoding: "utf8" }).trim())
    const status = readFileSync(`/proc/${pid}/status`, "utf8")
    const rss = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024
    // RssAnon: heap V8 + memori native (malloc); tanpa berkas yang dipetakan
    const anon = Number(/RssAnon:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024
    const st = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")
    const ticks = Number(st[11]) + Number(st[12])
    const now = Date.now()
    let cpu: number | null = null
    if (lastCpu) cpu = ((ticks - lastCpu.ticks) / 100 / ((now - lastCpu.t) / 1000)) * 100
    lastCpu = { t: now, ticks }
    return { rssMb: Math.round(rss), rssAnonMb: Math.round(anon), cpuPct: cpu === null ? null : Math.round(cpu) }
  } catch {
    return { rssMb: null, rssAnonMb: null, cpuPct: null }
  }
}
const diskFreeGb = () => {
  const s = statfsSync("/")
  return Math.round(((s.bavail * s.bsize) / 1024 ** 3) * 10) / 10
}
function archMb(): number | null {
  try {
    const out = execFileSync("podman", ["exec", "oracle-rm", "du", "-sm", "/opt/oracle/oradata/FREE/arch"], { encoding: "utf8", env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}` } })
    return Number(out.split(/\s+/)[0])
  } catch {
    return null
  }
}
let written = 0
let guard: string | null = null
let sampler: NodeJS.Timeout | null = null
function startSampler(jobId: string) {
  let n = 0
  const tick = async () => {
    const d = await jobDetail(jobId).catch(() => null)
    const p = apiProc()
    const s: Sample = {
      t: Math.round((Date.now() - t0) / 1000),
      ...p,
      lagMs: d?.metrics?.cdc?.lagMs ?? d?.job?.lagMs ?? null,
      read: d?.metrics?.cdc?.reader?.events ?? null,
      applied: d?.metrics?.cdc?.writer?.events ?? null,
      status: d?.job?.status ?? "?",
      diskFreeGb: diskFreeGb(),
      written,
    }
    if (n % 6 === 0 && isMg) {
      const cnt = await (await mongoDb()).collection("bb_items").estimatedDocumentCount().catch(() => null)
      ;(s as any).mgDocs = cnt
      if (cnt !== null && cnt > MG_MAX_DOCS && !guard) guard = `koleksi MongoDB ${cnt} dokumen (> ${MG_MAX_DOCS})`
    }
    if (n++ % 6 === 0) s.archMb = archMb()
    samples.push(s)
    if (s.diskFreeGb < 10 && !guard) guard = `disk kosong ${s.diskFreeGb} GB (< 10 GB)`
  }
  void tick()
  sampler = setInterval(() => void tick(), 10_000)
}

// ───────────── penulis beban di sumber ─────────────
/** campuran 60% insert / 30% update / 10% delete, transaksi `txSize` operasi; laju dalam operasi (baris) per detik */
/** --campuran=insert,update,delete dalam persen (bawaan 60,30,10) */
const MIX = (() => {
  // MongoDB: ukuran koleksi tidak boleh tumbuh (batas 20 rb): bawaan 10/80/10, insert tidak boleh melebihi delete
  const [i, u, d] = (opt("campuran", isMg ? "10,80,10" : "60,30,10") as string).split(",").map(Number)
  if (![i, u, d].every((v) => v >= 0) || Math.abs(i + u + d - 100) > 0.001) throw new Error("--campuran harus tiga persen berjumlah 100, mis. 10,80,10")
  if (isMg && i > d) throw new Error("MongoDB: --campuran insert tidak boleh melebihi delete (batas 20 rb dokumen)")
  return [i / 100, u / 100, d / 100]
})()
class Writer {
  private stopFlag = false
  private nextId: number
  constructor(
    private readonly maxStart: number,
    private readonly sessions = 2,
    private readonly txSize = 20
  ) {
    this.nextId = 50_000_000
  }
  rate = 0
  async run() {
    const conns = await Promise.all(Array.from({ length: this.sessions }, () => (oraSrc ? oraConn("owner") : isMg ? mongoDb() : isMy ? xConn() : this.pgConn())))
    try {
      await Promise.all(conns.map((c, w) => this.loop(c, w)))
    } finally {
      if (!isMg || oraSrc) for (const c of conns) await ((c as any).close?.() ?? (c as any).end?.()).catch?.(() => {})
    }
  }
  stop() {
    this.stopFlag = true
  }
  private async pgConn() {
    const c = new pg.Client({ host: "127.0.0.1", port: 5432, database: X_DB, user: S.pgUser, password: S.pgPass })
    c.on("error", () => {})
    await c.connect()
    return c
  }
  private rnd(n: number) {
    return 1 + Math.floor(Math.random() * n)
  }
  private async loop(c: any, w: number) {
    // delete mengambil baris yang disisipkan sesi ini sendiri (terlama dulu): tiap delete nyata, kunci awal tetap utuh,
    // sehingga campuran insert = delete menjaga ukuran tabel selama soak panjang
    const pool: number[] = []
    let budgetStart = Date.now()
    let doneInSecond = 0
    while (!this.stopFlag && !guard) {
      const perSession = this.rate / this.sessions
      if (perSession <= 0) {
        await sleep(200)
        continue
      }
      const now = Date.now()
      if (now - budgetStart >= 1000) {
        budgetStart = now
        doneInSecond = 0
      }
      if (doneInSecond >= perSession) {
        await sleep(Math.max(5, 1000 - (now - budgetStart)))
        continue
      }
      const ops: ("i" | "u" | "d")[] = Array.from({ length: this.txSize }, () => {
        const x = Math.random()
        return x < MIX[0] ? "i" : x < MIX[0] + MIX[1] ? "u" : "d"
      })
      const ins = ops.filter((o) => o === "i").map(() => this.nextId++)
      // tiap sesi hanya menyentuh kunci awal miliknya (id % sesi = w), terurut: tanpa deadlock antarsesi (ORA-00060)
      const mine = () => {
        const k = this.rnd(this.maxStart)
        const id = k - (k % this.sessions) + w
        return id >= 1 && id <= this.maxStart ? id : w + this.sessions
      }
      const upd = ops.filter((o) => o === "u").map(mine).sort((a, b) => a - b)
      const del = ops
        .filter((o) => o === "d")
        .map(() => pool.shift() ?? mine())
        .sort((a, b) => a - b)
      const tag = `w${w}-${Date.now() % 100000}`
      try {
        if (oraSrc) {
          if (ins.length)
            await c.executeMany(
              `INSERT INTO BB_ITEMS VALUES (:1, :2, :3, :4, :5, SYSTIMESTAMP)`,
              ins.map((id) => [id, `baru-${id}`, id % 1000, (id % 100000) / 100, `beban ${tag}`])
            )
          // satu round trip untuk semua update transaksi (dulu satu per baris: penulis jenuh di ±1.100 op/dtk)
          if (upd.length) await c.executeMany(`UPDATE BB_ITEMS SET QTY = QTY + 1, NOTE = :1, UPDATED_AT = SYSTIMESTAMP WHERE ID = :2`, upd.map((id) => [`ubah ${tag}`, id]))
          if (del.length) await c.executeMany(`DELETE FROM BB_ITEMS WHERE ID = :1`, del.map((id) => [id]))
          await c.commit()
        } else if (isMg) {
          const now = new Date()
          const ops: any[] = [
            ...ins.map((id) => ({ insertOne: { document: { ...mgDoc(id), name: `baru-${id}`, note: `beban ${tag}`, updated_at: now } } })),
            ...upd.map((id) => ({ updateOne: { filter: { _id: id }, update: { $inc: { qty: 1 }, $set: { note: `ubah ${tag}`, updated_at: now } } } })),
            ...del.map((id) => ({ deleteOne: { filter: { _id: id } } })),
          ]
          if (ops.length) await (c as any).collection("bb_items").bulkWrite(ops, { ordered: true })
        } else if (isMy) {
          const x = c as XConn
          await x.q("START TRANSACTION")
          if (ins.length) await x.q(`INSERT INTO bb_items VALUES ?`, [ins.map((id) => [id, `baru-${id}`, id % 1000, ((id % 100000) / 100).toFixed(2), `beban ${tag}`, new Date().toISOString().slice(0, 23).replace("T", " ")])])
          if (upd.length) await x.q(`UPDATE bb_items SET qty = qty + 1, note = ?, updated_at = NOW(6) WHERE id IN (?)`, [`ubah ${tag}`, upd])
          if (del.length) await x.q(`DELETE FROM bb_items WHERE id IN (?)`, [del])
          await x.q("COMMIT")
        } else {
          await c.query("BEGIN")
          if (ins.length)
            await c.query(
              `INSERT INTO bb_items SELECT x, 'baru-' || x, x % 1000, (x % 100000) / 100.0, $2, now() FROM unnest($1::bigint[]) x`,
              [ins, `beban ${tag}`]
            )
          if (upd.length) await c.query(`UPDATE bb_items SET qty = qty + 1, note = $2, updated_at = now() WHERE id = ANY($1::bigint[])`, [upd, `ubah ${tag}`])
          if (del.length) await c.query(`DELETE FROM bb_items WHERE id = ANY($1::bigint[])`, [del])
          await c.query("COMMIT")
        }
        pool.push(...ins)
        written += this.txSize
        doneInSecond += this.txSize
      } catch (err) {
        say(`penulis ${w}: ${(err as Error).message.split("\n")[0]}`)
        if (isMy && !oraSrc) await (c as XConn).q("ROLLBACK").catch(() => {})
        else if (!oraSrc) await c.query("ROLLBACK").catch(() => {})
        else await c.rollback().catch(() => {})
        await sleep(500)
      }
    }
  }
}

// ───────────── perbandingan ─────────────
const tsNorm = (v: unknown) => (v === null || v === undefined ? "∅" : String(v).replace("T", " ").replace(/Z$/, "").padEnd(26, "0").slice(0, 26))
const decNorm = (v: unknown) => (v === null || v === undefined ? "∅" : Number(v).toFixed(2))
const rowKey = (r: Row) => [String(r.id), r.name ?? "∅", String(r.qty ?? "∅"), decNorm(r.price), r.note ?? "∅", tsNorm(r.updated_at)].join("|")
const ORA_SEL = `TO_CHAR(ID) AS "id", NAME AS "name", TO_CHAR(QTY) AS "qty", TO_CHAR(PRICE) AS "price", NOTE AS "note", TO_CHAR(UPDATED_AT, 'YYYY-MM-DD HH24:MI:SS.FF6') AS "updated_at"`
const PG_SEL = `id::text AS id, name, qty::text AS qty, price::text AS price, note, to_char(updated_at, 'YYYY-MM-DD HH24:MI:SS.US') AS updated_at`

async function oraRange(c: oracledb.Connection, from: number, to: number): Promise<Row[]> {
  const r = await c.execute<Row>(`SELECT ${ORA_SEL} FROM ${ORA_USER}.BB_ITEMS WHERE ID > :a AND ID <= :b ORDER BY ID`, { a: from, b: to }, { outFormat: oracledb.OUT_FORMAT_OBJECT, fetchArraySize: 5000 })
  return r.rows ?? []
}
const MY_SEL = `CAST(id AS CHAR) AS id, name, CAST(qty AS CHAR) AS qty, CAST(price AS CHAR) AS price, note, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at`
const X_SEL = isMy ? MY_SEL : PG_SEL
const ph = (i: number) => (isMy ? "?" : `$${i}`)
const xRange = (c: XConn, from: number, to: number) => c.q(`SELECT ${X_SEL} FROM bb_items WHERE id > ${ph(1)} AND id <= ${ph(2)} ORDER BY id`, [from, to])

/** seluruh tabel, potongan per rentang kunci; sumber dan target dibaca bergantian */
type CompareResult = { same: boolean; sourceCount: number; targetCount: number; missing: number; extra: number; diffs: number; examples: unknown[] }
/** MongoDB: koleksi ≤ 20 rb dokumen, jadi kedua sisi dibaca utuh; nama kolom dibandingkan tanpa peka huruf, kunci id/_id,
 *  waktu sampai milidetik (Date MongoDB tidak menyimpan mikrodetik) */
const tsMs = (v: unknown) => (v === null || v === undefined ? "∅" : (v instanceof Date ? v.toISOString() : String(v)).replace("T", " ").replace(/Z$/, "").padEnd(23, "0").slice(0, 23))
function mgKey(r: Row): string {
  const l: Row = {}
  for (const [k, v] of Object.entries(r)) l[k.toLowerCase()] = v
  const id = l.id ?? l._id
  const price = l.price === null || l.price === undefined ? "∅" : Number(String(l.price)).toFixed(2)
  return [String(id), l.name ?? "∅", l.qty === null || l.qty === undefined ? "∅" : String(Number(String(l.qty))), price, l.note ?? "∅", tsMs(l.updated_at)].join("|")
}
async function compareMg(): Promise<CompareResult> {
  const docs = await (await mongoDb()).collection("bb_items").find({}).toArray()
  const mg = new Map(docs.map((d) => [String(d._id), mgKey(d as Row)]))
  const oraRows = await oraDo("system", async (c) => {
    const t = await c.execute<[string]>(`SELECT table_name FROM all_tables WHERE owner = :o AND UPPER(table_name) = 'BB_ITEMS'`, { o: ORA_USER })
    const name = t.rows?.[0]?.[0]
    if (!name) throw new Error(`tabel BB_ITEMS tidak ada di ${ORA_USER}`)
    // daftar kolom eksplisit: TIMESTAMP/DATE lewat TO_CHAR (tanpa konversi zona waktu lokal), CLOB (string dari MongoDB) sebagai teks
    const cols = await c.execute<[string, string]>(`SELECT column_name, data_type FROM all_tab_columns WHERE owner = :o AND table_name = :t ORDER BY column_id`, { o: ORA_USER, t: name })
    const sel = (cols.rows ?? [])
      .map(([cn, ty]) => {
        const q = `"${cn}"`
        if (ty === "DATE") return `TO_CHAR(${q}, 'YYYY-MM-DD HH24:MI:SS') AS ${q}`
        if (/^TIMESTAMP\(\d\) WITH (LOCAL )?TIME ZONE$/.test(ty)) return `TO_CHAR(SYS_EXTRACT_UTC(${q}), 'YYYY-MM-DD HH24:MI:SS.FF6') AS ${q}`
        if (/^TIMESTAMP/.test(ty)) return `TO_CHAR(${q}, 'YYYY-MM-DD HH24:MI:SS.FF6') AS ${q}`
        return q
      })
      .join(", ")
    const r = await c.execute<Row>(`SELECT ${sel} FROM ${ORA_USER}."${name}"`, [], {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
      fetchArraySize: 5000,
      fetchInfo: Object.fromEntries((cols.rows ?? []).filter(([, ty]) => ty === "CLOB").map(([cn]) => [cn, { type: oracledb.STRING }])),
    })
    return r.rows ?? []
  })
  const ora = new Map(oraRows.map((r) => { const k = mgKey(r); return [k.split("|")[0], k] as const }))
  const [src, tgt] = oraSrc ? [ora, mg] : [mg, ora]
  const out: CompareResult = { same: true, sourceCount: src.size, targetCount: tgt.size, missing: 0, extra: 0, diffs: 0, examples: [] }
  for (const [id, k] of src) {
    const t = tgt.get(id)
    if (t === undefined) {
      out.missing++
      if (out.examples.length < 10) out.examples.push({ id, masalah: "tidak ada di target" })
    } else if (t !== k) {
      out.diffs++
      if (out.examples.length < 10) out.examples.push({ id, sumber: k, target: t })
    }
  }
  for (const id of tgt.keys()) if (!src.has(id)) {
    out.extra++
    if (out.examples.length < 10) out.examples.push({ id, masalah: "hanya ada di target" })
  }
  out.same = out.missing === 0 && out.extra === 0 && out.diffs === 0
  return out
}

async function compareAll(): Promise<CompareResult> {
  if (isMg) return compareMg()
  const oc = await oraConn("system")
  const pc = await xConn()
  try {
    // kunci awal 1..N, kunci baru dari penulis mulai 50.000.000: dua rentang, tanpa ratusan potongan kosong di antaranya
    const maxOf = async (lo: number, hi: number) =>
      Math.max(
        Number((await oc.execute<[string]>(`SELECT NVL(MAX(ID), 0) FROM ${ORA_USER}.BB_ITEMS WHERE ID > :a AND ID <= :b`, { a: lo, b: hi })).rows?.[0]?.[0] ?? 0),
        Number((await pc.q(`SELECT COALESCE(MAX(id), 0) AS m FROM bb_items WHERE id > ${ph(1)} AND id <= ${ph(2)}`, [lo, hi]))[0].m)
      )
    const maxLow = await maxOf(0, 49_999_999)
    const maxHigh = await maxOf(49_999_999, 9e15)
    const out = { same: true, sourceCount: 0, targetCount: 0, missing: 0, extra: 0, diffs: 0, examples: [] as unknown[] }
    const ranges: [number, number][] = []
    for (let a = 0; a < maxLow; a += 100_000) ranges.push([a, a + 100_000])
    for (let a = 49_999_999; a < maxHigh; a += 100_000) ranges.push([a, a + 100_000])
    for (const [a, b] of ranges) {
      const [o, p] = await Promise.all([oraRange(oc, a, b), xRange(pc, a, b)])
      const src = oraSrc ? o : p
      const tgt = new Map((oraSrc ? p : o).map((r) => [String(r.id), r]))
      out.sourceCount += src.length
      out.targetCount += tgt.size
      for (const s of src) {
        const t = tgt.get(String(s.id))
        if (!t) {
          out.missing++
          if (out.examples.length < 10) out.examples.push({ id: s.id, masalah: "tidak ada di target" })
          continue
        }
        tgt.delete(String(s.id))
        if (rowKey(s) !== rowKey(t)) {
          out.diffs++
          if (out.examples.length < 10) out.examples.push({ id: s.id, sumber: rowKey(s), target: rowKey(t) })
        }
      }
      out.extra += tgt.size
      for (const id of [...tgt.keys()].slice(0, 3)) if (out.examples.length < 10) out.examples.push({ id, masalah: "hanya ada di target" })
    }
    out.same = out.missing === 0 && out.extra === 0 && out.diffs === 0
    return out
  } finally {
    await oc.close().catch(() => {})
    await pc.end()
  }
}
/** sidik jari agregat (jumlah, jumlah kunci, qty, harga, panjang teks, NULL) + 5.000 baris acak persis */
async function fingerprint(n: number) {
  const agg = {
    ora: await oraDo("system", async (c) => (await c.execute(`SELECT COUNT(*), SUM(ID), SUM(QTY), SUM(PRICE), SUM(LENGTH(NAME)), COUNT(NOTE) FROM ${ORA_USER}.BB_ITEMS`)).rows?.[0]),
    mitra: await xDo(X_DB, async (c) =>
      Object.values(
        (await c.q(isMy
          ? `SELECT CAST(COUNT(*) AS CHAR) AS a, CAST(SUM(id) AS CHAR) AS b, CAST(SUM(qty) AS CHAR) AS c, CAST(SUM(price) AS CHAR) AS d, CAST(SUM(CHAR_LENGTH(name)) AS CHAR) AS e, CAST(COUNT(note) AS CHAR) AS f FROM bb_items`
          : `SELECT COUNT(*)::text AS a, SUM(id)::text AS b, SUM(qty)::text AS c, SUM(price)::text AS d, SUM(length(name))::text AS e, COUNT(note)::text AS f FROM bb_items`))[0]
      )
    ),
  }
  const norm = (a: unknown[]) => (a as unknown[]).map((x) => (x === null ? "∅" : String(Number(x))))
  const aggSame = JSON.stringify(norm(agg.ora as unknown[])) === JSON.stringify(norm(agg.mitra as unknown[]))
  const ids = Array.from({ length: 5000 }, () => 1 + Math.floor(Math.random() * n))
  const o = await oraDo("system", async (c) => {
    const rows: Row[] = []
    for (let i = 0; i < ids.length; i += 1000) {
      const part = ids.slice(i, i + 1000)
      const r = await c.execute<Row>(`SELECT ${ORA_SEL} FROM ${ORA_USER}.BB_ITEMS WHERE ID IN (${part.join(",")})`, [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
      rows.push(...(r.rows ?? []))
    }
    return new Map(rows.map((r) => [String(r.id), rowKey(r)]))
  })
  const p = await xDo(X_DB, async (c) =>
    new Map((await c.q(isMy ? `SELECT ${MY_SEL} FROM bb_items WHERE id IN (?)` : `SELECT ${PG_SEL} FROM bb_items WHERE id = ANY($1::bigint[])`, [ids])).map((r: Row) => [String(r.id), rowKey(r)]))
  )
  let sampleBad = 0
  for (const id of new Set(ids.map(String))) if (o.get(id) !== p.get(id)) sampleBad++
  return { aggSame, agg, sample: { rows: new Set(ids).size, bad: sampleBad } }
}

// ───────────── tahap ─────────────
const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "laporan", "stres", "hasil")
mkdirSync(outDir, { recursive: true })
const result: Row = { tahap: stage, arah, mulai: new Date().toISOString(), opsi: argv.filter((a) => a !== "--keep") }
function save() {
  result.selesai = new Date().toISOString()
  result.guard = guard
  result.samples = samples
  const rss = samples.map((s) => s.rssMb).filter((x): x is number => typeof x === "number")
  result.rssMb = rss.length ? { awal: rss[0], maks: Math.max(...rss), akhir: rss.at(-1) } : null
  const anon = samples.map((s) => s.rssAnonMb).filter((x): x is number => typeof x === "number")
  result.rssAnonMb = anon.length ? { awal: anon[0], maks: Math.max(...anon), akhir: anon.at(-1) } : null
  const arch = samples.map((s) => s.archMb).filter((x): x is number => typeof x === "number")
  result.arsipRedoMb = arch.length ? { awal: arch[0], maks: Math.max(...arch), akhir: arch.at(-1) } : null
  const label = opt("label")
  const file = path.join(outDir, `oracle-${stage}-${arah}${label ? `-${label}` : ""}.json`)
  writeFileSync(file, redact(JSON.stringify(result, null, 2)))
  say(`hasil: ${path.relative(path.resolve(outDir, "..", "..", ".."), file)}`)
}
const appliedNow = async (id: string) => {
  const d = await jobDetail(id)
  return { applied: Number(d.metrics?.cdc?.writer?.events ?? 0), lagMs: d.metrics?.cdc?.lagMs ?? null, status: d.job.status, error: d.job.error }
}
/** menunggu job menyusul: lag ≤ 2 dtk dan peristiwa terapan tidak bertambah lagi selama 10 dtk */
async function drain(id: string, timeoutMs: number): Promise<number | null> {
  const s = Date.now()
  let last = -1
  let stableSince = Date.now()
  while (Date.now() - s < timeoutMs) {
    const a = await appliedNow(id)
    if (a.status === "failed") throw new Error(`job gagal: ${a.error}`)
    if (a.applied !== last) {
      last = a.applied
      stableSince = Date.now()
    }
    if (a.lagMs !== null && a.lagMs <= 2000 && Date.now() - stableSince >= 10_000) return Math.round((Date.now() - s - 10_000) / 1000)
    await sleep(2000)
  }
  return null
}

async function stageSnap() {
  const n = Number(opt("baris", "1000000"))
  await createAll()
  await seed(n)
  await login()
  const started = Date.now()
  const id = await startJob({ readersPerTable: 4 })
  startSampler(id)
  const d = await waitCdc(id, 4 * 3600_000)
  const secs = (Date.now() - started) / 1000
  const t = d.tables?.[0] ?? {}
  result.snapshot = { baris: n, detik: Math.round(secs), barisPerDetik: Math.round(n / secs), rowsWritten: t.rowsWritten, rowsError: t.rowsError ?? 0 }
  say(`snapshot ${n.toLocaleString("id-ID")} baris: ${secs.toFixed(0)} dtk (${Math.round(n / secs).toLocaleString("id-ID")} baris/dtk)`)
  if (isMg) {
    result.perbandingan = await compareMg()
    say(`perbandingan penuh: ${result.perbandingan.same ? "identik" : "BEDA"} (${result.perbandingan.sourceCount} vs ${result.perbandingan.targetCount})`)
    result.lolos = result.perbandingan.same && !guard
    return
  }
  result.pembanding = await fingerprint(n)
  say(`sidik jari agregat ${result.pembanding.aggSame ? "sama" : "BEDA"}; sampel ${result.pembanding.sample.rows} baris, beda ${result.pembanding.sample.bad}`)
  result.lolos = result.pembanding.aggSame && result.pembanding.sample.bad === 0 && !guard
}

async function stageTangga() {
  const rates = (opt("laju", "250,500,1000,2000") as string).split(",").map(Number)
  const minutes = Number(opt("menit", "3"))
  const base = Number(opt("awal", "200000"))
  await createAll()
  await seed(base)
  await login()
  const id = await startJob()
  await waitCdc(id, 30 * 60_000)
  startSampler(id)
  const w = new Writer(base, Number(opt("sesi", "2")), Number(opt("tx", "20")))
  const running = w.run()
  result.tangga = []
  for (const rate of rates) {
    if (guard) break
    w.rate = rate
    const a0 = await appliedNow(id)
    const w0 = written
    const s0 = Date.now()
    const lags: number[] = []
    while (Date.now() - s0 < minutes * 60_000 && !guard) {
      await sleep(5000)
      const a = await appliedNow(id)
      if (a.status === "failed") throw new Error(`job gagal: ${a.error}`)
      if (a.lagMs !== null) lags.push(a.lagMs)
    }
    const a1 = await appliedNow(id)
    const secs = (Date.now() - s0) / 1000
    w.rate = 0
    const drainS = await drain(id, 10 * 60_000)
    const step = {
      lajuDiminta: rate,
      lajuTulis: Math.round((written - w0) / secs),
      lajuTerapan: Math.round((a1.applied - a0.applied) / secs),
      lagMaksDtk: lags.length ? Math.round(Math.max(...lags) / 100) / 10 : null,
      lagAkhirDtk: lags.length ? Math.round((lags.at(-1) as number) / 100) / 10 : null,
      menyusulDtk: drainS,
    }
    result.tangga.push(step)
    say(`laju ${rate}/dtk: tulis ${step.lajuTulis}/dtk, terapan ${step.lajuTerapan}/dtk, lag maks ${step.lagMaksDtk} dtk, menyusul ${drainS ?? "> 600"} dtk`)
    save()
  }
  w.stop()
  await running
  result.perbandingan = await compareAll()
  say(`perbandingan penuh: ${result.perbandingan.same ? "identik" : "BEDA"} (${result.perbandingan.sourceCount} vs ${result.perbandingan.targetCount})`)
  result.lolos = result.perbandingan.same && !guard
}

async function stageSoak() {
  const rate = Number(opt("laju", "300"))
  const minutes = Number(opt("menit", "120"))
  const pauseAt = Number(opt("jeda-pada", "0"))
  const pauseMin = Number(opt("jeda-menit", "10"))
  const base = Number(opt("awal", "200000"))
  await createAll()
  await seed(base)
  await login()
  const id = await startJob()
  await waitCdc(id, 30 * 60_000)
  startSampler(id)
  const w = new Writer(base, Number(opt("sesi", "2")), Number(opt("tx", "20")))
  w.rate = rate
  const running = w.run()
  const s0 = Date.now()
  result.jeda = null
  let paused = false
  // --arsip-tiap=N: tiap N menit hapus arsip redo > 1 jam (sudah lama dibaca job; lag hanya detik) supaya soak panjang muat di disk
  const archEvery = Number(opt("arsip-tiap", "0"))
  let lastArch = Date.now()
  result.arsipDibersihkan = 0
  while (Date.now() - s0 < minutes * 60_000 && !guard) {
    await sleep(10_000)
    const el = (Date.now() - s0) / 60_000
    if (archEvery > 0 && Date.now() - lastArch >= archEvery * 60_000) {
      lastArch = Date.now()
      try {
        const out = execFileSync("bash", [oraScript, "bersihkan-arsip", `${opt("arsip-umur", "60")}m`], { encoding: "utf8" })
        result.arsipDibersihkan += Number(/(\d+) berkas/.exec(out)?.[1] ?? 0)
      } catch {
        say("pembersihan arsip di tengah soak gagal (tidak fatal)")
      }
    }
    if (pauseAt > 0 && !paused && el >= pauseAt) {
      paused = true
      await api("POST", `/api/jobs/${id}/pause`)
      const w0 = written
      say(`job dijeda ${pauseMin} mnt; sumber tetap ditulis ${rate}/dtk`)
      await sleep(pauseMin * 60_000)
      const backlog = written - w0
      const r0 = Date.now()
      await api("POST", `/api/jobs/${id}/resume`)
      // menyusul selagi sumber tetap ditulis: sampai lag ≤ 5 dtk lagi
      let caught: number | null = null
      while (Date.now() - r0 < 30 * 60_000) {
        await sleep(5000)
        const a = await appliedNow(id)
        if (a.status === "running" && a.lagMs !== null && a.lagMs <= 5000 && Date.now() - r0 > 15_000) {
          caught = Math.round((Date.now() - r0) / 1000)
          break
        }
      }
      result.jeda = { menit: pauseMin, backlogOperasi: backlog, menyusulDtk: caught, sambilDitulis: rate }
      say(`backlog ${backlog.toLocaleString("id-ID")} operasi tersusul dalam ${caught ?? "> 1800"} dtk (sumber tetap ditulis)`)
    }
    if (Math.round(el * 6) % 60 === 0) save()
  }
  w.stop()
  await running
  const drainS = await drain(id, 30 * 60_000)
  const totalMin = (Date.now() - s0) / 60_000
  const lags = samples.map((s) => s.lagMs).filter((x): x is number => typeof x === "number")
  result.soak = { lajuDiminta: rate, menit: Math.round(totalMin), operasiDitulis: written, lajuTulisRata: Math.round(written / ((Date.now() - s0) / 1000)), lagMaksDtk: lags.length ? Math.max(...lags) / 1000 : null, menyusulAkhirDtk: drainS }
  result.perbandingan = await compareAll()
  say(`soak ${result.soak.menit} mnt, ${written.toLocaleString("id-ID")} operasi; perbandingan penuh: ${result.perbandingan.same ? "identik" : "BEDA"} (${result.perbandingan.sourceCount} vs ${result.perbandingan.targetCount})`)
  result.lolos = result.perbandingan.same && !guard
}

try {
  await login()
  if (stage !== "bersih") {
    const active = ((await api("GET", "/api/jobs?status=running,queued,paused")).jobs as Row[]).filter((j) => ["running", "queued", "paused"].includes(j.status))
    if (active.length) throw new Error(`ada job lain aktif: ${active.map((j) => j.name).join(", ")}`)
    if (diskFreeGb() < 12) throw new Error(`disk kosong ${diskFreeGb()} GB; butuh ≥ 12 GB (penjaga berhenti di < 10 GB)`)
  }
  if (stage === "snap") await stageSnap()
  if (stage === "tangga") await stageTangga()
  if (stage === "soak") await stageSoak()
} catch (err) {
  result.error = redact((err as Error).message)
  result.lolos = false
  say(`GAGAL: ${result.error}`)
} finally {
  if (sampler) clearInterval(sampler)
  if (stage !== "bersih") save()
  await teardown()
  await mongoClient?.close().catch(() => {})
  say(stage === "bersih" ? "database uji dan arsip redo dibersihkan" : `selesai: ${result.lolos ? "LOLOS" : "TIDAK LOLOS"}`)
}
