/**
 * Uji matriks database → database lewat API aplikasi (seperti pengguna di UI), satu arah per pemanggilan.
 *
 *   cd server && npx tsx scripts/matrix.ts <arah> [--keep] [--serial] [--cleanup]
 *
 *   --serial   job memakai tableParallelism 1 (cara menghindari deadlock pool sumber MySQL, lihat laporan)
 *   --cleanup  hanya membersihkan sisa arah ini (job/pipeline/koneksi "mx <arah>", DB uji), lalu keluar
 *
 * arah: pg-my my-pg pg-mg mg-pg my-mg mg-my pg-pg my-my mg-mg   (pg = PostgreSQL, my = MySQL, mg = MongoDB)
 *       ora-pg pg-ora ora-my my-ora ora-mg mg-ora ora-ora       (ora = Oracle; schema uji RM_MX_<arah>_SRC/_TGT di
 *       PDB uji, password dari ~/oracle-rm.env; sumber Oracle dibaca lewat user CDC C##RM_CDC)
 *       sql-pg pg-sql sql-my my-sql sql-mg mg-sql sql-ora ora-sql sql-sql   (sql = SQL Server; database uji
 *       rm_mx_<arah>_src/_tgt, password dari ~/sqlserver-rm.env; sumber dibaca lewat login CDC rm_cdc, target rm_app)
 *
 * Langkah: buat DB sumber/target (PG/MySQL: mx_<arah>_src/_tgt, MongoDB: rm_mx_<arah>_src/_tgt), isi data uji
 * (5.000 customer + 15.000 order + baris tepi), buat koneksi/pipeline/job snapshot_cdc lewat API, tunggu snapshot,
 * validasi full; CDC (100 insert, 100 update, 50 delete, batch 2.000, ubah kunci), validasi full; jeda → ubah →
 * lanjutkan, validasi full; selesaikan CDC, periksa sisa slot/publication/pembaca; bersihkan semuanya.
 * Selain validator aplikasi, skrip membaca kedua sisi dengan driver native dan membandingkan sendiri
 * (teks decimal persis, tipe BSON, zona waktu), supaya perbedaan yang dianggap "sama" oleh validator tetap terlihat.
 *
 * Kredensial dibaca dari ~/rahasia.txt dan ~/mongo-rm.uri; tidak pernah dicetak (semua keluaran disensor).
 * Hasil: ../laporan/matriks-db/hasil/<arah>.json
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import mysql from "mysql2/promise"
import { Decimal128, Double, Int32, MongoClient } from "mongodb"
import oracledb from "oracledb"
import mssql from "mssql"

type Eng = "pg" | "my" | "mg" | "ora" | "sql"
const ENG_NAME: Record<Eng, string> = { pg: "PostgreSQL", my: "MySQL", mg: "MongoDB", ora: "Oracle", sql: "SQL Server" }
const DIRS = [
  "pg-my", "my-pg", "pg-mg", "mg-pg", "my-mg", "mg-my", "pg-pg", "my-my", "mg-mg",
  "ora-pg", "pg-ora", "ora-my", "my-ora", "ora-mg", "mg-ora", "ora-ora",
  "sql-pg", "pg-sql", "sql-my", "my-sql", "sql-mg", "mg-sql", "sql-ora", "ora-sql", "sql-sql",
]

const arah = process.argv[2]
const keep = process.argv.includes("--keep")
const serial = process.argv.includes("--serial")
const cleanupOnly = process.argv.includes("--cleanup")
if (!DIRS.includes(arah)) {
  console.error(`Pakai: npx tsx scripts/matrix.ts <${DIRS.join("|")}> [--keep]`)
  process.exit(2)
}
const [srcEng, tgtEng] = arah.split("-") as [Eng, Eng]
const tag = arah.replace("-", "_")
const here = path.dirname(fileURLToPath(import.meta.url))
// MATRIX_OUT: folder hasil lain (mis. uji cabang), bawaan bukti matriks di laporan/matriks-db/hasil
const outDir = process.env.MATRIX_OUT ? path.resolve(process.env.MATRIX_OUT) : path.resolve(here, "..", "..", "laporan", "matriks-db", "hasil")
mkdirSync(outDir, { recursive: true })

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
  // field berisi password diikuti keterangan; password = kata pertama
  myRootPass: secret("mysql_root_password").split(/\s+/)[0],
  adminEmail: process.env.MATRIX_ADMIN_EMAIL ?? secret("app_admin_email"),
  adminPass: process.env.MATRIX_ADMIN_PASSWORD ?? secret("app_admin_password"),
}
let mongoUri = ""
let mongoUser = ""
let mongoPass = ""
let mongoUriNoCred = ""
if (srcEng === "mg" || tgtEng === "mg") {
  let raw: string
  try {
    raw = readFileSync(path.join(home, "mongo-rm.uri"), "utf8").trim()
  } catch {
    console.error("~/mongo-rm.uri tidak ada: arah ini butuh MongoDB. Berhenti; tanyakan kepada pengguna.")
    process.exit(3)
  }
  const m = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@(.*)$/.exec(raw)
  if (!m) throw new Error("format ~/mongo-rm.uri tidak dikenali (harus berisi user:password@)")
  const [u, p] = m[2].split(":")
  mongoUri = raw
  mongoUser = decodeURIComponent(u)
  mongoPass = decodeURIComponent(p ?? "")
  mongoUriNoCred = m[1] + m[3]
}
// Oracle: password SYSTEM (admin PDB) dan C##RM_CDC dari ~/oracle-rm.env (server/scripts/oracle-uji.sh); password
// pemilik schema uji dibuat acak per jalan
const oraInvolved = srcEng === "ora" || tgtEng === "ora"
/** ORA_VERSI=21: Oracle XE 21c (container oracle-rm-21, port 1522, ~/oracle-rm-21.env); hasil ditulis ke <arah>-21c.json */
const ORA21 = process.env.ORA_VERSI === "21"
const ORA_TLS = process.env.ORA_TLS === "1"
const ORA = { system: "", cdc: "", host: "127.0.0.1", port: ORA21 ? 1522 : 1521, pdb: ORA21 ? "XEPDB1" : "FREEPDB1", cdb: ORA21 ? "XE" : "FREE", owner: {} as Record<string, string> }
if (oraInvolved) {
  let raw: string
  try {
    raw = readFileSync(path.join(home, ORA21 ? "oracle-rm-21.env" : "oracle-rm.env"), "utf8")
  } catch {
    console.error("~/oracle-rm.env tidak ada: jalankan server/scripts/oracle-uji.sh pasang dulu. Berhenti.")
    process.exit(3)
  }
  const env = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(raw)?.[1]?.trim() ?? ""
  ORA.system = env("ORACLE_PASSWORD")
  ORA.cdc = env("RM_CDC_PASSWORD")
}
// SQL Server: sa (buat/hapus database uji), rm_cdc (pembaca CDC) dan rm_app (target) dari ~/sqlserver-rm.env
const sqlInvolved = srcEng === "sql" || tgtEng === "sql"
const MS = { sa: "", cdc: "", app: "", host: "127.0.0.1", port: 1433 }
if (sqlInvolved) {
  let raw: string
  try {
    raw = readFileSync(path.join(home, "sqlserver-rm.env"), "utf8")
  } catch {
    console.error("~/sqlserver-rm.env tidak ada: jalankan server/scripts/sqlserver-uji.sh pasang dulu. Berhenti.")
    process.exit(3)
  }
  const env = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(raw)?.[1]?.trim() ?? ""
  MS.sa = env("MSSQL_SA_PASSWORD")
  MS.cdc = env("RM_CDC_PASSWORD")
  MS.app = env("RM_APP_PASSWORD")
}
const oraOwnerPass = "Rm" + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8).toUpperCase()
const secretValues = [S.pgPass, S.pgSuperPass, S.myRootPass, S.adminPass, secret("rm_secret_key"), secret("mysql_rm_password"), mongoPass, mongoUri, ORA.system, ORA.cdc, oraOwnerPass, MS.sa, MS.cdc, MS.app]
  .filter((s) => s && s.length >= 4)
  .flatMap((s) => [s, encodeURIComponent(s)])
function redact(s: string): string {
  let out = s.replace(/(mongodb(?:\+srv)?:\/\/)[^@/\s]+@/g, "$1***@")
  for (const v of secretValues) out = out.split(v).join("***")
  return out
}
const redactDeep = <T>(v: T): T => JSON.parse(redact(JSON.stringify(v)))

const t0 = Date.now()
const say = (msg: string) => console.log(redact(`[${arah} +${((Date.now() - t0) / 1000).toFixed(0)}s] ${msg}`))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ───────────────────────── data uji (logis, sama untuk semua mesin) ─────────────────────────
interface Cust {
  id: number
  name: string
  email: string | null | undefined // undefined = field tidak ada (hanya MongoDB; di SQL = NULL)
  balance: string
  active: boolean
  score: number
  born: string // YYYY-MM-DD
  created_at: string // YYYY-MM-DD HH:MM:SS.mmm (UTC, tanpa zona)
  notes: string | null | undefined
}
interface Ord {
  id: number
  customer_id: number
  total: string
  status: string
  placed_at: string
}
type Table = "mx_customers" | "mx_orders"
type Row = Record<string, unknown>

const tsOf = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "")
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)
function dec(cents: number): string {
  const neg = cents < 0
  const a = Math.abs(cents)
  return `${neg ? "-" : ""}${Math.floor(a / 100)}.${String(a % 100).padStart(2, "0")}`
}
const BASE_TS = Date.UTC(2020, 0, 1)
const LONG_TEXT = "ꦲ😀" + "0123456789abcdef".repeat(640) // 10 KB+
const STATUSES = ["baru", "dibayar", "dikirim", "selesai", "batal"]

function normalCustomer(i: number): Cust {
  return {
    id: i,
    name: `Pelanggan ${i}`,
    email: i % 50 === 0 ? null : i % 97 === 0 ? undefined : `p${i}@contoh.id`,
    balance: dec(((i * 7919) % 2_000_000) - 500_000),
    active: i % 3 !== 0,
    score: i * 1.37 + 0.001,
    born: dateOf(Date.UTC(1950, 0, 1) + ((i * 37) % 25_000) * 86_400_000),
    created_at: tsOf(BASE_TS + i * 7 * 60_000 + (i % 1000)),
    notes: i % 10 === 0 ? null : i % 89 === 0 ? undefined : `catatan ${i}`,
  }
}
const EDGE_CUSTOMERS: Cust[] = [
  { ...normalCustomer(4990), id: 4990, email: null, notes: null },
  { ...normalCustomer(4991), id: 4991, name: "", email: "", notes: "" },
  { ...normalCustomer(4992), id: 4992, name: "ꦲꦏ꧀ꦱꦫꦗꦮ", email: "jawa@contoh.id", notes: "مرحبا بالعالم 😀👨‍👩‍👧‍👦🇮🇩 ✓ é" },
  { ...normalCustomer(4993), id: 4993, name: `O'Brien "kutip" \\ garis`, notes: "baris1\nbaris2\r\ntab\tdi sini \\n bukan baris 'tunggal' \"ganda\" \\\\" },
  { ...normalCustomer(4994), id: 4994, notes: LONG_TEXT },
  { ...normalCustomer(4995), id: 4995, balance: "-9999999999.99", score: 2.2250738585072014e-308, born: "1970-01-01", created_at: "1970-01-01 00:00:00.000" },
  { ...normalCustomer(4996), id: 4996, balance: "0.00", score: 1.7976931348623157e308, born: "2038-01-19", created_at: "2038-01-19 03:14:08.000" },
  { ...normalCustomer(4997), id: 4997, balance: "9999999999.99", score: -1.5e-300, born: "2099-12-31", created_at: "2099-12-31 23:59:59.999" },
  { ...normalCustomer(4998), id: 2147483647, balance: "0.10", active: false, born: "2000-02-29", created_at: "2000-02-29 12:00:00.500" },
  { ...normalCustomer(4999), id: 2147483646, balance: "0.01", born: "2024-02-29", created_at: "2024-02-29 23:59:59.999" },
  { ...normalCustomer(5000), id: -2147483648, name: "batas bawah int32", balance: "-0.50", born: "1970-01-01" },
]
function seedCustomers(): Cust[] {
  const n = 5000 - EDGE_CUSTOMERS.length
  return [...Array.from({ length: n }, (_, k) => normalCustomer(k + 1)), ...EDGE_CUSTOMERS]
}
function order(i: number): Ord {
  return {
    id: i,
    customer_id: ((i - 1) % 4900) + 1,
    total: dec((i * 3571) % 10_000_000),
    status: STATUSES[i % 5],
    placed_at: tsOf(BASE_TS + i * 3 * 60_000 + (i % 997)),
  }
}
function seedOrders(): Ord[] {
  const rows = Array.from({ length: 15000 }, (_, k) => order(k + 1))
  rows[14998] = { ...rows[14998], total: "9999999999.99", placed_at: "1970-01-01 00:00:00.000" }
  rows[14999] = { ...rows[14999], total: "0.00", placed_at: "2099-12-31 23:59:59.999" }
  return rows
}

type Op =
  | { kind: "insert"; table: Table; row: Cust | Ord }
  | { kind: "update"; table: Table; id: number; set: Row; unset?: string[] }
  | { kind: "delete"; table: Table; id: number }
  | { kind: "pk"; table: Table; from: number; to: number }

function cdcSmallOps(src: Eng): Op[] {
  const ops: Op[] = []
  for (let i = 100001; i <= 100050; i++) {
    const c = normalCustomer(i)
    if (i % 5 === 0) c.notes = "baru ✓ ꦲ 😀 'q' \"dq\" \\"
    if (i % 7 === 0) c.email = null
    ops.push({ kind: "insert", table: "mx_customers", row: c })
  }
  for (let i = 200001; i <= 200050; i++) ops.push({ kind: "insert", table: "mx_orders", row: order(i) })
  for (let id = 1; id <= 60; id++) {
    if (id % 10 === 0) {
      // NULL → terisi (notes NULL untuk id kelipatan 10; email NULL untuk id 50)
      ops.push({ kind: "update", table: "mx_customers", id, set: { notes: `diisi saat CDC ${id}`, ...(id === 50 ? { email: "baru50@contoh.id" } : {}) } })
    } else if (id <= 20) {
      // terisi → NULL (MongoDB: id 11-15 field dihapus dengan $unset, harus jadi NULL di target)
      if (src === "mg" && id >= 11 && id <= 15) ops.push({ kind: "update", table: "mx_customers", id, set: { balance: dec(id * 111) }, unset: ["email"] })
      else ops.push({ kind: "update", table: "mx_customers", id, set: { email: null, notes: null, balance: dec(id * 111) } })
    } else {
      ops.push({
        kind: "update",
        table: "mx_customers",
        id,
        set: { name: `Nama baru ${id} ✓`, balance: dec(-id * 1001), active: id % 2 === 0, score: id / 3, created_at: tsOf(Date.UTC(2025, 5, 1) + id * 1000 + 123) },
      })
    }
  }
  for (let id = 1; id <= 40; id++) ops.push({ kind: "update", table: "mx_orders", id, set: { status: "diubah", total: dec(id * 1234 + 5) } })
  for (let id = 4001; id <= 4025; id++) ops.push({ kind: "delete", table: "mx_customers", id })
  for (let id = 14001; id <= 14025; id++) ops.push({ kind: "delete", table: "mx_orders", id })
  return ops
}
function cdcBatchOps(): Op[] {
  const ops: Op[] = []
  for (let i = 210001; i <= 211000; i++) ops.push({ kind: "insert", table: "mx_orders", row: order(i) })
  for (let id = 1001; id <= 1700; id++) ops.push({ kind: "update", table: "mx_orders", id, set: { status: "batch", total: dec(id * 7 + 1) } })
  for (let id = 12001; id <= 12300; id++) ops.push({ kind: "delete", table: "mx_orders", id })
  return ops
}
function pauseOps(): Op[] {
  const ops: Op[] = []
  for (let i = 100101; i <= 100110; i++) ops.push({ kind: "insert", table: "mx_customers", row: normalCustomer(i) })
  for (let id = 61; id <= 70; id++) {
    ops.push({ kind: "update", table: "mx_customers", id, set: id % 10 === 0 ? { notes: "diisi saat jeda" } : { name: `Saat jeda ${id}`, notes: null } })
  }
  for (let id = 4101; id <= 4105; id++) ops.push({ kind: "delete", table: "mx_customers", id })
  return ops
}

// ───────────────────────── adaptor mesin (admin + sumber + pembaca native) ─────────────────────────
const CUST_COLS = ["id", "name", "email", "balance", "active", "score", "born", "created_at", "notes"]
const ORD_COLS = ["id", "customer_id", "total", "status", "placed_at"]
const COLS: Record<Table, string[]> = { mx_customers: CUST_COLS, mx_orders: ORD_COLS }
type Logical = "int" | "text" | "dec" | "bool" | "dbl" | "date" | "ts"
const LTYPE: Record<string, Logical> = {
  id: "int", name: "text", email: "text", balance: "dec", active: "bool", score: "dbl", born: "date", created_at: "ts", notes: "text",
  customer_id: "int", total: "dec", status: "text", placed_at: "ts",
}

const PG_DDL = [
  `CREATE TABLE mx_customers (id integer PRIMARY KEY, name text NOT NULL, email text, balance numeric(12,2), active boolean,
     score double precision, born date, created_at timestamp(3), notes text)`,
  `CREATE TABLE mx_orders (id integer PRIMARY KEY, customer_id integer, total numeric(12,2), status text, placed_at timestamp(3))`,
]
const MY_DDL = [
  `CREATE TABLE mx_customers (id INT PRIMARY KEY, name TEXT NOT NULL, email VARCHAR(255) NULL, balance DECIMAL(12,2), active BOOLEAN,
     score DOUBLE, born DATE, created_at DATETIME(3), notes TEXT) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
  `CREATE TABLE mx_orders (id INT PRIMARY KEY, customer_id INT, total DECIMAL(12,2), status VARCHAR(40), placed_at DATETIME(3))
     DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
]

// Oracle sumber: tanpa BOOLEAN (19c), NAME boleh NULL karena '' = NULL di Oracle
const ORA_DDL = [
  `CREATE TABLE MX_CUSTOMERS (ID NUMBER(10) PRIMARY KEY, NAME VARCHAR2(200 CHAR), EMAIL VARCHAR2(255 CHAR), BALANCE NUMBER(12,2), ACTIVE NUMBER(1),
     SCORE BINARY_DOUBLE, BORN DATE, CREATED_AT TIMESTAMP(3), NOTES CLOB)`,
  `CREATE TABLE MX_ORDERS (ID NUMBER(10) PRIMARY KEY, CUSTOMER_ID NUMBER(10), TOTAL NUMBER(12,2), STATUS VARCHAR2(40 CHAR), PLACED_AT TIMESTAMP(3))`,
]
const ORA_SESSION = [
  `ALTER SESSION SET TIME_ZONE = '+00:00'`,
  `ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'`,
  `ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF6'`,
  `ALTER SESSION SET NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF6TZH:TZM'`,
  `ALTER SESSION SET NLS_NUMERIC_CHARACTERS = '.,'`,
]
/** who: "system" (admin PDB), "cdc" (C##RM_CDC di CDB root) atau nama schema uji (pemiliknya). */
async function oraConn(who: string) {
  const c =
    who === "system"
      ? await oracledb.getConnection({ user: "SYSTEM", password: ORA.system, connectString: `${ORA.host}:${ORA.port}/${ORA.pdb}` })
      : who === "cdc"
        ? await oracledb.getConnection({ user: "C##RM_CDC", password: ORA.cdc, connectString: `${ORA.host}:${ORA.port}/${ORA.cdb}` })
        : await oracledb.getConnection({ user: who, password: oraOwnerPass, connectString: `${ORA.host}:${ORA.port}/${ORA.pdb}` })
  for (const q of ORA_SESSION) await c.execute(q)
  return c
}
// NUMBER/CLOB sebagai teks (decimal persis); tanggal lewat TO_CHAR di oraSelectList
oracledb.fetchAsString = [oracledb.NUMBER, oracledb.CLOB]
/** SELECT-daftar kolom Oracle dengan tanggal/waktu diformat di server (UTC), agar tidak lewat Date JS (zona lokal VM). */
async function oraSelectList(c: oracledb.Connection, owner: string, table: string): Promise<string> {
  const r = await c.execute<[string, string]>(`SELECT column_name, data_type FROM all_tab_columns WHERE owner = :o AND table_name = :t ORDER BY column_id`, { o: owner, t: table })
  return (r.rows ?? [])
    .map(([name, type]) => {
      const q = `"${name}"`
      if (type === "DATE") return `TO_CHAR(${q}, 'YYYY-MM-DD HH24:MI:SS') AS ${q}`
      if (/^TIMESTAMP\(\d\) WITH (LOCAL )?TIME ZONE$/.test(type)) return `TO_CHAR(SYS_EXTRACT_UTC(${q}), 'YYYY-MM-DD HH24:MI:SS.FF6') || 'Z' AS ${q}`
      if (/^TIMESTAMP/.test(type)) return `TO_CHAR(${q}, 'YYYY-MM-DD HH24:MI:SS.FF6') AS ${q}`
      return q
    })
    .join(", ")
}

const ORA_FETCH = {
  outFormat: oracledb.OUT_FORMAT_OBJECT,
  fetchTypeHandler: (m: oracledb.Metadata<unknown>) =>
    m.dbType === oracledb.DB_TYPE_NUMBER ||
    m.dbType === oracledb.DB_TYPE_CLOB ||
    m.dbType === oracledb.DB_TYPE_DATE ||
    m.dbType === oracledb.DB_TYPE_TIMESTAMP ||
    m.dbType === oracledb.DB_TYPE_TIMESTAMP_TZ ||
    m.dbType === oracledb.DB_TYPE_TIMESTAMP_LTZ
      ? { type: oracledb.STRING }
      : undefined,
}
// SQL Server: nvarchar (Unicode), datetime2(3) seperti timestamp(3) PG, bit untuk boolean
const SQL_DDL = [
  `CREATE TABLE dbo.mx_customers (id int PRIMARY KEY, name nvarchar(200) NOT NULL, email nvarchar(255) NULL, balance decimal(12,2) NULL,
     active bit NULL, score float NULL, born date NULL, created_at datetime2(3) NULL, notes nvarchar(max) NULL)`,
  `CREATE TABLE dbo.mx_orders (id int PRIMARY KEY, customer_id int NULL, total decimal(12,2) NULL, status nvarchar(40) NULL, placed_at datetime2(3) NULL)`,
]
/** who: "sa" (master atau database uji), "app" (rm_app). */
async function msPool(db: string, who: "sa" | "app" = "sa") {
  const pool = new mssql.ConnectionPool({
    server: MS.host,
    port: MS.port,
    user: who === "sa" ? "sa" : "rm_app",
    password: who === "sa" ? MS.sa : MS.app,
    database: db,
    options: { encrypt: true, trustServerCertificate: true },
    requestTimeout: 600_000,
  })
  pool.on("error", () => {})
  await pool.connect()
  return pool
}
/** nilai logis → parameter mssql (teks untuk decimal/tanggal, CAST di SQL) */
function msParam(req: mssql.Request, name: string, col: string, v: unknown) {
  if (v === undefined || v === null) {
    req.input(name, LTYPE[col] === "int" ? mssql.Int : LTYPE[col] === "bool" ? mssql.Bit : LTYPE[col] === "dbl" ? mssql.Float : mssql.NVarChar(mssql.MAX), null)
    return
  }
  if (LTYPE[col] === "int") req.input(name, mssql.Int, v)
  else if (LTYPE[col] === "bool") req.input(name, mssql.Bit, v ? 1 : 0)
  else if (LTYPE[col] === "dbl") req.input(name, mssql.Float, v)
  else req.input(name, mssql.NVarChar(mssql.MAX), String(v))
}
function msExpr(col: string, ph: string): string {
  if (LTYPE[col] === "date") return `CAST(${ph} AS date)`
  if (LTYPE[col] === "ts") return `CAST(${ph} AS datetime2(3))`
  if (LTYPE[col] === "dec") return `CAST(${ph} AS decimal(12,2))`
  return ph
}
/** SELECT-daftar kolom SQL Server: decimal/bigint/tanggal sebagai teks persis (server, UTC), bukan lewat Date JS */
async function msSelectList(pool: mssql.ConnectionPool, schema: string, table: string): Promise<string> {
  const r = await pool
    .request()
    .input("s", mssql.NVarChar, schema)
    .input("t", mssql.NVarChar, table)
    .query(`SELECT COLUMN_NAME AS c, DATA_TYPE AS t FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t ORDER BY ORDINAL_POSITION`)
  return r.recordset
    .map(({ c, t }: { c: string; t: string }) => {
      const q = `[${c.replace(/]/g, "]]")}]`
      if (t === "date") return `CONVERT(varchar(10), ${q}, 23) AS ${q}`
      if (["datetime2", "datetime", "smalldatetime"].includes(t)) return `CONVERT(varchar(27), ${q}, 121) AS ${q}`
      if (t === "datetimeoffset") return `CONVERT(varchar(27), CONVERT(datetime2(7), SWITCHOFFSET(${q}, '+00:00')), 121) + 'Z' AS ${q}`
      if (["decimal", "numeric", "money", "smallmoney", "bigint"].includes(t)) return `CONVERT(varchar(50), ${q}) AS ${q}`
      if (t === "uniqueidentifier") return `LOWER(CONVERT(char(36), ${q})) AS ${q}`
      return q
    })
    .join(", ")
}

/** nilai logis → bind Oracle, dan ekspresi placeholder-nya */
function oraValue(col: string, v: unknown): unknown {
  if (v === undefined || v === null) return null
  if (LTYPE[col] === "bool") return v ? 1 : 0
  return v
}
function oraExpr(col: string, ph: string): string {
  if (LTYPE[col] === "date") return `TO_DATE(${ph}, 'YYYY-MM-DD')`
  if (LTYPE[col] === "ts") return `TO_TIMESTAMP(${ph}, 'YYYY-MM-DD HH24:MI:SS.FF3')`
  if (LTYPE[col] === "dec") return `TO_NUMBER(${ph})`
  return ph
}

const rawPgTypes = {
  getTypeParser: (oid: number, fmt?: any) => ([1082, 1114, 1184].includes(oid) ? (v: string) => v : pg.types.getTypeParser(oid, fmt)),
}
async function pgClient(database: string, superuser = false) {
  const c = new pg.Client({
    host: "127.0.0.1",
    port: 5432,
    database,
    user: superuser ? S.pgSuper : S.pgUser,
    password: superuser ? S.pgSuperPass : S.pgPass,
    types: rawPgTypes as any,
  })
  await c.connect()
  await c.query("SET TimeZone = 'UTC'")
  return c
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
    decimalNumbers: false,
    charset: "utf8mb4",
    // protokol teks mysql2 bisa meleset di digit terakhir DOUBLE; baca teks persisnya (sama seperti aplikasi)
    typeCast: (field: any, next: () => unknown) => {
      if (field.type === "DOUBLE" || field.type === "FLOAT") {
        const v = field.string()
        return v === null ? null : Number(v)
      }
      return next()
    },
  })
  await c.query("SET time_zone = '+00:00'")
  return c
}
let mongoClient: MongoClient | null = null
async function mongo() {
  if (!mongoClient) {
    mongoClient = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 15_000 })
    await mongoClient.connect()
  }
  return mongoClient
}

const dbName = (eng: Eng, role: "src" | "tgt") =>
  eng === "mg" || eng === "sql" ? `rm_mx_${tag}_${role}` : eng === "ora" ? `RM_MX_${tag}_${role}`.toUpperCase() : `mx_${tag}_${role}`
const validDb = (db: string) => db.startsWith("mx_") || db.startsWith("rm_mx_") || /^RM_MX_[A-Z0-9_]+$/.test(db)
const SRC_DB = dbName(srcEng, "src")
const TGT_DB = dbName(tgtEng, "tgt")

async function createDb(eng: Eng, db: string) {
  if (!validDb(db)) throw new Error(`nama DB uji tidak sah: ${db}`)
  await dropDb(eng, db)
  if (eng === "pg") {
    const c = await pgClient("postgres", true)
    try {
      await c.query(`CREATE DATABASE ${db} OWNER ${S.pgUser}`)
    } finally {
      await c.end()
    }
  } else if (eng === "my") {
    const c = await myConn()
    try {
      await c.query(`CREATE DATABASE \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`)
    } finally {
      await c.end()
    }
  }
  else if (eng === "ora") {
    const c = await oraConn("system")
    try {
      await c.execute(`CREATE USER ${db} IDENTIFIED BY "${oraOwnerPass}" QUOTA UNLIMITED ON USERS`)
      await c.execute(`GRANT CREATE SESSION, CREATE TABLE TO ${db}`)
    } finally {
      await c.close()
    }
  }
  else if (eng === "sql") {
    const a = await msPool("master")
    try {
      await a.request().query(`CREATE DATABASE [${db}]`)
      await a.request().query(`ALTER DATABASE [${db}] SET ALLOW_SNAPSHOT_ISOLATION ON`)
    } finally {
      await a.close()
    }
    // hak minimum pembaca CDC (rm_cdc) dan pemilik target (rm_app), seperti sqlserver-uji.sh db
    const d = await msPool(db)
    try {
      if (db === SRC_DB) await d.request().query(`EXEC sys.sp_cdc_enable_db`)
      for (const q of [
        `CREATE USER rm_cdc FOR LOGIN rm_cdc`,
        `CREATE USER rm_app FOR LOGIN rm_app`,
        `ALTER ROLE db_datareader ADD MEMBER rm_cdc`,
        `GRANT VIEW DATABASE STATE TO rm_cdc`,
        `GRANT VIEW DEFINITION TO rm_cdc`,
        `ALTER ROLE db_owner ADD MEMBER rm_app`,
        ...(db === SRC_DB ? [`GRANT SELECT ON SCHEMA::cdc TO rm_cdc`] : []),
      ])
        await d.request().query(q)
    } finally {
      await d.close()
    }
  }
  // MongoDB: database dibuat otomatis saat koleksi pertama ditulis
}
async function dropDb(eng: Eng, db: string) {
  if (!validDb(db)) throw new Error(`menolak menghapus DB ${db}`)
  if (eng === "pg") {
    const c = await pgClient("postgres", true)
    try {
      await c.query(`SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE database = $1 AND active_pid IS NOT NULL`, [db])
      await sleep(300)
      await c.query(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND NOT active`, [db])
      await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [db])
      await c.query(`DROP DATABASE IF EXISTS ${db}`)
    } finally {
      await c.end()
    }
  } else if (eng === "my") {
    const c = await myConn()
    try {
      await c.query(`DROP DATABASE IF EXISTS \`${db}\``)
    } finally {
      await c.end()
    }
  } else if (eng === "ora") {
    const c = await oraConn("system")
    try {
      const r = await c.execute<[number]>(`SELECT COUNT(*) FROM dba_users WHERE username = :u`, { u: db })
      if (Number(r.rows?.[0]?.[0])) {
        const ses = await c.execute<[number, number]>(`SELECT sid, serial# FROM v$session WHERE username = :u`, { u: db })
        for (const [sid, serial] of ses.rows ?? []) await c.execute(`ALTER SYSTEM KILL SESSION '${sid},${serial}' IMMEDIATE`).catch(() => {})
        await c.execute(`DROP USER ${db} CASCADE`)
      }
    } finally {
      await c.close()
    }
  } else if (eng === "sql") {
    const a = await msPool("master")
    try {
      const r = await a.request().input("d", mssql.NVarChar, db).query(`SELECT DB_ID(@d) AS id`)
      if (r.recordset[0].id !== null) {
        // job capture/cleanup CDC database ikut terhapus bersama database-nya
        await a.request().query(`ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE`)
        await a.request().query(`DROP DATABASE [${db}]`)
      }
    } finally {
      await a.close()
    }
  } else {
    await (await mongo()).db(db).dropDatabase()
  }
}

// nilai logis → nilai per mesin
function sqlValue(col: string, v: unknown): unknown {
  if (v === undefined || v === null) return null
  return v
}
function bsonValue(col: string, v: unknown): unknown {
  if (v === null) return null
  switch (LTYPE[col]) {
    case "int":
      return new Int32(v as number)
    case "dec":
      return Decimal128.fromString(v as string)
    case "dbl":
      return new Double(v as number)
    case "date":
      return new Date(`${v}T00:00:00.000Z`)
    case "ts":
      return new Date(`${(v as string).replace(" ", "T")}Z`)
    default:
      return v
  }
}
function toDoc(table: Table, row: Row): Row {
  const doc: Row = {}
  for (const col of COLS[table]) {
    const v = row[col]
    if (v === undefined) continue // field hilang
    if (col === "id") doc._id = new Int32(v as number)
    else doc[col] = bsonValue(col, v)
  }
  return doc
}

async function seed(eng: Eng, db: string) {
  const data: Record<Table, Row[]> = { mx_customers: seedCustomers() as unknown as Row[], mx_orders: seedOrders() as unknown as Row[] }
  if (eng === "pg") {
    const c = await pgClient(db)
    try {
      for (const ddl of PG_DDL) await c.query(ddl)
      for (const table of Object.keys(data) as Table[]) {
        const cols = COLS[table]
        for (let i = 0; i < data[table].length; i += 500) {
          const chunk = data[table].slice(i, i + 500)
          const vals: unknown[] = []
          const tuples = chunk.map((r) => `(${cols.map((col) => (vals.push(sqlValue(col, r[col])), `$${vals.length}`)).join(",")})`)
          await c.query(`INSERT INTO ${table} (${cols.join(",")}) VALUES ${tuples.join(",")}`, vals)
        }
      }
      await c.query("ANALYZE")
    } finally {
      await c.end()
    }
  } else if (eng === "my") {
    const c = await myConn(db)
    try {
      for (const ddl of MY_DDL) await c.query(ddl)
      for (const table of Object.keys(data) as Table[]) {
        const cols = COLS[table]
        for (let i = 0; i < data[table].length; i += 500) {
          const chunk = data[table].slice(i, i + 500)
          await c.query(`INSERT INTO ${table} (${cols.join(",")}) VALUES ?`, [chunk.map((r) => cols.map((col) => sqlValue(col, r[col])))])
        }
      }
      await c.query("ANALYZE TABLE mx_customers, mx_orders")
    } finally {
      await c.end()
    }
  } else if (eng === "ora") {
    const c = await oraConn(db)
    try {
      for (const ddl of ORA_DDL) await c.execute(ddl)
      for (const table of Object.keys(data) as Table[]) {
        const cols = COLS[table]
        const sql = `INSERT INTO ${table.toUpperCase()} (${cols.map((x) => x.toUpperCase()).join(",")}) VALUES (${cols.map((col, i) => oraExpr(col, `:${i + 1}`)).join(",")})`
        const rows = data[table].map((r) => cols.map((col) => oraValue(col, r[col])))
        const bindDefs = cols.map((col, j) =>
          LTYPE[col] === "dbl"
            ? { type: oracledb.DB_TYPE_BINARY_DOUBLE }
            : LTYPE[col] === "int" || LTYPE[col] === "bool"
              ? { type: oracledb.NUMBER }
              : { type: oracledb.STRING, maxSize: Math.max(1, ...rows.map((r) => (r[j] === null ? 0 : Buffer.byteLength(String(r[j]))))) }
        )
        // CLOB > 4000 byte tidak bisa lewat bind teks: baris itu ditulis terpisah
        const big = (r: unknown[]) => r.some((v) => typeof v === "string" && Buffer.byteLength(v) > 4000)
        const small = rows.filter((r) => !big(r))
        for (let i = 0; i < small.length; i += 2000) {
          await c.executeMany(sql, small.slice(i, i + 2000), {
            bindDefs: bindDefs.map((d, j) => (d.type === oracledb.STRING ? { ...d, maxSize: Math.min(4000, d.maxSize!) } : d)),
          })
        }
        for (const r of rows.filter(big)) await c.execute(sql, r.map((v) => (typeof v === "string" && Buffer.byteLength(v) > 4000 ? { val: v, type: oracledb.DB_TYPE_CLOB } : v)))
      }
      await c.commit()
    } finally {
      await c.close()
    }
    const a = await oraConn("system")
    try {
      for (const t of ["MX_CUSTOMERS", "MX_ORDERS"]) {
        await a.execute(`ALTER TABLE ${db}.${t} ADD SUPPLEMENTAL LOG DATA (PRIMARY KEY) COLUMNS`)
        await a.execute(`BEGIN DBMS_STATS.GATHER_TABLE_STATS('${db}', '${t}'); END;`)
      }
    } finally {
      await a.close()
    }
  } else if (eng === "sql") {
    const c = await msPool(db)
    try {
      for (const ddl of SQL_DDL) await c.request().query(ddl)
      for (const table of Object.keys(data) as Table[]) {
        const cols = COLS[table]
        // ≤ 2.100 parameter per perintah
        const per = Math.floor(2000 / cols.length)
        for (let i = 0; i < data[table].length; i += per) {
          const chunk = data[table].slice(i, i + per)
          const req = c.request()
          const tuples = chunk.map((r, ri) => `(${cols.map((col, ci) => (msParam(req, `p${ri}_${ci}`, col, r[col]), msExpr(col, `@p${ri}_${ci}`))).join(",")})`)
          await req.query(`INSERT INTO dbo.${table} (${cols.join(",")}) VALUES ${tuples.join(",")}`)
        }
      }
      for (const t of ["mx_customers", "mx_orders"]) {
        await c.request().query(`EXEC sys.sp_cdc_enable_table @source_schema = N'dbo', @source_name = N'${t}', @role_name = NULL`)
        await c.request().query(`UPDATE STATISTICS dbo.${t}`)
      }
      // job capture baru: tunggu sesi scan log pertama, supaya prasyarat dan lag dari awal benar
      for (let i = 0; i < 60; i++) {
        const r = await c.request().query(`SELECT COUNT(*) AS n FROM sys.dm_cdc_log_scan_sessions WHERE session_id > 0`)
        if (r.recordset[0].n > 0) break
        await sleep(1000)
      }
    } finally {
      await c.close()
    }
  } else {
    const d = (await mongo()).db(db)
    for (const table of Object.keys(data) as Table[]) {
      const docs = data[table].map((r) => toDoc(table, r))
      if (docs.length > 20_000) throw new Error("melebihi batas 20.000 dokumen per koleksi")
      for (let i = 0; i < docs.length; i += 1000) await d.collection(table).insertMany(docs.slice(i, i + 1000), { ordered: true })
    }
  }
  return { customers: data.mx_customers.length, orders: data.mx_orders.length }
}

/** Menerapkan perubahan di sumber. tx = semua op dalam satu transaksi. */
async function applyOps(eng: Eng, db: string, ops: Op[], tx: boolean) {
  if (eng === "pg") {
    const c = await pgClient(db)
    try {
      if (tx) await c.query("BEGIN")
      for (const op of ops) {
        if (op.kind === "insert") {
          const cols = COLS[op.table]
          await c.query(
            `INSERT INTO ${op.table} (${cols.join(",")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")})`,
            cols.map((col) => sqlValue(col, (op.row as unknown as Row)[col]))
          )
        } else if (op.kind === "update") {
          const set = { ...op.set, ...Object.fromEntries((op.unset ?? []).map((k) => [k, null])) }
          const keys = Object.keys(set)
          await c.query(`UPDATE ${op.table} SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")} WHERE id = $${keys.length + 1}`, [
            ...keys.map((k) => sqlValue(k, set[k])),
            op.id,
          ])
        } else if (op.kind === "delete") await c.query(`DELETE FROM ${op.table} WHERE id = $1`, [op.id])
        else await c.query(`UPDATE ${op.table} SET id = $1 WHERE id = $2`, [op.to, op.from])
      }
      if (tx) await c.query("COMMIT")
    } finally {
      await c.end()
    }
  } else if (eng === "my") {
    const c = await myConn(db)
    try {
      if (tx) await c.beginTransaction()
      for (const op of ops) {
        if (op.kind === "insert") {
          const cols = COLS[op.table]
          await c.query(`INSERT INTO ${op.table} (${cols.join(",")}) VALUES (?)`, [cols.map((col) => sqlValue(col, (op.row as unknown as Row)[col]))])
        } else if (op.kind === "update") {
          const set = { ...op.set, ...Object.fromEntries((op.unset ?? []).map((k) => [k, null])) }
          const keys = Object.keys(set)
          await c.query(`UPDATE ${op.table} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map((k) => sqlValue(k, set[k])), op.id])
        } else if (op.kind === "delete") await c.query(`DELETE FROM ${op.table} WHERE id = ?`, [op.id])
        else await c.query(`UPDATE ${op.table} SET id = ? WHERE id = ?`, [op.to, op.from])
      }
      if (tx) await c.commit()
    } finally {
      await c.end()
    }
  } else if (eng === "ora") {
    const c = await oraConn(db)
    const bindOf = (col: string, v: unknown) => {
      const x = oraValue(col, v)
      return typeof x === "string" && Buffer.byteLength(x) > 4000 ? { val: x, type: oracledb.DB_TYPE_CLOB } : x
    }
    try {
      for (const op of ops) {
        const T = op.table.toUpperCase()
        if (op.kind === "insert") {
          const cols = COLS[op.table]
          await c.execute(
            `INSERT INTO ${T} (${cols.map((x) => x.toUpperCase()).join(",")}) VALUES (${cols.map((col, i) => oraExpr(col, `:${i + 1}`)).join(",")})`,
            cols.map((col) => bindOf(col, (op.row as unknown as Row)[col])) as oracledb.BindParameters
          )
        } else if (op.kind === "update") {
          const set = { ...op.set, ...Object.fromEntries((op.unset ?? []).map((k) => [k, null])) }
          const keys = Object.keys(set)
          await c.execute(`UPDATE ${T} SET ${keys.map((k, i) => `${k.toUpperCase()} = ${oraExpr(k, `:${i + 1}`)}`).join(", ")} WHERE ID = :${keys.length + 1}`, [
            ...keys.map((k) => bindOf(k, set[k])),
            op.id,
          ] as oracledb.BindParameters)
        } else if (op.kind === "delete") await c.execute(`DELETE FROM ${T} WHERE ID = :1`, [op.id])
        else await c.execute(`UPDATE ${T} SET ID = :1 WHERE ID = :2`, [op.to, op.from])
        if (!tx) await c.commit()
      }
      if (tx) await c.commit()
    } finally {
      await c.close()
    }
  } else if (eng === "sql") {
    const pool = await msPool(db)
    const tr = tx ? pool.transaction() : null
    try {
      if (tr) await tr.begin()
      const req = () => (tr ? tr.request() : pool.request())
      for (const op of ops) {
        const r = req()
        if (op.kind === "insert") {
          const cols = COLS[op.table]
          cols.forEach((col, i) => msParam(r, `p${i}`, col, (op.row as unknown as Row)[col]))
          await r.query(`INSERT INTO dbo.${op.table} (${cols.join(",")}) VALUES (${cols.map((col, i) => msExpr(col, `@p${i}`)).join(",")})`)
        } else if (op.kind === "update") {
          const set = { ...op.set, ...Object.fromEntries((op.unset ?? []).map((k) => [k, null])) }
          const keys = Object.keys(set)
          keys.forEach((k, i) => msParam(r, `p${i}`, k, set[k]))
          r.input("id", mssql.Int, op.id)
          await r.query(`UPDATE dbo.${op.table} SET ${keys.map((k, i) => `${k} = ${msExpr(k, `@p${i}`)}`).join(", ")} WHERE id = @id`)
        } else if (op.kind === "delete") await r.input("id", mssql.Int, op.id).query(`DELETE FROM dbo.${op.table} WHERE id = @id`)
        else await r.input("a", mssql.Int, op.to).input("b", mssql.Int, op.from).query(`UPDATE dbo.${op.table} SET id = @a WHERE id = @b`)
      }
      if (tr) await tr.commit()
    } finally {
      await pool.close()
    }
  } else {
    const client = await mongo()
    const d = client.db(db)
    const toModel = (op: Op): { table: Table; model: any } => {
      if (op.kind === "insert") return { table: op.table, model: { insertOne: { document: toDoc(op.table, op.row as unknown as Row) } } }
      if (op.kind === "update") {
        const $set = Object.fromEntries(Object.entries(op.set).map(([k, v]) => [k, bsonValue(k, v)]))
        const update: Row = { $set }
        if (op.unset?.length) update.$unset = Object.fromEntries(op.unset.map((k) => [k, ""]))
        return { table: op.table, model: { updateOne: { filter: { _id: new Int32(op.id) }, update } } }
      }
      if (op.kind === "delete") return { table: op.table, model: { deleteOne: { filter: { _id: new Int32(op.id) } } } }
      throw new Error("MongoDB: _id tidak bisa diubah")
    }
    if (tx) {
      const session = client.startSession()
      try {
        await session.withTransaction(async () => {
          const byTable = new Map<Table, any[]>()
          for (const op of ops) {
            const { table, model } = toModel(op)
            byTable.set(table, [...(byTable.get(table) ?? []), model])
          }
          for (const [table, models] of byTable) await d.collection(table).bulkWrite(models, { session, ordered: true })
        })
      } finally {
        await session.endSession()
      }
    } else {
      for (const op of ops) {
        const { table, model } = toModel(op)
        await d.collection(table).bulkWrite([model], { ordered: true })
      }
    }
  }
}

/** Membaca seluruh tabel/koleksi dengan driver native. */
async function readAll(eng: Eng, db: string, schema: string | null, table: Table): Promise<Row[]> {
  if (eng === "pg") {
    const c = await pgClient(db)
    try {
      return (await c.query(`SELECT * FROM ${schema ? `"${schema}".` : ""}"${table}"`)).rows
    } finally {
      await c.end()
    }
  }
  if (eng === "my") {
    const c = await myConn(db)
    try {
      return (await c.query(`SELECT * FROM \`${table}\``))[0] as Row[]
    } finally {
      await c.end()
    }
  }
  if (eng === "ora") {
    const c = await oraConn("system")
    try {
      const r = await c.execute<Row>(`SELECT ${await oraSelectList(c, db, table.toUpperCase())} FROM ${db}.${table.toUpperCase()}`, [], ORA_FETCH as oracledb.ExecuteOptions)
      // kolom Oracle huruf besar; pembanding memakai nama logis huruf kecil ("_id" tetap)
      return (r.rows ?? []).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v])))
    } finally {
      await c.close()
    }
  }
  if (eng === "sql") {
    const c = await msPool(db)
    try {
      const sch = schema ?? "dbo"
      return (await c.request().query(`SELECT ${await msSelectList(c, sch, table)} FROM [${sch}].[${table}]`)).recordset as Row[]
    } finally {
      await c.close()
    }
  }
  return (await (await mongo()).db(db).collection(table).find({}).toArray()) as Row[]
}

// ───────────────────────── pembanding independen ─────────────────────────
function decText(v: unknown): string {
  if (v instanceof Decimal128) return v.toString()
  return String(v)
}
function decCanon(s: string): string {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s.trim())
  if (!m) return `?${s}`
  let digits = (m[2] || "") + (m[3] || "")
  let exp = (m[4] ? Number(m[4]) : 0) - (m[3] || "").length
  digits = digits.replace(/^0+/, "")
  if (!digits) return "0"
  while (digits.endsWith("0") && exp < 0) {
    digits = digits.slice(0, -1)
    exp++
  }
  let out: string
  if (exp >= 0) out = digits + "0".repeat(exp)
  else {
    const pad = digits.padStart(-exp + 1, "0")
    out = `${pad.slice(0, pad.length + exp)}.${pad.slice(pad.length + exp)}`
  }
  return (m[1] === "-" ? "-" : "") + out
}
function tsCanon(v: unknown): string {
  if (v instanceof Date) return v.toISOString().replace("T", " ").replace("Z", "") + "000"
  const s = String(v)
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(s)
  if (!m) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s} 00:00:00.000000`
    return `?${s}`
  }
  const frac = (m[3] ?? "").padEnd(6, "0").slice(0, 6)
  if (m[4] && m[4] !== "Z" && !/^[+-]00(:?00)?$/.test(m[4])) {
    const d = new Date(`${m[1]}T${m[2]}.${frac.slice(0, 3)}${m[4].length === 3 ? m[4] + ":00" : m[4]}`)
    return d.toISOString().replace("T", " ").replace("Z", "") + frac.slice(3)
  }
  return `${m[1]} ${m[2]}.${frac}`
}
/** Nilai logis kanonik (pembanding "nilai") dan representasi mentah (pembanding "persis"). */
function canon(col: string, v: unknown): { val: string; raw: string } {
  // Oracle menyimpan '' sebagai NULL
  if (oraInvolved && v === "") return { val: "null", raw: "empty" }
  if (v === null || v === undefined) return { val: "null", raw: v === undefined ? "missing" : "null" }
  switch (LTYPE[col]) {
    case "int":
      return { val: `i:${String(typeof v === "object" ? (v as any).toString() : v)}`, raw: `i:${String(v)}` }
    case "dec": {
      const t = decText(v)
      return { val: `n:${decCanon(t)}`, raw: `n:${t}` }
    }
    case "dbl": {
      const n = typeof v === "number" ? v : Number((v as any).valueOf?.() ?? v)
      return { val: `f:${Object.is(n, -0) ? "-0" : String(n)}`, raw: `f:${String(v)}` }
    }
    case "bool": {
      const b = v === true || v === 1 || v === "1" || v === "t" || v === "true"
      return { val: `b:${b}`, raw: `b:${String(v)}` }
    }
    case "date": {
      const t = tsCanon(v)
      return { val: t.endsWith(" 00:00:00.000000") ? `d:${t.slice(0, 10)}` : `ts:${t}`, raw: v instanceof Date ? `Date:${v.toISOString()}` : `s:${String(v)}` }
    }
    case "ts": {
      const t = tsCanon(v)
      return { val: `ts:${t}`, raw: v instanceof Date ? `Date:${v.toISOString()}` : `s:${String(v)}` }
    }
    default:
      return { val: `s:${String(v)}`, raw: `s:${String(v)}` }
  }
}

interface CompareResult {
  table: string
  sourceCount: number
  targetCount: number
  missing: number
  extra: number
  valueDiffs: number
  cosmeticDiffs: number
  idMismatch: number
  examples: unknown[]
  cosmeticExamples: unknown[]
  extraColumnNonNull?: number
}
const srcKey = srcEng === "mg" ? "_id" : "id"
const tgtKey = tgtEng === "mg" ? "_id" : srcEng === "mg" ? "_id" : "id"
const tgtSchema = tgtEng === "pg" ? "public" : tgtEng === "sql" ? "dbo" : null

async function compareTable(table: Table): Promise<CompareResult> {
  const [src, tgt] = await Promise.all([readAll(srcEng, SRC_DB, srcEng === "pg" ? "public" : srcEng === "sql" ? "dbo" : null, table), readAll(tgtEng, TGT_DB, tgtSchema, table)])
  const keyOf = (v: unknown) => String(typeof v === "object" && v !== null ? (v as any).toString() : v)
  const tmap = new Map(tgt.map((r) => [keyOf(r[tgtKey]), r]))
  const res: CompareResult = {
    table,
    sourceCount: src.length,
    targetCount: tgt.length,
    missing: 0,
    extra: 0,
    valueDiffs: 0,
    cosmeticDiffs: 0,
    idMismatch: 0,
    examples: [],
    cosmeticExamples: [],
  }
  const seen = new Set<string>()
  const fields = COLS[table].filter((c) => c !== "id")
  for (const s of src) {
    const k = keyOf(s[srcKey])
    seen.add(k)
    const t = tmap.get(k)
    if (!t) {
      res.missing++
      if (res.examples.length < 15) res.examples.push({ key: k, problem: "tidak ada di target" })
      continue
    }
    // relasional → MongoDB: dokumen membawa _id dan field id; keduanya harus sama
    if (tgtEng === "mg" && srcEng !== "mg" && keyOf(t.id) !== k) {
      res.idMismatch++
      if (res.examples.length < 15) res.examples.push({ key: k, problem: `field id=${keyOf(t.id)} tidak sama dengan _id` })
    }
    let rowDiff = false
    let rowCosmetic = false
    for (const f of fields) {
      const a = canon(f, s[f])
      const b = canon(f, t[f])
      if (a.val !== b.val) {
        rowDiff = true
        if (res.examples.length < 15) res.examples.push({ key: k, column: f, source: a.raw, target: b.raw })
      } else if (a.raw !== b.raw && LTYPE[f] === "dec") {
        rowCosmetic = true
        if (res.cosmeticExamples.length < 10) res.cosmeticExamples.push({ key: k, column: f, source: a.raw, target: b.raw })
      }
    }
    if (rowDiff) res.valueDiffs++
    if (rowCosmetic) res.cosmeticDiffs++
  }
  for (const t of tgt) {
    if (!seen.has(keyOf(t[tgtKey]))) {
      res.extra++
      if (res.examples.length < 15) res.examples.push({ key: keyOf(t[tgtKey]), problem: "ada di target, tidak ada di sumber (ganda/sisa)" })
    }
  }
  if (srcEng === "mg" && tgtEng !== "mg") res.extraColumnNonNull = tgt.filter((r) => r._extra !== null && r._extra !== undefined).length
  return res
}
async function compareAll() {
  const out = [await compareTable("mx_customers"), await compareTable("mx_orders")]
  const bad = out.reduce((a, r) => a + r.missing + r.extra + r.valueDiffs + r.idMismatch + (r.sourceCount !== r.targetCount ? 1 : 0), 0)
  return { ok: bad === 0, tables: out }
}

// tipe yang dihasilkan di target
async function targetTypes(): Promise<unknown> {
  if (tgtEng === "mg") {
    const d = (await mongo()).db(TGT_DB)
    const out: Record<string, Record<string, Record<string, number>>> = {}
    for (const table of ["mx_customers", "mx_orders"] as Table[]) {
      const rows = await d
        .collection(table)
        .aggregate([
          { $project: { kv: { $objectToArray: "$$ROOT" } } },
          { $unwind: "$kv" },
          { $group: { _id: { k: "$kv.k", t: { $type: "$kv.v" } }, n: { $sum: 1 } } },
        ])
        .toArray()
      out[table] = {}
      for (const r of rows) (out[table][r._id.k] ??= {})[r._id.t] = r.n
    }
    return out
  }
  if (tgtEng === "pg") {
    const c = await pgClient(TGT_DB)
    try {
      return (
        await c.query(
          `SELECT table_schema||'.'||table_name AS t, column_name AS c, data_type || coalesce('('||numeric_precision||','||numeric_scale||')','') AS type, is_nullable
             FROM information_schema.columns WHERE table_name IN ('mx_customers','mx_orders') ORDER BY 1, ordinal_position`
        )
      ).rows
    } finally {
      await c.end()
    }
  }
  if (tgtEng === "ora") {
    const c = await oraConn("system")
    try {
      return (
        await c.execute(
          `SELECT table_name AS T, column_name AS C, data_type || CASE WHEN data_type = 'NUMBER' THEN '(' || data_precision || ',' || data_scale || ')'
             WHEN data_type LIKE '%CHAR%' THEN '(' || char_length || ')' END AS TYPE, nullable AS IS_NULLABLE
             FROM all_tab_columns WHERE owner = :o ORDER BY table_name, column_id`,
          { o: TGT_DB },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        )
      ).rows
    } finally {
      await c.close()
    }
  }
  if (tgtEng === "sql") {
    const c = await msPool(TGT_DB)
    try {
      return (
        await c.request().query(
          `SELECT TABLE_SCHEMA + '.' + TABLE_NAME AS t, COLUMN_NAME AS c,
                  DATA_TYPE + COALESCE('(' + CASE WHEN CHARACTER_MAXIMUM_LENGTH = -1 THEN 'max' ELSE CONVERT(varchar(10), CHARACTER_MAXIMUM_LENGTH) END + ')',
                    CASE WHEN DATA_TYPE IN ('decimal','numeric') THEN '(' + CONVERT(varchar(3), NUMERIC_PRECISION) + ',' + CONVERT(varchar(3), NUMERIC_SCALE) + ')' END,
                    CASE WHEN DATA_TYPE IN ('datetime2','datetimeoffset','time') THEN '(' + CONVERT(varchar(3), DATETIME_PRECISION) + ')' END, '') AS type,
                  IS_NULLABLE AS is_nullable, COLLATION_NAME AS collation
             FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME IN ('mx_customers','mx_orders') ORDER BY 1, ORDINAL_POSITION`
        )
      ).recordset
    } finally {
      await c.close()
    }
  }
  const c = await myConn(TGT_DB)
  try {
    return (
      await c.query(
        `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS type, IS_NULLABLE AS is_nullable FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
        [TGT_DB]
      )
    )[0]
  } finally {
    await c.end()
  }
}
const EXPECT_BSON: Record<string, string[]> = {
  _id: ["int", "long"], id: ["int", "long"], customer_id: ["int", "long"], name: srcEng === "ora" ? ["string", "null"] : ["string"], status: ["string"],
  email: ["string", "null"], notes: ["string", "null"], balance: ["decimal"], total: ["decimal"],
  // Oracle 19c tidak punya BOOLEAN: NUMBER(1) sumber menjadi bilangan
  active: srcEng === "ora" ? ["int", "long"] : ["bool"],
  score: ["double"], born: ["date"], created_at: ["date"], placed_at: ["date"],
}
function bsonTypeIssues(types: any): string[] {
  const issues: string[] = []
  for (const [table, fields] of Object.entries(types as Record<string, Record<string, Record<string, number>>>)) {
    for (const [f, counts] of Object.entries(fields)) {
      const exp = EXPECT_BSON[f]
      if (!exp) {
        issues.push(`${table}.${f}: field tak terduga (${JSON.stringify(counts)})`)
        continue
      }
      for (const t of Object.keys(counts)) if (!exp.includes(t)) issues.push(`${table}.${f}: tipe ${t} (${counts[t]} dok), diharapkan ${exp.join("/")}`)
    }
  }
  return issues
}

// sisa pembacaan CDC di sumber
async function sourceLeftovers(): Promise<Record<string, unknown>> {
  if (srcEng === "pg") {
    const c = await pgClient("postgres", true)
    const d = await pgClient(SRC_DB)
    try {
      const slots = (await c.query(`SELECT slot_name, active FROM pg_replication_slots WHERE database = $1`, [SRC_DB])).rows
      const pubs = (await d.query(`SELECT pubname FROM pg_publication`)).rows
      return { slots, publications: pubs }
    } finally {
      await c.end()
      await d.end()
    }
  }
  if (srcEng === "my") {
    const c = await myConn()
    try {
      const [rows] = await c.query(
        `SELECT ID, USER, COMMAND, DB, TIME FROM information_schema.PROCESSLIST WHERE COMMAND LIKE 'Binlog Dump%' OR DB = ?`,
        [SRC_DB]
      )
      return { binlogDumpOrSourceConnections: rows }
    } finally {
      await c.end()
    }
  }
  if (srcEng === "ora") {
    const c = await oraConn("cdc")
    try {
      const ses = await c.execute(
        `SELECT sid, program, status, TO_CHAR(logon_time, 'YYYY-MM-DD HH24:MI:SS') AS logon FROM v$session WHERE username = USER AND sid <> SYS_CONTEXT('USERENV', 'SID')`,
        [],
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      )
      return { oracleCdcSessions: ses.rows }
    } finally {
      await c.close()
    }
  }
  if (srcEng === "sql") {
    const a = await msPool("master")
    try {
      const r = await a
        .request()
        .input("d", mssql.NVarChar, SRC_DB)
        .query(`SELECT session_id, program_name, status, CONVERT(varchar(19), login_time, 120) AS login_time FROM sys.dm_exec_sessions WHERE login_name = N'rm_cdc' AND database_id = DB_ID(@d)`)
      return { sqlServerCdcSessions: r.recordset }
    } finally {
      await a.close()
    }
  }
  try {
    const ops = await (await mongo())
      .db("admin")
      .aggregate([{ $currentOp: { idleCursors: true, allUsers: false } }, { $match: { ns: { $regex: `^${SRC_DB}\\.` } } }, { $project: { type: 1, ns: 1, op: 1, desc: 1, "cursor.originatingCommand.pipeline": 1 } }])
      .toArray()
    return { mongoOpsOnSourceDb: ops.map((o) => ({ type: o.type, ns: o.ns, op: o.op, desc: o.desc, changeStream: JSON.stringify(o.cursor?.originatingCommand?.pipeline ?? []).includes("$changeStream") })) }
  } catch (err) {
    return { mongoCurrentOp: `tidak bisa diperiksa: ${(err as Error).message}` }
  }
}
function leftoverCount(l: Record<string, any>): number {
  if (srcEng === "pg") return l.slots.length + l.publications.length
  if (srcEng === "my") return (l.binlogDumpOrSourceConnections as any[]).filter((r) => String(r.COMMAND).startsWith("Binlog Dump")).length
  if (srcEng === "ora") return (l.oracleCdcSessions as any[]).length
  if (srcEng === "sql") return (l.sqlServerCdcSessions as any[]).length
  return Array.isArray(l.mongoOpsOnSourceDb) ? l.mongoOpsOnSourceDb.filter((o: any) => o.changeStream).length : 0
}

// ───────────────────────── API aplikasi ─────────────────────────
// MATRIX_API: instance uji lain (mis. kode cabang di :4100); bawaan layanan produksi
const API = process.env.MATRIX_API ?? "http://127.0.0.1:4000"
let cookie = ""
async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${url}`, {
    method,
    headers: method === "GET" || method === "DELETE" ? { cookie } : { "content-type": "application/json", cookie },
    body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body ?? {}),
  })
  const sc = res.headers.get("set-cookie")
  if (sc) cookie = sc.split(";")[0]
  const text = await res.text()
  if (!res.ok) throw new Error(redact(`${method} ${url} → ${res.status}: ${text.slice(0, 2000)}`))
  return (text ? JSON.parse(text) : null) as T
}
function connBody(eng: Eng, role: "src" | "tgt", db: string) {
  const name = `mx ${arah} ${role === "src" ? "sumber" : "target"}`
  if (eng === "pg") return { name, type: "postgresql", host: "127.0.0.1", port: 5432, database: db, username: S.pgUser, password: S.pgPass, options: {}, maxConcurrentJobs: 2 }
  if (eng === "my") return { name, type: "mysql", host: "127.0.0.1", port: 3306, database: db, username: "root", password: S.myRootPass, options: {}, maxConcurrentJobs: 2 }
  if (eng === "ora") {
    // sumber: user CDC (LogMiner di CDB root, baca tabel AS OF SCN); target: pemilik schema uji
    // ORA_TLS=1: koneksi aplikasi lewat TCPS (oracle-uji.sh tls) dengan verifikasi sertifikat penuh; rm-api harus
    // memercayai CA uji (NODE_EXTRA_CA_CERTS). Pemeriksaan skrip sendiri tetap lewat TCP biasa.
    const net = ORA_TLS ? { host: "localhost", port: ORA21 ? 2485 : 2484 } : { host: ORA.host, port: ORA.port }
    const ssl = ORA_TLS ? { ssl: "verify" } : {}
    if (role === "src") return { name, type: "oracle", ...net, database: ORA.pdb, username: "C##RM_CDC", password: ORA.cdc, options: { cdbService: ORA.cdb, schemas: [db], ...ssl }, maxConcurrentJobs: 2 }
    return { name, type: "oracle", ...net, database: ORA.pdb, username: db, password: oraOwnerPass, options: { ...ssl }, maxConcurrentJobs: 2 }
  }
  if (eng === "sql") {
    // sumber: login CDC rm_cdc (hak minimum); target: rm_app (db_owner database target). TLS dengan sertifikat container (trust)
    if (role === "src") return { name, type: "sqlserver", host: MS.host, port: MS.port, database: db, username: "rm_cdc", password: MS.cdc, options: { ssl: "require", schemas: ["dbo"] }, maxConcurrentJobs: 2 }
    return { name, type: "sqlserver", host: MS.host, port: MS.port, database: db, username: "rm_app", password: MS.app, options: { ssl: "require" }, maxConcurrentJobs: 2 }
  }
  return { name, type: "mongodb", host: "192.168.0.180", port: 27017, database: db, username: mongoUser, password: mongoPass, options: { uri: mongoUriNoCred }, maxConcurrentJobs: 2 }
}
const tableKey = (eng: Eng, db: string, t: Table) => (eng === "pg" ? `public.${t}` : eng === "sql" ? `dbo.${t}` : eng === "ora" ? `${db}.${t.toUpperCase()}` : `${db}.${t}`)

async function waitFor<T>(label: string, timeoutMs: number, fn: () => Promise<T | null | undefined | false>, everyMs = 1000): Promise<T> {
  const start = Date.now()
  let last: unknown
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn()
      if (v) return v as T
    } catch (err) {
      last = err
      if ((err as Error & { fatal?: boolean }).fatal) throw err
    }
    await sleep(everyMs)
  }
  throw new Error(`timeout ${Math.round(timeoutMs / 1000)} dtk menunggu ${label}${last ? `: ${(last as Error).message}` : ""}`)
}
const fatal = (msg: string) => Object.assign(new Error(msg), { fatal: true })
async function job(id: string) {
  return (await api("GET", `/api/jobs/${id}`)) as any
}
async function waitStatus(id: string, statuses: string[], timeoutMs: number) {
  return waitFor(`job → ${statuses.join("/")}`, timeoutMs, async () => {
    const { job: j } = await job(id)
    if (j.status === "failed" && !statuses.includes("failed")) throw fatal(`job gagal: ${j.error}`)
    return statuses.includes(j.status) ? j : null
  })
}
async function validate(id: string) {
  const { id: vid } = await api("POST", `/api/jobs/${id}/validations`, { mode: "full" })
  const v = await waitFor("validasi full", 15 * 60_000, async () => {
    const { validation } = await api("GET", `/api/validations/${vid}`)
    return validation.status === "running" ? null : validation
  }, 2000)
  return {
    status: v.status,
    summary: v.summary,
    error: v.error,
    tables: (v.results ?? []).map((r: any) => ({
      table: r.table,
      status: r.status,
      sourceCount: r.sourceCount,
      targetCount: r.targetCount,
      compared: r.compared,
      mismatched: r.mismatched,
      missing: r.missing,
      extra: r.extra,
      notes: r.notes,
      examples: r.examples?.slice(0, 8),
    })),
  }
}

// pemantau lag: sampel tiap detik selama job aktif
const lagSamples: { t: number; lagMs: number | null; state: string | null; status: string; phase: string | null }[] = []
let lagTimer: NodeJS.Timeout | null = null
function startLagMonitor(id: string) {
  lagTimer = setInterval(async () => {
    try {
      const { job: j } = await job(id)
      lagSamples.push({ t: Date.now(), lagMs: j.lagMs, state: j.cdcState, status: j.status, phase: j.phase })
    } catch {
      // abaikan sampel gagal
    }
  }, 1000)
}
const peakLag = (from: number, to: number) =>
  lagSamples.filter((s) => s.t >= from && s.t <= to && s.lagMs !== null).reduce((m, s) => Math.max(m, s.lagMs as number), 0)
/** Lag puncak dari grafik per menit aplikasi (lag_ms_max), untuk jendela [from, to]. */
async function peakLagThroughput(id: string, from: number, to: number) {
  const pts = (await api("GET", `/api/jobs/${id}/throughput?hours=2`)).points as { minute: string; lagMs: number | null; cdcEvents: number }[]
  const inWin = pts.filter((p) => {
    const m = new Date(p.minute).getTime()
    return m + 60_000 >= from && m <= to
  })
  return { peakLagMs: inWin.reduce((a, p) => Math.max(a, p.lagMs ?? 0), 0), cdcEvents: inWin.reduce((a, p) => a + p.cdcEvents, 0) }
}

/** Menunggu target identik dengan sumber (pembanding independen) dan lag ≤ 1 dtk. */
async function waitConverged(id: string, since: number, label: string) {
  let last: Awaited<ReturnType<typeof compareAll>> | null = null
  let convergedAt = 0
  try {
    await waitFor(`${label}: target identik dengan sumber`, 5 * 60_000, async () => {
      const { job: j } = await job(id)
      if (j.status === "failed") throw fatal(`job gagal: ${j.error}`)
      last = await compareAll()
      return last.ok
    }, 3000)
    convergedAt = Date.now()
  } catch (err) {
    return { ok: false, error: (err as Error).message, lastCompare: last, secondsToConverge: null, secondsToLagZero: null, peakLagMs: peakLag(since, Date.now()) }
  }
  let lagZeroAt: number | null = null
  try {
    await waitFor(`${label}: lag ≤ 1 dtk`, 3 * 60_000, async () => {
      const { job: j } = await job(id)
      return j.lagMs !== null && j.lagMs <= 1000 ? j : null
    })
    lagZeroAt = Date.now()
  } catch {
    // dicatat sebagai null
  }
  return {
    ok: true,
    lastCompare: last,
    secondsToConverge: (convergedAt - since) / 1000,
    secondsToLagZero: lagZeroAt ? (lagZeroAt - since) / 1000 : null,
    peakLagMs: peakLag(since, Date.now()),
  }
}

// Instans uji (MATRIX_API) tidak menulis ke journal rm-api produksi: baca MATRIX_API_LOG (stdout JSON instans itu) atau lewati.
async function journalWarnings(sinceMs: number) {
  const testLog = process.env.MATRIX_API_LOG
  if (process.env.MATRIX_API && !testLog) return { skipped: "MATRIX_API tanpa MATRIX_API_LOG: journal produksi tidak dibaca" }
  try {
    const out = testLog
      ? readFileSync(testLog, "utf8")
      : execFileSync("sudo", ["-n", "journalctl", "-u", "rm-api", "--since", `@${Math.floor(sinceMs / 1000)}`, "-o", "cat", "--no-pager"], {
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        })
    let lines = out.split("\n").filter(Boolean)
    if (testLog)
      lines = lines.filter((l) => {
        try {
          return Date.parse(JSON.parse(l).t) >= sinceMs
        } catch {
          return false
        }
      })
    const warn = lines.filter((l) => {
      try {
        const j = JSON.parse(l)
        return j.level === "warn" || j.level === "error" || j.level === "fatal"
      } catch {
        return /warn|error|fatal|exception/i.test(l)
      }
    })
    return { totalLines: lines.length, warnOrError: warn.slice(0, 50).map(redact), warnOrErrorCount: warn.length }
  } catch (err) {
    return { error: `${testLog ?? "journalctl"} tidak bisa dibaca: ${(err as Error).message.split("\n")[0]}` }
  }
}

// ───────────────────────── alur satu arah ─────────────────────────
type StepState = { ok: boolean | null; note?: string }
function codeCommit(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: path.dirname(new URL(import.meta.url).pathname), encoding: "utf8" }).trim()
  } catch {
    return null
  }
}

const result: any = {
  arah,
  sumber: ENG_NAME[srcEng],
  target: ENG_NAME[tgtEng],
  databases: { source: SRC_DB, target: TGT_DB },
  // commit of the code the API under test runs (RM_KODE_COMMIT; default: this checkout), for laporan/regresi
  commit: process.env.RM_KODE_COMMIT ?? codeCommit(),
  startedAt: new Date().toISOString(),
  steps: {
    snapshot: { ok: null },
    validasiSnapshot: { ok: null },
    cdc: { ok: null },
    validasiCdc: { ok: null },
    jedaLanjut: { ok: null },
    bersih: { ok: null },
  } as Record<string, StepState>,
  details: {},
  errors: [] as string[],
}
const ids: { src?: string; tgt?: string; pipeline?: string; job?: string } = {}

function save() {
  result.finishedAt = new Date().toISOString()
  writeFileSync(path.join(outDir, `${arah}${ORA21 ? "-21c" : ""}${ORA_TLS ? "-tls" : ""}.json`), JSON.stringify(redactDeep(result), null, 2))
}
function fail(step: string, err: unknown) {
  const msg = redact((err as Error)?.message ?? String(err))
  result.steps[step] = { ok: false, note: msg }
  result.errors.push(`${step}: ${msg}`)
  say(`✗ ${step}: ${msg}`)
}

async function main() {
  // 0. login + pastikan tidak ada job lain
  await api("POST", "/api/auth/login", { email: S.adminEmail, password: S.adminPass })
  const active = (await api("GET", "/api/jobs?status=running,queued")).jobs
  if (active.length) throw new Error(`ada job lain aktif: ${active.map((j: any) => j.name).join(", ")}`)

  // 1. database + data uji
  say(`siapkan ${ENG_NAME[srcEng]} ${SRC_DB} dan ${ENG_NAME[tgtEng]} ${TGT_DB}`)
  await createDb(srcEng, SRC_DB)
  await createDb(tgtEng, TGT_DB)
  const seedStart = Date.now()
  result.details.seed = { ...(await seed(srcEng, SRC_DB)), seconds: (Date.now() - seedStart) / 1000 }
  say(`data uji terisi: ${JSON.stringify(result.details.seed)}`)

  // 2. koneksi, draf, rencana, pipeline, job (seperti di UI)
  for (const [role, eng, db] of [["src", srcEng, SRC_DB], ["tgt", tgtEng, TGT_DB]] as const) {
    const { connection } = await api("POST", "/api/connections", connBody(eng, role, db))
    ids[role] = connection.id
    const t = await api("POST", `/api/connections/${connection.id}/test`)
    if (!t.ok) throw new Error(`tes koneksi ${role} gagal: ${t.error}`)
  }
  const tables = (["mx_customers", "mx_orders"] as Table[]).map((t) => tableKey(srcEng, SRC_DB, t))
  await api("GET", `/api/connections/${ids.src}/schema?tables=${encodeURIComponent(tables.join(","))}&refresh=1`)
  try {
    const prereq = await api("POST", `/api/connections/${ids.src}/prerequisites`, { tables, cdc: true })
    result.details.prerequisites = prereq.checks?.map((c: any) => ({ key: c.key, ok: c.ok, message: c.message }))
  } catch (err) {
    result.details.prerequisites = `gagal dibaca: ${(err as Error).message}`
  }
  const draft = await api("POST", "/api/pipelines/draft", {
    sourceConnectionId: ids.src,
    targetConnectionId: ids.tgt,
    tables,
    targetNamespace: tgtEng === "pg" ? "public" : tgtEng === "sql" ? "dbo" : TGT_DB,
  })
  const plan = await api("POST", "/api/pipelines/plan", { sourceConnectionId: ids.src, targetConnectionId: ids.tgt, definition: draft.definition })
  result.details.plan = { errors: plan.errors, warnings: plan.warnings, statements: plan.statements, columns: plan.tables ?? plan.columns }
  result.details.mapping = draft.definition.tables.map((t: any) => ({ source: t.source, target: t.target, identity: t.identity, columns: t.columns.map((c: any) => `${c.source}→${c.target}`) }))
  if (plan.errors?.length) throw new Error(`rencana pipeline punya error: ${JSON.stringify(plan.errors)}`)
  const { pipeline } = await api("POST", "/api/pipelines", { name: `mx ${arah}`, sourceConnectionId: ids.src, targetConnectionId: ids.tgt, definition: draft.definition })
  ids.pipeline = pipeline.id
  const settings = { autoValidate: "none", ...(serial ? { tableParallelism: 1 } : {}) }
  result.details.jobSettings = settings
  const created = await api("POST", "/api/jobs", { name: `mx ${arah}`, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings })
  ids.job = created.job.id
  const jobId = ids.job!
  const jobStart = Date.now()
  startLagMonitor(jobId)
  say(`job dibuat (${jobId}); menunggu snapshot`)

  // 3. snapshot
  try {
    let lastProgress = Date.now()
    let lastRows = -1
    const j = await waitFor("snapshot selesai + CDC berjalan", 30 * 60_000, async () => {
      const d = await job(jobId)
      const x = d.job
      if (x.status === "failed") throw fatal(`job gagal: ${x.error}`)
      const rows = d.tables.reduce((a: number, t: any) => a + t.rowsRead + t.rowsWritten, 0)
      if (rows !== lastRows) {
        lastRows = rows
        lastProgress = Date.now()
      } else if (Date.now() - lastProgress > 5 * 60_000) {
        throw fatal(`snapshot macet: tidak ada kemajuan 5 menit (status ${x.status}, fase ${x.phase}, ${rows} baris dibaca+ditulis, tabel ${d.tables.map((t: any) => `${t.tableKey}=${t.phase}/${t.chunks.length} chunk`).join(", ")})`)
      }
      return x.snapshotCompletedAt && x.phase === "cdc" && x.status === "running" ? x : null
    })
    const detail = await job(jobId)
    const startedAt = new Date(j.startedAt).getTime()
    const done = new Date(j.snapshotCompletedAt).getTime()
    const rows = detail.tables.reduce((a: number, t: any) => a + t.rowsWritten, 0)
    const secs = (done - startedAt) / 1000
    result.details.snapshot = {
      seconds: secs,
      secondsFromCreate: (done - jobStart) / 1000,
      rowsWritten: rows,
      rowsPerSecond: Math.round(rows / Math.max(secs, 0.001)),
      tables: detail.tables.map((t: any) => ({ table: t.tableKey, rowsWritten: t.rowsWritten, rowsError: t.rowsError, phase: t.phase })),
    }
    result.steps.snapshot = { ok: rows === 20000, note: `${rows} baris, ${secs.toFixed(1)} dtk, ${result.details.snapshot.rowsPerSecond} baris/dtk` }
    say(`snapshot: ${result.steps.snapshot.note}`)
  } catch (err) {
    fail("snapshot", err)
    return
  }

  // 4. validasi snapshot
  try {
    const v = await validate(jobId)
    const cmp = await compareAll()
    result.details.validasiSnapshot = { validator: v, independen: cmp }
    const ok = v.status === "passed" && v.tables.every((t: any) => t.sourceCount === t.targetCount) && cmp.ok
    result.steps.validasiSnapshot = {
      ok,
      note: `validator ${v.status} (${v.summary?.mismatched ?? "?"} beda, ${v.summary?.compared ?? "?"} dibanding); independen ${cmp.ok ? "identik" : "BEDA"}; kosmetik decimal ${cmp.tables.reduce((a, t) => a + t.cosmeticDiffs, 0)}`,
    }
    say(`validasi snapshot: ${result.steps.validasiSnapshot.note}`)
  } catch (err) {
    fail("validasiSnapshot", err)
  }
  result.details.targetTypesAfterSnapshot = await targetTypes().catch((e) => `gagal: ${e.message}`)
  if (tgtEng === "mg") result.details.bsonTypeIssues = bsonTypeIssues(result.details.targetTypesAfterSnapshot)

  // 5. CDC
  try {
    const cdcStart = Date.now()
    const small = cdcSmallOps(srcEng)
    await applyOps(srcEng, SRC_DB, small, false)
    const batchStart = Date.now()
    await applyOps(srcEng, SRC_DB, cdcBatchOps(), true)
    const batchEnd = Date.now()
    let pk: string
    if (srcEng === "mg") pk = "tidak diuji: _id MongoDB tidak bisa diubah (immutable)"
    else {
      await applyOps(srcEng, SRC_DB, [{ kind: "pk", table: "mx_customers", from: 3000, to: 300000 }], false)
      pk = "mx_customers id 3000 → 300000"
    }
    const mutEnd = Date.now()
    say(`CDC: ${small.length} op kecil + batch 2.000 (${((batchEnd - batchStart) / 1000).toFixed(1)} dtk) + kunci; menunggu target`)
    const conv = await waitConverged(jobId, mutEnd, "CDC")
    result.details.cdc = {
      ops: { insert: 100, update: 100, delete: 50, batch: 2000, pkChange: pk },
      mutationSeconds: (mutEnd - cdcStart) / 1000,
      ...conv,
      peakLagMs: peakLag(cdcStart, Date.now()),
      perMinute: await peakLagThroughput(jobId, cdcStart, Date.now()).catch((e) => ({ error: e.message })),
    }
    result.steps.cdc = {
      ok: conv.ok,
      note: conv.ok
        ? `identik ${conv.secondsToConverge?.toFixed(1)} dtk setelah perubahan terakhir; lag ≤1 dtk setelah ${conv.secondsToLagZero?.toFixed(1) ?? "?"} dtk; lag puncak ${result.details.cdc.peakLagMs} ms (sampel 1 dtk), ${result.details.cdc.perMinute?.peakLagMs ?? "?"} ms (per menit)`
        : conv.error,
    }
    say(`CDC: ${result.steps.cdc.note}`)
    const v = await validate(jobId)
    const cmp = await compareAll()
    result.details.validasiCdc = { validator: v, independen: cmp }
    result.steps.validasiCdc = {
      ok: v.status === "passed" && v.tables.every((t: any) => t.sourceCount === t.targetCount) && cmp.ok,
      note: `validator ${v.status} (${v.summary?.mismatched ?? "?"} beda); independen ${cmp.ok ? "identik" : "BEDA"}; jumlah ${cmp.tables.map((t) => `${t.sourceCount}/${t.targetCount}`).join(", ")}`,
    }
    say(`validasi CDC: ${result.steps.validasiCdc.note}`)
  } catch (err) {
    fail(result.steps.cdc.ok === null ? "cdc" : "validasiCdc", err)
  }

  // 6. jeda dan lanjutkan
  try {
    const pauseReq = Date.now()
    await api("POST", `/api/jobs/${jobId}/pause`)
    await waitStatus(jobId, ["paused"], 5 * 60_000)
    const pausedAt = Date.now()
    const duringPause = await sourceLeftovers()
    const ops = pauseOps()
    await applyOps(srcEng, SRC_DB, ops, false)
    await sleep(5000)
    const beforeResume = await compareAll() // target belum boleh berubah selama dijeda
    await api("POST", `/api/jobs/${jobId}/resume`)
    await waitStatus(jobId, ["running"], 5 * 60_000)
    const resumedAt = Date.now()
    const conv = await waitConverged(jobId, resumedAt, "jeda/lanjut")
    const v = await validate(jobId)
    const cmp = await compareAll()
    const dupes = cmp.tables.reduce((a, t) => a + t.extra, 0)
    result.details.jedaLanjut = {
      secondsToPause: (pausedAt - pauseReq) / 1000,
      pausedSeconds: (resumedAt - pausedAt) / 1000,
      sourceStateWhilePaused: duringPause,
      targetChangedWhilePaused: beforeResume.ok,
      ...conv,
      validator: v,
      independen: cmp,
      duplicates: dupes,
    }
    result.steps.jedaLanjut = {
      ok: conv.ok && v.status === "passed" && cmp.ok && dupes === 0,
      note: `jeda ${((resumedAt - pausedAt) / 1000).toFixed(0)} dtk; identik ${conv.secondsToConverge?.toFixed(1) ?? "-"} dtk setelah lanjut; validator ${v.status}; ganda ${dupes}`,
    }
    say(`jeda/lanjut: ${result.steps.jedaLanjut.note}`)
  } catch (err) {
    fail("jedaLanjut", err)
  }
}

async function finish() {
  // 7. selesaikan CDC, periksa sisa, bersihkan
  const notes: string[] = []
  let ok = true
  try {
    if (ids.job) {
      const { job: j } = await job(ids.job)
      if (["running", "queued", "paused", "failed"].includes(j.status)) {
        await api("POST", `/api/jobs/${ids.job}/stop`)
        await waitStatus(ids.job, ["completed", "cancelled"], 5 * 60_000).catch(async (e) => {
          notes.push(`stop: ${e.message}; dibatalkan`)
          await api("POST", `/api/jobs/${ids.job}/cancel`).catch(() => {})
          await waitStatus(ids.job!, ["cancelled", "completed", "failed"], 3 * 60_000)
        })
      }
      if (lagTimer) clearInterval(lagTimer)
      await sleep(3000)
      const detail = await job(ids.job)
      result.details.final = { status: detail.job.status, error: detail.job.error, rowsError: detail.job.rowsError, cdcResources: detail.cdc?.resources, runs: detail.runs }
      const leftovers = await sourceLeftovers()
      result.details.leftoversAfterStop = leftovers
      const n = leftoverCount(leftovers)
      if (n) {
        ok = false
        notes.push(`${n} sisa pembacaan CDC di sumber setelah selesai`)
      }
      // error records + log job
      const errs = await Promise.all(["open", "resolved", "ignored"].map((s) => api("GET", `/api/jobs/${ids.job}/errors?status=${s}&limit=20`)))
      result.details.errorRecords = { open: errs[0].total, resolved: errs[1].total, ignored: errs[2].total, examples: errs[0].errors.slice(0, 10) }
      const logs = (await api("GET", `/api/jobs/${ids.job}/logs?limit=1000`)).logs
      result.details.jobLogs = {
        total: logs.length,
        warnOrError: logs.filter((l: any) => l.level === "warn" || l.level === "error").map((l: any) => ({ ts: l.ts, level: l.level, message: l.message })),
        last: logs.slice(0, 40).map((l: any) => `${l.ts} ${l.level} ${l.message}`),
      }
      result.details.journal = await journalWarnings(t0)
      result.details.throughput = (await api("GET", `/api/jobs/${ids.job}/throughput?hours=2`)).points
    }
  } catch (err) {
    ok = false
    notes.push(`periksa akhir: ${(err as Error).message}`)
  }
  result.details.lagSamples = lagSamples.filter((s, i) => i % 5 === 0 || (s.lagMs ?? 0) > 1000).map((s) => [new Date(s.t).toISOString().slice(11, 19), s.lagMs, s.state, s.status])
  if (!keep) {
    try {
      if (ids.job) await api("DELETE", `/api/jobs/${ids.job}`)
      if (ids.pipeline) await api("DELETE", `/api/pipelines/${ids.pipeline}`)
      for (const c of [ids.src, ids.tgt]) if (c) await api("DELETE", `/api/connections/${c}`)
    } catch (err) {
      ok = false
      notes.push(`hapus job/pipeline/koneksi: ${(err as Error).message}`)
    }
    for (const [eng, db] of [[srcEng, SRC_DB], [tgtEng, TGT_DB]] as const) {
      try {
        await dropDb(eng, db)
      } catch (err) {
        ok = false
        notes.push(`hapus ${db}: ${(err as Error).message}`)
      }
    }
  } else notes.push("--keep: objek uji tidak dihapus")
  result.steps.bersih = { ok, note: notes.join("; ") || "CDC selesai, tanpa sisa slot/publication/pembaca; DB, job, pipeline, koneksi uji dihapus" }
  say(`bersih: ${result.steps.bersih.ok ? "ok" : "GAGAL"} — ${result.steps.bersih.note}`)
}

if (cleanupOnly) {
  await api("POST", "/api/auth/login", { email: S.adminEmail, password: S.adminPass })
  const name = `mx ${arah}`
  for (const j of (await api("GET", "/api/jobs")).jobs.filter((x: any) => x.name === name)) {
    if (["running", "queued", "paused", "failed"].includes(j.status)) {
      await api("POST", `/api/jobs/${j.id}/cancel`).catch(() => {})
      await waitStatus(j.id, ["cancelled", "completed", "failed"], 3 * 60_000).catch((e) => say(`batal: ${e.message}`))
    }
    await api("DELETE", `/api/jobs/${j.id}`)
    say(`job ${j.id} dihapus`)
  }
  for (const p of (await api("GET", "/api/pipelines")).pipelines.filter((x: any) => x.name === name)) await api("DELETE", `/api/pipelines/${p.id}`)
  for (const c of (await api("GET", "/api/connections")).connections.filter((x: any) => x.name.startsWith(`${name} `))) await api("DELETE", `/api/connections/${c.id}`)
  console.log(redact(`sisa di sumber sebelum DB dihapus: ${JSON.stringify(await sourceLeftovers().catch((e) => e.message))}`))
  await dropDb(srcEng, SRC_DB)
  await dropDb(tgtEng, TGT_DB)
  say(`dibersihkan: ${SRC_DB}, ${TGT_DB}`)
  await (mongoClient as MongoClient | null)?.close().catch(() => {})
  process.exit(0)
}

try {
  await main()
} catch (err) {
  result.errors.push(redact((err as Error).message))
  say(`✗ berhenti: ${(err as Error).message}`)
}
await finish()
await (mongoClient as MongoClient | null)?.close().catch(() => {})
save()
const s = result.steps
const mark = (x: StepState) => (x.ok === true ? "✓" : x.ok === false ? "✗" : "–")
const full = Object.values(s).every((x: any) => x.ok === true)
console.log(
  redact(
    `STATUS ${arah} ${ENG_NAME[srcEng]} → ${ENG_NAME[tgtEng]}: ${full ? "LOLOS PENUH" : "ADA YANG GAGAL"} | snapshot ${mark(s.snapshot)} valSnap ${mark(s.validasiSnapshot)} cdc ${mark(s.cdc)} valCdc ${mark(s.validasiCdc)} jeda ${mark(s.jedaLanjut)} bersih ${mark(s.bersih)}`
  )
)
process.exit(full ? 0 : 1)
