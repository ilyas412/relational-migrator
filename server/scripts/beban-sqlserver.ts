/**
 * Uji beban SQL Server ↔ PostgreSQL lewat API aplikasi (job sungguhan di rm-api).
 *
 *   npx tsx scripts/beban-sqlserver.ts snap   <sql-pg|pg-sql> [--baris=1000000]
 *   npx tsx scripts/beban-sqlserver.ts soak   <sql-pg|pg-sql> [--laju=300] [--menit=40] [--jeda-pada=15] [--jeda-menit=10] [--awal=200000]
 *   npx tsx scripts/beban-sqlserver.ts bersih <sql-pg|pg-sql>
 *   opsi soak: --sesi=2 (sesi penulis) --tx=20 (operasi per transaksi), campuran 60% insert / 30% update / 10% delete
 *   opsi umum: --keep (database uji tidak dihapus), --label=x
 *
 * - snap: tabel N baris dibuat di sumber (di server), job snapshot_cdc sampai fase CDC, lalu seluruh tabel dibandingkan
 *   baris per baris.
 * - soak: sumber terus ditulis pada laju tetap; job dijeda di tengah (backlog) lalu dilanjutkan sambil sumber tetap
 *   ditulis; di akhir seluruh tabel dibandingkan baris per baris.
 * Tiap 10 dtk sampel: RSS/CPU rm-api, lag, peristiwa terbaca/terapan, disk kosong; tiap 60 dtk log transaksi dan jumlah
 * baris tabel perubahan CDC database SQL Server sumber.
 * Database uji: st_beban_* (PostgreSQL) dan rm_beban_* (SQL Server), dihapus di akhir kecuali --keep. Kredensial dari
 * ~/rahasia.txt dan ~/sqlserver-rm.env, tidak pernah dicetak.
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import mssql from "mssql"

type Row = Record<string, any>
const stage = process.argv[2] ?? ""
const arah = process.argv[3] ?? ""
const argv = process.argv.slice(4)
const opt = (n: string, d?: string) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d
const keep = argv.includes("--keep")
if (!["snap", "soak", "bersih"].includes(stage) || !["sql-pg", "pg-sql"].includes(arah)) {
  console.error("Pakai: npx tsx scripts/beban-sqlserver.ts <snap|soak|bersih> <sql-pg|pg-sql> [opsi]")
  process.exit(2)
}
const msSrc = arah === "sql-pg"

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
}
const msEnv = readFileSync(path.join(home, "sqlserver-rm.env"), "utf8")
const menv = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(msEnv)?.[1]?.trim() ?? ""
const MS = { sa: menv("MSSQL_SA_PASSWORD"), cdc: menv("RM_CDC_PASSWORD"), app: menv("RM_APP_PASSWORD"), host: "127.0.0.1", port: 1433 }
const secrets = [S.pgPass, S.pgSuperPass, S.adminPass, MS.sa, MS.cdc, MS.app].filter((v) => v.length >= 4)
const redact = (s: string) => secrets.reduce((acc, v) => acc.split(v).join("***"), s)
const t0 = Date.now()
const say = (m: string) => console.log(redact(`[${stage} ${arah} +${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const PG_DB = msSrc ? "st_beban_tgt" : "st_beban_src"
const MS_DB = msSrc ? "rm_beban_src" : "rm_beban_tgt"
if (!MS_DB.startsWith("rm_")) throw new Error("database SQL Server uji harus berawalan rm_")

// ───────────── koneksi langsung ─────────────
const pgTypes = { getTypeParser: (oid: number, f?: any) => ([1082, 1114, 1184, 1700, 20].includes(oid) ? (v: string) => v : pg.types.getTypeParser(oid, f)) }
async function pgConn(db: string, superuser = false) {
  const c = new pg.Client({ host: "127.0.0.1", port: 5432, database: db, user: superuser ? S.pgSuper : S.pgUser, password: superuser ? S.pgSuperPass : S.pgPass, types: pgTypes as any })
  c.on("error", () => {})
  await c.connect()
  return c
}
async function pgDo<T>(db: string, fn: (c: pg.Client) => Promise<T>, superuser = false): Promise<T> {
  const c = await pgConn(db, superuser)
  try {
    return await fn(c)
  } finally {
    await c.end().catch(() => {})
  }
}
async function msPool(db: string, max = 4) {
  const p = new mssql.ConnectionPool({
    server: MS.host,
    port: MS.port,
    user: "sa",
    password: MS.sa,
    database: db,
    options: { encrypt: true, trustServerCertificate: true },
    pool: { max, min: 0 },
    requestTimeout: 1_800_000,
    connectionTimeout: 15_000,
  })
  p.on("error", () => {})
  await p.connect()
  return p
}
async function msDo<T>(db: string, fn: (p: mssql.ConnectionPool) => Promise<T>): Promise<T> {
  const p = await msPool(db)
  try {
    return await fn(p)
  } finally {
    await p.close().catch(() => {})
  }
}
const msq = async (p: mssql.ConnectionPool, text: string) => (await p.request().query(text)).recordset ?? []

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
  await pgDo(
    "postgres",
    async (c) => {
      await c.query(`SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE database = $1 AND active_pid IS NOT NULL`, [PG_DB])
      await sleep(300)
      await c.query(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND NOT active`, [PG_DB])
      await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [PG_DB])
      await c.query(`DROP DATABASE IF EXISTS ${PG_DB}`)
    },
    true
  )
  await msDo("master", async (p) => {
    if ((await msq(p, `SELECT DB_ID(N'${MS_DB}') AS id`))[0].id === null) return
    await msq(p, `ALTER DATABASE [${MS_DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE`)
    await msq(p, `DROP DATABASE [${MS_DB}]`)
  })
}
async function createAll() {
  await dropAll()
  await pgDo("postgres", (c) => c.query(`CREATE DATABASE ${PG_DB} OWNER ${S.pgUser}`), true)
  await msDo("master", async (p) => {
    await msq(p, `CREATE DATABASE [${MS_DB}]`)
    await msq(p, `ALTER DATABASE [${MS_DB}] SET ALLOW_SNAPSHOT_ISOLATION ON`)
    // SIMPLE: log terpakai dibebaskan setelah job capture CDC memindainya (tanpa backup log di VM uji)
    await msq(p, `ALTER DATABASE [${MS_DB}] SET RECOVERY SIMPLE`)
  })
  await msDo(MS_DB, async (p) => {
    if (msSrc) await msq(p, `EXEC sys.sp_cdc_enable_db`)
    for (const q of [
      `CREATE USER rm_cdc FOR LOGIN rm_cdc`,
      `CREATE USER rm_app FOR LOGIN rm_app`,
      `ALTER ROLE db_datareader ADD MEMBER rm_cdc`,
      `GRANT VIEW DATABASE STATE TO rm_cdc`,
      `GRANT VIEW DEFINITION TO rm_cdc`,
      `ALTER ROLE db_owner ADD MEMBER rm_app`,
      ...(msSrc ? [`GRANT SELECT ON SCHEMA::cdc TO rm_cdc`] : []),
    ])
      await msq(p, q)
  })
}

/** n baris deterministik di sumber, dibuat di server dalam potongan 250 rb */
async function seed(n: number) {
  const started = Date.now()
  if (msSrc) {
    await msDo(MS_DB, async (p) => {
      await msq(p, `CREATE TABLE bb_items (id bigint PRIMARY KEY, name nvarchar(100), qty int, price decimal(12,2), note nvarchar(400), updated_at datetime2(6))`)
      for (let a = 0; a < n; a += 250_000) {
        const b = Math.min(n, a + 250_000)
        await msq(
          p,
          `WITH g AS (SELECT TOP (${b - a}) CAST(${a} + ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS bigint) AS r FROM sys.all_columns x CROSS JOIN sys.all_columns y)
           INSERT INTO bb_items WITH (TABLOCK) SELECT r, CONCAT(N'item-', r), r % 1000, CAST((r * 7919) % 1000000 AS decimal(12,2)) / 100,
                  CASE WHEN r % 5 = 0 THEN NULL ELSE CONCAT(N'catatan ', r) END, DATEADD(second, r, CAST('2021-06-01' AS datetime2(6))) FROM g`
        )
      }
      await msq(p, `EXEC sys.sp_cdc_enable_table @source_schema = N'dbo', @source_name = N'bb_items', @role_name = NULL`)
      await msq(p, `UPDATE STATISTICS bb_items`)
    })
  } else {
    await pgDo(PG_DB, async (c) => {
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
const ctx: { job?: string; pipeline?: string; src?: string; tgt?: string } = {}
function connBody(role: "src" | "tgt") {
  const name = `beban ${arah} ${role === "src" ? "sumber" : "target"}`
  const isMs = (role === "src") === msSrc
  if (!isMs) return { name, type: "postgresql", host: "127.0.0.1", port: 5432, database: PG_DB, username: S.pgUser, password: S.pgPass, options: {}, maxConcurrentJobs: 2 }
  if (role === "src") return { name, type: "sqlserver", host: MS.host, port: MS.port, database: MS_DB, username: "rm_cdc", password: MS.cdc, options: { ssl: "require", schemas: ["dbo"] }, maxConcurrentJobs: 2 }
  return { name, type: "sqlserver", host: MS.host, port: MS.port, database: MS_DB, username: "rm_app", password: MS.app, options: { ssl: "require" }, maxConcurrentJobs: 2 }
}
async function startJob(settings: Row = {}) {
  for (const role of ["src", "tgt"] as const) {
    const { connection } = await api("POST", "/api/connections", connBody(role))
    ctx[role] = connection.id
    const t = await api("POST", `/api/connections/${connection.id}/test`)
    if (!t.ok) throw new Error(`tes koneksi ${role} gagal: ${t.error}`)
  }
  const table = msSrc ? "dbo.bb_items" : "public.bb_items"
  await api("GET", `/api/connections/${ctx.src}/schema?tables=${encodeURIComponent(table)}&refresh=1`)
  const draft = await api("POST", "/api/pipelines/draft", { sourceConnectionId: ctx.src, targetConnectionId: ctx.tgt, tables: [table], targetNamespace: msSrc ? "public" : "dbo" })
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
  if (!keep) await dropAll().catch((e) => say(`hapus database uji: ${e.message}`))
}

// ───────────── sampel sumber daya ─────────────
interface Sample {
  t: number
  rssMb: number | null
  cpuPct: number | null
  lagMs: number | null
  read: number | null
  applied: number | null
  status: string
  diskFreeGb: number
  written: number
  msLogMb?: number | null
  ctRows?: number | null
}
const samples: Sample[] = []
let lastCpu: { t: number; ticks: number } | null = null
function apiProc(): { rssMb: number | null; cpuPct: number | null } {
  try {
    const pid = Number(execFileSync("systemctl", ["show", "-p", "MainPID", "--value", API_UNIT], { encoding: "utf8" }).trim())
    const status = readFileSync(`/proc/${pid}/status`, "utf8")
    const rss = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024
    const st = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")
    const ticks = Number(st[11]) + Number(st[12])
    const now = Date.now()
    let cpu: number | null = null
    if (lastCpu) cpu = ((ticks - lastCpu.ticks) / 100 / ((now - lastCpu.t) / 1000)) * 100
    lastCpu = { t: now, ticks }
    return { rssMb: Math.round(rss), cpuPct: cpu === null ? null : Math.round(cpu) }
  } catch {
    return { rssMb: null, cpuPct: null }
  }
}
const diskFreeGb = () => {
  const s = statfsSync("/")
  return Math.round(((s.bavail * s.bsize) / 1024 ** 3) * 10) / 10
}
/** log transaksi terpakai (MB) dan jumlah baris tabel perubahan CDC di database SQL Server */
async function msStats(): Promise<{ msLogMb: number | null; ctRows: number | null }> {
  try {
    return await msDo(MS_DB, async (p) => {
      const log = (await msq(p, `SELECT CAST(used_log_space_in_bytes / 1048576.0 AS decimal(12,1)) AS mb FROM sys.dm_db_log_space_usage`))[0]?.mb
      const ct = msSrc ? (await msq(p, `SELECT SUM(p.rows) AS n FROM sys.partitions p JOIN sys.tables t ON t.object_id = p.object_id WHERE SCHEMA_NAME(t.schema_id) = 'cdc' AND t.name LIKE '%[_]CT' AND p.index_id IN (0, 1)`))[0]?.n : null
      return { msLogMb: log === undefined ? null : Number(log), ctRows: ct === null || ct === undefined ? null : Number(ct) }
    })
  } catch {
    return { msLogMb: null, ctRows: null }
  }
}
let written = 0
let guard: string | null = null
let sampler: NodeJS.Timeout | null = null
function startSampler(jobId: string) {
  let n = 0
  const tick = async () => {
    const d = await jobDetail(jobId).catch(() => null)
    const s: Sample = {
      t: Math.round((Date.now() - t0) / 1000),
      ...apiProc(),
      lagMs: d?.metrics?.cdc?.lagMs ?? d?.job?.lagMs ?? null,
      read: d?.metrics?.cdc?.reader?.events ?? null,
      applied: d?.metrics?.cdc?.writer?.events ?? null,
      status: d?.job?.status ?? "?",
      diskFreeGb: diskFreeGb(),
      written,
    }
    if (n++ % 6 === 0) Object.assign(s, await msStats())
    samples.push(s)
    if (s.diskFreeGb < 5 && !guard) guard = `disk kosong ${s.diskFreeGb} GB (< 5 GB)`
  }
  void tick()
  sampler = setInterval(() => void tick(), 10_000)
}

// ───────────── penulis beban di sumber ─────────────
const MIX = [0.6, 0.3, 0.1]
class Writer {
  private stopFlag = false
  private nextId = 50_000_000
  rate = 0
  constructor(
    private readonly maxStart: number,
    private readonly sessions = 2,
    private readonly txSize = 20
  ) {}
  async run() {
    const pool = msSrc ? await msPool(MS_DB, this.sessions + 1) : null
    const pgs = msSrc ? [] : await Promise.all(Array.from({ length: this.sessions }, () => pgConn(PG_DB)))
    try {
      await Promise.all(Array.from({ length: this.sessions }, (_, w) => this.loop(w, pool, pgs[w])))
    } finally {
      await pool?.close().catch(() => {})
      for (const c of pgs) await c.end().catch(() => {})
    }
  }
  stop() {
    this.stopFlag = true
  }
  private async loop(w: number, pool: mssql.ConnectionPool | null, c: pg.Client | undefined) {
    // delete mengambil baris yang disisipkan sesi ini sendiri (terlama dulu); update hanya kunci awal milik sesi ini
    // (id % sesi = w), terurut: tanpa deadlock antarsesi
    const own: number[] = []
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
      const ops = Array.from({ length: this.txSize }, () => {
        const x = Math.random()
        return x < MIX[0] ? "i" : x < MIX[0] + MIX[1] ? "u" : "d"
      })
      const mine = () => {
        const k = 1 + Math.floor(Math.random() * this.maxStart)
        const id = k - (k % this.sessions) + w
        return id >= 1 && id <= this.maxStart ? id : w + this.sessions
      }
      const ins = ops.filter((o) => o === "i").map(() => this.nextId++ * this.sessions + w)
      const upd = [...new Set(ops.filter((o) => o === "u").map(mine))].sort((a, b) => a - b)
      const del = [...new Set(ops.filter((o) => o === "d").map(() => own.shift() ?? mine()))].sort((a, b) => a - b)
      const tag = `w${w}-${Date.now() % 100000}`
      try {
        if (pool) {
          const req = pool.request()
          req.input("tag", mssql.NVarChar(100), `beban ${tag}`)
          req.input("utag", mssql.NVarChar(100), `ubah ${tag}`)
          const parts = ["SET XACT_ABORT ON", "BEGIN TRAN"]
          if (ins.length)
            parts.push(`INSERT INTO bb_items VALUES ${ins.map((id) => `(${id}, N'baru-${id}', ${id % 1000}, ${((id % 100000) / 100).toFixed(2)}, @tag, SYSDATETIME())`).join(",")}`)
          if (upd.length) parts.push(`UPDATE bb_items SET qty = qty + 1, note = @utag, updated_at = SYSDATETIME() WHERE id IN (${upd.join(",")})`)
          if (del.length) parts.push(`DELETE FROM bb_items WHERE id IN (${del.join(",")})`)
          parts.push("COMMIT")
          await req.query(parts.join(";\n"))
        } else if (c) {
          await c.query("BEGIN")
          if (ins.length) await c.query(`INSERT INTO bb_items SELECT x, 'baru-' || x, x % 1000, (x % 100000) / 100.0, $2, now() FROM unnest($1::bigint[]) x`, [ins, `beban ${tag}`])
          if (upd.length) await c.query(`UPDATE bb_items SET qty = qty + 1, note = $2, updated_at = now() WHERE id = ANY($1::bigint[])`, [upd, `ubah ${tag}`])
          if (del.length) await c.query(`DELETE FROM bb_items WHERE id = ANY($1::bigint[])`, [del])
          await c.query("COMMIT")
        }
        own.push(...ins)
        written += this.txSize
        doneInSecond += this.txSize
      } catch (err) {
        say(`penulis ${w}: ${(err as Error).message.split("\n")[0]}`)
        if (c) await c.query("ROLLBACK").catch(() => {})
        await sleep(500)
      }
    }
  }
}

// ───────────── perbandingan ─────────────
const tsNorm = (v: unknown) => (v === null || v === undefined ? "∅" : String(v).replace("T", " ").replace(/Z$/, "").padEnd(26, "0").slice(0, 26))
const decNorm = (v: unknown) => (v === null || v === undefined ? "∅" : Number(v).toFixed(2))
const rowKey = (r: Row) => [String(r.id), r.name ?? "∅", String(r.qty ?? "∅"), decNorm(r.price), r.note ?? "∅", tsNorm(r.updated_at)].join("|")
const PG_SEL = `id::text AS id, name, qty::text AS qty, price::text AS price, note, to_char(updated_at, 'YYYY-MM-DD HH24:MI:SS.US') AS updated_at`
const MS_SEL = `CONVERT(varchar(20), id) AS id, name, CONVERT(varchar(20), qty) AS qty, CONVERT(varchar(20), price) AS price, note, CONVERT(varchar(27), updated_at, 121) AS updated_at`
type CompareResult = { same: boolean; sourceCount: number; targetCount: number; missing: number; extra: number; diffs: number; examples: unknown[] }

/** seluruh tabel, potongan per rentang kunci 100 rb; kedua sisi dibaca bersamaan */
async function compareAll(): Promise<CompareResult> {
  const pool = await msPool(MS_DB, 2)
  const pc = await pgConn(PG_DB)
  try {
    const maxOf = async (lo: number, hi: number) =>
      Math.max(
        Number((await pool.request().query(`SELECT ISNULL(MAX(id), 0) AS m FROM bb_items WHERE id > ${lo} AND id <= ${hi}`)).recordset[0].m),
        Number((await pc.query(`SELECT COALESCE(MAX(id), 0) AS m FROM bb_items WHERE id > $1 AND id <= $2`, [lo, hi])).rows[0].m)
      )
    // kunci awal 1..N, kunci baru penulis mulai 100.000.000: dua rentang
    const maxLow = await maxOf(0, 99_999_999)
    const maxHigh = await maxOf(99_999_999, 9e15)
    const ranges: [number, number][] = []
    for (let a = 0; a < maxLow; a += 100_000) ranges.push([a, a + 100_000])
    for (let a = 99_999_999; a < maxHigh; a += 100_000) ranges.push([a, a + 100_000])
    const out: CompareResult = { same: true, sourceCount: 0, targetCount: 0, missing: 0, extra: 0, diffs: 0, examples: [] }
    for (const [a, b] of ranges) {
      const [m, p] = await Promise.all([
        pool.request().query(`SELECT ${MS_SEL} FROM bb_items WHERE id > ${a} AND id <= ${b}`).then((r) => r.recordset as Row[]),
        pc.query(`SELECT ${PG_SEL} FROM bb_items WHERE id > $1 AND id <= $2`, [a, b]).then((r) => r.rows as Row[]),
      ])
      const src = msSrc ? m : p
      const tgt = new Map((msSrc ? p : m).map((r) => [String(r.id), r]))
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
    await pool.close().catch(() => {})
    await pc.end().catch(() => {})
  }
}

// ───────────── tahap ─────────────
const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "laporan", "sqlserver", "hasil")
mkdirSync(outDir, { recursive: true })
const result: Row = { tahap: stage, arah, mulai: new Date().toISOString(), opsi: argv.filter((a) => a !== "--keep") }
function save() {
  result.selesai = new Date().toISOString()
  result.guard = guard
  result.samples = samples
  const rss = samples.map((s) => s.rssMb).filter((x): x is number => typeof x === "number")
  result.rssMb = rss.length ? { awal: rss[0], maks: Math.max(...rss), akhir: rss.at(-1) } : null
  const log = samples.map((s) => s.msLogMb).filter((x): x is number => typeof x === "number")
  result.logSqlServerMb = log.length ? { awal: log[0], maks: Math.max(...log), akhir: log.at(-1) } : null
  const ct = samples.map((s) => s.ctRows).filter((x): x is number => typeof x === "number")
  result.barisTabelPerubahan = ct.length ? { awal: ct[0], maks: Math.max(...ct), akhir: ct.at(-1) } : null
  const label = opt("label")
  const file = path.join(outDir, `beban-${stage}-${arah}${label ? `-${label}` : ""}.json`)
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
  const c0 = Date.now()
  result.perbandingan = await compareAll()
  result.perbandingan.detik = Math.round((Date.now() - c0) / 1000)
  say(`perbandingan penuh: ${result.perbandingan.same ? "identik" : "BEDA"} (${result.perbandingan.sourceCount} vs ${result.perbandingan.targetCount})`)
  result.lolos = result.perbandingan.same && !guard
}

async function stageSoak() {
  const rate = Number(opt("laju", "300"))
  const minutes = Number(opt("menit", "40"))
  const pauseAt = Number(opt("jeda-pada", "15"))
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
  let lastSave = Date.now()
  while (Date.now() - s0 < minutes * 60_000 && !guard) {
    await sleep(10_000)
    const a = await appliedNow(id)
    if (a.status === "failed") throw new Error(`job gagal: ${a.error}`)
    const el = (Date.now() - s0) / 60_000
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
        const b = await appliedNow(id)
        if (b.status === "failed") throw new Error(`job gagal setelah dilanjutkan: ${b.error}`)
        if (b.status === "running" && b.lagMs !== null && b.lagMs <= 5000 && Date.now() - r0 > 15_000) {
          caught = Math.round((Date.now() - r0) / 1000)
          break
        }
      }
      result.jeda = { menit: pauseMin, backlogOperasi: backlog, menyusulDtk: caught, sambilDitulis: rate }
      say(`backlog ${backlog.toLocaleString("id-ID")} operasi tersusul dalam ${caught ?? "> 1800"} dtk (sumber tetap ditulis)`)
    }
    if (Date.now() - lastSave > 300_000) {
      lastSave = Date.now()
      say(`menit ${el.toFixed(0)}: ${written.toLocaleString("id-ID")} operasi ditulis, lag ${a.lagMs === null ? "?" : (a.lagMs / 1000).toFixed(1)} dtk`)
      save()
    }
  }
  w.stop()
  await running
  const drainS = await drain(id, 30 * 60_000)
  const totalSecs = (Date.now() - s0) / 1000
  const lags = samples.filter((s) => s.status === "running").map((s) => s.lagMs).filter((x): x is number => typeof x === "number")
  result.soak = { lajuDiminta: rate, menit: Math.round(totalSecs / 60), operasiDitulis: written, lajuTulisRata: Math.round(written / totalSecs), lagMaksDtk: lags.length ? Math.max(...lags) / 1000 : null, menyusulAkhirDtk: drainS }
  result.perbandingan = await compareAll()
  say(`soak ${result.soak.menit} mnt, ${written.toLocaleString("id-ID")} operasi; perbandingan penuh: ${result.perbandingan.same ? "identik" : "BEDA"} (${result.perbandingan.sourceCount} vs ${result.perbandingan.targetCount})`)
  result.lolos = result.perbandingan.same && !guard
}

try {
  await login()
  if (stage !== "bersih") {
    const active = ((await api("GET", "/api/jobs?status=running,queued,paused")).jobs as Row[]).filter((j) => ["running", "queued", "paused"].includes(j.status))
    if (active.length) throw new Error(`ada job lain aktif: ${active.map((j) => j.name).join(", ")}`)
    if (diskFreeGb() < 8) throw new Error(`disk kosong ${diskFreeGb()} GB; butuh ≥ 8 GB`)
  }
  if (stage === "snap") await stageSnap()
  if (stage === "soak") await stageSoak()
} catch (err) {
  result.error = redact((err as Error).message)
  result.lolos = false
  say(`GAGAL: ${result.error}`)
} finally {
  if (sampler) clearInterval(sampler)
  if (stage !== "bersih") save()
  await teardown()
  say(stage === "bersih" ? "database uji dibersihkan" : `selesai: ${result.lolos ? "LOLOS" : "TIDAK LOLOS"}`)
}
