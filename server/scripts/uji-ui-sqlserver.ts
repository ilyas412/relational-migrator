/**
 * Uji UI nyata SQL Server → PostgreSQL terhadap aplikasi yang berjalan (rm-web :3000, rm-api :4000).
 *
 *   PW_DIR=<folder berisi playwright-core> npx tsx scripts/uji-ui-sqlserver.ts
 *
 * Menyiapkan database uji rm_ui_src (SQL Server, CDC aktif, tabel dbo.pelanggan berbagai tipe) dan st_ui_tgt
 * (PostgreSQL, koneksi target lewat API), lalu menjalankan sqlserver-ui.mjs (koneksi sumber, pipeline, dan job dibuat
 * lewat UI). Saat job masuk fase CDC: insert/update/delete di sumber, menunggu target sama persis. Screenshot ke
 * laporan/sqlserver/ui/, ringkasan ke laporan/sqlserver/hasil/ui.json. Semua sisa uji dihapus di akhir.
 */
import { spawn } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync, existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import mssql from "mssql"

const here = path.dirname(fileURLToPath(import.meta.url))
const PW_DIR = process.env.PW_DIR ?? ""
if (!PW_DIR || !existsSync(path.join(PW_DIR, "node_modules", "playwright-core"))) {
  console.error("Atur PW_DIR ke folder yang berisi node_modules/playwright-core")
  process.exit(2)
}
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
const MS = { sa: menv("MSSQL_SA_PASSWORD"), cdc: menv("RM_CDC_PASSWORD") }
const secrets = [S.pgPass, S.pgSuperPass, S.adminPass, MS.sa, MS.cdc].filter((v) => v.length >= 4)
const redact = (s: string) => secrets.reduce((acc, v) => acc.split(v).join("***"), s)
const t0 = Date.now()
const say = (m: string) => console.log(redact(`[ui-sqlserver +${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const MS_DB = "rm_ui_src"
const PG_DB = "st_ui_tgt"
const PREFIX = "uji-ui"
const OUT = path.resolve(here, "..", "..", "laporan", "sqlserver", "ui")
const RES = path.resolve(here, "..", "..", "laporan", "sqlserver", "hasil", "ui.json")
const tmp = path.join(process.env.CLAUDE_JOB_DIR ? path.join(process.env.CLAUDE_JOB_DIR, "tmp") : os.tmpdir(), `ui-sqlserver-${process.pid}`)
mkdirSync(tmp, { recursive: true, mode: 0o700 })

async function msDo<T>(db: string, fn: (p: mssql.ConnectionPool) => Promise<T>): Promise<T> {
  const p = new mssql.ConnectionPool({ server: "127.0.0.1", port: 1433, user: "sa", password: MS.sa, database: db, options: { encrypt: true, trustServerCertificate: true }, requestTimeout: 120_000 })
  p.on("error", () => {})
  await p.connect()
  try {
    return await fn(p)
  } finally {
    await p.close().catch(() => {})
  }
}
const q = async (p: mssql.ConnectionPool, text: string) => (await p.request().query(text)).recordset ?? []
async function pgDo<T>(db: string, fn: (c: pg.Client) => Promise<T>, superuser = false): Promise<T> {
  const c = new pg.Client({ host: "127.0.0.1", port: 5432, database: db, user: superuser ? S.pgSuper : S.pgUser, password: superuser ? S.pgSuperPass : S.pgPass })
  c.on("error", () => {})
  await c.connect()
  try {
    return await fn(c)
  } finally {
    await c.end().catch(() => {})
  }
}

const API = "http://127.0.0.1:4000"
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
  if (!res.ok) throw new Error(redact(`${method} ${url} → ${res.status}: ${text.slice(0, 500)}`))
  return (text ? JSON.parse(text) : null) as T
}

async function dropAll() {
  await msDo("master", async (p) => {
    if ((await q(p, `SELECT DB_ID(N'${MS_DB}') AS id`))[0].id === null) return
    await q(p, `ALTER DATABASE [${MS_DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE`)
    await q(p, `DROP DATABASE [${MS_DB}]`)
  })
  await pgDo(
    "postgres",
    async (c) => {
      await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [PG_DB])
      await c.query(`DROP DATABASE IF EXISTS ${PG_DB}`)
    },
    true
  )
}
async function setup() {
  await dropAll()
  await msDo("master", async (p) => {
    await q(p, `CREATE DATABASE [${MS_DB}]`)
    await q(p, `ALTER DATABASE [${MS_DB}] SET ALLOW_SNAPSHOT_ISOLATION ON`)
  })
  await msDo(MS_DB, async (p) => {
    for (const s of [
      `EXEC sys.sp_cdc_enable_db`,
      `CREATE USER rm_cdc FOR LOGIN rm_cdc`,
      `ALTER ROLE db_datareader ADD MEMBER rm_cdc`,
      `GRANT VIEW DATABASE STATE TO rm_cdc`,
      `GRANT VIEW DEFINITION TO rm_cdc`,
      `GRANT SELECT ON SCHEMA::cdc TO rm_cdc`,
      `CREATE TABLE dbo.pelanggan (id int IDENTITY PRIMARY KEY, kode uniqueidentifier NOT NULL DEFAULT NEWID(), nama nvarchar(100) NOT NULL, kota nvarchar(60), level_ tinyint, aktif bit, saldo decimal(14,2), catatan nvarchar(max), lahir date, dibuat datetime, diubah datetime2(6))`,
    ])
      await q(p, s)
    await q(
      p,
      `INSERT INTO dbo.pelanggan (nama, kota, level_, aktif, saldo, catatan, lahir, dibuat, diubah)
       SELECT CONCAT(N'Pelanggan ', n), CASE n % 4 WHEN 0 THEN N'Jakarta' WHEN 1 THEN N'Surabaya' WHEN 2 THEN N'Medan' ELSE N'Makassar' END,
              CAST(n % 256 AS tinyint), CAST(n % 2 AS bit), CAST(n * 1234.5 AS decimal(14,2)), CASE WHEN n % 7 = 0 THEN N'' WHEN n % 5 = 0 THEN NULL ELSE CONCAT(N'catatan ', n, N' — ✓') END,
              DATEADD(day, n, '1980-01-01'), DATEADD(minute, n, CAST('2024-01-01 08:00:00.003' AS datetime)), DATEADD(second, n, CAST('2025-06-01 00:00:00.123456' AS datetime2(6)))
         FROM (SELECT TOP (500) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_columns) g`
    )
    await q(p, `EXEC sys.sp_cdc_enable_table @source_schema = N'dbo', @source_name = N'pelanggan', @role_name = NULL`)
  })
  // job capture database baru: tunggu sesi scan log pertama supaya Prasyarat CDC menampilkan status akhir
  for (let i = 0; i < 60; i++) {
    const n = await msDo(MS_DB, async (p) => (await q(p, `SELECT COUNT(*) AS n FROM sys.dm_cdc_log_scan_sessions WHERE session_id > 0`))[0].n)
    if (n > 0) break
    await sleep(1000)
  }
  await pgDo("postgres", (c) => c.query(`CREATE DATABASE ${PG_DB} OWNER ${S.pgUser}`), true)
}

const MS_SEL = `CONVERT(varchar(12), id) AS id, LOWER(CONVERT(varchar(36), kode)) AS kode, nama, kota, CONVERT(varchar(5), level_) AS level_, CASE aktif WHEN 1 THEN 't' WHEN 0 THEN 'f' END AS aktif,
  CONVERT(varchar(20), saldo) AS saldo, catatan, CONVERT(varchar(10), lahir, 23) AS lahir, CONVERT(varchar(23), dibuat, 121) AS dibuat, CONVERT(varchar(26), diubah, 121) AS diubah`
const PG_SEL = `id::text AS id, kode::text AS kode, nama, kota, level_::text AS level_, CASE aktif WHEN true THEN 't' WHEN false THEN 'f' END AS aktif, saldo::text AS saldo, catatan,
  to_char(lahir, 'YYYY-MM-DD') AS lahir, to_char(dibuat, 'YYYY-MM-DD HH24:MI:SS.MS') AS dibuat, to_char(diubah, 'YYYY-MM-DD HH24:MI:SS.US') AS diubah`
async function compare(): Promise<{ same: boolean; source: number; target: number; diffs: unknown[] }> {
  const src = await msDo(MS_DB, (p) => q(p, `SELECT ${MS_SEL} FROM dbo.pelanggan`))
  const tgt = await pgDo(PG_DB, async (c) => (await c.query(`SELECT ${PG_SEL} FROM public.pelanggan`).catch(() => ({ rows: [] as any[] }))).rows)
  const key = (r: Record<string, unknown>) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k] ?? null]))
  const t = new Map(tgt.map((r) => [String(r.id), key(r)]))
  const diffs: unknown[] = []
  for (const r of src) {
    const k = t.get(String(r.id))
    if (k !== key(r) && diffs.length < 5) diffs.push({ id: r.id, sumber: key(r), target: k ?? null })
    t.delete(String(r.id))
  }
  for (const id of [...t.keys()].slice(0, 3)) diffs.push({ id, masalah: "hanya ada di target" })
  return { same: diffs.length === 0 && src.length === tgt.length, source: src.length, target: tgt.length, diffs }
}

const result: Record<string, unknown> = { mulai: new Date().toISOString() }
const created: { tgtConn?: string } = {}
let state: { srcId?: string; pipelineId?: string; jobId?: string } = {}
try {
  await setup()
  say("database uji siap (SQL Server rm_ui_src 500 baris, CDC aktif; PostgreSQL st_ui_tgt)")
  await api("POST", "/api/auth/login", { email: S.adminEmail, password: S.adminPass })
  const active = ((await api("GET", "/api/jobs?status=running,queued,paused")).jobs as any[]).filter((j) => ["running", "queued", "paused"].includes(j.status))
  if (active.length) throw new Error(`ada job lain aktif: ${active.map((j) => j.name).join(", ")}`)
  const { connection } = await api("POST", "/api/connections", { name: `${PREFIX} target PostgreSQL`, type: "postgresql", host: "127.0.0.1", port: 5432, database: PG_DB, username: S.pgUser, password: S.pgPass, options: {}, maxConcurrentJobs: 2 })
  created.tgtConn = connection.id
  copyFileSync(path.join(here, "sqlserver-ui.mjs"), path.join(PW_DIR, "sqlserver-ui.mjs"))
  const cfgFile = path.join(tmp, "cfg.json")
  const signal = path.join(tmp, "signal.json")
  writeFileSync(
    cfgFile,
    JSON.stringify({ cookie, out: OUT, prefix: PREFIX, tgtId: connection.id, signal, ms: { host: "127.0.0.1", port: 1433, db: MS_DB, user: "rm_cdc", password: MS.cdc } }),
    { mode: 0o600 }
  )
  const child = spawn("node", [path.join(PW_DIR, "sqlserver-ui.mjs"), cfgFile], { cwd: PW_DIR, stdio: ["ignore", "pipe", "pipe"] })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (d) => (stdout += d))
  child.stderr.on("data", (d) => (stderr += d))
  const exited = new Promise<number>((r) => child.on("exit", (c) => r(c ?? 1)))
  // menunggu job dari UI masuk fase CDC, lalu menulis ke sumber
  let wrote = false
  while (!wrote) {
    if (existsSync(signal)) {
      const sig = JSON.parse(readFileSync(signal, "utf8"))
      result.snapshot = await compare()
      say(`fase CDC; snapshot ${JSON.stringify({ same: (result.snapshot as any).same, source: (result.snapshot as any).source, target: (result.snapshot as any).target })}`)
      await msDo(MS_DB, async (p) => {
        await q(p, `INSERT INTO dbo.pelanggan (nama, kota, level_, aktif, saldo, catatan, lahir, dibuat, diubah) VALUES (N'Baru dari UI ✓', N'Bandung', 255, 1, 99.99, N'', '2000-02-29', '2025-12-31 23:59:59.997', SYSDATETIME())`)
        await q(p, `UPDATE dbo.pelanggan SET kota = N'Yogyakarta', saldo = saldo + 1, catatan = NULL WHERE id IN (3, 4)`)
        await q(p, `DELETE FROM dbo.pelanggan WHERE id = 10`)
      })
      const s = Date.now()
      let cmp = await compare()
      while (!cmp.same && Date.now() - s < 120_000) {
        await sleep(2000)
        cmp = await compare()
      }
      result.cdc = { ...cmp, detik: Math.round((Date.now() - s) / 1000) }
      say(`CDC: ${cmp.same ? "target sama persis" : "BEDA"} setelah ${Math.round((Date.now() - s) / 1000)} dtk`)
      state.jobId = sig.jobId
      writeFileSync(signal + ".done", "1")
      wrote = true
    } else if (child.exitCode !== null) break
    else await sleep(1000)
  }
  const code = await exited
  const out = stdout.trim().split("\n").at(-1) ?? "{}"
  let parsed: any = {}
  try {
    parsed = JSON.parse(out)
  } catch {
    parsed = { shots: [], error: redact(stderr.slice(-800)) }
  }
  state = { ...state, ...(parsed.state ?? {}) }
  result.exitCode = code
  result.shots = parsed.shots
  if (parsed.error) result.error = parsed.error
  // validasi penuh lewat aplikasi
  if (state.jobId) {
    try {
      const { id } = await api("POST", `/api/jobs/${state.jobId}/validations`, { mode: "full" })
      let v: any = null
      for (let k = 0; k < 90; k++) {
        v = (await api("GET", `/api/validations/${id}`)).validation
        if (v.status !== "running") break
        await sleep(2000)
      }
      result.validasi = { status: v?.status, ringkasan: v?.summary ?? v?.result ?? null }
      say(`validasi penuh lewat aplikasi: ${v?.status}`)
    } catch (e) {
      result.validasi = { error: (e as Error).message }
    }
  }
  const shots = (parsed.shots ?? []) as any[]
  const bad = shots.filter((s) => s.error || s.horizontalScroll || (s.consoleErrors ?? []).length)
  result.lolos = code === 0 && shots.length >= 11 && !bad.length && (result.snapshot as any)?.same && (result.cdc as any)?.same && (result.validasi as any)?.status === "passed"
  for (const s of shots) say(`${s.file ?? s.step}: ${s.error ? `GALAT ${s.error}` : `console error ${s.consoleErrors.length}, scroll horizontal ${s.horizontalScroll ? "ADA" : "tidak"}${s.note ? `; ${s.note}` : ""}`}`)
} catch (err) {
  result.error = redact((err as Error).message)
  result.lolos = false
  say(`GAGAL: ${result.error}`)
} finally {
  result.selesai = new Date().toISOString()
  // bersihkan: job, pipeline, koneksi (UI + API), database
  try {
    const jobs = ((await api("GET", "/api/jobs")).jobs as any[]).filter((j) => j.name.startsWith(PREFIX))
    for (const j of jobs) {
      if (["running", "queued", "paused", "retrying"].includes(j.status)) {
        await api("POST", `/api/jobs/${j.id}/cancel`).catch(() => {})
        for (let k = 0; k < 30 && !["completed", "failed", "cancelled"].includes((await api("GET", `/api/jobs/${j.id}`)).job.status); k++) await sleep(2000)
      }
      await api("DELETE", `/api/jobs/${j.id}`).catch((e) => say(`hapus job: ${e.message}`))
    }
    for (const p of ((await api("GET", "/api/pipelines")).pipelines as any[]).filter((p) => p.name.startsWith(PREFIX))) await api("DELETE", `/api/pipelines/${p.id}`).catch(() => {})
    for (const c of ((await api("GET", "/api/connections")).connections as any[]).filter((c) => c.name.startsWith(PREFIX))) await api("DELETE", `/api/connections/${c.id}`).catch(() => {})
  } catch (err) {
    say(`bersih-bersih API: ${(err as Error).message}`)
  }
  await dropAll().catch((e) => say(`hapus database uji: ${e.message}`))
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(path.dirname(RES), { recursive: true })
  writeFileSync(RES, redact(JSON.stringify(result, null, 2)))
  say(`selesai: ${result.lolos ? "LOLOS" : "TIDAK LOLOS"}; hasil laporan/sqlserver/hasil/ui.json, screenshot laporan/sqlserver/ui/`)
}
