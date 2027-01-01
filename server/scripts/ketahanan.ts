/**
 * Uji ketahanan (gangguan ala production) untuk satu arah DB → DB lewat API aplikasi.
 *
 *   npx tsx scripts/ketahanan.ts <arah> [skenario,skenario|all] [--keep]
 *
 * Tiap skenario: DB uji baru (mx_kt_* / rm_mx_kt_*), job snapshot+CDC baru, gangguan, lalu isi sumber dan
 * target dibandingkan langsung (bukan lewat validator aplikasi). Putusan per skenario:
 *   LOLOS       data target benar, job sehat
 *   TERTANGANI  data tidak bisa direplikasi, tetapi job menandainya jelas (status gagal / error records / log job)
 *   GAGAL       data salah atau hilang tanpa tanda jelas, job macet, atau sumber terganggu
 *   LEWAT       tidak berlaku / tidak boleh disimulasikan di lingkungan ini (alasan dicatat)
 * Hasil: laporan/ketahanan/hasil/<arah>.json (tersensor). Tidak pernah mencetak kredensial.
 */
import { execFileSync } from "node:child_process"
import { lookup } from "node:dns/promises"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import mysql from "mysql2/promise"
import { Decimal128, Double, Int32, Long, MongoClient } from "mongodb"
import oracledb from "oracledb"
import mssql from "mssql"

type Eng = "pg" | "my" | "mg" | "ora" | "sql"
type Row = Record<string, any>
const ENG_NAME: Record<Eng, string> = { pg: "PostgreSQL", my: "MySQL", mg: "MongoDB", ora: "Oracle", sql: "SQL Server" }
const DIRS = [
  "pg-my", "my-pg", "pg-mg", "mg-pg", "my-mg", "mg-my", "pg-pg", "my-my", "mg-mg",
  "ora-pg", "pg-ora", "ora-my", "my-ora", "ora-mg", "mg-ora", "ora-ora",
  "sql-pg", "pg-sql", "sql-my", "my-sql", "sql-mg", "mg-sql", "sql-ora", "ora-sql", "sql-sql",
]

const arah = process.argv[2]
const keep = process.argv.includes("--keep")
if (!DIRS.includes(arah)) {
  console.error(`Pakai: npx tsx scripts/ketahanan.ts <${DIRS.join("|")}> [skenario,..|all] [--keep]`)
  process.exit(2)
}
const [srcEng, tgtEng] = arah.split("-") as [Eng, Eng]
const tag = arah.replace("-", "_")
const here = path.dirname(fileURLToPath(import.meta.url))
// KETAHANAN_OUT: folder hasil lain (mis. uji cabang), bawaan laporan/ketahanan/hasil
const outDir = process.env.KETAHANAN_OUT ? path.resolve(process.env.KETAHANAN_OUT) : path.resolve(here, "..", "..", "laporan", "ketahanan", "hasil")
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
  myRootPass: secret("mysql_root_password").split(/\s+/)[0],
  adminEmail: process.env.KETAHANAN_ADMIN_EMAIL ?? secret("app_admin_email"),
  adminPass: process.env.KETAHANAN_ADMIN_PASSWORD ?? secret("app_admin_password"),
}
let mongoUri = ""
let mongoUser = ""
let mongoPass = ""
let mongoUriNoCred = ""
let mongoHosts: { host: string; port: number }[] = []
if (srcEng === "mg" || tgtEng === "mg") {
  let raw: string
  try {
    raw = readFileSync(path.join(home, "mongo-rm.uri"), "utf8").trim()
  } catch {
    console.error("~/mongo-rm.uri tidak ada: arah ini butuh MongoDB. Berhenti; tanyakan kepada pengguna.")
    process.exit(3)
  }
  const m = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@([^/?]*)(.*)$/.exec(raw)
  if (!m) throw new Error("format ~/mongo-rm.uri tidak dikenali")
  const [u, p] = m[2].split(":")
  mongoUri = raw
  mongoUser = decodeURIComponent(u)
  mongoPass = decodeURIComponent(p ?? "")
  mongoUriNoCred = m[1] + m[3] + m[4]
  mongoHosts = m[3].split(",").map((h) => {
    const [host, port] = h.split(":")
    return { host, port: Number(port || 27017) }
  })
}
// Oracle (container uji, server/scripts/oracle-uji.sh): password dari ~/oracle-rm.env, tidak pernah dicetak
const oraInvolved = srcEng === "ora" || tgtEng === "ora"
/** ORA_VERSI=21: Oracle XE 21c (container oracle-rm-21, port 1522, ~/oracle-rm-21.env); hasil ditulis ke <arah>-21c.json */
const ORA21 = process.env.ORA_VERSI === "21"
const API_UNIT = process.env.KETAHANAN_API_UNIT ?? "rm-api"
const ORA = { system: "", cdc: "", host: "127.0.0.1", port: ORA21 ? 1522 : 1521, pdb: ORA21 ? "XEPDB1" : "FREEPDB1", cdb: ORA21 ? "XE" : "FREE" }
if (oraInvolved) {
  const raw = readFileSync(path.join(home, ORA21 ? "oracle-rm-21.env" : "oracle-rm.env"), "utf8")
  const env = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(raw)?.[1]?.trim() ?? ""
  ORA.system = env("ORACLE_PASSWORD")
  ORA.cdc = env("RM_CDC_PASSWORD")
}
const oraOwnerPass = "Rm" + randomBytes(9).toString("hex")
const oraScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "oracle-uji.sh")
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

/** PL/SQL (CDB root): putus semua sesi user CDC */
const ORA_KILL_CDC =
  "BEGIN FOR s IN (SELECT sid, serial# sn FROM v$session WHERE username = 'C##RM_CDC') LOOP " +
  "BEGIN EXECUTE IMMEDIATE 'ALTER SYSTEM KILL SESSION ' || CHR(39) || s.sid || ',' || s.sn || CHR(39) || ' IMMEDIATE'; " +
  "EXCEPTION WHEN OTHERS THEN NULL; END; END LOOP; END;\n/\n" // sesi yang sudah selesai sendiri (ORA-00030) bukan masalah
// SQL Server (container uji, server/scripts/sqlserver-uji.sh): sa, rm_cdc (pembaca CDC), rm_app (target) dari ~/sqlserver-rm.env
const MS = { sa: "", cdc: "", app: "", host: "127.0.0.1", port: 1433 }
if (srcEng === "sql" || tgtEng === "sql") {
  const raw = readFileSync(path.join(home, "sqlserver-rm.env"), "utf8")
  const env = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(raw)?.[1]?.trim() ?? ""
  MS.sa = env("MSSQL_SA_PASSWORD")
  MS.cdc = env("RM_CDC_PASSWORD")
  MS.app = env("RM_APP_PASSWORD")
}
const extraSecrets: string[] = [ORA.system, ORA.cdc, oraOwnerPass, MS.sa, MS.cdc, MS.app]
function redact(s: string): string {
  let out = s.replace(/(mongodb(?:\+srv)?:\/\/)[^@/\s]+@/g, "$1***@")
  const vals = [S.pgPass, S.pgSuperPass, S.myRootPass, S.adminPass, secret("rm_secret_key"), secret("mysql_rm_password"), mongoPass, mongoUri, ...extraSecrets]
    .filter((v) => v && v.length >= 4)
    .flatMap((v) => [v, encodeURIComponent(v)])
  for (const v of vals) out = out.split(v).join("***")
  return out
}
const redactDeep = <T>(v: T): T => JSON.parse(redact(JSON.stringify(v ?? null, (_k, x) => (typeof x === "bigint" ? x.toString() : x))))

const t0 = Date.now()
let current = "-"
const say = (msg: string) => console.log(redact(`[${arah} ${current} +${((Date.now() - t0) / 1000).toFixed(0)}s] ${msg}`))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ───────────────────────── klien DB ─────────────────────────
const rawPgTypes = {
  getTypeParser: (oid: number, fmt?: any) => ([1082, 1114, 1184, 1700, 20].includes(oid) ? (v: string) => v : pg.types.getTypeParser(oid, fmt)),
}
async function pgClient(database: string, opts: { superuser?: boolean; user?: string; password?: string } = {}) {
  const c = new pg.Client({
    host: "127.0.0.1",
    port: 5432,
    database,
    user: opts.user ?? (opts.superuser ? S.pgSuper : S.pgUser),
    password: opts.password ?? (opts.superuser ? S.pgSuperPass : S.pgPass),
    types: rawPgTypes as any,
    connectionTimeoutMillis: 10_000,
  })
  c.on("error", () => {})
  await c.connect()
  await c.query("SET TimeZone = 'UTC'")
  return c
}
async function pgDo<T>(database: string, fn: (c: pg.Client) => Promise<T>, opts: { superuser?: boolean } = {}): Promise<T> {
  const c = await pgClient(database, opts)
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
    decimalNumbers: false,
    charset: "utf8mb4",
    connectTimeout: 10_000,
    multipleStatements: false,
    typeCast: (field: any, next: () => unknown) => {
      if (field.type === "DOUBLE" || field.type === "FLOAT") {
        const v = field.string()
        return v === null ? null : Number(v)
      }
      return next()
    },
  })
  c.on("error", () => {})
  await c.query("SET time_zone = '+00:00'")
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
  if (!mongoClient) {
    mongoClient = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 15_000 })
    await mongoClient.connect()
  }
  return mongoClient
}

// Oracle: who = "system" (admin PDB), "cdc" (C##RM_CDC di CDB root) atau nama schema uji (pemiliknya)
async function oraDo<T>(who: string, fn: (c: oracledb.Connection) => Promise<T>): Promise<T> {
  const c =
    who === "system"
      ? await oracledb.getConnection({ user: "SYSTEM", password: ORA.system, connectString: `${ORA.host}:${ORA.port}/${ORA.pdb}` })
      : who === "cdc"
        ? await oracledb.getConnection({ user: "C##RM_CDC", password: ORA.cdc, connectString: `${ORA.host}:${ORA.port}/${ORA.cdb}` })
        : await oracledb.getConnection({ user: who, password: oraOwnerPass, connectString: `${ORA.host}:${ORA.port}/${ORA.pdb}` })
  try {
    for (const q of [
      `ALTER SESSION SET TIME_ZONE = '+00:00'`,
      `ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF6'`,
      `ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'`,
      `ALTER SESSION SET NLS_NUMERIC_CHARACTERS = '.,'`,
    ])
      await c.execute(q)
    return await fn(c)
  } finally {
    await c.close().catch(() => {})
  }
}
/** SQL sebagai SYS di CDB root (lewat container): ganti password user umum, putus sesi, ganti log. stdin, tidak dicetak. */
function oraRoot(sqlText: string) {
  try {
    return execFileSync("bash", [oraScript, "sql", "root"], { input: sqlText, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string }
    // pesan ORA- dari sqlplus ada di stdout (tanpa teks perintah, jadi tanpa password)
    const ora = `${e.stdout ?? ""}`.split("\n").filter((l) => /ORA-|SP2-/.test(l)).join(" ")
    throw new Error(`SQL root gagal: ${ora || e.message.split("\n")[0]}`)
  }
}
const oraExpr = (col: string, ph: string) => (LT[col] === "ts" ? `TO_TIMESTAMP(${ph}, 'YYYY-MM-DD HH24:MI:SS.FF6')` : LT[col] === "dec" ? `TO_NUMBER(${ph})` : ph)
const oraCol = (c: string) => c.toUpperCase()
/** nama sederhana disimpan Oracle dalam HURUF BESAR; nama lain (spasi, huruf campuran) persis seperti dikutip */
const oraName = (n: string) => (/^[a-z_][a-z0-9_$#]*$/i.test(n) ? n.toUpperCase() : n)
/** kolom HURUF BESAR sederhana → huruf kecil (sama dengan kolom kt_* di mesin lain); nama kutipan tetap */
const oraKey = (k: string) => (/^[A-Z_][A-Z0-9_$#]*$/.test(k) ? k.toLowerCase() : k)
/** supplemental logging untuk tabel sumber yang dibuat di tengah skenario (CDC LogMiner butuh kunci/semua kolom di redo) */
async function oraSupp(table: string, kind: "PRIMARY KEY" | "ALL" = "PRIMARY KEY") {
  await oraDo("system", (c) => c.execute(`ALTER TABLE ${SRC_DB}."${oraName(table)}" ADD SUPPLEMENTAL LOG DATA (${kind}) COLUMNS`))
}
async function restartOracle() {
  const s = Date.now()
  execFileSync("bash", [oraScript, "henti"], { stdio: "ignore" })
  execFileSync("bash", [oraScript, "mulai"], { stdio: "ignore", timeout: 900_000 })
  await waitFor("Oracle hidup", 600_000, async () => oraDo("system", async () => true))
  return (Date.now() - s) / 1000
}

/** SQL Server sebagai sa (atau login lain) di database db; satu pool per pemanggilan (tahan restart). */
async function msDo<T>(db: string, fn: (p: mssql.ConnectionPool) => Promise<T>, creds: { user?: string; password?: string } = {}): Promise<T> {
  const pool = new mssql.ConnectionPool({
    server: MS.host,
    port: MS.port,
    user: creds.user ?? "sa",
    password: creds.password ?? MS.sa,
    database: db,
    options: { encrypt: true, trustServerCertificate: true },
    requestTimeout: 600_000,
    connectionTimeout: 15_000,
  })
  pool.on("error", () => {})
  await pool.connect()
  try {
    return await fn(pool)
  } finally {
    await pool.close().catch(() => {})
  }
}
/** nilai → parameter mssql: bilangan bulat Int/BigInt, lainnya teks (CAST di SQL bila perlu) */
function msBind(req: mssql.Request, name: string, v: unknown) {
  if (v === null || v === undefined) req.input(name, mssql.NVarChar(mssql.MAX), null)
  else if (typeof v === "number" && Number.isInteger(v)) req.input(name, Math.abs(v) > 2147483647 ? mssql.BigInt : mssql.Int, v)
  else if (typeof v === "number") req.input(name, mssql.Float, v)
  else if (typeof v === "boolean") req.input(name, mssql.Bit, v)
  else req.input(name, mssql.NVarChar(mssql.MAX), typeof v === "object" ? JSON.stringify(v) : String(v))
}
const msExpr = (col: string, ph: string) => (LT[col] === "ts" ? `CAST(${ph} AS datetime2(6))` : LT[col] === "dec" ? `CAST(${ph} AS decimal(12,2))` : ph)
const msQ = (n: string) => `[${n.replace(/]/g, "]]")}]`
/** Teks SQL gaya PostgreSQL/MySQL → SQL Server: ADD COLUMN, varchar/text, RENAME (sp_rename), placeholder, `public.`/backtick. */
function toMsSql(text: string): string {
  let t = text.replace(/\bpublic\./g, "").replace(/`([^`]+)`/g, (_m, n) => msQ(n)).replace(/(^|[^n])varchar\(/gi, "$1nvarchar(")
  if (/^\s*CREATE TABLE/i.test(t)) t = t.replace(/\btext\b/g, "nvarchar(max)")
  t = t.replace(/\bADD COLUMN (\S+) (.+)$/i, "ADD $1 $2")
  const rc = /^\s*ALTER TABLE (\S+) RENAME COLUMN (\S+) TO (\S+)\s*$/i.exec(t)
  if (rc) return `EXEC sp_rename '${rc[1]}.${rc[2]}', '${rc[3]}', 'COLUMN'`
  const rt = /^\s*ALTER TABLE (\S+) RENAME TO (\S+)\s*$/i.exec(t)
  if (rt) return `EXEC sp_rename '${rt[1]}', '${rt[2]}'`
  let n = 0
  return t.replace(/\$(\d+)|\?/g, (_m, d) => `@p${d ?? ++n}`)
}
/** CDC SQL Server per tabel (langkah DBA; tabel yang dibuat di tengah skenario butuh ini juga) */
async function msCdcEnable(table: string, instance?: string) {
  await msDo(SRC_DB, (p) =>
    p
      .request()
      .query(`EXEC sys.sp_cdc_enable_table @source_schema = N'dbo', @source_name = N'${table.replace(/'/g, "''")}', @role_name = NULL${instance ? `, @capture_instance = N'${instance}'` : ""}`)
  )
}
/** Langkah DBA yang didokumentasikan setelah ADD COLUMN: capture instance kedua agar kolom baru ikut ditangkap */
async function msSecondInstance(table: string) {
  await msCdcEnable(table, `dbo_${table}_v2`)
}
/** SELECT-daftar kolom SQL Server: decimal/bigint/tanggal sebagai teks persis (server, UTC) */
async function msSelectList(p: mssql.ConnectionPool, table: string): Promise<string> {
  const r = await p.request().input("t", mssql.NVarChar, table).query(`SELECT COLUMN_NAME AS c, DATA_TYPE AS t FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = @t ORDER BY ORDINAL_POSITION`)
  if (!r.recordset.length) throw new Error(`tabel dbo.${table} tidak ada`)
  return r.recordset
    .map(({ c, t }: { c: string; t: string }) => {
      const q = msQ(c)
      if (t === "date") return `CONVERT(varchar(10), ${q}, 23) AS ${q}`
      if (["datetime2", "datetime", "smalldatetime"].includes(t)) return `CONVERT(varchar(27), ${q}, 121) AS ${q}`
      if (t === "datetimeoffset") return `CONVERT(varchar(27), CONVERT(datetime2(7), SWITCHOFFSET(${q}, '+00:00')), 121) + 'Z' AS ${q}`
      if (["decimal", "numeric", "money", "smallmoney", "bigint"].includes(t)) return `CONVERT(varchar(50), ${q}) AS ${q}`
      return q
    })
    .join(", ")
}
/** Restart container SQL Server (systemd user service); menunggu login sa berhasil */
async function restartSqlServer() {
  const s = Date.now()
  // systemd user bus: XDG_RUNTIME_DIR is not always set in non-login shells (sqlserver-uji.sh sets it the same way)
  const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}` }
  // SQLSERVER_UNIT: container varian (sqlserver-uji.sh dengan SQLSERVER_VERSI/SQLSERVER_EDISI), mis. sqlserver-rm-2019
  const unit = `${process.env.SQLSERVER_UNIT || "sqlserver-rm"}.service`
  execFileSync("systemctl", ["--user", "restart", unit], { stdio: "ignore", timeout: 300_000, env })
  // saat start SQL Server menolak login sebentar (pemulihan database): coba lagi sampai login dan database sumber siap
  await waitFor("SQL Server hidup", 600_000, async () =>
    msDo(srcEng === "sql" ? SRC_DB : TGT_DB, async (p) => (await p.request().query("SELECT 1 AS x")).recordset.length === 1).catch(() => false)
  )
  return (Date.now() - s) / 1000
}
/** SQL Server: satu transaksi per baris (seperti aplikasi OLTP) */
async function msSmallInserts(ids: number[]) {
  await msDo(SRC_DB, async (p) => {
    for (const i of ids) {
      const r = item(i)
      const req = p.request()
      ITEM_COLS.forEach((k, n) => msBind(req, `p${n}`, r[k]))
      await req.query(`INSERT INTO kt_items (${ITEM_COLS.join(",")}) VALUES (${ITEM_COLS.map((k, n) => msExpr(k, `@p${n}`)).join(",")})`)
    }
  })
}

const dbName = (eng: Eng, role: "src" | "tgt") =>
  eng === "mg" || eng === "sql" ? `rm_mx_kt_${tag}_${role}` : eng === "ora" ? `RM_KT_${tag}_${role}`.toUpperCase() : `mx_kt_${tag}_${role}`
const validDb = (db: string) => db.startsWith("mx_") || db.startsWith("rm_mx_") || /^RM_KT_[A-Z0-9_]+$/.test(db)
const SRC_DB = dbName(srcEng, "src")
const TGT_DB = dbName(tgtEng, "tgt")
const tgtSchema = tgtEng === "pg" ? "public" : tgtEng === "sql" ? "dbo" : null
const srcKey = srcEng === "mg" ? "_id" : "id"
const tgtKey = tgtEng === "mg" || srcEng === "mg" ? "_id" : "id"

async function createDb(eng: Eng, db: string, owner?: string) {
  if (!validDb(db)) throw new Error(`nama DB uji tidak sah: ${db}`)
  await dropDb(eng, db)
  if (eng === "ora")
    await oraDo("system", async (c) => {
      await c.execute(`CREATE USER ${db} IDENTIFIED BY "${oraOwnerPass}" QUOTA UNLIMITED ON USERS`)
      await c.execute(`GRANT CREATE SESSION, CREATE TABLE TO ${db}`)
    })
  else if (eng === "pg") await pgDo("postgres", (c) => c.query(`CREATE DATABASE ${db} OWNER ${owner ?? S.pgUser}`), { superuser: true })
  else if (eng === "my") await myDo(undefined, (c) => c.query(`CREATE DATABASE \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`))
  else if (eng === "sql") {
    await msDo("master", async (p) => {
      await p.request().query(`CREATE DATABASE ${msQ(db)}`)
      await p.request().query(`ALTER DATABASE ${msQ(db)} SET ALLOW_SNAPSHOT_ISOLATION ON`)
    })
    // hak minimum pembaca CDC (rm_cdc) dan pemilik target (rm_app), seperti sqlserver-uji.sh db
    await msDo(db, async (p) => {
      if (db === SRC_DB) await p.request().query(`EXEC sys.sp_cdc_enable_db`)
      for (const q of [
        `CREATE USER rm_cdc FOR LOGIN rm_cdc`,
        `CREATE USER rm_app FOR LOGIN rm_app`,
        `ALTER ROLE db_datareader ADD MEMBER rm_cdc`,
        `GRANT VIEW DATABASE STATE TO rm_cdc`,
        `GRANT VIEW DEFINITION TO rm_cdc`,
        `ALTER ROLE db_owner ADD MEMBER rm_app`,
        ...(db === SRC_DB ? [`GRANT SELECT ON SCHEMA::cdc TO rm_cdc`] : []),
      ])
        await p.request().query(q)
    })
  }
}
async function dropDb(eng: Eng, db: string) {
  if (!validDb(db)) throw new Error(`menolak menghapus DB ${db}`)
  if (eng === "ora") {
    await oraDo("system", async (c) => {
      const r = await c.execute<[string]>(`SELECT COUNT(*) FROM dba_users WHERE username = :u`, { u: db })
      if (!Number(r.rows?.[0]?.[0])) return
      const ses = await c.execute<[string, string]>(`SELECT sid, serial# FROM v$session WHERE username = :u`, { u: db })
      for (const [sid, serial] of ses.rows ?? []) await c.execute(`ALTER SYSTEM KILL SESSION '${sid},${serial}' IMMEDIATE`).catch(() => {})
      await c.execute(`DROP USER ${db} CASCADE`)
    })
  } else if (eng === "pg") {
    await pgDo(
      "postgres",
      async (c) => {
        await c.query(`SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE database = $1 AND active_pid IS NOT NULL`, [db])
        await sleep(300)
        await c.query(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND NOT active`, [db])
        await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [db])
        await c.query(`DROP DATABASE IF EXISTS ${db}`)
      },
      { superuser: true }
    )
  } else if (eng === "my") await myDo(undefined, (c) => c.query(`DROP DATABASE IF EXISTS \`${db}\``))
  else if (eng === "sql")
    await msDo("master", async (p) => {
      const r = await p.request().input("d", mssql.NVarChar, db).query(`SELECT DB_ID(@d) AS id`)
      if (r.recordset[0].id === null) return
      // job capture/cleanup CDC database ikut terhapus bersama database-nya; sesaat setelah restart SQL Server database
      // masih dipulihkan dan ALTER DATABASE gagal: coba lagi
      for (let i = 1; ; i++) {
        try {
          await p.request().query(`ALTER DATABASE ${msQ(db)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE`)
          await p.request().query(`DROP DATABASE ${msQ(db)}`)
          return
        } catch (err) {
          if (i >= 10) throw err
          await sleep(5000)
        }
      }
    })
  else await (await mongo()).db(db).dropDatabase()
}

// ───────────────────────── data uji ─────────────────────────
type LType = "int" | "text" | "dec" | "ts"
const LT: Record<string, LType> = { id: "int", name: "text", qty: "int", price: "dec", note: "text", updated_at: "ts", color: "text", quantity: "int", msg: "text", a: "int", b: "text" }
const ITEM_COLS = ["id", "name", "qty", "price", "note", "updated_at"]
const BASE_TS = Date.UTC(2021, 5, 1)
const tsOf = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "") + "000"
const cents = (c: number) => `${c < 0 ? "-" : ""}${Math.floor(Math.abs(c) / 100)}.${String(Math.abs(c) % 100).padStart(2, "0")}`
function item(i: number, over: Row = {}): Row {
  return { id: i, name: `item-${i}`, qty: i % 1000, price: cents((i * 7919) % 1_000_000), note: i % 5 === 0 ? null : `catatan ${i} ✓`, updated_at: tsOf(BASE_TS + i * 1000), ...over }
}
const range = (a: number, n: number) => Array.from({ length: n }, (_, k) => a + k)

const ORA_DDL = [
  `CREATE TABLE KT_ITEMS (ID NUMBER(10) PRIMARY KEY, NAME VARCHAR2(100 CHAR), QTY NUMBER(10), PRICE NUMBER(12,2), NOTE VARCHAR2(400 CHAR), UPDATED_AT TIMESTAMP(6))`,
  `CREATE TABLE KT_LOGS (ID NUMBER(10) PRIMARY KEY, MSG VARCHAR2(400 CHAR))`,
]
const PG_DDL = [
  `CREATE TABLE kt_items (id int PRIMARY KEY, name varchar(100), qty int, price numeric(12,2), note text, updated_at timestamp(6))`,
  `CREATE TABLE kt_logs (id int PRIMARY KEY, msg text)`,
]
const MY_DDL = [
  `CREATE TABLE kt_items (id int PRIMARY KEY, name varchar(100), qty int, price decimal(12,2), note text, updated_at datetime(6)) ENGINE=InnoDB`,
  `CREATE TABLE kt_logs (id int PRIMARY KEY, msg text) ENGINE=InnoDB`,
]

const SQL_DDL = [
  `CREATE TABLE kt_items (id int PRIMARY KEY, name nvarchar(100), qty int, price decimal(12,2), note nvarchar(max), updated_at datetime2(6))`,
  `CREATE TABLE kt_logs (id int PRIMARY KEY, msg nvarchar(max))`,
]

function bson(col: string, v: any): any {
  if (v === null || v === undefined) return v
  if (col === "id") return new Int32(v)
  switch (LT[col]) {
    case "int":
      return typeof v === "number" && Number.isInteger(v) ? (Math.abs(v) > 2147483647 ? Long.fromNumber(v) : new Int32(v)) : v
    case "dec":
      return typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) ? Decimal128.fromString(v) : v
    case "ts":
      return typeof v === "string" && /^\d{4}-/.test(v) ? new Date(v.replace(" ", "T").slice(0, 23) + "Z") : v
    default:
      return v
  }
}
function toDoc(row: Row): Row {
  const d: Row = {}
  for (const [k, v] of Object.entries(row)) {
    if (v === undefined) continue
    if (k === "id") d._id = bson("id", v)
    else d[k] = bson(k, v)
  }
  return d
}

/** Operasi di sumber (atau target) per mesin. Satu koneksi baru per pemanggilan (tahan restart). */
async function insertRows(eng: Eng, db: string, table: string, rows: Row[], tx = true) {
  if (!rows.length) return
  if (eng === "mg") {
    const coll = (await mongo()).db(db).collection(table)
    for (let i = 0; i < rows.length; i += 1000) await coll.insertMany(rows.slice(i, i + 1000).map(toDoc), { ordered: true })
    return
  }
  if (eng === "ora") {
    const cols = Object.keys(rows[0])
    const sqlText = `INSERT INTO ${table.toUpperCase()} (${cols.map(oraCol).join(",")}) VALUES (${cols.map((c, i) => oraExpr(c, `:${i + 1}`)).join(",")})`
    const binds = rows.map((r) => cols.map((c) => (r[c] === undefined ? null : r[c])))
    const bindDefs = cols.map((c, j) =>
      LT[c] === "int" ? { type: oracledb.NUMBER } : { type: oracledb.STRING, maxSize: Math.max(1, ...binds.map((b) => (b[j] === null ? 0 : Buffer.byteLength(String(b[j]))))) }
    )
    await oraDo(db, async (c) => {
      for (let i = 0; i < binds.length; i += 2000) {
        await c.executeMany(sqlText, binds.slice(i, i + 2000), { bindDefs })
        if (!tx) await c.commit()
      }
      await c.commit()
    })
    return
  }
  if (eng === "sql") {
    const cols = Object.keys(rows[0])
    // ≤ 2.100 parameter per perintah, ≤ 1.000 baris per VALUES
    const per = Math.min(1000, Math.floor(2000 / cols.length))
    await msDo(db, async (p) => {
      const tr = tx ? p.transaction() : null
      if (tr) await tr.begin()
      for (let i = 0; i < rows.length; i += per) {
        const req = tr ? tr.request() : p.request()
        const tuples = rows.slice(i, i + per).map((r, ri) => `(${cols.map((c, ci) => (msBind(req, `p${ri}_${ci}`, r[c]), msExpr(c, `@p${ri}_${ci}`))).join(",")})`)
        await req.query(`INSERT INTO ${msQ(table)} (${cols.map(msQ).join(",")}) VALUES ${tuples.join(",")}`)
      }
      if (tr) await tr.commit()
    })
    return
  }
  const cols = Object.keys(rows[0])
  const q = (c: string) => (eng === "pg" ? `"${c}"` : `\`${c}\``)
  const run = async (exec: (sql: string, vals: unknown[]) => Promise<unknown>) => {
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500)
      const vals: unknown[] = []
      const tuples = chunk.map((r) => `(${cols.map((c) => (vals.push(r[c]), eng === "pg" ? `$${vals.length}` : "?")).join(",")})`)
      await exec(`INSERT INTO ${q(table)} (${cols.map(q).join(",")}) VALUES ${tuples.join(",")}`, vals)
    }
  }
  if (eng === "pg")
    await pgDo(db, async (c) => {
      if (tx) await c.query("BEGIN")
      await run((s, v) => c.query(s, v))
      if (tx) await c.query("COMMIT")
    })
  else
    await myDo(db, async (c) => {
      if (tx) await c.beginTransaction()
      await run((s, v) => c.query(s, v))
      if (tx) await c.commit()
    })
}
async function updateRows(eng: Eng, db: string, table: string, ids: number[], set: Row | ((id: number) => Row)) {
  const f = typeof set === "function" ? set : () => set
  if (eng === "mg") {
    const coll = (await mongo()).db(db).collection(table)
    for (const id of ids) {
      const s = f(id)
      const $set: Row = {}
      for (const [k, v] of Object.entries(s)) $set[k] = bson(k, v)
      await coll.updateOne({ _id: new Int32(id) as any }, { $set })
    }
    return
  }
  if (eng === "ora") {
    await oraDo(db, async (c) => {
      for (const id of ids) {
        const st = f(id)
        const keys = Object.keys(st)
        await c.execute(`UPDATE ${table.toUpperCase()} SET ${keys.map((k, i) => `${oraCol(k)} = ${oraExpr(k, `:${i + 1}`)}`).join(", ")} WHERE ID = :${keys.length + 1}`, [...keys.map((k) => st[k]), id])
        await c.commit()
      }
    })
    return
  }
  if (eng === "sql") {
    await msDo(db, async (p) => {
      for (const id of ids) {
        const st = f(id)
        const keys = Object.keys(st)
        const req = p.request()
        keys.forEach((k, i) => msBind(req, `p${i}`, st[k]))
        msBind(req, "id", id)
        await req.query(`UPDATE ${msQ(table)} SET ${keys.map((k, i) => `${msQ(k)} = ${msExpr(k, `@p${i}`)}`).join(", ")} WHERE id = @id`)
      }
    })
    return
  }
  const q = (c: string) => (eng === "pg" ? `"${c}"` : `\`${c}\``)
  const exec = async (c: any) => {
    for (const id of ids) {
      const s = f(id)
      const keys = Object.keys(s)
      const vals = keys.map((k) => s[k])
      const sets = keys.map((k, i) => `${q(k)} = ${eng === "pg" ? `$${i + 1}` : "?"}`).join(", ")
      await c.query(`UPDATE ${q(table)} SET ${sets} WHERE id = ${eng === "pg" ? `$${keys.length + 1}` : "?"}`, [...vals, id])
    }
  }
  if (eng === "pg") await pgDo(db, exec)
  else await myDo(db, exec)
}
async function deleteRows(eng: Eng, db: string, table: string, ids: number[]) {
  if (!ids.length) return
  if (eng === "mg") {
    await (await mongo()).db(db).collection(table).deleteMany({ _id: { $in: ids.map((i) => new Int32(i)) } as any })
    return
  }
  if (eng === "ora") {
    await oraDo(db, async (c) => {
      for (let i = 0; i < ids.length; i += 1000) await c.execute(`DELETE FROM ${table.toUpperCase()} WHERE ID IN (${ids.slice(i, i + 1000).map(Number).join(",")})`)
      await c.commit()
    })
    return
  }
  if (eng === "sql") {
    await msDo(db, async (p) => {
      for (let i = 0; i < ids.length; i += 1000) await p.request().query(`DELETE FROM ${msQ(table)} WHERE id IN (${ids.slice(i, i + 1000).map(Number).join(",")})`)
    })
    return
  }
  if (eng === "pg") await pgDo(db, (c) => c.query(`DELETE FROM "${table}" WHERE id = ANY($1::int[])`, [ids]))
  else await myDo(db, (c) => c.query(`DELETE FROM \`${table}\` WHERE id IN (?)`, [ids]))
}
/** Teks SQL gaya PostgreSQL/MySQL → Oracle: ADD COLUMN, varchar/text, placeholder, `public.`/backtick. */
function toOracleSql(text: string): string {
  let t = text.replace(/\bpublic\./g, "").replace(/`/g, '"').replace(/\bvarchar\((\d+)\)/gi, "VARCHAR2($1 CHAR)")
  if (/^\s*CREATE TABLE/i.test(t)) t = t.replace(/\btext\b/g, "VARCHAR2(4000 CHAR)")
  t = t.replace(/\bADD COLUMN (\S+) (.+)$/i, "ADD ($1 $2)")
  let n = 0
  return t.replace(/\$(\d+)|\?/g, (_m, d) => `:${d ?? ++n}`)
}

async function sql(eng: Eng, db: string, text: string, vals: unknown[] = []) {
  if (eng === "mg") throw new Error("sql() bukan untuk MongoDB")
  // INSERT ... VALUES (..), (..) dengan banyak baris baru ada sejak Oracle 23ai: dipecah per baris (19c/21c)
  const multi = eng === "ora" && !vals.length ? /^\s*(INSERT INTO .+? VALUES)\s*\((.*)\)\s*$/is.exec(text) : null
  if (multi && /\)\s*,\s*\(/.test(multi[2])) {
    for (const tuple of multi[2].split(/\)\s*,\s*\(/)) await sql(eng, db, `${multi[1]} (${tuple})`)
    return []
  }
  if (eng === "ora")
    return oraDo(db, async (c) => {
      const r = await c.execute<Row>(toOracleSql(text), vals as oracledb.BindParameters, { outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit: true })
      return (r.rows ?? []).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [oraKey(k), v])))
    })
  if (eng === "sql")
    return msDo(db, async (p) => {
      const req = p.request()
      vals.forEach((v, i) => msBind(req, `p${i + 1}`, v))
      return ((await req.query(toMsSql(text))).recordset ?? []) as Row[]
    })
  if (eng === "pg") return (await pgDo(db, (c) => c.query(text, vals))).rows
  return (await myDo(db, (c) => c.query(text, vals)))[0] as any
}

async function seed(rows: number, logs = 100) {
  if (srcEng === "pg") await pgDo(SRC_DB, async (c) => { for (const d of PG_DDL) await c.query(d) })
  if (srcEng === "my") await myDo(SRC_DB, async (c) => { for (const d of MY_DDL) await c.query(d) })
  if (srcEng === "ora") {
    await oraDo(SRC_DB, async (c) => { for (const d of ORA_DDL) await c.execute(d) })
    await oraDo("system", async (c) => {
      for (const t of ["KT_ITEMS", "KT_LOGS"]) await c.execute(`ALTER TABLE ${SRC_DB}.${t} ADD SUPPLEMENTAL LOG DATA (PRIMARY KEY) COLUMNS`)
    })
  }
  if (srcEng === "sql") await msDo(SRC_DB, async (p) => { for (const d of SQL_DDL) await p.request().query(d) })
  await insertRows(srcEng, SRC_DB, "kt_items", range(1, rows).map((i) => item(i)))
  await insertRows(srcEng, SRC_DB, "kt_logs", range(1, logs).map((i) => ({ id: i, msg: `log ${i}` })))
  if (srcEng === "sql") {
    for (const t of ["kt_items", "kt_logs"]) await msCdcEnable(t)
    // job capture database baru: tunggu sesi scan log pertama
    await waitFor("job capture CDC memindai log", 60_000, async () =>
      msDo(SRC_DB, async (p) => (await p.request().query(`SELECT COUNT(*) AS n FROM sys.dm_cdc_log_scan_sessions WHERE session_id > 0`)).recordset[0].n > 0)
    )
  }
}

/** target SQL Server: tabel → kolom berjenis json/array/document menurut rencana job terakhir (setupJob) */
const msJsonCols = new Map<string, Set<string>>()
function setJsonCols(plan: any) {
  msJsonCols.clear()
  for (const t of plan.tables ?? [])
    msJsonCols.set(String(t.target).split(".").pop()!, new Set(t.columns.filter((c: any) => ["json", "array", "document"].includes(c.type)).map((c: any) => c.name)))
}
async function readAll(eng: Eng, db: string, table: string): Promise<Row[]> {
  if (eng === "pg") return pgDo(db, async (c) => (await c.query(`SELECT * FROM "${table}"`)).rows)
  if (eng === "my") return myDo(db, async (c) => (await c.query(`SELECT * FROM \`${table}\``))[0] as Row[])
  if (eng === "ora")
    return oraDo("system", async (c) => {
      const name = oraName(table)
      const r = await c.execute<Row>(`SELECT ${await oraSelectList(c, db, name)} FROM ${db}."${name}"`, [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
      // kolom JSON (CLOB + CHECK IS JSON) dibaca sebagai teks; driver PG/MySQL mengembalikan JSON yang sudah di-parse
      const js = await c.execute<[string]>(`SELECT column_name FROM all_json_columns WHERE owner = :o AND table_name = :t`, { o: db, t: name })
      const jsonCols = new Set((js.rows ?? []).map(([n]) => n))
      const val = (k: string, v: unknown) => {
        if (!jsonCols.has(k) || typeof v !== "string") return v
        try {
          return JSON.parse(v)
        } catch {
          return v
        }
      }
      return (r.rows ?? []).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [oraKey(k), val(k, v)])))
    })
  if (eng === "sql")
    return msDo(db, async (p) => {
      const rows = (await p.request().query(`SELECT ${await msSelectList(p, table)} FROM dbo.${msQ(table)}`)).recordset as Row[]
      // kolom JSON di target SQL Server adalah nvarchar berisi teks JSON (tanpa penanda di skema): dekode seperti Oracle,
      // dengan jenis kolom dari rencana job (inferensi Mongo bersampel, jadi jenisnya bisa beda antar-run)
      const js = db === TGT_DB ? msJsonCols.get(table) : undefined
      if (!js?.size) return rows
      for (const r of rows)
        for (const k of js) {
          if (typeof r[k] !== "string") continue
          try {
            r[k] = JSON.parse(r[k] as string)
          } catch {
            /* bukan JSON: biarkan */
          }
        }
      return rows
    })
  return (await (await mongo()).db(db).collection(table).find({}).toArray()) as Row[]
}

// ───────────────────────── pembanding ─────────────────────────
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
  if (v instanceof Date) return isNaN(v.getTime()) ? "?InvalidDate" : v.toISOString().replace("T", " ").replace("Z", "") + "000"
  const s = String(v)
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(s)
  if (!m) return /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s} 00:00:00.000000` : `?${s}`
  const frac = (m[3] ?? "").padEnd(6, "0").slice(0, 6)
  if (m[4] && m[4] !== "Z" && !/^[+-]00(:?00)?$/.test(m[4])) {
    const d = new Date(`${m[1]}T${m[2]}.${frac.slice(0, 3)}${m[4].length === 3 ? m[4] + ":00" : m[4]}`)
    return d.toISOString().replace("T", " ").replace("Z", "") + frac.slice(3)
  }
  return `${m[1]} ${m[2]}.${frac}`
}
function canon(col: string, v: unknown): string {
  if (v === null || v === undefined) return "null"
  if (typeof v === "object" && !(v instanceof Date) && !(v instanceof Decimal128) && !(v instanceof Long) && !(v instanceof Int32) && !(v instanceof Double) && !Buffer.isBuffer(v))
    return `j:${JSON.stringify(v)}`
  switch (LT[col]) {
    case "int": {
      const s = String(typeof v === "object" ? (v as any).toString() : v)
      return /^-?\d+$/.test(s) ? `i:${BigInt(s)}` : `?${s}`
    }
    case "dec":
      return `n:${decCanon(String(v instanceof Decimal128 ? v.toString() : typeof v === "object" ? (v as any).valueOf() : v))}`
    case "ts":
      return `ts:${tsCanon(v)}`
    default:
      return `s:${Buffer.isBuffer(v) ? v.toString("utf8") : String(v)}`
  }
}
const keyOf = (v: unknown) => String(typeof v === "object" && v !== null ? (v as any).toString() : v)
/** Nilai kolom target; dari MongoDB ke relasional, field yang tidak dipetakan berada di kolom JSON `_extra`. */
function tv(t: Row, col: string): unknown {
  if (Object.prototype.hasOwnProperty.call(t, col) && !(t[col] === null && srcEng === "mg" && t._extra)) return t[col]
  if (srcEng === "mg" && tgtEng !== "mg" && t._extra) {
    const x = typeof t._extra === "string" ? JSON.parse(t._extra) : t._extra
    if (x && Object.prototype.hasOwnProperty.call(x, col)) return x[col]
  }
  if (!Object.prototype.hasOwnProperty.call(t, col) && Object.prototype.hasOwnProperty.call(t, col.toLowerCase())) return t[col.toLowerCase()]
  return t[col]
}
/** Sama secara nilai. Batasan yang diketahui: Date MongoDB hanya milidetik; objek ke kolom teks disimpan sebagai teks JSON. */
function sameVal(col: string, a: string, b: string): boolean {
  if (a === b) return true
  if (tgtEng === "mg" && LT[col] === "ts" && a.startsWith("ts:") && a.slice(0, -3) === b.slice(0, -3)) return true
  if (a.startsWith("j:") && (b === `s:${a.slice(2)}` || b === `j:${a.slice(2)}`)) return true
  // tanggal nol MySQL ("0000-00-00") berarti "tidak ada tanggal": NULL di target (konvensi Connector/J)
  if (/^ts:\?*0000-00-00/.test(a) && b === "null") return true
  // Oracle menyimpan string kosong sebagai NULL (sifat mesin, temuan 8 laporan/oracle; validator aplikasi juga begitu)
  if (tgtEng === "ora" && a === "s:" && b === "null") return true
  return false
}

interface Cmp {
  same: boolean
  sourceCount: number
  targetCount: number
  missing: number
  extra: number
  diffs: number
  examples: unknown[]
}
async function compare(table: string, cols: string[], tgtTable = table, colMap: Record<string, string> = {}, skip?: (key: string) => boolean): Promise<Cmp> {
  const [src, tgt] = await Promise.all([readAll(srcEng, SRC_DB, table), readAll(tgtEng, TGT_DB, tgtTable)])
  const tmap = new Map(tgt.map((r) => [keyOf(r[tgtKey]), r]))
  const res: Cmp = { same: true, sourceCount: src.length, targetCount: tgt.length, missing: 0, extra: 0, diffs: 0, examples: [] }
  const seen = new Set<string>()
  for (const s of src) {
    const k = keyOf(s[srcKey])
    // baris yang sengaja tidak ditulis (mis. ditolak aturan kualitas): harus tidak ada di target
    if (skip?.(k)) continue
    seen.add(k)
    const t = tmap.get(k)
    if (!t) {
      res.missing++
      if (res.examples.length < 10) res.examples.push({ key: k, masalah: "tidak ada di target" })
      continue
    }
    for (const c of cols.filter((c) => c !== "id")) {
      const tc = colMap[c] ?? c
      const a = canon(c, s[c])
      const b = canon(c, tv(t, tc))
      if (!sameVal(c, a, b)) {
        res.diffs++
        if (res.examples.length < 10) res.examples.push({ key: k, kolom: c, sumber: a.slice(0, 120), target: b.slice(0, 120) })
      }
    }
  }
  for (const t of tgt) {
    if (!seen.has(keyOf(t[tgtKey]))) {
      res.extra++
      if (res.examples.length < 10) res.examples.push({ key: keyOf(t[tgtKey]), masalah: "ada di target, tidak ada di sumber" })
    }
  }
  res.same = !res.missing && !res.extra && !res.diffs
  return res
}
async function waitSame(table: string, cols: string[], timeoutMs: number, tgtTable = table, colMap: Record<string, string> = {}, skip?: (key: string) => boolean) {
  const start = Date.now()
  let last: Cmp | { error: string } | null = null
  while (Date.now() - start < timeoutMs) {
    try {
      last = await compare(table, cols, tgtTable, colMap, skip)
      if (last.same) return { ok: true, ms: Date.now() - start, cmp: last }
    } catch (err) {
      last = { error: redact((err as Error).message) }
    }
    await sleep(2000)
  }
  return { ok: false, ms: Date.now() - start, cmp: last }
}

// ───────────────────────── gangguan infrastruktur ─────────────────────────
function sudo(...args: string[]) {
  return execFileSync("sudo", ["-n", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}
const cutRules: string[][] = []
async function mongoCut(on: boolean) {
  if (on) {
    for (const h of mongoHosts) {
      const ip = (await lookup(h.host, { family: 4 })).address
      const rule = ["OUTPUT", "-p", "tcp", "-d", ip, "--dport", String(h.port), "-m", "owner", "--uid-owner", String(os.userInfo().uid), "-j", "DROP"]
      sudo("iptables", "-I", ...rule)
      cutRules.push(rule)
    }
  } else {
    while (cutRules.length) {
      const r = cutRules.pop()!
      try {
        sudo("iptables", "-D", ...r)
      } catch {
        // sudah hilang
      }
    }
  }
}
process.on("exit", () => {
  for (const r of cutRules) {
    try {
      execFileSync("sudo", ["-n", "iptables", "-D", ...r])
    } catch {
      // ignore
    }
  }
})
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(130))

async function waitHealth(timeoutMs = 180_000) {
  return waitFor("API sehat", timeoutMs, async () => {
    const r = await fetch(`${API}/api/health`).catch(() => null)
    return r?.ok ? true : null
  })
}
async function restartService(name: "postgresql" | "mysqld") {
  const s = Date.now()
  sudo("systemctl", "restart", name)
  if (name === "postgresql") await waitFor("PostgreSQL hidup", 300_000, async () => pgDo("postgres", async () => true))
  else await waitFor("MySQL hidup", 600_000, async () => myDo(undefined, async () => true))
  return (Date.now() - s) / 1000
}
/** PID utama unit API (0 bila tidak jalan). Dipakai untuk mendeteksi proses yang mati tanpa disengaja. */
function apiPid(): number {
  try {
    return Number(execFileSync("systemctl", ["show", "-p", "MainPID", "--value", API_UNIT], { encoding: "utf8" }).trim()) || 0
  } catch {
    return 0
  }
}
/** Diset bila skenario sendiri membunuh API (kill -9): hanya saat itu PID boleh berubah. */
let apiKilledOnPurpose = false
async function killApi() {
  apiKilledOnPurpose = true
  sudo("systemctl", "kill", "-s", "SIGKILL", API_UNIT)
  await sleep(1500)
  await waitHealth()
  await login()
}

// ───────────────────────── API aplikasi ─────────────────────────
// KETAHANAN_API / KETAHANAN_API_UNIT: instance uji lain (mis. kode cabang sebagai unit systemd sementara di :4100);
// bawaan layanan produksi. Unit itu harus Restart=always karena skenario kill -9 bergantung pada systemd.
const API = process.env.KETAHANAN_API ?? "http://127.0.0.1:4000"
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
  if (!res.ok) throw new Error(redact(`${method} ${url} → ${res.status}: ${text.slice(0, 1500)}`))
  return (text ? JSON.parse(text) : null) as T
}
async function login() {
  await api("POST", "/api/auth/login", { email: S.adminEmail, password: S.adminPass })
}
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

interface ConnCreds {
  user?: string
  password?: string
}
function connBody(eng: Eng, role: "src" | "tgt", db: string, creds: ConnCreds = {}) {
  const name = `kt ${arah} ${role === "src" ? "sumber" : "target"}`
  if (eng === "pg") return { name, type: "postgresql", host: "127.0.0.1", port: 5432, database: db, username: creds.user ?? S.pgUser, password: creds.password ?? S.pgPass, options: {}, maxConcurrentJobs: 2 }
  if (eng === "my") return { name, type: "mysql", host: "127.0.0.1", port: 3306, database: db, username: creds.user ?? "root", password: creds.password ?? S.myRootPass, options: {}, maxConcurrentJobs: 2 }
  if (eng === "ora") {
    if (role === "src")
      return { name, type: "oracle", host: ORA.host, port: ORA.port, database: ORA.pdb, username: creds.user ?? "C##RM_CDC", password: creds.password ?? ORA.cdc, options: { cdbService: ORA.cdb, schemas: [db] }, maxConcurrentJobs: 2 }
    return { name, type: "oracle", host: ORA.host, port: ORA.port, database: ORA.pdb, username: db, password: oraOwnerPass, options: {}, maxConcurrentJobs: 2 }
  }
  if (eng === "sql") {
    if (role === "src")
      return { name, type: "sqlserver", host: MS.host, port: MS.port, database: db, username: creds.user ?? "rm_cdc", password: creds.password ?? MS.cdc, options: { ssl: "require", schemas: ["dbo"] }, maxConcurrentJobs: 2 }
    return { name, type: "sqlserver", host: MS.host, port: MS.port, database: db, username: "rm_app", password: MS.app, options: { ssl: "require" }, maxConcurrentJobs: 2 }
  }
  return { name, type: "mongodb", host: mongoHosts[0]?.host ?? "", port: 27017, database: db, username: mongoUser, password: mongoPass, options: { uri: mongoUriNoCred }, maxConcurrentJobs: 2 }
}
const tableKey = (eng: Eng, db: string, t: string) => (eng === "pg" ? `public.${t}` : eng === "sql" ? `dbo.${t}` : eng === "ora" ? `${db}.${oraName(t)}` : `${db}.${t}`)

interface Ctx {
  jobId: string
  ids: { src?: string; tgt?: string; pipeline?: string; job?: string }
  srcCreds: ConnCreds
  definition?: any
  extra?: { pipeline?: string; job?: string; tgt?: string; tgtDb?: string }
}
async function jobDetail(id: string) {
  return (await api("GET", `/api/jobs/${id}`)) as any
}
/** Ringkasan keadaan job: status, error, error records, log warn/error job. */
async function health(id: string) {
  const d = await jobDetail(id)
  const errs = await api("GET", `/api/jobs/${id}/errors?limit=5`)
  const logs = (await api("GET", `/api/jobs/${id}/logs?level=warn,error&limit=30`)).logs
  return {
    status: d.job.status as string,
    phase: d.job.phase as string | null,
    error: d.job.error as string | null,
    retryCount: d.job.retryCount ?? d.job.retry_count,
    cdcState: d.job.cdc?.state ?? d.cdc?.state ?? null,
    errorRecords: errs.total as number,
    errorSamples: errs.errors.slice(0, 3).map((e: any) => ({ table: e.table_key, stage: e.stage, op: e.op, error: String(e.error).slice(0, 300) })),
    warnLogs: logs.slice(0, 12).map((l: any) => `${l.level}: ${String(l.message).slice(0, 300)}`),
    cdc: JSON.stringify(d.cdc ?? d.job.cdc ?? d.job.metrics?.cdc ?? null).slice(0, 1500),
  }
}
type Health = Awaited<ReturnType<typeof health>>
const flagged = (h: Health) => h.status === "failed" || h.errorRecords > 0 || h.warnLogs.length > 0 || !!h.error

async function waitCdc(id: string, timeoutMs = 10 * 60_000) {
  let lastRows = -1
  let lastProgress = Date.now()
  return waitFor("snapshot selesai + CDC berjalan", timeoutMs, async () => {
    const d = await jobDetail(id)
    const x = d.job
    if (x.status === "failed") throw fatal(`job gagal: ${x.error}`)
    const rows = d.tables.reduce((a: number, t: any) => a + t.rowsRead + t.rowsWritten, 0)
    if (rows !== lastRows) {
      lastRows = rows
      lastProgress = Date.now()
    } else if (Date.now() - lastProgress > 5 * 60_000) throw fatal(`snapshot macet 5 menit (status ${x.status}, fase ${x.phase}, ${rows} baris)`)
    return x.snapshotCompletedAt && x.phase === "cdc" && x.status === "running" ? x : null
  })
}

/** DB baru + seed + koneksi + pipeline + job. */
async function setupJob(opts: { rows?: number; settings?: Row; tables?: string[]; srcCreds?: ConnCreds; beforeConn?: () => Promise<void>; waitCdcPhase?: boolean; preJob?: () => Promise<void>; editDefinition?: (def: any) => void }): Promise<Ctx> {
  const ctx: Ctx = { jobId: "", ids: {}, srcCreds: opts.srcCreds ?? {} }
  live = ctx
  await createDb(srcEng, SRC_DB)
  await createDb(tgtEng, TGT_DB)
  await seed(opts.rows ?? 2000)
  if (opts.beforeConn) await opts.beforeConn()
  for (const [role, eng, db] of [["src", srcEng, SRC_DB], ["tgt", tgtEng, TGT_DB]] as const) {
    const { connection } = await api("POST", "/api/connections", connBody(eng, role, db, role === "src" ? ctx.srcCreds : {}))
    ctx.ids[role] = connection.id
    const t = await api("POST", `/api/connections/${connection.id}/test`)
    if (!t.ok) throw new Error(`tes koneksi ${role} gagal: ${t.error}`)
  }
  const tables = (opts.tables ?? ["kt_items", "kt_logs"]).map((t) => tableKey(srcEng, SRC_DB, t))
  await api("GET", `/api/connections/${ctx.ids.src}/schema?tables=${encodeURIComponent(tables.join(","))}&refresh=1`)
  const draft = await api("POST", "/api/pipelines/draft", { sourceConnectionId: ctx.ids.src, targetConnectionId: ctx.ids.tgt, tables, targetNamespace: tgtEng === "pg" ? "public" : tgtEng === "sql" ? "dbo" : TGT_DB })
  opts.editDefinition?.(draft.definition)
  ctx.definition = draft.definition
  const plan = await api("POST", "/api/pipelines/plan", { sourceConnectionId: ctx.ids.src, targetConnectionId: ctx.ids.tgt, definition: draft.definition })
  if (plan.errors?.length) throw Object.assign(new Error(`rencana pipeline error: ${JSON.stringify(plan.errors).slice(0, 800)}`), { planErrors: plan.errors })
  setJsonCols(plan)
  const { pipeline } = await api("POST", "/api/pipelines", { name: `kt ${arah} ${current}`, sourceConnectionId: ctx.ids.src, targetConnectionId: ctx.ids.tgt, definition: draft.definition })
  ctx.ids.pipeline = pipeline.id
  if (opts.preJob) await opts.preJob()
  const created = await api("POST", "/api/jobs", { name: `kt ${arah} ${current}`, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none", ...(opts.settings ?? {}) } })
  ctx.jobId = ctx.ids.job = created.job.id
  if (opts.waitCdcPhase !== false) {
    await waitCdc(ctx.jobId)
    // job membaca ulang skema sumber (Mongo: sampel acak baru) dan menyimpannya ke cache koneksi: jenis kolom yang
    // benar-benar ditulis job ada di rencana sesudah ini, bukan di rencana sebelum job dibuat
    setJsonCols(await api("POST", "/api/pipelines/plan", { sourceConnectionId: ctx.ids.src, targetConnectionId: ctx.ids.tgt, definition: ctx.definition }))
  }
  return ctx
}

let live: Ctx | null = null
async function teardown(ctx: Ctx | null) {
  const notes: string[] = []
  await mongoCut(false)
  if (!ctx) return notes
  try {
    await waitHealth(60_000)
    await login()
  } catch (err) {
    notes.push(`API: ${(err as Error).message}`)
  }
  if (ctx.ids.job) {
    try {
      const st = (await jobDetail(ctx.ids.job)).job.status
      if (["running", "queued", "paused", "retrying"].includes(st)) {
        await api("POST", `/api/jobs/${ctx.ids.job}/stop`).catch(() => api("POST", `/api/jobs/${ctx.ids.job}/cancel`))
        try {
          await waitFor("job berhenti", 90_000, async () => {
            const s = (await jobDetail(ctx.ids.job!)).job.status
            return ["completed", "failed", "cancelled"].includes(s)
          })
        } catch {
          notes.push("job tidak berhenti dalam 90 dtk setelah Selesaikan CDC; dibatalkan")
          await api("POST", `/api/jobs/${ctx.ids.job}/cancel`).catch(() => {})
          await waitFor("job batal", 90_000, async () => ["completed", "failed", "cancelled"].includes((await jobDetail(ctx.ids.job!)).job.status)).catch(() =>
            notes.push("job juga tidak berhenti setelah Batalkan")
          )
        }
      }
      await api("DELETE", `/api/jobs/${ctx.ids.job}`)
    } catch (err) {
      notes.push(`hapus job: ${(err as Error).message}`)
    }
  }
  if (ctx.extra?.job) {
    await api("POST", `/api/jobs/${ctx.extra.job}/stop`).catch(() => {})
    await waitFor("job kedua berhenti", 90_000, async () => ["completed", "failed", "cancelled"].includes((await jobDetail(ctx.extra!.job!)).job.status)).catch(async () => {
      await api("POST", `/api/jobs/${ctx.extra!.job}/cancel`).catch(() => {})
      await sleep(5000)
    })
    await api("DELETE", `/api/jobs/${ctx.extra.job}`).catch((e) => notes.push(`hapus job kedua: ${e.message}`))
  }
  if (ctx.extra?.pipeline) await api("DELETE", `/api/pipelines/${ctx.extra.pipeline}`).catch((e) => notes.push(`hapus pipeline kedua: ${e.message}`))
  if (ctx.extra?.tgt) await api("DELETE", `/api/connections/${ctx.extra.tgt}`).catch((e) => notes.push(`hapus koneksi kedua: ${e.message}`))
  if (ctx.extra?.tgtDb && !keep) await dropDb(tgtEng, ctx.extra.tgtDb).catch((e) => notes.push(`drop tgt2: ${e.message}`))
  if (ctx.ids.pipeline) await api("DELETE", `/api/pipelines/${ctx.ids.pipeline}`).catch((e) => notes.push(`hapus pipeline: ${e.message}`))
  for (const r of ["src", "tgt"] as const) if (ctx.ids[r]) await api("DELETE", `/api/connections/${ctx.ids[r]}`).catch((e) => notes.push(`hapus koneksi: ${e.message}`))
  const left = await leftovers().catch((e) => ({ error: e.message }))
  if ((left as any).count) notes.push(`sisa replikasi di sumber: ${JSON.stringify(left)}`)
  if (!keep) {
    await dropDb(srcEng, SRC_DB).catch((e) => notes.push(`drop src: ${e.message}`))
    await dropDb(tgtEng, TGT_DB).catch((e) => notes.push(`drop tgt: ${e.message}`))
  }
  live = null
  return notes
}
async function leftovers() {
  if (srcEng === "pg") {
    const slots = await sql("pg", "postgres", `SELECT slot_name FROM pg_replication_slots WHERE database = $1`, [SRC_DB]).catch(() => [])
    return { count: slots.length, slots }
  }
  if (srcEng === "my") {
    const rows = await sql("my", "mysql", `SELECT ID FROM information_schema.PROCESSLIST WHERE COMMAND LIKE 'Binlog Dump%'`)
    return { count: rows.length }
  }
  if (srcEng === "ora") {
    // sesi user CDC yang tersisa (LogMiner berjalan di sesi itu)
    const rows = await oraDo("cdc", async (c) => (await c.execute(`SELECT sid FROM v$session WHERE username = USER AND sid <> SYS_CONTEXT('USERENV', 'SID')`)).rows ?? [])
    return { count: rows.length }
  }
  if (srcEng === "sql") {
    // sesi login pembaca CDC yang tersisa di database sumber
    // sesi yang masih ditutup saat koneksi dihapus diberi tenggang 10 dtk (pool mssql menutup koneksi menganggur sendiri
    // setelah 30 dtk, jadi tenggang yang lebih lama akan menyembunyikan kebocoran); rincian sesi dicatat untuk diagnosis
    const q = async () =>
      msDo("master", async (p) =>
        (
          await p
            .request()
            .input("d", mssql.NVarChar, SRC_DB)
            .query(
              `SELECT s.session_id, s.status, s.program_name, CONVERT(varchar(23), s.login_time, 121) AS login_time, CONVERT(varchar(23), s.last_request_end_time, 121) AS last_end,
                      LEFT(t.text, 200) AS last_sql
                 FROM sys.dm_exec_sessions s LEFT JOIN sys.dm_exec_connections c ON c.session_id = s.session_id OUTER APPLY sys.dm_exec_sql_text(c.most_recent_sql_handle) t
                WHERE s.login_name = N'rm_cdc' AND s.database_id = DB_ID(@d)`
            )
        ).recordset
      )
    let rows = await q()
    for (let i = 0; i < 5 && rows.length; i++) {
      await sleep(2000)
      rows = await q()
    }
    return rows.length ? { count: rows.length, sessions: rows } : { count: 0 }
  }
  const ops = await (await mongo())
    .db("admin")
    .aggregate([{ $currentOp: { idleCursors: true, allUsers: false } }, { $match: { ns: { $regex: `^${SRC_DB}\\.` } } }])
    .toArray()
  const cs = ops.filter((o) => o.type === "op" && JSON.stringify(o.cursor?.originatingCommand?.pipeline ?? o.command?.pipeline ?? o.cursor ?? []).includes("$changeStream"))
  return { count: cs.length }
}

// ───────────────────────── skenario ─────────────────────────
type Verdict = "LOLOS" | "TERTANGANI" | "GAGAL" | "LEWAT"
interface Outcome {
  verdict: Verdict
  note: string
  details?: Row
}
interface Scenario {
  id: string
  title: string
  applies?: () => string | null // alasan LEWAT, atau null bila berlaku
  run: () => Promise<Outcome>
}
const NEXT = { id: 100_000 }
const newIds = (n: number) => { const start = (NEXT.id += 1000); NEXT.id += Math.ceil(n / 1000) * 1000; return range(start, n) }

/** Putusan baku: data sama & job sehat → LOLOS; beda tapi ditandai → TERTANGANI; selain itu GAGAL. */
function judge(okData: boolean, h: Health, note: string, details: Row = {}, expectFlag = false): Outcome {
  const d = { ...details, job: h }
  if (okData && h.status !== "failed" && (!expectFlag || flagged(h))) return { verdict: "LOLOS", note, details: d }
  if (okData && h.status === "failed") return { verdict: "GAGAL", note: `${note}; data benar tetapi job gagal: ${h.error}`, details: d }
  if (!okData && flagged(h)) return { verdict: "TERTANGANI", note: `${note}; ditandai: ${h.error ?? h.errorSamples[0]?.error ?? h.warnLogs[0] ?? ""}`, details: d }
  return { verdict: "GAGAL", note: `${note}; data tidak sama dan job tidak menandai apa pun (status ${h.status})`, details: d }
}
const isRel = (e: Eng) => e !== "mg"

/** Oracle: satu transaksi (commit) per baris. */
async function oraSmallInserts(ids: number[]) {
  await oraDo(SRC_DB, async (c) => {
    for (const i of ids) {
      const r = item(i)
      await c.execute(`INSERT INTO KT_ITEMS (${ITEM_COLS.map(oraCol).join(",")}) VALUES (${ITEM_COLS.map((k, n) => oraExpr(k, `:${n + 1}`)).join(",")})`, ITEM_COLS.map((k) => r[k]))
      await c.commit()
    }
  })
}

/** Penulisan rutin sumber: sisip n, ubah n (qty), hapus k baris lama. */
async function churn(n: number, label: string) {
  const ins = newIds(n)
  await insertRows(srcEng, SRC_DB, "kt_items", ins.map((i) => item(i, { name: `${label}-${i}` })))
  await updateRows(srcEng, SRC_DB, "kt_items", range(11, n), (id) => ({ qty: id + 5000, note: `${label} diubah` }))
  await deleteRows(srcEng, SRC_DB, "kt_items", range(500 + (NEXT.id % 997), 3))
}

/**
 * Oracle: password user CDC umum C##RM_CDC diganti (di CDB root) dan sesinya diputus saat CDC berjalan; operator
 * memperbarui koneksi lalu melanjutkan. Password asli dipulihkan di akhir (juga oleh `oracle-uji.sh konfigurasi`).
 */
async function oraCredentialScenario(): Promise<Outcome> {
  const pw2 = "Rm" + randomBytes(10).toString("hex")
  extraSecrets.push(pw2)
  cleanupUser = async () => {
    oraRoot(`ALTER USER C##RM_CDC IDENTIFIED BY "${ORA.cdc}" CONTAINER=ALL;\n`)
  }
  const ctx = await setupJob({})
  await churn(10, "sblm-pw")
  oraRoot(`ALTER USER C##RM_CDC IDENTIFIED BY "${pw2}" CONTAINER=ALL;\n${ORA_KILL_CDC}`)
  await churn(10, "stlh-pw")
  let seen: Health | null = null
  try {
    seen = await waitFor("job menandai masalah autentikasi", 180_000, async () => {
      const h = await health(ctx.jobId)
      const txt = `${h.error ?? ""} ${h.warnLogs.join(" ")}`
      return /password|auth|ORA-01017|otentikasi|autentikasi|kredensial/i.test(txt) ? h : null
    }, 3000)
  } catch {
    seen = null
  }
  await api("PUT", `/api/connections/${ctx.ids.src}`, connBody(srcEng, "src", SRC_DB, { password: pw2 }))
  const st = (await jobDetail(ctx.jobId)).job.status
  if (st === "failed" || st === "paused") await api("POST", `/api/jobs/${ctx.jobId}/resume`).catch(() => {})
  const r = await waitSame("kt_items", ITEM_COLS, 6 * 60_000)
  const h = await health(ctx.jobId)
  if (!seen) return { verdict: "GAGAL", note: `job tidak menandai masalah autentikasi dalam 3 menit (status ${h.status}); ${r.ok ? "data akhirnya sama" : "data tidak sama"}`, details: { r, job: h } }
  return judge(r.ok, h, r.ok ? "masalah autentikasi ditandai jelas; setelah password diperbarui job menyusul tanpa hilang" : "setelah password diperbarui job tidak menyusul", { r, seen })
}

/** Skenario yang sudah diadaptasi untuk arah dengan Oracle; selebihnya LEWAT (dicatat). */


// ───────────────────────── ulangi tabel (docs/rancangan/ulangi-tabel.md) ─────────────────────────
/** Source sessions cut at once: replication/log reader and the snapshot reader on the source database. */
async function cutSourceConnections() {
  if (srcEng === "pg") await sql("pg", "postgres", `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [SRC_DB])
  else if (srcEng === "ora") oraRoot(ORA_KILL_CDC)
  else if (srcEng === "sql") {
    await msDo("master", async (p) => {
      // only the migrator's sessions (appName "relational-migrator"): killing this script's own writer sessions crashed
      // the script mid-run and left its job behind (QA tabel-baru-cdc ulang)
      const r = await p.request().query(
        `SELECT session_id FROM sys.dm_exec_sessions WHERE session_id <> @@SPID AND program_name = N'relational-migrator' AND (login_name = N'rm_cdc' OR database_id = DB_ID(N'${SRC_DB}'))`
      )
      for (const x of r.recordset) await p.request().query(`KILL ${Number(x.session_id)}`).catch(() => {})
    })
  } else if (srcEng === "my") {
    const rows = await sql("my", "mysql", `SELECT ID FROM information_schema.PROCESSLIST WHERE COMMAND LIKE 'Binlog Dump%' OR DB = ?`, [SRC_DB])
    for (const r of rows) await sql("my", "mysql", `KILL ${Number(r.ID)}`).catch(() => {})
  } else {
    await mongoCut(true)
    await sleep(8000)
    await mongoCut(false)
  }
}

/**
 * kt_items diulang sementara sumber terus ditulis; kt_logs tidak boleh ikut disalin. Gangguan opsional di tengah
 * penyalinan ulang: jeda lalu lanjut, koneksi sumber diputus, atau proses aplikasi dibunuh.
 */
async function resnapshotScenario(disturb: "none" | "jeda" | "putus" | "mati"): Promise<Outcome> {
  const ctx = await setupJob({ rows: 15000 })
  const items = tableKey(srcEng, SRC_DB, "kt_items")
  const logs = tableKey(srcEng, SRC_DB, "kt_logs")
  const attempt = async (k: string) => (await jobDetail(ctx.jobId)).tables.find((t: any) => t.tableKey === k)?.attempt as number
  const [a0, l0] = [await attempt(items), await attempt(logs)]
  // the target copy is damaged, so a real re-copy is visible
  if (tgtEng === "mg") await (await mongo()).db(TGT_DB).collection("kt_items").deleteMany({ _id: { $in: range(1, 5) } as any })
  else await sql(tgtEng, TGT_DB, `DELETE FROM kt_items WHERE ${tgtKey === "_id" ? (tgtEng === "pg" ? `"_id"` : tgtEng === "ora" ? `"_ID"` : "`_id`") : "id"} IN (1,2,3,4,5)`)
  let writing = true
  let rounds = 0
  const writer = (async () => {
    while (writing) {
      await churn(5, `ulang${rounds++}`)
      await sleep(300)
    }
  })()
  try {
    await api("POST", `/api/jobs/${ctx.jobId}/resnapshot-tables`, { tables: [items] })
    await waitFor("kt_items mulai disalin ulang", 180_000, async () => {
      const t = (await jobDetail(ctx.jobId)).tables.find((x: any) => x.tableKey === items)
      return t?.resnapshot && t.rowsWritten > 0
    }, 100)
    if (disturb === "jeda") {
      await api("POST", `/api/jobs/${ctx.jobId}/pause`)
      await waitFor("job dijeda", 120_000, async () => (await jobDetail(ctx.jobId)).job.status === "paused")
      await sleep(3000)
      await api("POST", `/api/jobs/${ctx.jobId}/resume`)
    } else if (disturb === "putus") await cutSourceConnections()
    else if (disturb === "mati") await killApi()
    await waitFor("kt_items selesai disalin ulang dan CDC jalan lagi", 15 * 60_000, async () => {
      const d = await jobDetail(ctx.jobId)
      if (d.job.status === "failed") throw fatal(`job gagal: ${d.job.error}`)
      const t = d.tables.find((x: any) => x.tableKey === items)
      return d.job.status === "running" && d.job.phase === "cdc" && t?.phase === "streaming" && !t.resnapshot
    }, 1000)
  } finally {
    writing = false
    await writer.catch(() => {})
  }
  await churn(10, "ulang-akhir")
  const r = await waitSame("kt_items", ITEM_COLS, 10 * 60_000)
  const rl = await waitSame("kt_logs", ["id", "msg"], 5 * 60_000)
  const [a1, l1] = [await attempt(items), await attempt(logs)]
  const h = await health(ctx.jobId)
  const copiedOnce = a1 === a0 + 1 && l1 === l0
  const what = disturb === "none" ? "" : disturb === "jeda" ? " (dijeda di tengah)" : disturb === "putus" ? " (koneksi sumber diputus di tengah)" : " (proses dibunuh di tengah)"
  return judge(
    r.ok && rl.ok && copiedOnce,
    h,
    r.ok && rl.ok
      ? copiedOnce
        ? `kt_items disalin ulang${what} selama ${rounds} putaran tulis; kt_items dan kt_logs identik; kt_logs tidak disalin ulang`
        : `data identik, tetapi percobaan snapshot kt_items ${a0}→${a1}, kt_logs ${l0}→${l1}`
      : `data tidak sama sesudah ulangi tabel${what}`,
    { r, rl, attempts: { items: [a0, a1], logs: [l0, l1] }, rounds }
  )
}

// ───────────────────────── tabel baru saat CDC (docs/rancangan/tabel-baru-cdc.md) ─────────────────────────
/** Creates kt_baru in the source like kt_logs (MongoDB: created by its first insert). */
async function createNewSourceTable() {
  if (srcEng === "pg") await sql("pg", SRC_DB, PG_DDL[1].replace("kt_logs", "kt_baru"))
  if (srcEng === "my") await sql("my", SRC_DB, MY_DDL[1].replace("kt_logs", "kt_baru"))
  if (srcEng === "ora") await oraDo(SRC_DB, (c) => c.execute(ORA_DDL[1].replace("KT_LOGS", "KT_BARU")))
  if (srcEng === "sql") await msDo(SRC_DB, (p) => p.request().query(SQL_DDL[1].replace("kt_logs", "kt_baru")))
}

/** What a DBA does after the job shows the command (the app never prepares the source itself). */
async function dbaPrepareNewTable() {
  if (srcEng === "ora") await oraDo("system", (c) => c.execute(`ALTER TABLE ${SRC_DB}.KT_BARU ADD SUPPLEMENTAL LOG DATA (PRIMARY KEY) COLUMNS`))
  if (srcEng === "sql") await msCdcEnable("kt_baru")
}

/**
 * Job Snapshot + CDC dengan "tambahkan otomatis" pola kt_baru*: kt_baru dibuat di sumber selama CDC dan terus ditulis
 * sejak awal. Oracle/SQL Server: job harus menampilkan perintah DBA dulu, lalu menambahkannya sesudah perintah
 * dijalankan. Gangguan opsional saat kt_baru disalin: jeda, koneksi sumber diputus, proses dibunuh.
 */
async function newTableScenario(disturb: "none" | "jeda" | "putus" | "mati"): Promise<Outcome> {
  const ctx = await setupJob({ rows: 3000, settings: { newTables: { mode: "auto", patterns: ["kt_baru*"] } } })
  const baru = tableKey(srcEng, SRC_DB, "kt_baru")
  const BARU_ROWS = 10_000
  let exists = false
  let writing = true
  let rounds = 0
  const writer = (async () => {
    while (writing) {
      const r = rounds++
      await churn(3, `baru${r}`)
      if (exists) {
        await updateRows(srcEng, SRC_DB, "kt_baru", [1 + ((r * 37) % BARU_ROWS)], { msg: `ubah ${r}` })
        await insertRows(srcEng, SRC_DB, "kt_baru", [{ id: 100_000 + r, msg: `baru ${r}` }])
        if (r % 4 === 0) await deleteRows(srcEng, SRC_DB, "kt_baru", [1 + ((r * 101) % BARU_ROWS)])
      }
      await sleep(300)
    }
  })()
  let dbaShown = false
  try {
    await createNewSourceTable()
    await insertRows(srcEng, SRC_DB, "kt_baru", range(1, BARU_ROWS).map((i) => ({ id: i, msg: `awal ${i}` })))
    exists = true
    if (srcEng === "ora" || srcEng === "sql") {
      // SQL Server always needs a capture instance per table; Oracle only without database-wide supplemental logging
      let added = false
      await waitFor("perintah DBA untuk kt_baru tampil di log", 5 * 60_000, async () => {
        const { logs } = await api("GET", `/api/jobs/${ctx.jobId}/logs?limit=500`)
        if ((logs as { message: string }[]).some((l) => l.message.includes("minta DBA menjalankan"))) return true
        added = srcEng === "ora" && (await jobDetail(ctx.jobId)).tables.some((x: any) => x.tableKey === baru)
        return added
      })
      dbaShown = added || (await jobDetail(ctx.jobId)).job.status === "running"
      if (!added) await dbaPrepareNewTable()
    }
    await waitFor("kt_baru mulai disalin", 5 * 60_000, async () => {
      const t = (await jobDetail(ctx.jobId)).tables.find((x: any) => x.tableKey === baru)
      return t && (t.rowsWritten > 0 || t.phase === "streaming")
    }, 100)
    if (disturb === "jeda") {
      await api("POST", `/api/jobs/${ctx.jobId}/pause`)
      await waitFor("job dijeda", 120_000, async () => (await jobDetail(ctx.jobId)).job.status === "paused")
      await sleep(3000)
      await api("POST", `/api/jobs/${ctx.jobId}/resume`)
    } else if (disturb === "putus") await cutSourceConnections()
    else if (disturb === "mati") await killApi()
    await waitFor("kt_baru diikuti CDC", 15 * 60_000, async () => {
      const d = await jobDetail(ctx.jobId)
      if (d.job.status === "failed") throw fatal(`job gagal: ${d.job.error}`)
      const t = d.tables.find((x: any) => x.tableKey === baru)
      return d.job.status === "running" && d.job.phase === "cdc" && t?.phase === "streaming" && !t.resnapshot
    }, 1000)
  } finally {
    writing = false
    await writer.catch(() => {})
  }
  await churn(5, "baru-akhir")
  await updateRows(srcEng, SRC_DB, "kt_baru", range(1, 20), { msg: "akhir" })
  const r = await waitSame("kt_items", ITEM_COLS, 10 * 60_000)
  const rb = await waitSame("kt_baru", ["id", "msg"], 10 * 60_000)
  const rl = await waitSame("kt_logs", ["id", "msg"], 5 * 60_000)
  const h = await health(ctx.jobId)
  const dbaOk = srcEng === "ora" || srcEng === "sql" ? dbaShown : true
  const what = disturb === "none" ? "" : disturb === "jeda" ? " (dijeda saat disalin)" : disturb === "putus" ? " (koneksi sumber diputus saat disalin)" : " (proses dibunuh saat disalin)"
  return judge(
    r.ok && rb.ok && rl.ok && dbaOk,
    h,
    r.ok && rb.ok && rl.ok
      ? `kt_baru dibuat di sumber saat CDC, ditambahkan otomatis${what}${srcEng === "ora" || srcEng === "sql" ? " sesudah perintah DBA" : ""}; ${rounds} putaran tulis; kt_items, kt_logs, kt_baru identik`
      : `data tidak sama sesudah tabel baru${what}`,
    { r, rb, rl, dbaShown, rounds }
  )
}

// ───────────────────────── aturan massal (docs/rancangan/aturan-massal.md) ─────────────────────────
const RULES = {
  tableNames: [{ tables: "kt_logs", suffix: "_arsip" }],
  columnNames: [{ tables: "kt_items", columns: "note", prefix: "c_" }],
  masks: [{ tables: "kt_logs", columns: "msg", mode: "full" }],
}

/** Every target msg is the source msg masked in full (same length, only "*"); same keys on both sides. */
async function maskedSame(timeoutMs: number) {
  const start = Date.now()
  let note = ""
  while (Date.now() - start < timeoutMs) {
    const [src, tgt] = await Promise.all([readAll(srcEng, SRC_DB, "kt_logs"), readAll(tgtEng, TGT_DB, "kt_logs_arsip")])
    const t = new Map(tgt.map((r) => [keyOf(r[tgtKey]), r]))
    const bad = src.filter((r) => {
      const msg = r.msg == null ? null : String(r.msg)
      const got = t.get(keyOf(r[srcKey]))?.msg
      return msg === null ? got != null : got !== "*".repeat([...msg].length)
    })
    if (!bad.length && src.length === tgt.length) return { ok: true, ms: Date.now() - start }
    note = `${bad.length} baris msg tidak termasking sesuai sumber, sumber ${src.length} / target ${tgt.length}`
    await sleep(2000)
  }
  return { ok: false, ms: Date.now() - start, note }
}

/**
 * Pipeline dengan aturan massal: kt_logs → kt_logs_arsip dengan msg dimasking penuh, kt_items.note → c_note. Snapshot
 * lalu CDC dengan tulis terus-menerus; gangguan opsional saat CDC: jeda, koneksi sumber diputus, proses dibunuh.
 */
async function rulesScenario(disturb: "none" | "jeda" | "putus" | "mati"): Promise<Outcome> {
  const ctx = await setupJob({ rows: 3000, editDefinition: (def) => (def.rules = RULES) })
  let writing = true
  let rounds = 0
  const writer = (async () => {
    while (writing) {
      const r = rounds++
      await churn(3, `aturan${r}`)
      await insertRows(srcEng, SRC_DB, "kt_logs", [{ id: 50_000 + r, msg: `rahasia ${r} ✓` }])
      await updateRows(srcEng, SRC_DB, "kt_logs", [1 + (r % 100)], { msg: `ubah ${r}` })
      await sleep(300)
    }
  })()
  try {
    await sleep(2000)
    if (disturb === "jeda") {
      await api("POST", `/api/jobs/${ctx.jobId}/pause`)
      await waitFor("job dijeda", 120_000, async () => (await jobDetail(ctx.jobId)).job.status === "paused")
      await sleep(3000)
      await api("POST", `/api/jobs/${ctx.jobId}/resume`)
    } else if (disturb === "putus") await cutSourceConnections()
    else if (disturb === "mati") await killApi()
    await sleep(3000)
    await waitCdc(ctx.jobId)
  } finally {
    writing = false
    await writer.catch(() => {})
  }
  await churn(5, "aturan-akhir")
  const r = await waitSame("kt_items", ITEM_COLS, 10 * 60_000, "kt_items", { note: "c_note" })
  const rl = await waitSame("kt_logs", ["id"], 5 * 60_000, "kt_logs_arsip")
  const rm = await maskedSame(5 * 60_000)
  const h = await health(ctx.jobId)
  const what = disturb === "none" ? "" : disturb === "jeda" ? " (dijeda saat CDC)" : disturb === "putus" ? " (koneksi sumber diputus saat CDC)" : " (proses dibunuh saat CDC)"
  return judge(
    r.ok && rl.ok && rm.ok,
    h,
    r.ok && rl.ok && rm.ok
      ? `aturan massal berlaku di snapshot dan CDC${what}: kt_logs_arsip termasking penuh, kt_items.c_note sama dengan sumber; ${rounds} putaran tulis`
      : `hasil aturan massal tidak sesuai${what}${rm.ok ? "" : `: ${rm.note}`}`,
    { r, rl, rm, rounds }
  )
}

/**
 * Profil data (docs/rancangan/profil-data.md): profil seluruh kt_items lewat API dibandingkan dengan isi sumber yang
 * dibaca skrip (kosong, unik, panjang maks, nilai qty di luar int16). Gangguan di tengah profil: job di sumber yang
 * sama dijeda/dilanjutkan, koneksi sumber diputus, atau API dibunuh. Sesudahnya profil ulang harus tepat dan job
 * CDC di sumber yang sama tidak terganggu.
 */
async function profileScenario(disturb: "none" | "jeda" | "putus" | "mati"): Promise<Outcome> {
  const ctx = await setupJob({ rows: 20000 })
  const RISKY = 7
  await insertRows(srcEng, SRC_DB, "kt_items", newIds(RISKY).map((i) => item(i, { qty: 40000 })))
  const def = JSON.parse(JSON.stringify(ctx.definition))
  const itemsKey = tableKey(srcEng, SRC_DB, "kt_items")
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
  const qtyMap = def.tables.find((t: any) => t.source === itemsKey).columns.find((c: any) => same(c.source, "qty"))
  qtyMap.type = "int16"
  // kebenaran dari sumber
  const src = await readAll(srcEng, SRC_DB, "kt_items")
  const get = (r: Row, k: string) => r[Object.keys(r).find((x) => same(x, k)) ?? k]
  const notes = src.map((r) => get(r, "note"))
  const truth = {
    rows: src.length,
    noteNulls: notes.filter((v) => v === null || v === undefined).length,
    noteDistinct: new Set(notes.filter((v) => v !== null && v !== undefined).map(String)).size,
    noteMaxLen: Math.max(...notes.filter((v) => typeof v === "string").map((v) => [...(v as string)].length)),
    qtyRisky: src.filter((r) => Math.abs(Number(get(r, "qty"))) > 32767).length,
  }
  const srcBody = connBody(srcEng, "src", SRC_DB, ctx.srcCreds)
  const setRps = (n: number) => api("PUT", `/api/connections/${ctx.ids.src}`, { ...srcBody, rowsPerSecond: n })
  const profile = () =>
    api("POST", "/api/pipelines/profile", { sourceConnectionId: ctx.ids.src, targetConnectionId: ctx.ids.tgt, definition: def, table: itemsKey, mode: "full", maxRows: 1_000_000 })
  const check = (p: any) => {
    const col = (k: string) => p.columns.find((c: any) => same(c.source, k))
    const note = col("note")
    const qty = col("qty")
    const problems: string[] = []
    if (p.rowsProfiled !== truth.rows || p.truncated) problems.push(`baris ${p.rowsProfiled}/${truth.rows} terpotong=${p.truncated}`)
    if (note?.nulls !== truth.noteNulls) problems.push(`note kosong ${note?.nulls}/${truth.noteNulls}`)
    if (note?.distinct !== truth.noteDistinct) problems.push(`note unik ${note?.distinct}/${truth.noteDistinct}`)
    if (note?.maxLength !== truth.noteMaxLen) problems.push(`note panjang ${note?.maxLength}/${truth.noteMaxLen}`)
    // target MongoDB tidak punya int16 sendiri; risiko jangkauan hanya dinilai untuk target relasional
    if (isRel(tgtEng) && qty?.risky !== truth.qtyRisky) problems.push(`qty berisiko ${qty?.risky}/${truth.qtyRisky}`)
    return problems
  }
  let first: { ok: boolean; note: string }
  // batas baris/detik supaya profil berlangsung ~10 dtk dan gangguan jatuh di tengahnya
  if (disturb !== "none") await setRps(2000)
  const t0 = Date.now()
  const running = profile().then(
    (p) => ({ ok: true, p }),
    (e) => ({ ok: false, e: (e as Error).message })
  )
  if (disturb !== "none") await sleep(3000)
  if (disturb === "jeda") {
    await api("POST", `/api/jobs/${ctx.jobId}/pause`)
    await waitFor("job dijeda", 120_000, async () => (await jobDetail(ctx.jobId)).job.status === "paused")
    await api("POST", `/api/jobs/${ctx.jobId}/resume`)
  } else if (disturb === "putus") await cutSourceConnections()
  else if (disturb === "mati") await killApi()
  const r1: any = await running
  const ms = Date.now() - t0
  if (r1.ok) {
    const pr = check(r1.p)
    first = { ok: pr.length === 0, note: pr.length ? `profil pertama salah: ${pr.join("; ")}` : `profil pertama tepat (${ms} ms)` }
    if (disturb !== "none" && ms < 8000) first = { ok: false, note: `batas 2000 baris/dtk tidak ditaati: ${truth.rows} baris dalam ${ms} ms` }
  } else {
    // putus/mati: permintaan yang terputus boleh gagal, asal pesannya jelas dan bukan hasil salah
    first = { ok: disturb === "putus" || disturb === "mati", note: `profil pertama gagal: ${String(r1.e).slice(0, 300)}` }
  }
  if (disturb !== "none") await setRps(0)
  await waitCdc(ctx.jobId)
  let again: string[] = []
  if (disturb !== "none") again = check(await profile())
  await churn(5, "profil-akhir")
  const d = await waitSame("kt_items", ITEM_COLS, 5 * 60_000)
  const h = await health(ctx.jobId)
  const ok = first.ok && again.length === 0 && d.ok
  const what = disturb === "none" ? "" : disturb === "jeda" ? " (job dijeda saat profil)" : disturb === "putus" ? " (koneksi sumber diputus saat profil)" : " (API dibunuh saat profil)"
  return judge(
    ok,
    h,
    ok
      ? `profil seluruh tabel tepat${what}: ${first.note}; ${truth.rows} baris, note kosong ${truth.noteNulls}, qty berisiko ${truth.qtyRisky}; job CDC di sumber yang sama tetap sama`
      : `profil tidak sesuai${what}: ${first.note}${again.length ? `; profil ulang: ${again.join("; ")}` : ""}${d.ok ? "" : "; data job tidak sama"}`,
    { truth, first, again, d }
  )
}

/**
 * Aturan kualitas (docs/rancangan/aturan-kualitas.md): kt_items menolak baris ber-id akhiran 07 (Baris gagal; varian
 * jeda memakai aksi "jeda job" sehingga aturan itu sendiri yang menjeda job dan skrip melanjutkannya), ditambah satu
 * aturan "catat saja". Sumber terus ditulis. Akhirnya target = sumber tanpa baris yang melanggar, dan setiap baris
 * melanggar yang masih ada di sumber tercatat di Baris gagal.
 */
async function qualityScenario(disturb: "none" | "jeda" | "putus" | "mati"): Promise<Outcome> {
  const idField = srcEng === "ora" ? "ID" : srcKey
  const qtyField = srcEng === "ora" ? "QTY" : "qty"
  const itemsKey = tableKey(srcEng, SRC_DB, "kt_items")
  const action = disturb === "jeda" ? "pause" : "reject"
  const violates = (k: string) => Number(k) % 100 === 7
  let pauses = 0
  // aksi jeda: aturan menjeda job; lanjutkan setiap kali dijeda supaya penyalinan selesai
  const resumeIfPaused = async (jobId: string) => {
    if (action !== "pause") return
    if ((await jobDetail(jobId)).job.status === "paused") {
      pauses++
      await api("POST", `/api/jobs/${jobId}/resume`)
    }
  }
  const ctx = await setupJob({
    rows: 3000,
    waitCdcPhase: false,
    editDefinition: (def) => {
      const t = def.tables.find((x: any) => x.source === itemsKey)
      t.quality = [
        { id: "id07", name: "id tidak berakhiran 07", expression: `${idField} % 100 != 7`, action, thresholdCount: 1 },
        { id: "qty", name: "qty di bawah 990", expression: `${qtyField} < 990`, action: "log", thresholdCount: 5 },
      ]
    },
  })
  await waitFor("snapshot selesai + CDC berjalan", 10 * 60_000, async () => {
    await resumeIfPaused(ctx.jobId)
    const x = (await jobDetail(ctx.jobId)).job
    if (x.status === "failed") throw fatal(`job gagal: ${x.error}`)
    return x.snapshotCompletedAt && x.phase === "cdc" && x.status === "running"
  }, 2000)
  let writing = true
  let rounds = 0
  const writer = (async () => {
    while (writing) {
      await churn(5, `kualitas${rounds++}`)
      await sleep(300)
    }
  })()
  try {
    await sleep(2000)
    if (disturb === "putus") await cutSourceConnections()
    else if (disturb === "mati") await killApi()
    const until = Date.now() + 8000
    while (Date.now() < until) {
      await resumeIfPaused(ctx.jobId)
      await sleep(1000)
    }
  } finally {
    writing = false
    await writer.catch(() => {})
  }
  await churn(5, "kualitas-akhir")
  let d: Awaited<ReturnType<typeof waitSame>> = { ok: false, ms: 0, cmp: null }
  const until = Date.now() + 10 * 60_000
  while (Date.now() < until) {
    await resumeIfPaused(ctx.jobId)
    d = await waitSame("kt_items", ITEM_COLS, 10_000, "kt_items", {}, violates)
    if (d.ok) break
  }
  // setiap baris melanggar yang masih ada di sumber harus tercatat di Baris gagal (tahap kualitas)
  const src = await readAll(srcEng, SRC_DB, "kt_items")
  const mustReject = new Set(src.map((r) => keyOf(r[srcKey])).filter(violates))
  const rejected = new Set<string>()
  for (let offset = 0; ; offset += 500) {
    const page = (await api("GET", `/api/jobs/${ctx.jobId}/errors?limit=500&offset=${offset}`)).errors as any[]
    for (const e of page) {
      if (e.stage !== "kualitas" || e.table_key !== itemsKey) continue
      const row = e.payload?.after ?? e.payload?.key ?? {}
      const k = row[idField] ?? row[srcKey]
      if (k !== undefined) rejected.add(keyOf(k))
    }
    if (page.length < 500) break
  }
  const notRejected = [...mustReject].filter((k) => !rejected.has(k))
  const h = await health(ctx.jobId)
  const ok = d.ok && notRejected.length === 0 && (action !== "pause" || pauses > 0)
  const what = disturb === "none" ? "" : disturb === "jeda" ? ` (aturan menjeda job ${pauses}×, dilanjutkan)` : disturb === "putus" ? " (koneksi sumber diputus saat CDC)" : " (proses dibunuh saat CDC)"
  return judge(
    ok,
    h,
    ok
      ? `aturan kualitas${what}: target = sumber tanpa ${mustReject.size} baris melanggar; semuanya di Baris gagal; ${rounds} putaran tulis`
      : `aturan kualitas tidak sesuai${what}: ${d.ok ? "" : "target ≠ sumber tanpa baris melanggar; "}${notRejected.length} baris melanggar tidak ada di Baris gagal${action === "pause" && !pauses ? "; job tidak pernah dijeda aturan" : ""}`,
    { d, mustReject: mustReject.size, notRejected: notRejected.slice(0, 10), pauses, rounds }
  )
}

/**
 * Riwayat perubahan (docs/rancangan/riwayat-perubahan.md): kt_items dengan riwayat (note dimasking). Skrip menulis
 * insert/update/delete yang dihitung sendiri. Setiap perubahan satu transaksi, jadi juga satu baris riwayat di Oracle
 * (efek bersih per transaksi). Gangguan di tengah. LOLOS: kt_items sama (tanpa note), jumlah baris riwayat per operasi
 * untuk id skenario = jumlah perubahan yang ditulis (tanpa ganda walau dibaca ulang dari checkpoint), note termasking.
 */
async function historyScenario(disturb: "none" | "jeda" | "putus" | "mati"): Promise<Outcome> {
  const itemsKey = tableKey(srcEng, SRC_DB, "kt_items")
  const noteField = srcEng === "ora" ? "NOTE" : "note"
  const ctx = await setupJob({
    rows: 2000,
    editDefinition: (def) => {
      const t = def.tables.find((x: any) => x.source === itemsKey)
      t.history = { enabled: true, retentionDays: 30 }
      t.processors = [...(t.processors ?? []), { id: "mask_note", kind: "mask", enabled: true, field: noteField, mode: "full" }]
    },
  })
  const inserted: number[] = []
  const deleted = new Set<number>()
  let updates = 0
  let rounds = 0
  let writing = true
  const writer = (async () => {
    while (writing) {
      const r = rounds++
      const ins = newIds(3)
      await insertRows(srcEng, SRC_DB, "kt_items", ins.map((i) => item(i, { note: `riwayat ${i}` })))
      inserted.push(...ins)
      // update two earlier rows (not deleted), one statement each
      const alive = inserted.filter((i) => !deleted.has(i) && !ins.includes(i))
      for (const id of alive.slice(-2)) {
        await updateRows(srcEng, SRC_DB, "kt_items", [id], { qty: 7000 + r, note: `ubah ${r}` })
        updates++
      }
      // delete the oldest live row once enough exist
      if (alive.length > 6) {
        await deleteRows(srcEng, SRC_DB, "kt_items", [alive[0]])
        deleted.add(alive[0])
      }
      await sleep(250)
    }
  })()
  try {
    await sleep(2500)
    if (disturb === "jeda") {
      await api("POST", `/api/jobs/${ctx.jobId}/pause`)
      await waitFor("job dijeda", 120_000, async () => (await jobDetail(ctx.jobId)).job.status === "paused")
      await sleep(3000)
      await api("POST", `/api/jobs/${ctx.jobId}/resume`)
    } else if (disturb === "putus") await cutSourceConnections()
    else if (disturb === "mati") await killApi()
    await sleep(4000)
  } finally {
    writing = false
    await writer.catch(() => {})
  }
  await waitCdc(ctx.jobId)
  const cols = ITEM_COLS.filter((c) => c !== "note")
  const d = await waitSame("kt_items", cols, 10 * 60_000)
  const mine = new Set(inserted.map(String))
  const want = { insert: inserted.length, update: updates, delete: deleted.size }
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
  const get = (r: Row, k: string) => r[Object.keys(r).find((x) => same(x, k)) ?? k]
  const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v) as Row | null
  let got: Record<string, number> = {}
  let unmasked = 0
  const until = Date.now() + 3 * 60_000
  while (Date.now() < until) {
    const rows = await readAll(tgtEng, TGT_DB, "kt_items_riwayat")
    got = { insert: 0, update: 0, delete: 0 }
    unmasked = 0
    for (const r of rows) {
      const key = json(get(r, "rm_key"))
      const id = key ? String(Object.values(key)[0]) : ""
      if (!mine.has(id)) continue
      const op = String(get(r, "rm_op"))
      got[op] = (got[op] ?? 0) + 1
      for (const side of ["rm_before", "rm_after"]) {
        const v = json(get(r, side))
        const note = v ? get(v, "note") : null
        if (typeof note === "string" && !/^\*+$/.test(note)) unmasked++
      }
    }
    if (got.insert >= want.insert && got.update >= want.update && got.delete >= want.delete) break
    await sleep(3000)
  }
  const countsOk = got.insert === want.insert && got.update === want.update && got.delete === want.delete
  const h = await health(ctx.jobId)
  const ok = d.ok && countsOk && unmasked === 0
  const what = disturb === "none" ? "" : disturb === "jeda" ? " (dijeda lalu dilanjutkan)" : disturb === "putus" ? " (koneksi sumber diputus)" : " (proses dibunuh)"
  return judge(
    ok,
    h,
    ok
      ? `riwayat perubahan${what}: ${want.insert} insert, ${want.update} update, ${want.delete} delete tercatat tepat sekali; note termasking; ${rounds} putaran`
      : `riwayat tidak sesuai${what}: ${d.ok ? "" : "kt_items berbeda; "}riwayat ${JSON.stringify(got)} vs ditulis ${JSON.stringify(want)}${unmasked ? `; ${unmasked} nilai note tidak termasking` : ""}`,
    { d, want, got, unmasked, rounds }
  )
}

const scenarios: Scenario[] = [
  // ── DDL di sumber saat CDC berjalan
  {
    id: "ddl_tambah_kolom",
    title: "Kolom baru ditambahkan di sumber saat CDC (ADD COLUMN / field baru)",
    async run() {
      const ctx = await setupJob({})
      if (srcEng === "pg") await sql("pg", SRC_DB, `ALTER TABLE kt_items ADD COLUMN color varchar(20)`)
      if (srcEng === "my") await sql("my", SRC_DB, `ALTER TABLE kt_items ADD COLUMN color varchar(20)`)
      if (srcEng === "ora") await oraDo(SRC_DB, (c) => c.execute(`ALTER TABLE KT_ITEMS ADD (COLOR VARCHAR2(20 CHAR))`))
      if (srcEng === "sql") {
        await sql("sql", SRC_DB, `ALTER TABLE kt_items ADD COLUMN color varchar(20)`)
        // prosedur DBA (README): capture instance kedua agar kolom baru ditangkap CDC
        await msSecondInstance("kt_items")
      }
      const ins = newIds(20)
      await insertRows(srcEng, SRC_DB, "kt_items", ins.map((i) => item(i, { color: "merah" })))
      await updateRows(srcEng, SRC_DB, "kt_items", range(1, 10), (id) => ({ color: "biru", qty: id + 1000 }))
      const base = await waitSame("kt_items", ITEM_COLS, 90_000)
      const withColor = await compare("kt_items", [...ITEM_COLS, "color"]).catch((e) => ({ same: false, error: e.message }) as any)
      const h = await health(ctx.jobId)
      if (!base.ok) return judge(false, h, "kolom lama pun tidak tersinkron setelah ADD COLUMN", { base })
      return judge(withColor.same, h, withColor.same ? "kolom baru ikut tereplikasi" : "kolom lama tersinkron; nilai kolom baru 'color' tidak sampai ke target", { withColor })
    },
  },
  {
    id: "ddl_hapus_kolom",
    title: "Kolom dihapus di sumber saat CDC (DROP COLUMN / $unset)",
    async run() {
      const ctx = await setupJob({})
      if (srcEng === "mg") await (await mongo()).db(SRC_DB).collection("kt_items").updateMany({}, { $unset: { note: "" } })
      else await sql(srcEng, SRC_DB, `ALTER TABLE kt_items DROP COLUMN note`)
      const ins = newIds(20)
      await insertRows(srcEng, SRC_DB, "kt_items", ins.map((i) => { const r = item(i); delete r.note; return r }))
      await updateRows(srcEng, SRC_DB, "kt_items", range(1, 10), (id) => ({ qty: id + 2000 }))
      await deleteRows(srcEng, SRC_DB, "kt_items", [50, 51])
      const cols = ITEM_COLS.filter((c) => c !== "note")
      const r = await waitSame("kt_items", cols, 90_000)
      const h = await health(ctx.jobId)
      // baris baru di target: note harus kosong (bukan nilai karangan)
      let noteOk = true
      if (r.ok) {
        const tgt = await readAll(tgtEng, TGT_DB, "kt_items")
        noteOk = tgt.filter((t) => ins.includes(Number(keyOf(t[tgtKey])))).every((t) => t.note === null || t.note === undefined)
      }
      return judge(r.ok && noteOk && h.status !== "failed", h, r.ok ? "replikasi tetap jalan setelah kolom dihapus" : "replikasi berhenti/berbeda setelah kolom dihapus", { r })
    },
  },
  {
    id: "ddl_ganti_nama_kolom",
    title: "Kolom diganti nama di sumber saat CDC (RENAME COLUMN / $rename)",
    applies: () =>
      srcEng === "sql"
        ? "SQL Server menolak sp_rename kolom pada tabel ber-CDC (Msg 4928 \"Cannot alter column ... because it is 'REPLICATED'\", dibuktikan di uji integrasi sqlserver-cdc); DBA harus menonaktifkan CDC tabel dulu, lalu job perlu snapshot ulang"
        : null,
    async run() {
      const ctx = await setupJob({})
      if (srcEng === "mg") await (await mongo()).db(SRC_DB).collection("kt_items").updateMany({ _id: { $lte: 30 } as any }, { $rename: { qty: "quantity" } })
      else await sql(srcEng, SRC_DB, `ALTER TABLE kt_items RENAME COLUMN qty TO quantity`)
      await updateRows(srcEng, SRC_DB, "kt_items", range(1, 10), (id) => ({ quantity: id + 9000 }))
      const ins = newIds(10)
      await insertRows(srcEng, SRC_DB, "kt_items", ins.map((i) => { const r = item(i, { quantity: 4242 }); delete r.qty; return r }))
      // nilai kolom yang diganti nama harus tetap sampai, entah di 'qty' (dipetakan ulang) atau di kolom baru 'quantity'
      const other = ITEM_COLS.filter((c) => c !== "qty")
      const r = await waitSame("kt_items", other, 90_000)
      await sleep(3000)
      const src = await readAll(srcEng, SRC_DB, "kt_items")
      const tgt = new Map((await readAll(tgtEng, TGT_DB, "kt_items")).map((t) => [keyOf(t[tgtKey]), t]))
      let lost = 0
      const ex: unknown[] = []
      for (const s of src) {
        if (s.quantity === undefined || s.quantity === null) continue
        const t = tgt.get(keyOf(s[srcKey]))
        const want = canon("quantity", s.quantity)
        if (!t || (canon("qty", tv(t, "qty")) !== want && canon("quantity", tv(t, "quantity")) !== want)) {
          lost++
          if (ex.length < 5) ex.push({ key: keyOf(s[srcKey]), sumber: want, target_qty: t ? canon("qty", t.qty) : "–", target_quantity: t ? canon("quantity", t.quantity) : "–" })
        }
      }
      const h = await health(ctx.jobId)
      return judge(r.ok && lost === 0, h, lost ? `${lost} nilai kolom yang diganti nama tidak sampai ke target` : r.ok ? "nilai kolom yang diganti nama tetap sampai" : "kolom lain tidak tersinkron", { r, lost, ex })
    },
  },
  {
    id: "ddl_ubah_tipe",
    title: "Tipe kolom diperbesar di sumber (int → bigint) lalu diisi nilai di luar int32",
    async run() {
      const ctx = await setupJob({})
      if (srcEng === "pg") await sql("pg", SRC_DB, `ALTER TABLE kt_items ALTER COLUMN qty TYPE bigint`)
      if (srcEng === "my") await sql("my", SRC_DB, `ALTER TABLE kt_items MODIFY COLUMN qty bigint`)
      if (srcEng === "ora") await sql("ora", SRC_DB, `ALTER TABLE kt_items MODIFY (qty NUMBER(19))`)
      if (srcEng === "sql") await sql("sql", SRC_DB, `ALTER TABLE kt_items ALTER COLUMN qty bigint`)
      const ins = newIds(5)
      await insertRows(srcEng, SRC_DB, "kt_items", ins.map((i, k) => item(i, { qty: 5_000_000_000 + k })))
      await updateRows(srcEng, SRC_DB, "kt_items", [1, 2], { qty: 7_000_000_000 })
      await insertRows(srcEng, SRC_DB, "kt_items", newIds(5).map((i) => item(i)))
      const r = await waitSame("kt_items", ITEM_COLS, 90_000)
      const h = await health(ctx.jobId)
      return judge(r.ok, h, r.ok ? "nilai > int32 tersalin persis" : "nilai > int32 tidak tersalin persis", { r })
    },
  },
  {
    id: "ddl_perlebar_teks",
    title: "Panjang varchar diperbesar di sumber (100 → 400) lalu diisi teks 300 karakter",
    async run() {
      const ctx = await setupJob({})
      if (srcEng === "pg") await sql("pg", SRC_DB, `ALTER TABLE kt_items ALTER COLUMN name TYPE varchar(400)`)
      if (srcEng === "my") await sql("my", SRC_DB, `ALTER TABLE kt_items MODIFY COLUMN name varchar(400)`)
      if (srcEng === "ora") await sql("ora", SRC_DB, `ALTER TABLE kt_items MODIFY (name VARCHAR2(400 CHAR))`)
      if (srcEng === "sql") await sql("sql", SRC_DB, `ALTER TABLE kt_items ALTER COLUMN name nvarchar(400)`)
      const long = "Ω".repeat(150) + "x".repeat(150)
      await insertRows(srcEng, SRC_DB, "kt_items", newIds(3).map((i) => item(i, { name: long })))
      await updateRows(srcEng, SRC_DB, "kt_items", [3], { name: long })
      await insertRows(srcEng, SRC_DB, "kt_items", newIds(5).map((i) => item(i)))
      const r = await waitSame("kt_items", ITEM_COLS, 90_000)
      const h = await health(ctx.jobId)
      return judge(r.ok, h, r.ok ? "teks panjang tersalin persis" : "teks panjang tidak tersalin", { r })
    },
  },
  {
    id: "ddl_truncate",
    title: "TRUNCATE tabel sumber saat CDC (Mongo: deleteMany semua dokumen)",
    async run() {
      const ctx = await setupJob({})
      if (srcEng === "mg") await (await mongo()).db(SRC_DB).collection("kt_items").deleteMany({})
      else if (srcEng === "ora") await oraDo(SRC_DB, (c) => c.execute(`TRUNCATE TABLE KT_ITEMS`))
      else if (srcEng === "sql") {
        // SQL Server menolak TRUNCATE pada tabel ber-CDC (Msg 4711); DBA memakai DELETE (tercatat di CDC)
        let refused = ""
        await sql("sql", SRC_DB, `TRUNCATE TABLE kt_items`).catch((e) => (refused = (e as Error).message))
        if (!/4711|Cannot truncate table/i.test(refused)) return { verdict: "GAGAL", note: `TRUNCATE pada tabel ber-CDC tidak ditolak SQL Server seperti diharapkan: ${refused || "berhasil"}` }
        await sql("sql", SRC_DB, `DELETE FROM kt_items`)
      } else await sql(srcEng, SRC_DB, `TRUNCATE TABLE kt_items`)
      await insertRows(srcEng, SRC_DB, "kt_items", newIds(5).map((i) => item(i)))
      const r = await waitSame("kt_items", ITEM_COLS, 120_000)
      const h = await health(ctx.jobId)
      return judge(r.ok, h, r.ok ? "target ikut dikosongkan" : `target tidak ikut dikosongkan (target ${(r.cmp as any)?.targetCount} baris, sumber ${(r.cmp as any)?.sourceCount})`, { r })
    },
  },
  {
    id: "ddl_hapus_tabel",
    title: "Tabel lain dalam pipeline di-DROP di sumber saat CDC",
    async run() {
      const ctx = await setupJob({})
      if (srcEng === "mg") await (await mongo()).db(SRC_DB).collection("kt_logs").drop()
      else await sql(srcEng, SRC_DB, `DROP TABLE kt_logs`)
      await sleep(2000)
      await churn(20, "stlh-drop")
      const r = await waitSame("kt_items", ITEM_COLS, 120_000)
      const h = await health(ctx.jobId)
      // tabel yang tersisa harus tetap jalan, atau job berhenti dengan pesan jelas
      if (r.ok) return { verdict: "LOLOS", note: `tabel lain tetap tereplikasi${flagged(h) ? "; drop ditandai" : "; drop tidak ditandai di job"}`, details: { r, job: h } }
      return judge(false, h, "tabel lain berhenti tereplikasi setelah DROP TABLE", { r })
    },
  },
  {
    id: "ddl_tabel_baru",
    title: "Tabel baru (di luar pipeline) dibuat dan diisi di sumber saat CDC",
    async run() {
      const ctx = await setupJob({})
      if (srcEng === "mg") await (await mongo()).db(SRC_DB).collection("kt_baru").insertMany(range(1, 50).map((i) => ({ _id: i, x: i })) as any)
      else {
        await sql(srcEng, SRC_DB, `CREATE TABLE kt_baru (id int PRIMARY KEY, x int)`)
        await sql(srcEng, SRC_DB, `INSERT INTO kt_baru VALUES (1,1),(2,2),(3,3)`)
      }
      await churn(20, "tbl-baru")
      const r = await waitSame("kt_items", ITEM_COLS, 90_000)
      const h = await health(ctx.jobId)
      return judge(r.ok, h, r.ok ? "job tidak terganggu tabel baru" : "job terganggu tabel baru", { r })
    },
  },
  {
    id: "ddl_ganti_nama_tabel",
    title: "Tabel lain dalam pipeline diganti nama di sumber saat CDC",
    async run() {
      const ctx = await setupJob({})
      if (srcEng === "mg") await (await mongo()).db(SRC_DB).collection("kt_logs").rename("kt_logs_lama")
      else await sql(srcEng, SRC_DB, srcEng === "my" ? `RENAME TABLE kt_logs TO kt_logs_lama` : `ALTER TABLE kt_logs RENAME TO kt_logs_lama`)
      await sleep(2000)
      await churn(20, "stlh-rename")
      const r = await waitSame("kt_items", ITEM_COLS, 120_000)
      const h = await health(ctx.jobId)
      if (r.ok) return { verdict: "LOLOS", note: `tabel lain tetap tereplikasi${flagged(h) ? "; rename ditandai" : "; rename tidak ditandai di job"}`, details: { r, job: h } }
      return judge(false, h, "tabel lain berhenti tereplikasi setelah RENAME", { r })
    },
  },
  {
    id: "ddl_saat_snapshot",
    title: "ADD COLUMN + DROP COLUMN di sumber saat snapshot masih berjalan",
    async run() {
      const ctx = await setupJob({ rows: 15000, waitCdcPhase: false })
      await waitFor("snapshot mulai menulis", 120_000, async () => (await jobDetail(ctx.jobId)).tables.some((t: any) => t.rowsRead > 0))
      if (srcEng === "mg") {
        const c = (await mongo()).db(SRC_DB).collection("kt_items")
        await c.updateMany({ _id: { $lte: 40 } as any }, { $set: { color: "hijau" }, $unset: { note: "" } })
      } else {
        await sql(srcEng, SRC_DB, `ALTER TABLE kt_items ADD COLUMN color varchar(20)`)
        await sql(srcEng, SRC_DB, `ALTER TABLE kt_items DROP COLUMN note`)
        if (srcEng === "sql") await msSecondInstance("kt_items")
        await sql(srcEng, SRC_DB, `UPDATE kt_items SET color = 'hijau' WHERE id <= 40`)
      }
      await insertRows(srcEng, SRC_DB, "kt_items", newIds(10).map((i) => { const r = item(i, { color: "hijau" }); delete r.note; return r }))
      try {
        await waitCdc(ctx.jobId)
      } catch (err) {
        const h = await health(ctx.jobId)
        return judge(false, h, `snapshot tidak selesai: ${(err as Error).message}`)
      }
      const cols = ITEM_COLS.filter((c) => c !== "note")
      const r = await waitSame("kt_items", cols, 120_000)
      const withColor = await compare("kt_items", [...cols, "color"]).catch((e) => ({ same: false, error: e.message }) as any)
      const h = await health(ctx.jobId)
      if (!r.ok) return judge(false, h, "data tidak sama setelah DDL saat snapshot", { r })
      return judge(withColor.same, h, withColor.same ? "snapshot+CDC benar, kolom baru ikut" : "kolom lama benar; kolom baru tidak sampai", { withColor })
    },
  },

  {
    id: "throughput_cdc",
    title: "Throughput CDC: 3.000 transaksi kecil vs 1 transaksi berisi 3.000 baris",
    async run() {
      const ctx = await setupJob({})
      const small = newIds(3000)
      let t = Date.now()
      if (srcEng === "mg") {
        const coll = (await mongo()).db(SRC_DB).collection("kt_items")
        for (const i of small) await coll.insertOne(toDoc(item(i)))
      } else if (srcEng === "ora") {
        await oraSmallInserts(small)
      } else if (srcEng === "sql") {
        await msSmallInserts(small)
      } else {
        const exec = async (c: any) => {
          for (const i of small) {
            const r = item(i)
            await c.query(`INSERT INTO kt_items (${ITEM_COLS.join(",")}) VALUES (${ITEM_COLS.map((_, k) => (srcEng === "pg" ? `$${k + 1}` : "?")).join(",")})`, ITEM_COLS.map((k) => r[k]))
          }
        }
        if (srcEng === "pg") await pgDo(SRC_DB, exec)
        else await myDo(SRC_DB, exec)
      }
      const writeSmall = Date.now() - t
      const a = await waitSame("kt_items", ITEM_COLS, 10 * 60_000)
      const smallMs = writeSmall + a.ms
      t = Date.now()
      await insertRows(srcEng, SRC_DB, "kt_items", newIds(3000).map((i) => item(i)))
      const writeBig = Date.now() - t
      const b = await waitSame("kt_items", ITEM_COLS, 10 * 60_000)
      t = Date.now()
      await updateRows(srcEng, SRC_DB, "kt_items", range(1, 1500), (id) => ({ qty: id + 77, note: "u" }))
      await deleteRows(srcEng, SRC_DB, "kt_items", []) // no-op, menjaga urutan
      for (const id of range(1501, 499)) await deleteRows(srcEng, SRC_DB, "kt_items", [id])
      const writeUpd = Date.now() - t
      const c = await waitSame("kt_items", ITEM_COLS, 10 * 60_000)
      const h = await health(ctx.jobId)
      const rate = (ms: number, n = 3000) => Math.round(n / (ms / 1000))
      return judge(a.ok && b.ok && c.ok, h, `3.000 insert kecil: ~${rate(smallMs)} baris/dtk; 1 transaksi 3.000 insert: identik ${(b.ms / 1000).toFixed(1)} dtk setelah commit (~${rate(writeBig + b.ms)} baris/dtk); 1.500 update + 499 delete kecil: ditulis ${(writeUpd / 1000).toFixed(1)} dtk, identik ${(c.ms / 1000).toFixed(1)} dtk kemudian (~${rate(writeUpd + c.ms, 1999)} op/dtk)`, { a, b, c })
    },
  },

  {
    id: "backlog_setelah_jeda",
    title: "Mengejar backlog: 6.000 transaksi kecil ditulis selama job dijeda, lalu dilanjutkan",
    async run() {
      const ctx = await setupJob({})
      await api("POST", `/api/jobs/${ctx.jobId}/pause`)
      await waitFor("job dijeda", 120_000, async () => (await jobDetail(ctx.jobId)).job.status === "paused")
      const ins = newIds(3000)
      if (srcEng === "mg") {
        const coll = (await mongo()).db(SRC_DB).collection("kt_items")
        for (const i of ins) await coll.insertOne(toDoc(item(i)))
      } else if (srcEng === "ora") {
        await oraSmallInserts(ins)
      } else if (srcEng === "sql") {
        await msSmallInserts(ins)
      } else {
        const exec = async (c: any) => {
          for (const i of ins) {
            const r = item(i)
            await c.query(`INSERT INTO kt_items (${ITEM_COLS.join(",")}) VALUES (${ITEM_COLS.map((_, k) => (srcEng === "pg" ? `$${k + 1}` : "?")).join(",")})`, ITEM_COLS.map((k) => r[k]))
          }
        }
        if (srcEng === "pg") await pgDo(SRC_DB, exec)
        else await myDo(SRC_DB, exec)
      }
      await updateRows(srcEng, SRC_DB, "kt_items", range(1, 2000), (id) => ({ qty: id + 1, note: "backlog" }))
      await updateRows(srcEng, SRC_DB, "kt_items", ins.slice(0, 1000), (id) => ({ qty: id + 2 }))
      const t = Date.now()
      await api("POST", `/api/jobs/${ctx.jobId}/resume`)
      const r = await waitSame("kt_items", ITEM_COLS, 15 * 60_000)
      const h = await health(ctx.jobId)
      return judge(r.ok, h, r.ok ? `6.000 transaksi tertunda diterapkan dalam ${((Date.now() - t) / 1000).toFixed(1)} dtk (~${Math.round(6000 / ((Date.now() - t) / 1000))} transaksi/dtk)` : "tidak menyusul dalam 15 menit", { r })
    },
  },

  // ── gangguan di sisi target
  {
    id: "target_kolom_dihapus",
    title: "DBA menghapus kolom di tabel target saat CDC",
    applies: () => (isRel(tgtEng) ? null : "target MongoDB tidak punya skema kolom"),
    async run() {
      const ctx = await setupJob({})
      await sql(tgtEng as "pg" | "my", TGT_DB, tgtEng === "pg" ? `ALTER TABLE public.kt_items DROP COLUMN note` : `ALTER TABLE kt_items DROP COLUMN note`)
      await updateRows(srcEng, SRC_DB, "kt_items", range(1, 10), (id) => ({ note: `baru ${id}`, qty: id + 3000 }))
      await insertRows(srcEng, SRC_DB, "kt_items", newIds(10).map((i) => item(i)))
      const r = await waitSame("kt_items", ITEM_COLS.filter((c) => c !== "note"), 60_000)
      await sleep(5000)
      const h = await health(ctx.jobId)
      // kolom note memang tidak bisa lagi ditulis: hasil benar = job menandai jelas (atau memulihkan kolomnya)
      const tgtCols = Object.keys((await readAll(tgtEng, TGT_DB, "kt_items"))[0] ?? {})
      if (tgtCols.includes("note")) {
        const full = await compare("kt_items", ITEM_COLS)
        return judge(full.same, h, "kolom target dipulihkan", { full })
      }
      return judge(false, h, r.ok ? "kolom lain tersinkron; nilai 'note' tidak bisa ditulis" : "replikasi berhenti", { r })
    },
  },
  {
    id: "target_baris_dihapus",
    title: "Baris dihapus manual di target, lalu baris itu diubah di sumber",
    async run() {
      const ctx = await setupJob({})
      if (tgtEng === "mg") await (await mongo()).db(TGT_DB).collection("kt_items").deleteMany({ _id: { $in: range(1, 5) } as any })
      else await sql(tgtEng, TGT_DB, `DELETE FROM kt_items WHERE ${tgtKey === "_id" ? (tgtEng === "pg" ? `"_id"` : tgtEng === "ora" ? `"_ID"` : "`_id`") : "id"} IN (1,2,3,4,5)`)
      await updateRows(srcEng, SRC_DB, "kt_items", range(1, 5), (id) => ({ qty: id + 7000 }))
      await churn(10, "tgt-hapus")
      const r = await waitSame("kt_items", ITEM_COLS, 60_000)
      const h = await health(ctx.jobId)
      return judge(r.ok, h, r.ok ? "baris yang hilang di target dipulihkan dari update" : "baris yang hilang di target tidak dipulihkan", { r })
    },
  },
  {
    id: "target_bentrok_unik",
    title: "Target punya indeks unik tambahan; sumber menyisipkan nilai yang bentrok",
    async run() {
      const ctx = await setupJob({})
      if (tgtEng === "mg") await (await mongo()).db(TGT_DB).collection("kt_items").createIndex({ name: 1 }, { unique: true, name: "kt_name_uniq" })
      else if (tgtEng === "ora")
        // kolom teks dari MongoDB jadi CLOB di Oracle, dan CLOB tidak bisa diindeks langsung: indeks unik berbasis fungsi
        await sql("ora", TGT_DB, `CREATE UNIQUE INDEX kt_name_uniq ON KT_ITEMS(NAME)`).catch(() => sql("ora", TGT_DB, `CREATE UNIQUE INDEX kt_name_uniq ON KT_ITEMS(DBMS_LOB.SUBSTR(NAME, 200, 1))`))
      else if (tgtEng === "sql") {
        // nvarchar(max) tidak bisa menjadi kunci indeks di SQL Server: indeks pada kolom computed yang dipersisten
        await sql("sql", TGT_DB, `ALTER TABLE kt_items ADD name_k AS CAST(name AS nvarchar(400)) PERSISTED`)
        await sql("sql", TGT_DB, `CREATE UNIQUE INDEX kt_name_uniq ON kt_items(name_k)`)
      } else await sql(tgtEng, TGT_DB, tgtEng === "pg" ? `CREATE UNIQUE INDEX kt_name_uniq ON public.kt_items(name)` : `CREATE UNIQUE INDEX kt_name_uniq ON kt_items(name)`).catch(() => sql(tgtEng, TGT_DB, `CREATE UNIQUE INDEX kt_name_uniq ON kt_items(name(191))`))
      const dup = newIds(1)[0]
      await insertRows(srcEng, SRC_DB, "kt_items", [item(dup, { name: "item-7" })])
      const ok = newIds(20)
      await insertRows(srcEng, SRC_DB, "kt_items", ok.map((i) => item(i)))
      await updateRows(srcEng, SRC_DB, "kt_items", range(20, 10), (id) => ({ qty: id + 100 }))
      await sleep(15_000)
      const cmp = await compare("kt_items", ITEM_COLS)
      const h = await health(ctx.jobId)
      // yang benar: hanya baris bentrok yang gagal (error record), baris lain masuk, job tetap jalan
      const onlyDup = cmp.missing === 1 && cmp.diffs === 0 && cmp.extra === 0
      if (onlyDup && h.errorRecords >= 1 && h.status === "running") return { verdict: "LOLOS", note: "hanya baris bentrok yang masuk error records; baris lain tersalin", details: { cmp, job: h } }
      if (cmp.same) return { verdict: "GAGAL", note: "baris bentrok dianggap tersalin padahal indeks unik target menolak", details: { cmp, job: h } }
      return judge(false, h, `baris lain ${onlyDup ? "tersalin" : "ikut terhambat"}`, { cmp })
    },
  },
  {
    id: "target_terkunci",
    title: "Tabel target dikunci 30 dtk (LOCK) saat sumber terus ditulis",
    applies: () => (isRel(tgtEng) ? null : "MongoDB tidak punya kunci tabel eksplisit"),
    async run() {
      const ctx = await setupJob({})
      const hold = (async () => {
        if (tgtEng === "pg")
          await pgDo(TGT_DB, async (c) => {
            await c.query("BEGIN")
            await c.query("LOCK TABLE public.kt_items IN ACCESS EXCLUSIVE MODE")
            await sleep(30_000)
            await c.query("COMMIT")
          })
        else if (tgtEng === "ora")
          await oraDo(TGT_DB, async (c) => {
            await c.execute("LOCK TABLE KT_ITEMS IN EXCLUSIVE MODE")
            await sleep(30_000)
            await c.commit()
          })
        else if (tgtEng === "sql")
          await msDo(TGT_DB, async (p) => {
            const tr = p.transaction()
            await tr.begin()
            await tr.request().query("SELECT TOP (0) * FROM dbo.kt_items WITH (TABLOCKX, HOLDLOCK)")
            await sleep(30_000)
            await tr.commit()
          })
        else
          await myDo(TGT_DB, async (c) => {
            await c.query("LOCK TABLES kt_items WRITE")
            await sleep(30_000)
            await c.query("UNLOCK TABLES")
          })
      })()
      await sleep(1000)
      for (let k = 0; k < 5; k++) {
        await churn(20, `kunci${k}`)
        await sleep(4000)
      }
      await hold
      const r = await waitSame("kt_items", ITEM_COLS, 180_000)
      const h = await health(ctx.jobId)
      return judge(r.ok, h, r.ok ? `menyusul ${Math.round(r.ms / 1000)} dtk setelah kunci dilepas` : "tidak menyusul setelah kunci dilepas", { r })
    },
  },
  {
    id: "target_mati",
    title: "Server target mati/restart (Mongo: jaringan ke cluster diputus 45 dtk) saat CDC",
    async run() {
      const ctx = await setupJob({})
      await churn(20, "sblm-tgt-mati")
      let downSecs = 0
      if (tgtEng === "mg") {
        await mongoCut(true)
        if (srcEng !== "mg") await churn(20, "saat-tgt-putus")
        await sleep(45_000)
        await mongoCut(false)
        downSecs = 45
      } else {
        const pending = churn(20, "saat-tgt-restart").catch(() => {})
        downSecs = tgtEng === "ora" ? await restartOracle() : tgtEng === "sql" ? await restartSqlServer() : await restartService(tgtEng === "pg" ? "postgresql" : "mysqld")
        await pending
        await waitHealth()
        await login()
      }
      await churn(20, "stlh-tgt")
      const r = await waitSame("kt_items", ITEM_COLS, 8 * 60_000)
      const h = await health(ctx.jobId)
      return judge(r.ok && h.status !== "failed", h, r.ok ? `pulih dan identik ${Math.round(r.ms / 1000)} dtk setelah target kembali (gangguan ${Math.round(downSecs)} dtk)` : "tidak pulih setelah target kembali", { r, downSecs })
    },
  },

  {
    id: "ddl_saat_jeda",
    title: "DDL di sumber saat job dijeda (ADD + DROP COLUMN), lalu dilanjutkan",
    async run() {
      const ctx = await setupJob({})
      await api("POST", `/api/jobs/${ctx.jobId}/pause`)
      await waitFor("job dijeda", 120_000, async () => (await jobDetail(ctx.jobId)).job.status === "paused")
      if (srcEng === "mg") await (await mongo()).db(SRC_DB).collection("kt_items").updateMany({ _id: { $lte: 30 } as any }, { $set: { color: "ungu" }, $unset: { note: "" } })
      else {
        await sql(srcEng, SRC_DB, `ALTER TABLE kt_items ADD COLUMN color varchar(20)`)
        await sql(srcEng, SRC_DB, `ALTER TABLE kt_items DROP COLUMN note`)
        if (srcEng === "sql") await msSecondInstance("kt_items")
        await sql(srcEng, SRC_DB, `UPDATE kt_items SET color = 'ungu', qty = qty + 1 WHERE id <= 30`)
      }
      await insertRows(srcEng, SRC_DB, "kt_items", newIds(10).map((i) => { const r = item(i, { color: "ungu" }); delete r.note; return r }))
      await api("POST", `/api/jobs/${ctx.jobId}/resume`)
      const cols = ITEM_COLS.filter((c) => c !== "note")
      const r = await waitSame("kt_items", cols, 120_000)
      const withColor = await compare("kt_items", [...cols, "color"]).catch((e) => ({ same: false, error: e.message }) as any)
      const h = await health(ctx.jobId)
      if (!r.ok) return judge(false, h, "data tidak sama setelah DDL saat jeda", { r })
      return judge(withColor.same, h, withColor.same ? "setelah dilanjutkan, perubahan struktur diikuti dan kolom baru terisi" : "kolom lama benar; kolom baru tidak sampai", { withColor })
    },
  },
  {
    id: "target_tabel_dihapus",
    title: "DBA menghapus tabel/koleksi target saat CDC",
    async run() {
      const ctx = await setupJob({})
      if (tgtEng === "mg") await (await mongo()).db(TGT_DB).collection("kt_items").drop()
      else await sql(tgtEng, TGT_DB, `DROP TABLE kt_items`)
      await churn(20, "tgt-drop")
      await sleep(15_000)
      const h = await health(ctx.jobId)
      const tgtRows = await readAll(tgtEng, TGT_DB, "kt_items").catch(() => null)
      // yang dapat diterima: job berhenti/menandai dengan jelas, atau tabel dibuat ulang (lalu baris lama perlu snapshot ulang)
      if (flagged(h)) return { verdict: "TERTANGANI", note: `ditandai: ${h.error ?? h.errorSamples[0]?.error ?? h.warnLogs[0]}`, details: { job: h, targetRows: tgtRows?.length ?? null } }
      return { verdict: "GAGAL", note: `job tetap 'running' tanpa tanda apa pun; target ${tgtRows === null ? "tidak ada" : `${tgtRows.length} baris`}`, details: { job: h } }
    },
  },
  {
    id: "nama_aneh",
    title: "Nama tabel/kolom dengan spasi, huruf besar, kata kunci SQL, tanda minus; kunci gabungan",
    async run() {
      const T = "kt Pesanan-Ä"
      const before = async () => {
        if (srcEng === "pg") {
          await sql("pg", SRC_DB, `CREATE TABLE "${T}" ("Select" int, "group" varchar(20), "nama kolom" text, "Order-Id" int, PRIMARY KEY ("Select", "group"))`)
          await sql("pg", SRC_DB, `INSERT INTO "${T}" VALUES (1,'a','satu',10),(1,'b','dua',20),(2,'a','tiga',30)`)
        } else if (srcEng === "my") {
          await sql("my", SRC_DB, "CREATE TABLE `" + T + "` (`Select` int, `group` varchar(20), `nama kolom` text, `Order-Id` int, PRIMARY KEY (`Select`, `group`))")
          await sql("my", SRC_DB, "INSERT INTO `" + T + "` VALUES (1,'a','satu',10),(1,'b','dua',20),(2,'a','tiga',30)")
        } else if (srcEng === "sql") {
          await sql("sql", SRC_DB, `CREATE TABLE [${T}] ([Select] int NOT NULL, [group] nvarchar(20) NOT NULL, [nama kolom] nvarchar(max), [Order-Id] int, PRIMARY KEY ([Select], [group]))`)
          await sql("sql", SRC_DB, `INSERT INTO [${T}] VALUES (1,N'a',N'satu',10),(1,N'b',N'dua',20),(2,N'a',N'tiga',30)`)
          await msCdcEnable(T, "dbo_kt_pesanan")
        } else if (srcEng === "ora") {
          await sql("ora", SRC_DB, `CREATE TABLE "${T}" ("Select" NUMBER(10), "group" VARCHAR2(20 CHAR), "nama kolom" VARCHAR2(400 CHAR), "Order-Id" NUMBER(10), PRIMARY KEY ("Select", "group"))`)
          await sql("ora", SRC_DB, `INSERT INTO "${T}" VALUES (1,'a','satu',10),(1,'b','dua',20),(2,'a','tiga',30)`)
          await oraSupp(T)
        } else {
          await (await mongo()).db(SRC_DB).collection(T).insertMany([
            { _id: new Int32(1), Select: 1, group: "a", "nama kolom": "satu", "Order-Id": 10 },
            { _id: new Int32(2), Select: 1, group: "b", "nama kolom": "dua", "Order-Id": 20 },
            { _id: new Int32(3), Select: 2, group: "a", "nama kolom": "tiga", "Order-Id": 30 },
          ] as any)
        }
      }
      let ctx: Ctx
      try {
        ctx = await setupJob({ tables: ["kt_items", T], beforeConn: before })
      } catch (err) {
        return { verdict: "GAGAL", note: `tidak bisa disiapkan: ${(err as Error).message.slice(0, 400)}` }
      }
      if (srcEng === "pg") {
        await sql("pg", SRC_DB, `INSERT INTO "${T}" VALUES (3,'c','empat',40)`)
        await sql("pg", SRC_DB, `UPDATE "${T}" SET "nama kolom" = 'DUA', "Order-Id" = 21 WHERE "Select" = 1 AND "group" = 'b'`)
        await sql("pg", SRC_DB, `DELETE FROM "${T}" WHERE "Select" = 2`)
      } else if (srcEng === "my") {
        await sql("my", SRC_DB, "INSERT INTO `" + T + "` VALUES (3,'c','empat',40)")
        await sql("my", SRC_DB, "UPDATE `" + T + "` SET `nama kolom` = 'DUA', `Order-Id` = 21 WHERE `Select` = 1 AND `group` = 'b'")
        await sql("my", SRC_DB, "DELETE FROM `" + T + "` WHERE `Select` = 2")
      } else if (srcEng === "sql") {
        await sql("sql", SRC_DB, `INSERT INTO [${T}] VALUES (3,N'c',N'empat',40)`)
        await sql("sql", SRC_DB, `UPDATE [${T}] SET [nama kolom] = N'DUA', [Order-Id] = 21 WHERE [Select] = 1 AND [group] = N'b'`)
        await sql("sql", SRC_DB, `DELETE FROM [${T}] WHERE [Select] = 2`)
      } else if (srcEng === "ora") {
        await sql("ora", SRC_DB, `INSERT INTO "${T}" VALUES (3,'c','empat',40)`)
        await sql("ora", SRC_DB, `UPDATE "${T}" SET "nama kolom" = 'DUA', "Order-Id" = 21 WHERE "Select" = 1 AND "group" = 'b'`)
        await sql("ora", SRC_DB, `DELETE FROM "${T}" WHERE "Select" = 2`)
      } else {
        const c = (await mongo()).db(SRC_DB).collection(T)
        await c.insertOne({ _id: new Int32(4), Select: 3, group: "c", "nama kolom": "empat", "Order-Id": 40 } as any)
        await c.updateOne({ _id: new Int32(2) as any }, { $set: { "nama kolom": "DUA", "Order-Id": 21 } })
        await c.deleteOne({ _id: new Int32(3) as any })
      }
      const tmap = (ctx.definition?.tables ?? []).find((t: any) => String(t.source).endsWith(T))
      const tgtName = tmap?.target?.name ?? T
      const tcol = (c: string) => tmap?.columns?.find((m: any) => m.source === c)?.target ?? c
      const norm = (rows: Row[], target = false) => rows.map((r) => ["Select", "group", "nama kolom", "Order-Id"].map((c) => String((target ? tv(r, tcol(c)) : r[c]) ?? "∅")).join("|")).sort()
      let same = false
      let last: unknown = null
      const until = Date.now() + 90_000
      while (Date.now() < until && !same) {
        try {
          const a = norm(await readAll(srcEng, SRC_DB, T))
          const b = norm(await readAll(tgtEng, TGT_DB, tgtName), true)
          last = { sumber: a, target: b }
          same = JSON.stringify(a) === JSON.stringify(b)
        } catch (err) {
          last = (err as Error).message
        }
        if (!same) await sleep(2000)
      }
      const h = await health(ctx.jobId)
      return judge(same, h, same ? `isi sama (target: "${tgtName}")` : `isi berbeda (target: "${tgtName}")`, { last, mapping: tmap?.columns?.map((c: any) => `${c.source}→${c.target}`) })
    },
  },
  {
    id: "dua_job_satu_sumber",
    title: "Dua job CDC membaca tabel sumber yang sama ke dua target berbeda",
    async run() {
      const ctx = await setupJob({})
      const TGT2 = TGT_DB + "2"
      await createDb(tgtEng, TGT2)
      ctx.extra = { tgtDb: TGT2 }
      const { connection } = await api("POST", "/api/connections", { ...connBody(tgtEng, "tgt", TGT2), name: `kt ${arah} target2` })
      ctx.extra.tgt = connection.id
      const tables = ["kt_items", "kt_logs"].map((t) => tableKey(srcEng, SRC_DB, t))
      const draft = await api("POST", "/api/pipelines/draft", { sourceConnectionId: ctx.ids.src, targetConnectionId: connection.id, tables, targetNamespace: tgtEng === "pg" ? "public" : tgtEng === "sql" ? "dbo" : TGT2 })
      const { pipeline } = await api("POST", "/api/pipelines", { name: `kt ${arah} ${current} 2`, sourceConnectionId: ctx.ids.src, targetConnectionId: connection.id, definition: draft.definition })
      ctx.extra.pipeline = pipeline.id
      const created = await api("POST", "/api/jobs", { name: `kt ${arah} ${current} 2`, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
      ctx.extra.job = created.job.id
      await waitCdc(created.job.id)
      await churn(40, "dua-job")
      await updateRows(srcEng, SRC_DB, "kt_items", range(100, 50), (id) => ({ qty: id * 3 }))
      const r1 = await waitSame("kt_items", ITEM_COLS, 120_000)
      // target kedua dibandingkan dengan menukar sementara nama DB target
      const src = await readAll(srcEng, SRC_DB, "kt_items")
      let r2ok = false
      let r2: unknown = null
      const until = Date.now() + 120_000
      while (Date.now() < until && !r2ok) {
        const t2 = new Map((await readAll(tgtEng, TGT2, "kt_items")).map((t) => [keyOf(t[tgtKey]), t]))
        const bad = src.filter((s) => { const t = t2.get(keyOf(s[srcKey])); return !t || ITEM_COLS.some((c) => c !== "id" && !sameVal(c, canon(c, s[c]), canon(c, tv(t, c)))) }).length
        r2 = { bad, sourceCount: src.length, targetCount: t2.size }
        r2ok = bad === 0 && t2.size === src.length
        if (!r2ok) await sleep(2000)
      }
      const h = await health(ctx.jobId)
      const h2 = await health(created.job.id)
      const ok = r1.ok && r2ok && h2.status === "running"
      return judge(ok, h, ok ? "kedua job tersinkron tanpa saling mengganggu" : `job 1 ${r1.ok ? "ok" : "beda"}, job 2 ${r2ok ? "ok" : "beda"} (status ${h2.status}${h2.error ? `: ${h2.error}` : ""})`, { r1, r2, job2: h2 })
    },
  },

  // ── gangguan di sisi sumber / jaringan / aplikasi
  {
    id: "sumber_mati",
    title: "Server sumber mati/restart (Mongo: jaringan ke cluster diputus 45 dtk) saat CDC",
    async run() {
      const ctx = await setupJob({})
      await churn(20, "sblm-src-mati")
      let downSecs = 0
      if (srcEng === "mg") {
        await mongoCut(true)
        await sleep(45_000)
        await mongoCut(false)
        downSecs = 45
      } else {
        downSecs = srcEng === "ora" ? await restartOracle() : srcEng === "sql" ? await restartSqlServer() : await restartService(srcEng === "pg" ? "postgresql" : "mysqld")
        await waitHealth()
        await login()
      }
      await churn(30, "stlh-src")
      const r = await waitSame("kt_items", ITEM_COLS, 8 * 60_000)
      const h = await health(ctx.jobId)
      return judge(r.ok && h.status !== "failed", h, r.ok ? `pulih dan identik ${Math.round(r.ms / 1000)} dtk setelah sumber kembali (gangguan ${Math.round(downSecs)} dtk)` : "tidak pulih setelah sumber kembali", { r, downSecs })
    },
  },
  {
    id: "putus_replikasi",
    title: "Koneksi replikasi diputus paksa (terminate walsender / KILL binlog dump / jaringan 8 dtk)",
    async run() {
      const ctx = await setupJob({})
      await churn(10, "sblm-putus")
      if (srcEng === "pg") await sql("pg", "postgres", `SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE database = $1 AND active_pid IS NOT NULL`, [SRC_DB])
      else if (srcEng === "ora") {
        // sesi LogMiner user CDC diputus paksa di CDB root
        oraRoot(ORA_KILL_CDC)
      } else if (srcEng === "sql") {
        // semua sesi login pembaca CDC diputus paksa (KILL)
        await msDo("master", async (p) => {
          const r = await p.request().query(`SELECT session_id FROM sys.dm_exec_sessions WHERE login_name = N'rm_cdc'`)
          for (const x of r.recordset) await p.request().query(`KILL ${Number(x.session_id)}`).catch(() => {})
        })
      } else if (srcEng === "my") {
        const rows = await sql("my", "mysql", `SELECT ID FROM information_schema.PROCESSLIST WHERE COMMAND LIKE 'Binlog Dump%'`)
        for (const r of rows) await sql("my", "mysql", `KILL ${Number(r.ID)}`).catch(() => {})
      } else {
        await mongoCut(true)
        await sleep(8000)
        await mongoCut(false)
      }
      await churn(30, "stlh-putus")
      const r = await waitSame("kt_items", ITEM_COLS, 5 * 60_000)
      const h = await health(ctx.jobId)
      return judge(r.ok && h.status !== "failed", h, r.ok ? `pulih, identik ${Math.round(r.ms / 1000)} dtk kemudian` : "tidak pulih", { r })
    },
  },
  {
    id: "api_mati_cdc",
    title: "Proses aplikasi dibunuh (kill -9) saat menerapkan transaksi besar CDC",
    async run() {
      const ctx = await setupJob({})
      const big = newIds(12000)
      const writing = insertRows(srcEng, SRC_DB, "kt_items", big.map((i) => item(i)))
      await writing
      await waitFor("CDC mulai menerapkan", 60_000, async () => (await jobDetail(ctx.jobId)).tables.some((t: any) => t.rowsWritten > 2000 + 100), 200).catch(() => {})
      await killApi()
      await churn(20, "stlh-kill")
      const r = await waitSame("kt_items", ITEM_COLS, 6 * 60_000)
      const h = await health(ctx.jobId)
      return judge(r.ok && h.status !== "failed", h, r.ok ? `tanpa hilang/ganda, identik ${Math.round(r.ms / 1000)} dtk setelah restart` : "data tidak sama setelah proses dibunuh", { r })
    },
  },
  {
    id: "api_mati_snapshot",
    title: "Proses aplikasi dibunuh (kill -9) di tengah snapshot",
    async run() {
      const ctx = await setupJob({ rows: 15000, waitCdcPhase: false })
      await waitFor("snapshot mulai menulis", 120_000, async () => (await jobDetail(ctx.jobId)).tables.some((t: any) => t.rowsWritten > 0), 100)
      await killApi()
      await churn(20, "stlh-kill-snap")
      try {
        await waitCdc(ctx.jobId)
      } catch (err) {
        return judge(false, await health(ctx.jobId), `snapshot tidak selesai setelah restart: ${(err as Error).message}`)
      }
      const r = await waitSame("kt_items", ITEM_COLS, 3 * 60_000)
      const h = await health(ctx.jobId)
      return judge(r.ok, h, r.ok ? "snapshot diulang/dilanjutkan tanpa hilang/ganda" : "data tidak sama setelah proses dibunuh saat snapshot", { r })
    },
  },
  {
    id: "ulangi_tabel",
    title: "Ulangi snapshot satu tabel saat CDC berjalan dan sumber terus ditulis",
    run: () => resnapshotScenario("none"),
  },
  {
    id: "ulangi_tabel_jeda",
    title: "Ulangi satu tabel: job dijeda di tengah penyalinan ulang lalu dilanjutkan",
    run: () => resnapshotScenario("jeda"),
  },
  {
    id: "ulangi_tabel_putus",
    title: "Ulangi satu tabel: koneksi sumber diputus paksa di tengah penyalinan ulang",
    run: () => resnapshotScenario("putus"),
  },
  {
    id: "ulangi_tabel_mati",
    title: "Ulangi satu tabel: proses aplikasi dibunuh (kill -9) di tengah penyalinan ulang",
    run: () => resnapshotScenario("mati"),
  },
  {
    id: "tabel_baru",
    title: "Tabel baru dibuat di sumber saat CDC: ditambahkan otomatis tanpa celah",
    run: () => newTableScenario("none"),
  },
  {
    id: "tabel_baru_jeda",
    title: "Tabel baru: job dijeda saat tabel baru disalin lalu dilanjutkan",
    run: () => newTableScenario("jeda"),
  },
  {
    id: "tabel_baru_putus",
    title: "Tabel baru: koneksi sumber diputus paksa saat tabel baru disalin",
    run: () => newTableScenario("putus"),
  },
  {
    id: "tabel_baru_mati",
    title: "Tabel baru: proses aplikasi dibunuh (kill -9) saat tabel baru disalin",
    run: () => newTableScenario("mati"),
  },
  {
    id: "aturan_massal",
    title: "Aturan massal (ganti nama tabel/kolom, masking) di snapshot dan CDC",
    run: () => rulesScenario("none"),
  },
  {
    id: "aturan_massal_jeda",
    title: "Aturan massal: job dijeda saat CDC lalu dilanjutkan",
    run: () => rulesScenario("jeda"),
  },
  {
    id: "aturan_massal_putus",
    title: "Aturan massal: koneksi sumber diputus paksa saat CDC",
    run: () => rulesScenario("putus"),
  },
  {
    id: "aturan_massal_mati",
    title: "Aturan massal: proses aplikasi dibunuh (kill -9) saat CDC",
    run: () => rulesScenario("mati"),
  },
  {
    id: "riwayat",
    title: "Riwayat perubahan: setiap insert/update/delete CDC tercatat sekali, termasking",
    run: () => historyScenario("none"),
  },
  {
    id: "riwayat_jeda",
    title: "Riwayat perubahan: job dijeda dan dilanjutkan saat sumber ditulis",
    run: () => historyScenario("jeda"),
  },
  {
    id: "riwayat_putus",
    title: "Riwayat perubahan: koneksi sumber diputus paksa saat CDC (dibaca ulang dari checkpoint)",
    run: () => historyScenario("putus"),
  },
  {
    id: "riwayat_mati",
    title: "Riwayat perubahan: proses aplikasi dibunuh (kill -9) saat CDC",
    run: () => historyScenario("mati"),
  },
  {
    id: "kualitas",
    title: "Aturan kualitas: baris melanggar masuk Baris gagal di snapshot dan CDC, sumber terus ditulis",
    run: () => qualityScenario("none"),
  },
  {
    id: "kualitas_jeda",
    title: "Aturan kualitas aksi jeda: aturan menjeda job, lalu dilanjutkan berulang tanpa hilang/ganda",
    run: () => qualityScenario("jeda"),
  },
  {
    id: "kualitas_putus",
    title: "Aturan kualitas: koneksi sumber diputus paksa saat CDC",
    run: () => qualityScenario("putus"),
  },
  {
    id: "kualitas_mati",
    title: "Aturan kualitas: proses aplikasi dibunuh (kill -9) saat CDC",
    run: () => qualityScenario("mati"),
  },
  {
    id: "profil_data",
    title: "Profil data seluruh tabel: angka sama dengan isi sumber, nilai berisiko di tipe target",
    run: () => profileScenario("none"),
  },
  {
    id: "profil_data_jeda",
    title: "Profil data: job di sumber yang sama dijeda dan dilanjutkan saat profil berjalan",
    run: () => profileScenario("jeda"),
  },
  {
    id: "profil_data_putus",
    title: "Profil data: koneksi sumber diputus paksa saat profil berjalan",
    run: () => profileScenario("putus"),
  },
  {
    id: "profil_data_mati",
    title: "Profil data: proses aplikasi dibunuh (kill -9) saat profil berjalan",
    run: () => profileScenario("mati"),
  },
  {
    id: "tulis_saat_snapshot",
    title: "Sumber terus ditulis (insert/update/delete) selama snapshot",
    async run() {
      const ctx = await setupJob({ rows: 15000, waitCdcPhase: false })
      const until = Date.now() + 20_000
      let rounds = 0
      while (Date.now() < until) {
        const ins = newIds(30)
        await insertRows(srcEng, SRC_DB, "kt_items", ins.map((i) => item(i)))
        await updateRows(srcEng, SRC_DB, "kt_items", range(1 + ((rounds * 37) % 14000), 20), (id) => ({ qty: id + rounds, note: `r${rounds}` }))
        await deleteRows(srcEng, SRC_DB, "kt_items", range(14000 - rounds * 5, 5))
        rounds++
      }
      await waitCdc(ctx.jobId)
      const r = await waitSame("kt_items", ITEM_COLS, 10 * 60_000)
      const h = await health(ctx.jobId)
      return judge(r.ok, h, r.ok ? `${rounds} putaran tulis selama snapshot; hasil konsisten` : "tidak konsisten", { r, rounds })
    },
  },
  {
    id: "transaksi_terbuka",
    title: "Transaksi sumber terbuka lama saat job dimulai, di-commit 30 dtk kemudian",
    async run() {
      const id = 900_001
      let txDone: Promise<void> = Promise.resolve()
      const ctx = await setupJob({
        waitCdcPhase: false,
        preJob: async () => {
          let started!: () => void
          const ready = new Promise<void>((r) => (started = r))
          txDone = (async () => {
            if (srcEng === "pg")
              await pgDo(SRC_DB, async (c) => {
                await c.query("BEGIN")
                await c.query(`INSERT INTO kt_items (id, name, qty, price, note, updated_at) VALUES ($1,'tx-terbuka',1,'1.00','x','2021-01-01 00:00:00')`, [id])
                await c.query(`UPDATE kt_items SET qty = 31337 WHERE id = 7`)
                started()
                await sleep(30_000)
                await c.query("COMMIT")
              })
            else if (srcEng === "ora")
              await oraDo(SRC_DB, async (c) => {
                await c.execute(`INSERT INTO KT_ITEMS (ID, NAME, QTY, PRICE, NOTE, UPDATED_AT) VALUES (:1,'tx-terbuka',1,1.00,'x',TIMESTAMP '2021-01-01 00:00:00')`, [id])
                await c.execute(`UPDATE KT_ITEMS SET QTY = 31337 WHERE ID = 7`)
                started()
                await sleep(30_000)
                await c.commit()
              })
            else if (srcEng === "sql")
              await msDo(SRC_DB, async (p) => {
                const tr = p.transaction()
                await tr.begin()
                await tr.request().input("id", mssql.Int, id).query(`INSERT INTO kt_items (id, name, qty, price, note, updated_at) VALUES (@id,'tx-terbuka',1,1.00,'x','2021-01-01 00:00:00')`)
                await tr.request().query(`UPDATE kt_items SET qty = 31337 WHERE id = 7`)
                started()
                await sleep(30_000)
                await tr.commit()
              })
            else if (srcEng === "my")
              await myDo(SRC_DB, async (c) => {
                await c.beginTransaction()
                await c.query(`INSERT INTO kt_items (id, name, qty, price, note, updated_at) VALUES (?,'tx-terbuka',1,'1.00','x','2021-01-01 00:00:00')`, [id])
                await c.query(`UPDATE kt_items SET qty = 31337 WHERE id = 7`)
                started()
                await sleep(30_000)
                await c.commit()
              })
            else {
              const s = (await mongo()).startSession()
              try {
                s.startTransaction()
                const coll = (await mongo()).db(SRC_DB).collection("kt_items")
                await coll.insertOne(toDoc(item(id, { name: "tx-terbuka" })), { session: s })
                await coll.updateOne({ _id: new Int32(7) as any }, { $set: { qty: new Int32(31337) } }, { session: s })
                started()
                await sleep(30_000)
                await s.commitTransaction()
              } finally {
                await s.endSession()
              }
            }
          })()
          await ready
        },
      })
      await txDone
      try {
        await waitCdc(ctx.jobId)
      } catch (err) {
        return judge(false, await health(ctx.jobId), `job tidak sampai CDC: ${(err as Error).message}`)
      }
      await churn(10, "stlh-tx")
      const r = await waitSame("kt_items", ITEM_COLS, 120_000)
      const h = await health(ctx.jobId)
      return judge(r.ok, h, r.ok ? "isi transaksi yang terbuka saat snapshot tidak hilang" : "isi transaksi yang terbuka saat snapshot hilang/berbeda", { r })
    },
  },
  {
    id: "transaksi_besar",
    title: "Satu transaksi besar: 12.000 sisipan + 2.000 ubah",
    async run() {
      const ctx = await setupJob({})
      const ins = newIds(12000)
      if (srcEng === "mg") {
        const s = (await mongo()).startSession()
        try {
          await s.withTransaction(async () => {
            const coll = (await mongo()).db(SRC_DB).collection("kt_items")
            for (let i = 0; i < ins.length; i += 1000) await coll.insertMany(ins.slice(i, i + 1000).map((x) => toDoc(item(x))), { session: s })
            await coll.updateMany({ _id: { $lte: 2000 } as any }, { $inc: { qty: 1 } as any }, { session: s })
          })
        } finally {
          await s.endSession()
        }
      } else {
        const exec = async (c: any, ph: (n: number) => string) => {
          for (let i = 0; i < ins.length; i += 500) {
            const chunk = ins.slice(i, i + 500).map((x) => item(x))
            const vals: unknown[] = []
            const tuples = chunk.map((r) => `(${ITEM_COLS.map((cn) => (vals.push(r[cn]), ph(vals.length))).join(",")})`)
            await c.query(`INSERT INTO kt_items (${ITEM_COLS.join(",")}) VALUES ${tuples.join(",")}`, vals)
          }
          await c.query(`UPDATE kt_items SET qty = qty + 1 WHERE id <= 2000`)
        }
        if (srcEng === "pg") await pgDo(SRC_DB, async (c) => { await c.query("BEGIN"); await exec(c, (n) => `$${n}`); await c.query("COMMIT") })
        else if (srcEng === "sql")
          await msDo(SRC_DB, async (p) => {
            const tr = p.transaction()
            await tr.begin()
            const per = Math.floor(2000 / ITEM_COLS.length)
            for (let i = 0; i < ins.length; i += per) {
              const req = tr.request()
              const tuples = ins.slice(i, i + per).map((x, ri) => { const r = item(x); return `(${ITEM_COLS.map((k, ci) => (msBind(req, `p${ri}_${ci}`, r[k]), msExpr(k, `@p${ri}_${ci}`))).join(",")})` })
              await req.query(`INSERT INTO kt_items (${ITEM_COLS.join(",")}) VALUES ${tuples.join(",")}`)
            }
            await tr.request().query(`UPDATE kt_items SET qty = qty + 1 WHERE id <= 2000`)
            await tr.commit()
          })
        else if (srcEng === "ora")
          await oraDo(SRC_DB, async (c) => {
            const rows = ins.map((x) => ITEM_COLS.map((k) => item(x)[k]))
            const sqlText = `INSERT INTO KT_ITEMS (${ITEM_COLS.map(oraCol).join(",")}) VALUES (${ITEM_COLS.map((k, n) => oraExpr(k, `:${n + 1}`)).join(",")})`
            await c.executeMany(sqlText, rows, {
              bindDefs: ITEM_COLS.map((k, j) => (LT[k] === "int" ? { type: oracledb.NUMBER } : { type: oracledb.STRING, maxSize: Math.max(1, ...rows.map((r) => (r[j] === null ? 0 : Buffer.byteLength(String(r[j]))))) })),
            })
            await c.execute(`UPDATE KT_ITEMS SET QTY = QTY + 1 WHERE ID <= 2000`)
            await c.commit()
          })
        else await myDo(SRC_DB, async (c) => { await c.beginTransaction(); await exec(c, () => "?"); await c.commit() })
      }
      const r = await waitSame("kt_items", ITEM_COLS, 5 * 60_000)
      const h = await health(ctx.jobId)
      return judge(r.ok, h, r.ok ? `identik ${Math.round(r.ms / 1000)} dtk setelah commit` : "tidak identik", { r })
    },
  },
  {
    id: "baris_panas",
    title: "Baris panas: 300 update beruntun, hapus+sisip ulang kunci sama, ubah kunci, sisip+hapus dalam satu transaksi",
    async run() {
      const ctx = await setupJob({})
      for (let k = 1; k <= 300; k++) await updateRows(srcEng, SRC_DB, "kt_items", [1], { qty: k, note: `v${k}` })
      if (srcEng === "mg") {
        const s = (await mongo()).startSession()
        try {
          await s.withTransaction(async () => {
            const coll = (await mongo()).db(SRC_DB).collection("kt_items")
            await coll.deleteOne({ _id: new Int32(2) as any }, { session: s })
            await coll.insertOne(toDoc(item(2, { name: "lahir-kembali", qty: 2 })), { session: s })
            await coll.insertOne(toDoc(item(800_001)), { session: s })
            await coll.deleteOne({ _id: new Int32(800_001) as any }, { session: s })
            await coll.deleteOne({ _id: new Int32(3) as any }, { session: s })
            await coll.insertOne(toDoc(item(300_003, { name: "kunci-pindah" })), { session: s })
          })
        } finally {
          await s.endSession()
        }
      } else {
        const p = (n: number) => (srcEng === "pg" ? `$${n}` : srcEng === "sql" ? `@p${n}` : "?")
        const body = async (c: any) => {
          await c.query(`DELETE FROM kt_items WHERE id = 2`)
          await c.query(`INSERT INTO kt_items (id, name, qty) VALUES (2, 'lahir-kembali', 2)`)
          await c.query(`INSERT INTO kt_items (id, name) VALUES (800001, 'sementara')`)
          await c.query(`DELETE FROM kt_items WHERE id = 800001`)
          await c.query(`UPDATE kt_items SET id = 300003, name = ${p(1)} WHERE id = 3`, ["kunci-pindah"])
        }
        if (srcEng === "pg") await pgDo(SRC_DB, async (c) => { await c.query("BEGIN"); await body(c); await c.query("COMMIT") })
        else if (srcEng === "sql")
          await msDo(SRC_DB, async (pool) => {
            const tr = pool.transaction()
            await tr.begin()
            await body({
              query: (q: string, v: unknown[] = []) => {
                const req = tr.request()
                v.forEach((x, i) => msBind(req, `p${i + 1}`, x))
                return req.query(q)
              },
            })
            await tr.commit()
          })
        else if (srcEng === "ora")
          await oraDo(SRC_DB, async (c) => {
            await body({ query: (q: string, v: unknown[] = []) => c.execute(toOracleSql(q), v as oracledb.BindParameters) })
            await c.commit()
          })
        else await myDo(SRC_DB, async (c) => { await c.beginTransaction(); await body(c); await c.commit() })
      }
      const r = await waitSame("kt_items", ITEM_COLS, 120_000)
      const h = await health(ctx.jobId)
      return judge(r.ok, h, r.ok ? "urutan perubahan benar" : "hasil akhir berbeda", { r })
    },
  },
  {
    id: "kredensial_diganti",
    title: "Password user sumber diganti saat CDC; koneksi diperbarui lalu job dilanjutkan",
    applies: () => (srcEng === "mg" ? "user MongoDB di cluster bersama tidak boleh diubah" : null),
    async run() {
      if (srcEng === "ora") return oraCredentialScenario()
      const user = srcEng === "sql" ? `rm_kt_${tag}_u` : `mx_kt_${tag}_u`
      const pw1 = randomBytes(12).toString("hex")
      const pw2 = randomBytes(12).toString("hex")
      extraSecrets.push(pw1, pw2)
      const ctx = await setupJob({
        srcCreds: { user, password: pw1 },
        beforeConn: async () => {
          if (srcEng === "pg") {
            await sql("pg", "postgres", `DROP ROLE IF EXISTS ${user}`).catch(() => {})
            await pgDo("postgres", (c) => c.query(`CREATE ROLE ${user} LOGIN REPLICATION PASSWORD '${pw1}'`), { superuser: true })
            await pgDo(SRC_DB, async (c) => {
              await c.query(`GRANT ALL ON SCHEMA public TO ${user}`)
              await c.query(`ALTER TABLE kt_items OWNER TO ${user}`)
              await c.query(`ALTER TABLE kt_logs OWNER TO ${user}`)
              await c.query(`GRANT CREATE ON DATABASE ${SRC_DB} TO ${user}`)
              await c.query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${S.pgUser}`)
            }, { superuser: true })
          } else if (srcEng === "sql") {
            // login baru dengan hak minimum pembaca CDC (seperti rm_cdc)
            await msDo("master", async (p) => {
              await p.request().query(`IF SUSER_ID('${user}') IS NOT NULL DROP LOGIN [${user}]`)
              await p.request().query(`CREATE LOGIN [${user}] WITH PASSWORD = '${pw1}', CHECK_POLICY = OFF`)
            })
            await msDo(SRC_DB, async (p) => {
              for (const q of [`CREATE USER [${user}] FOR LOGIN [${user}]`, `ALTER ROLE db_datareader ADD MEMBER [${user}]`, `GRANT VIEW DATABASE STATE TO [${user}]`, `GRANT VIEW DEFINITION TO [${user}]`, `GRANT SELECT ON SCHEMA::cdc TO [${user}]`])
                await p.request().query(q)
            })
          } else {
            await sql("my", "mysql", `DROP USER IF EXISTS '${user}'@'%'`)
            await sql("my", "mysql", `CREATE USER '${user}'@'%' IDENTIFIED BY '${pw1}'`)
            await sql("my", "mysql", `GRANT ALL ON \`${SRC_DB}\`.* TO '${user}'@'%'`)
            await sql("my", "mysql", `GRANT REPLICATION SLAVE, REPLICATION CLIENT, RELOAD, PROCESS ON *.* TO '${user}'@'%'`)
          }
        },
      })
      try {
        await churn(10, "sblm-pw")
        if (srcEng === "pg") {
          await pgDo("postgres", (c) => c.query(`ALTER ROLE ${user} PASSWORD '${pw2}'`), { superuser: true })
          await pgDo("postgres", (c) => c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1`, [user]), { superuser: true })
        } else if (srcEng === "sql") {
          await msDo("master", async (p) => {
            await p.request().query(`ALTER LOGIN [${user}] WITH PASSWORD = '${pw2}'`)
            const r = await p.request().query(`SELECT session_id FROM sys.dm_exec_sessions WHERE login_name = N'${user}'`)
            for (const x of r.recordset) await p.request().query(`KILL ${Number(x.session_id)}`).catch(() => {})
          })
        } else {
          await sql("my", "mysql", `ALTER USER '${user}'@'%' IDENTIFIED BY '${pw2}'`)
          const rows = await sql("my", "mysql", `SELECT ID FROM information_schema.PROCESSLIST WHERE USER = ?`, [user])
          for (const r of rows) await sql("my", "mysql", `KILL ${Number(r.ID)}`).catch(() => {})
        }
        await churn(10, "stlh-pw")
        // tunggu aplikasi menyadari & menandai (gagal / mencoba ulang dengan pesan autentikasi)
        let seen: Health | null = null
        try {
          seen = await waitFor("job menandai masalah autentikasi", 180_000, async () => {
            const h = await health(ctx.jobId)
            const txt = `${h.error ?? ""} ${h.warnLogs.join(" ")}`
            return /password|auth|access denied|login failed|otentikasi|autentikasi|kredensial/i.test(txt) ? h : null
          }, 3000)
        } catch {
          seen = null
        }
        // operator memperbarui password koneksi lalu menekan Lanjutkan
        await api("PUT", `/api/connections/${ctx.ids.src}`, connBody(srcEng, "src", SRC_DB, { user, password: pw2 }))
        const st = (await jobDetail(ctx.jobId)).job.status
        if (st === "failed" || st === "paused") await api("POST", `/api/jobs/${ctx.jobId}/resume`).catch(() => {})
        const r = await waitSame("kt_items", ITEM_COLS, 6 * 60_000)
        const h = await health(ctx.jobId)
        if (!seen) return { verdict: r.ok ? "GAGAL" : "GAGAL", note: `job tidak menandai masalah autentikasi dalam 3 menit (status ${h.status}); ${r.ok ? "data akhirnya sama" : "data tidak sama"}`, details: { r, job: h } }
        return judge(r.ok, h, r.ok ? "masalah autentikasi ditandai jelas; setelah password diperbarui job menyusul tanpa hilang" : "setelah password diperbarui job tidak menyusul", { r, seen })
      } finally {
        // user dibersihkan setelah teardown (koneksi job harus sudah tutup)
        cleanupUser = async () => {
          if (srcEng === "pg") {
            await pgDo("postgres", (c) => c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1`, [user]), { superuser: true }).catch(() => {})
            await dropDb("pg", SRC_DB).catch(() => {})
            await pgDo("postgres", (c) => c.query(`DROP ROLE IF EXISTS ${user}`), { superuser: true }).catch(() => {})
          } else if (srcEng === "sql") {
            await msDo("master", async (p) => {
              const r = await p.request().query(`SELECT session_id FROM sys.dm_exec_sessions WHERE login_name = N'${user}'`)
              for (const x of r.recordset) await p.request().query(`KILL ${Number(x.session_id)}`).catch(() => {})
              await p.request().query(`IF SUSER_ID('${user}') IS NOT NULL DROP LOGIN [${user}]`)
            }).catch(() => {})
          } else await sql("my", "mysql", `DROP USER IF EXISTS '${user}'@'%'`).catch(() => {})
        }
      }
    },
  },
  {
    id: "log_hilang_saat_jeda",
    title: "Saat job dijeda, log perubahan sumber hilang (slot di-drop / binlog di-purge); lalu job dilanjutkan",
    applies: () => (srcEng === "mg" ? "oplog cluster bersama tidak boleh diperkecil/diubah" : null),
    async run() {
      const ctx = await setupJob({})
      await api("POST", `/api/jobs/${ctx.jobId}/pause`)
      await waitFor("job dijeda", 120_000, async () => (await jobDetail(ctx.jobId)).job.status === "paused")
      const lostIds = newIds(15)
      await insertRows(srcEng, SRC_DB, "kt_items", lostIds.map((i) => item(i, { name: "hilang-saat-jeda" })))
      if (srcEng === "pg") await sql("pg", "postgres", `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND NOT active`, [SRC_DB])
      else if (srcEng === "sql") {
        // yang dilakukan job cleanup CDC saat retensi lewat: perubahan di bawah low water mark dihapus dari tabel _CT
        await sleep(8000) // sisipan di atas sudah dipindai job capture
        await msDo(SRC_DB, async (p) => {
          const r = await p.request().query(`SELECT capture_instance AS ci FROM cdc.change_tables`)
          for (const x of r.recordset)
            await p.request().query(`DECLARE @lw binary(10) = sys.fn_cdc_get_max_lsn(); EXEC sys.sp_cdc_cleanup_change_table @capture_instance = N'${x.ci}', @low_water_mark = @lw, @threshold = 1000000`)
        })
      } else if (srcEng === "ora") {
        // redo online ditimpa (ganti log melewati semua grup) lalu semua archived log dihapus (RMAN)
        oraRoot(`ALTER SYSTEM SWITCH LOGFILE;\nALTER SYSTEM SWITCH LOGFILE;\nALTER SYSTEM SWITCH LOGFILE;\nALTER SYSTEM SWITCH LOGFILE;\nALTER SYSTEM ARCHIVE LOG CURRENT;\n`)
        execFileSync("bash", [oraScript, "bersihkan-arsip", "0"], { stdio: "ignore" })
      } else {
        await sql("my", "mysql", `FLUSH BINARY LOGS`)
        const [last] = (await sql("my", "mysql", `SHOW BINARY LOGS`)).slice(-1)
        await sql("my", "mysql", `PURGE BINARY LOGS TO '${last.Log_name}'`)
      }
      await api("POST", `/api/jobs/${ctx.jobId}/resume`)
      await sleep(20_000)
      await churn(10, "stlh-hilang")
      const r = await waitSame("kt_items", ITEM_COLS, 60_000)
      const h = await health(ctx.jobId)
      if (r.ok) return { verdict: "LOLOS", note: "aplikasi memulihkan diri (snapshot ulang) tanpa kehilangan data", details: { r, job: h } }
      // perubahan yang hilang dari log tidak mungkin diambil lagi: yang benar adalah berhenti dengan pesan jelas
      if (h.status === "failed" && h.error) return { verdict: "TERTANGANI", note: `job berhenti dengan pesan: ${h.error}`, details: { r, job: h } }
      return judge(false, h, `job lanjut tanpa ${(r.cmp as any)?.missing ?? "?"} baris yang ditulis saat jeda`, { r })
    },
  },
  {
    id: "nilai_ekstrem",
    title: "Nilai ekstrem/aneh khas mesin sumber (snapshot dan CDC)",
    async run() {
      const extremes = (base: number): Row[] => {
        if (srcEng === "pg")
          return [
            item(base + 1, { updated_at: "infinity" }),
            item(base + 2, { updated_at: "-infinity" }),
            item(base + 3, { price: "NaN" }),
            item(base + 4, { updated_at: "0001-01-01 00:00:00", qty: -2147483648 }),
            item(base + 5, { updated_at: "9999-12-31 23:59:59.999999", price: "9999999999.99" }),
            item(base + 6, { name: "émoji 👩‍👩‍👧 ​  'kutip\" \\ ;--", note: "x".repeat(3_000_000) }),
            item(base + 7, { name: "", note: "" }),
          ]
        if (srcEng === "ora")
          return [
            item(base + 1, { updated_at: "0001-01-01 00:00:00" }),
            item(base + 2, { updated_at: "9999-12-31 23:59:59.999999" }),
            item(base + 3, { price: "-9999999999.99", qty: -2147483648 }),
            item(base + 4, { price: "0.01", qty: 2147483647 }),
            item(base + 5, { name: "ꦲꦏ꧀ꦱꦫ 👩‍👩‍👧 'kutip\" \\ ;-- \t\r\n", note: "😀".repeat(400) }),
            item(base + 6, { name: "émoji 👩‍👩‍👧 ​  'kutip\" \\ ;--", note: "x".repeat(400) }),
            item(base + 7, { name: "", note: "" }),
          ]
        if (srcEng === "sql")
          return [
            item(base + 1, { updated_at: "0001-01-01 00:00:00" }),
            item(base + 2, { updated_at: "9999-12-31 23:59:59.999999" }),
            item(base + 3, { price: "-9999999999.99", qty: -2147483648 }),
            item(base + 4, { price: "0.01", qty: 2147483647 }),
            item(base + 5, { name: "ꦲꦏ꧀ꦱꦫ 👩‍👩‍👧 nul\u0000di-tengah 'kutip\" \\ ;-- \t\r\n", note: "😀".repeat(400) }),
            item(base + 6, { name: "émoji 👩‍👩‍👧 ​  'kutip\" \\ ;--", note: "x".repeat(3_000_000) }),
            item(base + 7, { name: "", note: "" }),
          ]
        if (srcEng === "my")
          return [
            item(base + 1, { updated_at: "0000-00-00 00:00:00" }),
            item(base + 2, { updated_at: "2021-02-00 00:00:00" }),
            item(base + 3, { name: "nul\u0000di-tengah" }),
            item(base + 4, { updated_at: "1000-01-01 00:00:00", qty: -2147483648 }),
            item(base + 5, { updated_at: "9999-12-31 23:59:59.999999", price: "9999999999.99" }),
            item(base + 6, { name: "émoji 👩‍👩‍👧 ​  'kutip\" \\ ;--", note: "x".repeat(3_000_000) }),
            item(base + 7, { name: "", note: "" }),
          ]
        return [
          item(base + 1, { qty: "tiga" }),
          item(base + 2, { price: 12.5 }),
          item(base + 3, { name: { depan: "Budi", belakang: "S" } }),
          item(base + 4, { note: ["a", "b"] }),
          item(base + 5, { updated_at: "bukan tanggal" }),
          item(base + 6, { name: "émoji 👩‍👩‍👧 ​  'kutip\" \\ ;--", note: "x".repeat(3_000_000) }),
          item(base + 7, { name: "", note: "" }),
        ]
      }
      const insertLoose = async (rows: Row[]) => {
        if (srcEng === "my")
          await myDo(SRC_DB, async (c) => {
            await c.query(`SET SESSION sql_mode = ''`)
            for (const r of rows) await c.query(`INSERT INTO kt_items (${ITEM_COLS.join(",")}) VALUES (?,?,?,?,?,?)`, ITEM_COLS.map((k) => r[k]))
          })
        else for (const r of rows) await insertRows(srcEng, SRC_DB, "kt_items", [r], false).catch((e) => say(`sumber menolak ${r.id}: ${e.message.slice(0, 120)}`))
      }
      const ctx = await setupJob({ beforeConn: () => insertLoose(extremes(700_000)) })
      await insertLoose(extremes(710_000))
      await sleep(15_000)
      const ids = [...range(700_001, 7), ...range(710_001, 7)]
      const src = new Map((await readAll(srcEng, SRC_DB, "kt_items")).map((s) => [keyOf(s[srcKey]), s]))
      const tgt = new Map((await readAll(tgtEng, TGT_DB, "kt_items")).map((t) => [keyOf(t[tgtKey]), t]))
      const h = await health(ctx.jobId)
      const errs = (await api("GET", `/api/jobs/${ctx.jobId}/errors?limit=100`)).errors as any[]
      const errKeys = new Set(errs.map((e) => JSON.stringify(e.payload ?? {}).match(/"(?:_id|id|ID)":\s*"?(\d+)/)?.[1]).filter(Boolean))
      const rows: Row[] = []
      let bad = 0
      for (const id of ids) {
        const s = src.get(String(id))
        if (!s) continue
        const t = tgt.get(String(id))
        const diffs = t ? ITEM_COLS.filter((c) => c !== "id" && !sameVal(c, canon(c, s[c]), canon(c, tv(t, c)))).map((c) => ({ kolom: c, sumber: canon(c, s[c]).slice(0, 60), target: canon(c, tv(t, c)).slice(0, 60) })) : []
        const state = !t ? (errKeys.has(String(id)) ? "error record" : "HILANG tanpa error") : diffs.length ? "BEDA" : "sama"
        if (state === "HILANG tanpa error" || state === "BEDA") bad++
        rows.push({ id, fase: id < 710_000 ? "snapshot" : "cdc", state, diffs })
      }
      // baris normal di tabel yang sama tidak boleh ikut terdampak nilai ekstrem
      let normalBad = 0
      for (const [k, sRow] of src) {
        if (ids.includes(Number(k))) continue
        const t = tgt.get(k)
        if (!t || ITEM_COLS.some((c) => c !== "id" && !sameVal(c, canon(c, sRow[c]), canon(c, tv(t, c))))) normalBad++
      }
      return {
        verdict: bad || normalBad ? "GAGAL" : h.status === "failed" ? "TERTANGANI" : "LOLOS",
        note: `${rows.filter((x) => x.state === "sama").length} sama, ${rows.filter((x) => x.state === "error record").length} error record, ${bad} beda/hilang tanpa error; ${normalBad} baris normal ikut gagal; job ${h.status}`,
        details: { rows, normalBad, job: h },
      }
    },
  },
  {
    id: "tanpa_kunci_primer",
    title: "Tabel tanpa primary key ikut dipilih; sumber melakukan UPDATE/DELETE saat CDC",
    applies: () => (srcEng === "mg" ? "koleksi MongoDB selalu punya _id" : null),
    async run() {
      let ctx: Ctx
      try {
        ctx = await setupJob({
          tables: ["kt_items", "kt_nopk"],
          beforeConn: async () => {
            await sql(srcEng as "pg" | "my", SRC_DB, `CREATE TABLE kt_nopk (a int, b varchar(50))`)
            await sql(srcEng as "pg" | "my", SRC_DB, `INSERT INTO kt_nopk VALUES (1,'satu'),(2,'dua'),(2,'dua'),(3,'tiga')`)
            if (srcEng === "ora") await oraSupp("kt_nopk", "ALL")
            if (srcEng === "sql") await msCdcEnable("kt_nopk")
          },
        })
      } catch (err) {
        const pe = (err as any).planErrors
        if (pe) return { verdict: "TERTANGANI", note: `rencana menolak tabel tanpa PK: ${JSON.stringify(pe).slice(0, 300)}` }
        if (/job gagal/.test((err as Error).message)) {
          // job menolak berjalan: aplikasi sumber tetap harus bisa UPDATE/DELETE (tidak boleh ada publikasi yang tertinggal)
          try {
            await sql(srcEng as "pg" | "my", SRC_DB, `UPDATE kt_nopk SET b = 'DUA' WHERE a = 2`)
            await sql(srcEng as "pg" | "my", SRC_DB, `DELETE FROM kt_nopk WHERE a = 3`)
          } catch (e2) {
            return { verdict: "GAGAL", note: `job gagal dan aplikasi sumber tidak bisa UPDATE/DELETE: ${(e2 as Error).message}` }
          }
          return { verdict: "TERTANGANI", note: `job menolak dengan pesan jelas; UPDATE/DELETE di sumber tetap jalan. Pesan: ${(err as Error).message.slice(0, 300)}` }
        }
        throw err
      }
      // aplikasi sumber tetap harus bisa UPDATE/DELETE (publikasi PG tanpa replica identity menolak UPDATE!)
      let sourceBroken: string | null = null
      try {
        await sql(srcEng as "pg" | "my", SRC_DB, `UPDATE kt_nopk SET b = 'DUA' WHERE a = 2`)
        await sql(srcEng as "pg" | "my", SRC_DB, `DELETE FROM kt_nopk WHERE a = 3`)
        await sql(srcEng as "pg" | "my", SRC_DB, `INSERT INTO kt_nopk VALUES (4,'empat')`)
      } catch (err) {
        sourceBroken = (err as Error).message
      }
      await churn(5, "nopk")
      await sleep(10_000)
      const s = (await readAll(srcEng, SRC_DB, "kt_nopk")).map((r) => `${r.a}|${r.b}`).sort()
      const t = (await readAll(tgtEng, TGT_DB, "kt_nopk").catch(() => [])).map((r) => `${r.a}|${r.b}`).sort()
      const same = JSON.stringify(s) === JSON.stringify(t)
      const items = await waitSame("kt_items", ITEM_COLS, 60_000)
      const h = await health(ctx.jobId)
      if (sourceBroken) return { verdict: "GAGAL", note: `aplikasi sumber tidak bisa UPDATE/DELETE setelah job dimulai: ${sourceBroken}`, details: { job: h } }
      return judge(same && items.ok, h, same ? "isi tabel tanpa PK sama (multiset)" : `isi tabel tanpa PK beda: sumber ${JSON.stringify(s)}, target ${JSON.stringify(t)}`, { items })
    },
  },
]
let cleanupUser: (() => Promise<void>) | null = null

// ───────────────────────── jalankan ─────────────────────────
const outFile = path.join(outDir, `${arah}${ORA21 ? "-21c" : ""}.json`)
const results: Record<string, Row> = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")).scenarios ?? {} : {}
function save() {
  writeFileSync(outFile, JSON.stringify(redactDeep({ arah, sumber: ENG_NAME[srcEng], target: ENG_NAME[tgtEng], updatedAt: new Date().toISOString(), scenarios: results }), null, 2))
}

async function main() {
  const want = (process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : "all").split(",")
  const list = scenarios.filter((s) => want.includes("all") || want.includes(s.id))
  if (!list.length) throw new Error(`skenario tidak dikenal; pilihan: ${scenarios.map((s) => s.id).join(", ")}`)
  await login()
  const active = (await api("GET", "/api/jobs?status=running,queued,paused")).jobs
  if (active.length) throw new Error(`ada job lain aktif: ${active.map((j: any) => j.name).join(", ")}`)
  for (const s of list) {
    current = s.id
    const skip = s.applies?.()
    if (skip) {
      results[s.id] = { title: s.title, verdict: "LEWAT", note: skip }
      say(`LEWAT: ${skip}`)
      save()
      continue
    }
    say(`mulai: ${s.title}`)
    const started = Date.now()
    // QA Q4: restart otomatis systemd (Restart=always) menyamarkan proses API yang MATI karena galat tak tertangani.
    // PID dicatat sebelum dan sesudah; berubah tanpa killApi() berarti proses mati → skenario GAGAL.
    apiKilledOnPurpose = false
    const pidBefore = apiPid()
    let out: Outcome
    try {
      out = await s.run()
    } catch (err) {
      let h: unknown = null
      if (live?.jobId) h = await health(live.jobId).catch(() => null)
      out = { verdict: "GAGAL", note: `skenario error: ${redact((err as Error).message).slice(0, 600)}`, details: { job: h } }
    }
    const notes = await teardown(live).catch((e) => [`teardown: ${e.message}`])
    if (cleanupUser) {
      await cleanupUser()
      cleanupUser = null
    }
    if (notes.length && out.verdict === "LOLOS") out = { ...out, verdict: "GAGAL", note: `${out.note}; pembersihan bermasalah: ${notes.join("; ")}` }
    const pidAfter = apiPid()
    if (!apiKilledOnPurpose && pidBefore && pidAfter !== pidBefore)
      out = { ...out, verdict: "GAGAL", note: `PROSES API MATI tanpa disengaja (PID ${pidBefore} → ${pidAfter || "tidak jalan"}); ${out.note}` }
    results[s.id] = { title: s.title, verdict: out.verdict, note: out.note, seconds: Math.round((Date.now() - started) / 1000), teardown: notes, details: out.details }
    save()
    say(`${out.verdict}: ${redact(out.note).slice(0, 400)}`)
  }
  current = "-"
  const counts = Object.values(results).reduce((a: Row, r: any) => ((a[r.verdict] = (a[r.verdict] ?? 0) + 1), a), {})
  say(`ringkasan ${arah}: ${JSON.stringify(counts)}`)
}

main()
  .catch((err) => {
    console.error(redact(`GAGAL: ${(err as Error).stack ?? err}`))
    process.exitCode = 1
  })
  .finally(async () => {
    await mongoCut(false)
    await mongoClient?.close().catch(() => {})
  })
