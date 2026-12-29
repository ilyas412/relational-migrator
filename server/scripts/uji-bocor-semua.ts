// Uji kebocoran lanjutan (laporan/stabilitas, "Yang tidak diuji"): lima job snapshot+CDC sekaligus di rm-api
// produksi (127.0.0.1:4000), masing-masing dari sumber berbeda (PostgreSQL, MySQL, MongoDB, Oracle, SQL Server) ke
// PostgreSQL, selama DURASI menit (bawaan 180) dengan sumber terus ditulis. rm-web (:3000) ikut dibebani seperti browser
// yang membuka halaman monitoring: daftar job, detail job, dan API lewat penerus /api milik rm-web, tiap 10 dtk.
// Tiap 10 dtk sampel: RSS dan fd rm-api, RSS rm-web (proses utama + anaknya), koneksi PostgreSQL per database, slot.
// Tiap JEDA_MENIT semua job dijeda lalu dilanjutkan: saat dijeda fd dan koneksi harus turun ke dasar. Di akhir tiap
// target dibandingkan dengan sumbernya (jumlah, jumlah id, jumlah qty), semua job/koneksi/database uji dihapus, slot
// harus hilang. Kredensial dari ~/rahasia.txt, ~/oracle-rm.env, ~/sqlserver-rm.env, ~/mongo-rm.uri; tidak dicetak.
//
//   npx tsx scripts/uji-bocor-semua.ts [durasi_menit=180] [jeda_menit=30] [--sumber=pg,my,mg,ora,sql] [--keluaran=bocor-semua]
//   npx tsx scripts/uji-bocor-semua.ts bersih      # hanya membersihkan sisa run yang terputus
//   Siklus jeda hanya jalan bila jeda_menit < durasi_menit - 2 (uji singkat: mis. `5 2`). Sampel RSS/fd selalu dari
//   proses systemd rm-api/rm-web. Untuk instans uji: UJI_API, UJI_WEB (alamat) dan UJI_PID_API, UJI_PID_WEB (PID proses
//   yang diukur), UJI_META_DB (database metadata instans itu), mis. UJI_API=http://127.0.0.1:4700
//   UJI_WEB=http://127.0.0.1:3700 UJI_PID_API=… UJI_PID_WEB=… UJI_META_DB=rm_test_meta
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import os from "node:os"
import path from "node:path"
import pg from "pg"
import mysql from "mysql2/promise"
import { MongoClient } from "mongodb"
import oracledb from "oracledb"
import mssql from "mssql"

type Key = "pg" | "my" | "mg" | "ora" | "sql"
const args = process.argv.slice(2)
const BERSIH = args[0] === "bersih"
const num = args.filter((a) => !a.startsWith("--") && a !== "bersih")
const DURASI = Number(num[0] ?? 180)
const JEDA_MENIT = Number(num[1] ?? 30)
const KEYS = ((args.find((a) => a.startsWith("--sumber="))?.slice(9) ?? "pg,my,mg,ora,sql").split(",") as Key[])
const OUT = path.resolve(import.meta.dirname, "../../laporan/stabilitas/hasil", `${args.find((a) => a.startsWith("--keluaran="))?.slice(11) ?? "bocor-semua"}.json`)
const API = process.env.UJI_API ?? "http://127.0.0.1:4000"
const WEB = process.env.UJI_WEB ?? "http://127.0.0.1:3000"
const API_PORT = new URL(API).port
// koneksi ke database metadata ikut dihitung; instans uji memakai database metadata sendiri
const META_DB = process.env.UJI_META_DB ?? "universal_migrator"
// angka memori instans lain tidak boleh diam-diam diambil dari proses produksi
if (!BERSIH && ((process.env.UJI_API && !process.env.UJI_PID_API) || (process.env.UJI_WEB && !process.env.UJI_PID_WEB))) {
  throw new Error("UJI_API/UJI_WEB butuh UJI_PID_API/UJI_PID_WEB (PID proses yang diukur)")
}
if (!BERSIH && process.env.UJI_API && !process.env.UJI_META_DB) {
  throw new Error("UJI_API butuh UJI_META_DB (database metadata instans itu, mis. rm_test_meta)")
}
const PREFIX = "bocor5"

// ───────────── kredensial (tidak pernah dicetak) ─────────────
const home = os.homedir()
const rahasia = readFileSync(path.join(home, "rahasia.txt"), "utf8")
const secret = (k: string) => {
  const line = rahasia.split("\n").find((l) => l.startsWith(`${k}=`))
  if (!line) throw new Error(`kunci ${k} tidak ada di ~/rahasia.txt`)
  return line.slice(k.length + 1).trim()
}
const envOf = (file: string) => {
  const raw = readFileSync(path.join(home, file), "utf8")
  return (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(raw)?.[1]?.trim() ?? ""
}
const S = {
  pgSuper: secret("postgres_superuser"),
  pgSuperPass: secret("postgres_superuser_password"),
  myRoot: secret("mysql_root_password").split(/\s+/)[0],
  email: secret("app_admin_email"),
  pass: secret("app_admin_password"),
}
const oenv = envOf("oracle-rm.env")
const ORA = { system: oenv("ORACLE_PASSWORD"), cdc: oenv("RM_CDC_PASSWORD"), owner: "Rm" + randomBytes(9).toString("hex"), user: "RM_BOCOR5_SRC" }
const menv = envOf("sqlserver-rm.env")
const MS = { sa: menv("MSSQL_SA_PASSWORD"), cdc: menv("RM_CDC_PASSWORD"), db: "rm_bocor5_src" }
const mongoUri = readFileSync(path.join(home, "mongo-rm.uri"), "utf8").trim()
const mm = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@([^/?]*)(.*)$/.exec(mongoUri)
if (!mm) throw new Error("format ~/mongo-rm.uri tidak dikenali")
const MG = { user: decodeURIComponent(mm[2].split(":")[0]), pass: decodeURIComponent(mm[2].split(":")[1] ?? ""), uriNoCred: mm[1] + mm[3] + mm[4], host: mm[3].split(",")[0].split(":")[0], db: "rm_mx_bocor5_src" }
const secrets = [S.pgSuperPass, S.myRoot, S.pass, ORA.system, ORA.cdc, ORA.owner, MS.sa, MS.cdc, MG.pass, mongoUri].filter((v) => v.length >= 4)
const redact = (s: string) => secrets.reduce((a, v) => a.split(v).join("***"), s.replace(/(mongodb(?:\+srv)?:\/\/)[^@/\s]+@/g, "$1***@"))
const t0 = Date.now()
const say = (m: string) => console.log(redact(`${new Date().toISOString().slice(11, 19)} +${Math.round((Date.now() - t0) / 60000)}m ${m}`))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
oracledb.fetchAsString = [oracledb.NUMBER]

// ───────────── koneksi langsung ─────────────
async function pgc(db: string) {
  const c = new pg.Client({ host: "127.0.0.1", user: S.pgSuper, password: S.pgSuperPass, database: db, application_name: "uji-bocor" })
  c.on("error", () => {})
  await c.connect()
  return c
}
async function pgDo<T>(db: string, fn: (c: pg.Client) => Promise<T>) {
  const c = await pgc(db)
  try {
    return await fn(c)
  } finally {
    await c.end().catch(() => {})
  }
}
const myc = (db?: string) => mysql.createConnection({ allowPublicKeyRetrieval: true, host: "127.0.0.1", port: 3306, user: "root", password: S.myRoot, database: db, supportBigNumbers: true, bigNumberStrings: true })
const orac = (who: "system" | "owner") => oracledb.getConnection({ user: who === "system" ? "SYSTEM" : ORA.user, password: who === "system" ? ORA.system : ORA.owner, connectString: "127.0.0.1:1521/FREEPDB1" })
const msc = (db: string) => new mssql.ConnectionPool({ server: "127.0.0.1", port: 1433, user: "sa", password: MS.sa, database: db, options: { encrypt: true, trustServerCertificate: true }, pool: { max: 2 } }).connect()
let mongoClient: MongoClient | null = null
const mongo = async () => {
  if (!mongoClient) mongoClient = await new MongoClient(mongoUri, { serverSelectionTimeoutMS: 15_000 }).connect()
  return mongoClient.db(MG.db)
}
const TGT = (k: Key) => `st_${PREFIX}_${k}_tgt`
const PG_SRC = `st_${PREFIX}_pg_src`
const MY_SRC = `st_${PREFIX}_my_src`

// ───────────── sumber: buat, tulis, hitung ─────────────
interface Src {
  awal: number
  laju: number // op/dtk
  campuran: [number, number] // batas insert, batas update (sisanya delete)
  buat(n: number): Promise<void>
  koneksi(): Record<string, unknown>
  penulis(): Promise<{ ins(id: number, qty: number): Promise<void>; upd(id: number): Promise<void>; del(id: number): Promise<void>; tutup(): Promise<void> }>
  hitung(): Promise<{ n: number; ids: string; qty: string }>
  hapus(): Promise<void>
}
const pgTable = "CREATE TABLE items (id bigint PRIMARY KEY, name varchar(100) NOT NULL, qty int NOT NULL, updated_at timestamp(6) NOT NULL)"
const SOURCES: Record<Key, Src> = {
  pg: {
    awal: 20_000, laju: 50, campuran: [0.6, 0.9],
    async buat(n) {
      await pgDo("postgres", (c) => c.query(`CREATE DATABASE ${PG_SRC}`))
      await pgDo(PG_SRC, async (c) => {
        await c.query(pgTable)
        await c.query(`INSERT INTO items SELECT g, 'item-' || g, g % 1000, now() FROM generate_series(1, ${n}) g`)
      })
    },
    koneksi: () => ({ type: "postgresql", host: "127.0.0.1", port: 5432, database: PG_SRC, username: S.pgSuper, password: S.pgSuperPass, options: {} }),
    async penulis() {
      const c = await pgc(PG_SRC)
      return {
        ins: async (id, q) => void (await c.query("INSERT INTO items VALUES ($1, $2, $3, now())", [id, `item-${id}`, q])),
        upd: async (id) => void (await c.query("UPDATE items SET qty = qty + 1, updated_at = now() WHERE id = $1", [id])),
        del: async (id) => void (await c.query("DELETE FROM items WHERE id = $1", [id])),
        tutup: () => c.end(),
      }
    },
    hitung: () => pgDo(PG_SRC, async (c) => (await c.query("SELECT count(*)::int AS n, coalesce(sum(id),0)::text AS ids, coalesce(sum(qty),0)::text AS qty FROM items")).rows[0]),
    hapus: () => dropPg(PG_SRC),
  },
  my: {
    awal: 20_000, laju: 50, campuran: [0.6, 0.9],
    async buat(n) {
      const c = await myc()
      try {
        await c.query(`CREATE DATABASE \`${MY_SRC}\``)
        await c.query(`USE \`${MY_SRC}\``)
        await c.query("CREATE TABLE items (id bigint PRIMARY KEY, name varchar(100) NOT NULL, qty int NOT NULL, updated_at datetime(6) NOT NULL)")
        await c.query("SET SESSION cte_max_recursion_depth = 1000000")
        await c.query(`INSERT INTO items WITH RECURSIVE g(r) AS (SELECT 1 UNION ALL SELECT r + 1 FROM g WHERE r < ${n}) SELECT r, CONCAT('item-', r), r % 1000, NOW(6) FROM g`)
      } finally {
        await c.end()
      }
    },
    koneksi: () => ({ type: "mysql", host: "127.0.0.1", port: 3306, database: MY_SRC, username: "root", password: S.myRoot, options: {} }),
    async penulis() {
      const c = await myc(MY_SRC)
      c.on("error", () => {})
      return {
        ins: async (id, q) => void (await c.query("INSERT INTO items VALUES (?, ?, ?, NOW(6))", [id, `item-${id}`, q])),
        upd: async (id) => void (await c.query("UPDATE items SET qty = qty + 1, updated_at = NOW(6) WHERE id = ?", [id])),
        del: async (id) => void (await c.query("DELETE FROM items WHERE id = ?", [id])),
        tutup: () => c.end(),
      }
    },
    async hitung() {
      const c = await myc(MY_SRC)
      try {
        const [rows] = await c.query("SELECT count(*) AS n, CAST(coalesce(sum(id),0) AS CHAR) AS ids, CAST(coalesce(sum(qty),0) AS CHAR) AS qty FROM items")
        const r = (rows as any[])[0]
        return { n: Number(r.n), ids: String(r.ids), qty: String(r.qty) }
      } finally {
        await c.end()
      }
    },
    async hapus() {
      const c = await myc()
      await c.query(`DROP DATABASE IF EXISTS \`${MY_SRC}\``).finally(() => c.end())
    },
  },
  // cluster MongoDB bersama: tiap perintah tulis ±300–700 ms dan koleksi dibatasi 20 rb dokumen, jadi kecil dan pelan
  mg: {
    awal: 2_000, laju: 2, campuran: [0.4, 0.7],
    async buat(n) {
      const col = (await mongo()).collection<any>("items")
      for (let a = 1; a <= n; a += 1000)
        await col.insertMany(Array.from({ length: Math.min(1000, n - a + 1) }, (_, k) => ({ _id: a + k, name: `item-${a + k}`, qty: (a + k) % 1000, updated_at: new Date() })), { ordered: false })
    },
    koneksi: () => ({ type: "mongodb", host: MG.host, port: 27017, database: MG.db, username: MG.user, password: MG.pass, options: { uri: MG.uriNoCred } }),
    async penulis() {
      const col = (await mongo()).collection<any>("items")
      return {
        ins: async (id, q) => void (await col.insertOne({ _id: id, name: `item-${id}`, qty: q, updated_at: new Date() })),
        upd: async (id) => void (await col.updateOne({ _id: id }, { $inc: { qty: 1 }, $set: { updated_at: new Date() } })),
        del: async (id) => void (await col.deleteOne({ _id: id })),
        tutup: async () => {},
      }
    },
    async hitung() {
      const [r] = await (await mongo()).collection("items").aggregate([{ $group: { _id: null, n: { $sum: 1 }, ids: { $sum: "$_id" }, qty: { $sum: "$qty" } } }]).toArray()
      return { n: r?.n ?? 0, ids: String(r?.ids ?? 0), qty: String(r?.qty ?? 0) }
    },
    hapus: async () => void (await (await mongo()).dropDatabase()),
  },
  ora: {
    awal: 20_000, laju: 20, campuran: [0.6, 0.9],
    async buat(n) {
      await dropOracle()
      const sys = await orac("system")
      try {
        await sys.execute(`CREATE USER ${ORA.user} IDENTIFIED BY "${ORA.owner}" QUOTA UNLIMITED ON USERS`)
        await sys.execute(`GRANT CREATE SESSION, CREATE TABLE TO ${ORA.user}`)
      } finally {
        await sys.close()
      }
      const c = await orac("owner")
      try {
        await c.execute("CREATE TABLE ITEMS (ID NUMBER(12) PRIMARY KEY, NAME VARCHAR2(100 CHAR) NOT NULL, QTY NUMBER(10) NOT NULL, UPDATED_AT TIMESTAMP(6) NOT NULL)")
        await c.execute(`INSERT INTO ITEMS SELECT LEVEL, 'item-' || LEVEL, MOD(LEVEL, 1000), SYSTIMESTAMP FROM dual CONNECT BY LEVEL <= ${n}`)
        await c.commit()
      } finally {
        await c.close()
      }
      const s2 = await orac("system")
      await s2.execute(`ALTER TABLE ${ORA.user}.ITEMS ADD SUPPLEMENTAL LOG DATA (PRIMARY KEY) COLUMNS`).finally(() => s2.close())
    },
    koneksi: () => ({ type: "oracle", host: "127.0.0.1", port: 1521, database: "FREEPDB1", username: "C##RM_CDC", password: ORA.cdc, options: { cdbService: "FREE", schemas: [ORA.user] } }),
    async penulis() {
      const c = await orac("owner")
      const x = async (sql: string, b: unknown[]) => void (await c.execute(sql, b as any, { autoCommit: true }))
      return {
        ins: (id, q) => x("INSERT INTO ITEMS VALUES (:1, :2, :3, SYSTIMESTAMP)", [id, `item-${id}`, q]),
        upd: (id) => x("UPDATE ITEMS SET QTY = QTY + 1, UPDATED_AT = SYSTIMESTAMP WHERE ID = :1", [id]),
        del: (id) => x("DELETE FROM ITEMS WHERE ID = :1", [id]),
        tutup: () => c.close(),
      }
    },
    async hitung() {
      const c = await orac("owner")
      try {
        const r = await c.execute<[string, string, string]>("SELECT COUNT(*), TO_CHAR(NVL(SUM(ID),0)), TO_CHAR(NVL(SUM(QTY),0)) FROM ITEMS")
        const [n, ids, qty] = r.rows![0]
        return { n: Number(n), ids, qty }
      } finally {
        await c.close()
      }
    },
    hapus: () => dropOracle(),
  },
  sql: {
    awal: 20_000, laju: 20, campuran: [0.6, 0.9],
    async buat(n) {
      await dropSqlServer()
      const m = await msc("master")
      try {
        await m.request().query(`CREATE DATABASE [${MS.db}]`)
        await m.request().query(`ALTER DATABASE [${MS.db}] SET ALLOW_SNAPSHOT_ISOLATION ON`)
        await m.request().query(`ALTER DATABASE [${MS.db}] SET RECOVERY SIMPLE`)
      } finally {
        await m.close()
      }
      const p = await msc(MS.db)
      try {
        for (const q of [
          "EXEC sys.sp_cdc_enable_db",
          "CREATE USER rm_cdc FOR LOGIN rm_cdc",
          "ALTER ROLE db_datareader ADD MEMBER rm_cdc",
          "GRANT VIEW DATABASE STATE TO rm_cdc",
          "GRANT VIEW DEFINITION TO rm_cdc",
          "GRANT SELECT ON SCHEMA::cdc TO rm_cdc",
          "CREATE TABLE items (id bigint PRIMARY KEY, name nvarchar(100) NOT NULL, qty int NOT NULL, updated_at datetime2(6) NOT NULL)",
          `WITH g AS (SELECT TOP (${n}) CAST(ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS bigint) AS r FROM sys.all_columns x CROSS JOIN sys.all_columns y)
           INSERT INTO items SELECT r, CONCAT(N'item-', r), r % 1000, SYSUTCDATETIME() FROM g`,
          "EXEC sys.sp_cdc_enable_table @source_schema = N'dbo', @source_name = N'items', @role_name = NULL",
        ])
          await p.request().query(q)
      } finally {
        await p.close()
      }
    },
    koneksi: () => ({ type: "sqlserver", host: "127.0.0.1", port: 1433, database: MS.db, username: "rm_cdc", password: MS.cdc, options: { ssl: "require", schemas: ["dbo"] } }),
    async penulis() {
      const p = await msc(MS.db)
      const x = async (sql: string, id: number, q?: number) => {
        const r = p.request().input("id", mssql.BigInt, id)
        if (q !== undefined) r.input("q", mssql.Int, q).input("n", mssql.NVarChar, `item-${id}`)
        await r.query(sql)
      }
      return {
        ins: (id, q) => x("INSERT INTO items VALUES (@id, @n, @q, SYSUTCDATETIME())", id, q),
        upd: (id) => x("UPDATE items SET qty = qty + 1, updated_at = SYSUTCDATETIME() WHERE id = @id", id),
        del: (id) => x("DELETE FROM items WHERE id = @id", id),
        tutup: () => p.close(),
      }
    },
    async hitung() {
      const p = await msc(MS.db)
      try {
        const r = (await p.request().query("SELECT count(*) AS n, CAST(ISNULL(sum(id),0) AS varchar(40)) AS ids, CAST(ISNULL(sum(CAST(qty AS bigint)),0) AS varchar(40)) AS qty FROM items")).recordset[0]
        return { n: Number(r.n), ids: r.ids, qty: r.qty }
      } finally {
        await p.close()
      }
    },
    hapus: () => dropSqlServer(),
  },
}

async function dropPg(db: string) {
  await pgDo("postgres", async (c) => {
    await c.query("SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE database = $1 AND active_pid IS NOT NULL", [db])
    await sleep(300)
    await c.query("SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND NOT active", [db])
    await c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [db])
    await c.query(`DROP DATABASE IF EXISTS ${db}`)
  })
}
async function dropOracle() {
  const c = await orac("system")
  try {
    const r = await c.execute<[string]>("SELECT COUNT(*) FROM dba_users WHERE username = :u", { u: ORA.user })
    if (!Number(r.rows?.[0]?.[0])) return
    const ses = await c.execute<[string, string]>("SELECT sid, serial# FROM v$session WHERE username = :u", { u: ORA.user })
    for (const [sid, serial] of ses.rows ?? []) await c.execute(`ALTER SYSTEM KILL SESSION '${sid},${serial}' IMMEDIATE`).catch(() => {})
    await c.execute(`DROP USER ${ORA.user} CASCADE`)
  } finally {
    await c.close()
  }
}
async function dropSqlServer() {
  const m = await msc("master")
  try {
    if ((await m.request().query(`SELECT DB_ID(N'${MS.db}') AS id`)).recordset[0].id === null) return
    await m.request().query(`ALTER DATABASE [${MS.db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE`)
    await m.request().query(`DROP DATABASE [${MS.db}]`)
  } finally {
    await m.close()
  }
}

// ───────────── API ─────────────
let cookie = ""
let loginAt = 0
async function login() {
  loginAt = Date.now()
  const r = await fetch(API + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: S.email, password: S.pass }) })
  if (!r.ok) throw new Error(`login ${r.status}`)
  cookie = r.headers.get("set-cookie")!.split(";")[0]
}
async function call(base: string, method: string, p: string, body?: unknown, retried = false): Promise<any> {
  const r = await fetch(base + p, { method, headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined })
  // sesi berlaku SESSION_TTL_HOURS (bawaan 12 jam); uji lebih lama perlu login ulang
  if (r.status === 401 && !retried) {
    await login()
    return call(base, method, p, body, true)
  }
  const text = await r.text()
  if (!r.ok) throw new Error(redact(`${method} ${p} ${r.status} ${text.slice(0, 500)}`))
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
const api = (m: string, p: string, b?: unknown) => call(API, m, p, b)

// ───────────── proses ─────────────
const mainPid = (unit: string) => Number(execFileSync("systemctl", ["show", "-p", "MainPID", "--value", unit], { encoding: "utf8" }).trim())
const rssMb = (pid: number) => Math.round(Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) / 1024)
const children = (pid: number): number[] => {
  try {
    const kids = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number)
    return kids.flatMap((k) => [k, ...children(k)])
  } catch {
    return []
  }
}
/** rm-api TCP sockets by remote port (5432 PG, 3306 MySQL, 27017 MongoDB, 1521 Oracle, 1433 SQL Server, …). */
function socketsByPort(pid: number) {
  const inodes = new Set<string>()
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    try {
      const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))
      if (m) inodes.add(m[1])
    } catch {}
  }
  const out: Record<string, number> = {}
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    for (const line of readFileSync(f, "utf8").split("\n").slice(1)) {
      const c = line.trim().split(/\s+/)
      if (c.length < 10 || !inodes.has(c[9]) || c[3] === "0A") continue // 0A = LISTEN
      const port = String(parseInt(c[2].split(":")[1], 16))
      const local = String(parseInt(c[1].split(":")[1], 16))
      const key = local === API_PORT ? `masuk:${API_PORT}` : port
      out[key] = (out[key] ?? 0) + 1
    }
  }
  return out
}
function procs() {
  const a = Number(process.env.UJI_PID_API) || mainPid("rm-api")
  const w = Number(process.env.UJI_PID_WEB) || mainPid("rm-web")
  return { apiPid: a, apiRss: rssMb(a), apiFd: readdirSync(`/proc/${a}/fd`).length, apiSocket: socketsByPort(a), webPid: w, webRss: [w, ...children(w)].reduce((s, p) => s + rssMb(p), 0) }
}

const names = { job: (k: Key) => `${PREFIX}-${k}`, src: (k: Key) => `${PREFIX} sumber ${k}`, tgt: (k: Key) => `${PREFIX} target ${k}` }

/** Sisa run sebelumnya: batalkan dan hapus job, pipeline, koneksi; hapus database uji. */
async function cleanup() {
  const jobs = ((await api("GET", "/api/jobs")).jobs as any[]).filter((j) => j.name.startsWith(`${PREFIX}-`))
  for (const j of jobs) {
    if (["running", "queued", "paused"].includes(j.status)) {
      await api("POST", `/api/jobs/${j.id}/cancel`).catch(() => {})
      for (let i = 0; i < 90 && !["cancelled", "completed", "failed"].includes((await api("GET", `/api/jobs/${j.id}`)).job.status); i++) await sleep(1000)
    }
    await api("DELETE", `/api/jobs/${j.id}`).catch((e) => say(`hapus job sisa: ${e.message}`))
  }
  for (const p of ((await api("GET", "/api/pipelines")).pipelines as any[]).filter((x) => x.name.startsWith(`${PREFIX}-`)))
    await api("DELETE", `/api/pipelines/${p.id}`).catch((e) => say(`hapus pipeline sisa: ${e.message}`))
  for (const c of ((await api("GET", "/api/connections")).connections as any[]).filter((x) => x.name.startsWith(`${PREFIX} `)))
    await api("DELETE", `/api/connections/${c.id}`).catch((e) => say(`hapus koneksi sisa: ${e.message}`))
  for (const k of ["pg", "my", "mg", "ora", "sql"] as Key[]) {
    await dropPg(TGT(k)).catch((e) => say(`hapus ${TGT(k)}: ${e.message}`))
    await SOURCES[k].hapus().catch((e) => say(`hapus sumber ${k}: ${e.message}`))
  }
}

async function main() {
  await login()
  await cleanup()
  if (BERSIH) {
    await mongoClient?.close()
    return say("sisa dibersihkan")
  }
  const active = (await api("GET", "/api/jobs?status=running,queued,paused")).jobs
  if (active.length) throw new Error(`ada job aktif: ${active.map((j: any) => j.name).join(", ")}`)

  const admin = await pgc("postgres")
  const dbs = [PG_SRC, ...KEYS.map(TGT), META_DB]
  const sample = async (label: string) => {
    const { rows } = await admin.query(
      `SELECT datname, count(*)::int AS n FROM pg_stat_activity WHERE datname = ANY($1) AND application_name <> 'uji-bocor' GROUP BY 1`,
      [dbs]
    )
    const slots = (await admin.query("SELECT count(*)::int AS n, count(*) FILTER (WHERE active)::int AS aktif FROM pg_replication_slots WHERE slot_name LIKE 'rm_slot_%'")).rows[0]
    return { t: Math.round((Date.now() - t0) / 1000), label, ...procs(), pgKoneksi: Object.fromEntries(rows.map((r) => [r.datname, r.n])), slot: slots }
  }
  const dasar = await sample("dasar sebelum job")
  say(`dasar: ${JSON.stringify(dasar)}`)

  // sumber dan target
  const ids: Record<string, { job: string; pipeline: string; src: string; tgt: string }> = {}
  for (const k of KEYS) {
    const s = SOURCES[k]
    await s.buat(s.awal)
    await pgDo("postgres", (c) => c.query(`CREATE DATABASE ${TGT(k)}`))
    const src = (await api("POST", "/api/connections", { name: names.src(k), ...s.koneksi(), maxConcurrentJobs: 2 })).connection.id
    const tgt = (await api("POST", "/api/connections", { name: names.tgt(k), type: "postgresql", host: "127.0.0.1", port: 5432, database: TGT(k), username: S.pgSuper, password: S.pgSuperPass, options: {}, maxConcurrentJobs: 2 })).connection.id
    const table = k === "ora" ? `${ORA.user}.ITEMS` : k === "sql" ? "dbo.items" : k === "mg" ? `${MG.db}.items` : k === "my" ? `${MY_SRC}.items` : "public.items"
    const t = await api("POST", `/api/connections/${src}/test`)
    if (!t.ok) throw new Error(`tes koneksi sumber ${k} gagal: ${t.error}`)
    await api("GET", `/api/connections/${src}/schema?tables=${encodeURIComponent(table)}&refresh=1`)
    const draft = await api("POST", "/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: [table], targetNamespace: "public" })
    const { pipeline } = await api("POST", "/api/pipelines", { name: names.job(k), sourceConnectionId: src, targetConnectionId: tgt, definition: draft.definition })
    const { job } = await api("POST", "/api/jobs", { name: names.job(k), pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
    ids[k] = { job: job.id, pipeline: pipeline.id, src, tgt }
    say(`${k}: ${s.awal} baris awal, job dimulai`)
  }
  const detail = async (k: Key) => (await api("GET", `/api/jobs/${ids[k].job}`)).job
  for (const k of KEYS) {
    for (let i = 0; i < 600; i++) {
      const d = await detail(k)
      if (d.phase === "cdc" || d.snapshotCompletedAt) break
      if (d.status === "failed") throw new Error(`job ${k} gagal saat snapshot: ${d.error}`)
      await sleep(1000)
    }
  }
  say("semua snapshot selesai, CDC berjalan")

  // penulis per sumber
  let stop = false
  const ops: Record<string, number> = {}
  const writer = async (k: Key) => {
    const s = SOURCES[k]
    const w = await s.penulis()
    const live = Array.from({ length: s.awal }, (_, i) => i + 1)
    let next = 1_000_000
    let tick = Date.now()
    ops[k] = 0
    try {
      while (!stop) {
        const r = Math.random()
        if (r < s.campuran[0] || live.length < 100) {
          const id = next++
          await w.ins(id, id % 1000)
          live.push(id)
        } else if (r < s.campuran[1]) await w.upd(live[Math.floor(Math.random() * live.length)])
        else {
          const i = Math.floor(Math.random() * live.length)
          await w.del(live[i])
          live[i] = live[live.length - 1]
          live.pop()
        }
        ops[k]++
        tick += 1000 / s.laju
        const wait = tick - Date.now()
        if (wait > 0) await sleep(wait)
        else if (wait < -2000) tick = Date.now()
      }
    } finally {
      await w.tutup().catch(() => {})
    }
  }
  const writers = KEYS.map((k) => writer(k).catch((e) => { say(`penulis ${k} berhenti: ${e.message}`); throw e }))

  // pembaca rm-web seperti browser yang membuka monitoring
  const webErr: string[] = []
  let webReq = 0
  const web = (async () => {
    let i = 0
    while (!stop) {
      const k = KEYS[i++ % KEYS.length]
      // halaman dengan sesi kedaluwarsa dialihkan ke /login (200), jadi login ulang sebelum sesi habis
      if (Date.now() - loginAt > 6 * 3600_000) await login()
      for (const p of ["/jobs", `/jobs/${ids[k].job}`, `/api/jobs/${ids[k].job}`, `/api/jobs/${ids[k].job}/logs?limit=200`, "/api/dashboard"]) {
        try {
          const r = await fetch(WEB + p, { headers: { cookie } })
          await r.arrayBuffer()
          webReq++
          if (!r.ok) webErr.push(`${p} ${r.status}`)
        } catch (e) {
          webErr.push(`${p} ${(e as Error).message}`)
        }
      }
      await sleep(10_000)
    }
  })()

  const samples: any[] = []
  const cycles: any[] = []
  const failures: string[] = []
  const endAt = Date.now() + DURASI * 60_000
  let nextCycle = Date.now() + JEDA_MENIT * 60_000
  let nextSample = Date.now()
  let lastPrint = 0
  while (Date.now() < endAt) {
    if (Date.now() >= nextSample) {
      const st: Record<string, unknown> = {}
      for (const k of KEYS) {
        const d = await api("GET", `/api/jobs/${ids[k].job}`)
        st[k] = { status: d.job.status, state: d.metrics?.cdc?.state ?? null, lagMs: d.metrics?.cdc?.lagMs ?? null }
        if (d.job.status === "failed" && !failures.includes(k)) {
          failures.push(k)
          say(`job ${k} GAGAL: ${d.job.error}`)
        }
      }
      const x = { ...(await sample("cdc")), ops: { ...ops }, job: st, webReq }
      samples.push(x)
      nextSample += 10_000
      if (Date.now() - lastPrint > 600_000) {
        say(`sampel: api ${x.apiRss} MB fd ${x.apiFd} · web ${x.webRss} MB · ops ${JSON.stringify(ops)} · ${JSON.stringify(st)}`)
        lastPrint = Date.now()
      }
    }
    if (Date.now() >= nextCycle && Date.now() < endAt - 2 * 60_000) {
      const t = Date.now()
      for (const k of KEYS) await api("POST", `/api/jobs/${ids[k].job}/pause`)
      for (let i = 0; i < 240 && (await Promise.all(KEYS.map(detail))).some((d) => d.status !== "paused"); i++) await sleep(500)
      const jedaMs = Date.now() - t
      await sleep(10_000)
      const saatJeda = await sample("dijeda")
      for (const k of KEYS) await api("POST", `/api/jobs/${ids[k].job}/resume`)
      const t2 = Date.now()
      for (let i = 0; i < 480; i++) {
        const ds = await Promise.all(KEYS.map(detail))
        if (ds.every((d) => d.status === "running")) break
        await sleep(500)
      }
      cycles.push({ ke: cycles.length + 1, jedaMs, lanjutMs: Date.now() - t2, saatJeda })
      say(`siklus ${cycles.length}: jeda ${jedaMs} ms, lanjut ${Date.now() - t2} ms; saat jeda api fd ${saatJeda.apiFd} (dasar ${dasar.apiFd}), socket ${JSON.stringify(saatJeda.apiSocket)}, koneksi PG ${JSON.stringify(saatJeda.pgKoneksi)}`)
      nextCycle += JEDA_MENIT * 60_000
    }
    await sleep(500)
  }
  stop = true
  await Promise.allSettled([...writers, web])
  say(`penulisan selesai: ${JSON.stringify(ops)}; permintaan rm-web ${webReq}, galat ${webErr.length}`)

  // perbandingan: target memakai nama kolom dari draft (mis. ID/_id), jadi dicari tanpa peduli huruf
  const perbandingan: Record<string, unknown> = {}
  for (const k of KEYS) {
    const sumber = await SOURCES[k].hitung()
    const cmpTarget = () =>
      pgDo(TGT(k), async (c) => {
        const t = (await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")).rows
        if (t.length !== 1) throw new Error(`target ${k}: ${t.length} tabel`)
        const cols = (await c.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1", [t[0].table_name])).rows.map((r) => r.column_name as string)
        const col = (...n: string[]) => `"${cols.find((x) => n.includes(x.toLowerCase()))}"`
        const r = (await c.query(`SELECT count(*)::int AS n, coalesce(sum(${col("id", "_id")}::numeric),0)::text AS ids, coalesce(sum(${col("qty")}::numeric),0)::text AS qty FROM "${t[0].table_name}"`)).rows[0]
        return r as { n: number; ids: string; qty: string }
      })
    let target = await cmpTarget()
    for (let i = 0; i < 90 && (target.n !== sumber.n || target.ids !== sumber.ids || target.qty !== sumber.qty); i++) {
      await sleep(2000)
      target = await cmpTarget()
    }
    perbandingan[k] = { sumber, target, sama: target.n === sumber.n && target.ids === sumber.ids && target.qty === sumber.qty }
    say(`perbandingan ${k}: ${JSON.stringify(perbandingan[k])}`)
  }

  const sebelumHapus = await sample("sebelum job dihapus")
  for (const k of KEYS) await api("POST", `/api/jobs/${ids[k].job}/cancel`).catch(() => {})
  for (const k of KEYS) for (let i = 0; i < 90 && !["cancelled", "completed", "failed"].includes((await detail(k)).status); i++) await sleep(1000)
  for (const k of KEYS) {
    await api("DELETE", `/api/jobs/${ids[k].job}`)
    await api("DELETE", `/api/pipelines/${ids[k].pipeline}`)
    await api("DELETE", `/api/connections/${ids[k].src}`)
    await api("DELETE", `/api/connections/${ids[k].tgt}`)
  }
  await sleep(15_000)
  const setelah = await sample("15 dtk setelah job dihapus")
  await sleep(45_000)
  const setelah60 = await sample("60 dtk setelah job dihapus")
  await admin.end()

  // tren: kemiringan RSS (MB/jam) pada paruh kedua run, setelah pemanasan
  const slope = (pts: [number, number][]) => {
    const n = pts.length
    const mx = pts.reduce((s, p) => s + p[0], 0) / n
    const my = pts.reduce((s, p) => s + p[1], 0) / n
    const num = pts.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0)
    const den = pts.reduce((s, p) => s + (p[0] - mx) ** 2, 0)
    return den ? Math.round((num / den) * 3600 * 10) / 10 : 0
  }
  const half = samples.slice(Math.floor(samples.length / 2))
  const stat = (f: (x: any) => number) => {
    const v = samples.map(f)
    return { min: Math.min(...v), maks: Math.max(...v), awal: v[0], akhir: v[v.length - 1], mbPerJamParuhKedua: slope(half.map((x) => [x.t, f(x)])) }
  }
  const res = {
    waktu: new Date().toISOString(),
    durasiMenit: DURASI,
    sumber: KEYS,
    laju: Object.fromEntries(KEYS.map((k) => [k, SOURCES[k].laju])),
    operasi: ops,
    rmWeb: { permintaan: webReq, galat: webErr.length, contohGalat: webErr.slice(0, 10) },
    jobGagal: failures,
    dasar,
    sebelumHapus,
    setelah,
    setelah60,
    perbandingan,
    rssApi: stat((x) => x.apiRss),
    rssWeb: stat((x) => x.webRss),
    fdApi: stat((x) => x.apiFd),
    siklus: cycles,
    sampel: samples,
  }
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(res, null, 2))
  say(`hasil: ${OUT}`)
  say(`RSS api ${JSON.stringify(res.rssApi)} · RSS web ${JSON.stringify(res.rssWeb)} · fd ${JSON.stringify(res.fdApi)}`)
  for (const k of KEYS) {
    await dropPg(TGT(k))
    await SOURCES[k].hapus()
  }
  await mongoClient?.close()
  say("database uji dihapus")
}

main().catch(async (err) => {
  console.error(redact(String(err?.stack ?? err)))
  await cleanup().catch(() => {})
  await mongoClient?.close().catch(() => {})
  process.exit(1)
})
