/**
 * Uji ujung ke ujung hak akses per pengguna (fase2/hak-akses) terhadap aplikasi yang berjalan (API 127.0.0.1:4000, atau UJI_API/UJI_WEB/UJI_OUT untuk instans uji).
 *
 *   npx tsx scripts/uji-hak-akses.ts            jalankan semua pemeriksaan, screenshot, lalu bersihkan
 *   npx tsx scripts/uji-hak-akses.ts cleanup    hanya bersihkan sisa uji
 *
 * Database uji: st_akses_a, st_akses_c (PostgreSQL) dan st_akses_b (MySQL). Akun uji memakai password acak yang
 * tidak pernah dicetak dan dinonaktifkan di akhir. Hasil: ../laporan/hak-akses/hasil.json (+ screenshot).
 * Kredensial dibaca dari ~/rahasia.txt dan tidak pernah dicetak.
 */
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import mysql from "mysql2/promise"
import pg from "pg"

// ───────────────────────── kredensial (tidak pernah dicetak) ─────────────────────────
const secretsFile = readFileSync(path.join(os.homedir(), "rahasia.txt"), "utf8")
const secret = (k: string) => {
  const line = secretsFile.split("\n").find((l) => l.startsWith(`${k}=`))
  if (!line) throw new Error(`kunci ${k} tidak ada di ~/rahasia.txt`)
  return line.slice(k.length + 1).trim().split(/\s+/)[0]
}
const S = {
  pgUser: secret("postgres_rm_user"),
  pgPass: secret("postgres_rm_password"),
  pgSuper: secret("postgres_superuser"),
  pgSuperPass: secret("postgres_superuser_password"),
  myRootPass: secret("mysql_root_password"),
  adminEmail: secret("app_admin_email"),
  adminPass: secret("app_admin_password"),
}
const SECRET_VALUES = Object.values(S).filter((v) => v.length >= 6)
const redact = (s: string) => SECRET_VALUES.reduce((a, v) => a.split(v).join("***"), s)

// instans uji: UJI_API, UJI_WEB (screenshot), UJI_OUT (folder hasil); bawaan produksi lokal
const API = process.env.UJI_API ?? "http://127.0.0.1:4000"
const WEB = process.env.UJI_WEB ?? "http://127.0.0.1:3000"
const OUT = process.env.UJI_OUT ? path.resolve(process.env.UJI_OUT) : path.resolve(import.meta.dirname, "../../laporan/hak-akses")
const PW_DIR = process.env.PW_DIR ?? ""
const DB_A = "st_akses_a"
const DB_B = "st_akses_b"
const DB_C = "st_akses_c"
const ROWS = 5000
const TAG = "uji-akses"
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const t0 = Date.now()
const say = (m: string) => console.log(`[akses +${Math.round((Date.now() - t0) / 1000)}s] ${redact(m)}`)

// ───────────────────────── database ─────────────────────────
async function pgDo<T>(database: string, fn: (c: pg.Client) => Promise<T>, superuser = false): Promise<T> {
  const c = new pg.Client({ host: "127.0.0.1", port: 5432, database, user: superuser ? S.pgSuper : S.pgUser, password: superuser ? S.pgSuperPass : S.pgPass })
  await c.connect()
  try {
    return await fn(c)
  } finally {
    await c.end()
  }
}
async function myDo<T>(fn: (c: mysql.Connection) => Promise<T>): Promise<T> {
  const c = await mysql.createConnection({ allowPublicKeyRetrieval: true, host: "127.0.0.1", port: 3306, user: "root", password: S.myRootPass, multipleStatements: true })
  try {
    return await fn(c)
  } finally {
    await c.end()
  }
}
async function dropPg(db: string) {
  if (!db.startsWith("st_akses_")) throw new Error(`menolak menghapus ${db}`)
  await pgDo("postgres", async (c) => {
    await c.query(`SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE database = $1 AND active_pid IS NOT NULL`, [db])
    await sleep(300)
    await c.query(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND NOT active`, [db])
    await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [db])
    await c.query(`DROP DATABASE IF EXISTS ${db}`)
  }, true)
}
async function dropMy(db: string) {
  if (!db.startsWith("st_akses_")) throw new Error(`menolak menghapus ${db}`)
  await myDo((c) => c.query(`DROP DATABASE IF EXISTS \`${db}\``))
}
async function seedPg(db: string, table: string) {
  await dropPg(db)
  await pgDo("postgres", (c) => c.query(`CREATE DATABASE ${db} OWNER ${S.pgUser}`), true)
  await pgDo(db, async (c) => {
    await c.query(`CREATE TABLE ${table} (id int PRIMARY KEY, nama text NOT NULL, saldo numeric(14,2) NOT NULL, diubah timestamptz NOT NULL DEFAULT now())`)
    await c.query(`INSERT INTO ${table} (id, nama, saldo) SELECT g, 'pelanggan ' || g, (g * 7 % 100000) / 100.0 FROM generate_series(1, ${ROWS}) g`)
  })
}

// ───────────────────────── klien API per pengguna ─────────────────────────
type Res = { status: number; body: any; text: string }
class Client {
  cookie = ""
  constructor(readonly label: string) {}
  async req(method: string, url: string, body?: unknown, timeoutMs = 120_000): Promise<Res> {
    const hasBody = body !== undefined && method !== "GET" && method !== "DELETE"
    const res = await fetch(`${API}${url}`, {
      method,
      headers: hasBody ? { "content-type": "application/json", cookie: this.cookie } : { cookie: this.cookie },
      body: hasBody ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const sc = res.headers.get("set-cookie")
    if (sc) this.cookie = sc.split(";")[0]
    const text = await res.text()
    let parsed: any = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = text
    }
    return { status: res.status, body: parsed, text }
  }
  /** permintaan yang harus berhasil */
  async ok(method: string, url: string, body?: unknown, timeoutMs?: number): Promise<any> {
    const r = await this.req(method, url, body, timeoutMs)
    if (r.status >= 300) throw new Error(redact(`${this.label}: ${method} ${url} → ${r.status}: ${r.text.slice(0, 600)}`))
    return r.body
  }
  async login(email: string, password: string) {
    const r = await this.req("POST", "/api/auth/login", { email, password })
    if (r.status !== 200) throw new Error(`${this.label}: login gagal (${r.status})`)
  }
}

// ───────────────────────── pencatatan hasil ─────────────────────────
type Check = { group: string; name: string; ok: boolean; leak?: boolean; detail: string }
const checks: Check[] = []
function record(group: string, name: string, ok: boolean, detail: string, leak = false) {
  checks.push({ group, name, ok, leak: leak || undefined, detail: redact(detail) })
  say(`${ok ? "LOLOS" : leak ? "BOCOR" : "GAGAL"} [${group}] ${name} — ${redact(detail)}`)
}
/** satu rute di luar cakupan: harus 404; 2xx = kebocoran */
async function expectNotFound(group: string, c: Client, method: string, url: string, body?: unknown, label?: string) {
  const r = await c.req(method, url, body)
  const leak = r.status < 300
  record(group, label ?? `${method} ${url.replace(/[0-9a-f-]{36}/g, "<id>")}`, r.status === 404, `HTTP ${r.status}${leak ? `: ${r.text.slice(0, 160)}` : ""}`, leak)
}
async function expectForbidden(group: string, c: Client, method: string, url: string, body?: unknown, label?: string) {
  const r = await c.req(method, url, body)
  const leak = r.status < 300
  record(group, label ?? `${method} ${url.replace(/[0-9a-f-]{36}/g, "<id>")}`, r.status === 403 || r.status === 404, `HTTP ${r.status}`, leak)
}
const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join()

async function waitFor<T>(what: string, timeoutMs: number, fn: () => Promise<T | null | undefined | false>, everyMs = 1000): Promise<T> {
  const start = Date.now()
  let last: unknown
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn()
      if (v) return v as T
    } catch (err) {
      last = err
    }
    await sleep(everyMs)
  }
  throw new Error(`menunggu ${what} melewati ${Math.round(timeoutMs / 1000)} dtk${last ? `: ${(last as Error).message}` : ""}`)
}

// ───────────────────────── objek uji ─────────────────────────
const admin = new Client("admin")
const ids = { A: "", B: "", C: "", D: "", pAB: "", pCB: "", jAB: "", jCB: "", vCB: "" }
const users: Record<"opL" | "viewL" | "opAll", { id: string; email: string; name: string; password: string }> = {} as any

function connBody(name: string, eng: "pg" | "my", db: string) {
  const base = { name, maxConcurrentJobs: 10, maxParallelReaders: 2 }
  if (eng === "pg") return { ...base, type: "postgresql", host: "127.0.0.1", port: 5432, database: db, username: S.pgUser, password: S.pgPass, options: {} }
  return { ...base, type: "mysql", host: "127.0.0.1", port: 3306, database: db, username: "root", password: S.myRootPass, options: {} }
}
async function createPipelineAndJob(name: string, src: string, tgt: string, table: string, mode: "snapshot" | "snapshot_cdc") {
  const keys = [`public.${table}`]
  await admin.ok("POST", `/api/connections/${src}/schema`, { tables: keys, refresh: true }, 300_000)
  const draft = await admin.ok("POST", "/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: keys, targetNamespace: DB_B }, 300_000)
  const plan = await admin.ok("POST", "/api/pipelines/plan", { sourceConnectionId: src, targetConnectionId: tgt, definition: draft.definition }, 300_000)
  if (plan.errors?.length) throw new Error(`rencana pipeline error: ${JSON.stringify(plan.errors).slice(0, 400)}`)
  const { pipeline } = await admin.ok("POST", "/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition: draft.definition })
  const { job } = await admin.ok("POST", "/api/jobs", { name, pipelineId: pipeline.id, mode, start: true, settings: { autoValidate: "none" } })
  return { pipelineId: pipeline.id as string, jobId: job.id as string, definition: draft.definition }
}
async function jobStatus(c: Client, id: string) {
  return (await c.ok("GET", `/api/jobs/${id}`)).job
}
async function validateFull(c: Client, jobId: string) {
  const { id } = await c.ok("POST", `/api/jobs/${jobId}/validations`, { mode: "full" })
  const v = await waitFor("validasi", 600_000, async () => {
    const v = (await c.ok("GET", `/api/validations/${id}`)).validation
    return v.status === "running" || v.status === "queued" ? null : v
  }, 2000)
  const diff = (v.results ?? []).reduce((a: number, r: any) => a + (r.mismatched ?? 0) + (r.missing ?? 0) + (r.extra ?? 0), 0)
  return { id: id as string, status: v.status as string, diff: diff as number, src: (v.results ?? []).map((r: any) => r.sourceCount), tgt: (v.results ?? []).map((r: any) => r.targetCount) }
}
async function createUser(key: keyof typeof users, name: string, role: string, scope: "all" | "limited", connectionIds: string[]) {
  const email = `${TAG}-${key.toLowerCase()}@uji.local`
  const password = randomBytes(18).toString("base64url") + "a1"
  const existing = (await admin.ok("GET", "/api/users")).users.find((u: any) => u.email === email)
  let id: string
  if (existing) {
    // run sebelumnya: aktifkan lagi dengan password baru (hanya akun uji milik skrip ini)
    id = existing.id
    await admin.ok("PATCH", `/api/users/${id}`, { name, role, active: true, password, scope, connectionIds })
  } else {
    id = (await admin.ok("POST", "/api/users", { email, name, role, password, scope, connectionIds })).user.id
  }
  users[key] = { id, email, name, password }
  const c = new Client(key)
  await c.login(email, password)
  return c
}

// ───────────────────────── screenshot (Playwright, dijalankan terpisah) ─────────────────────────
function screenshots(opCookie: string) {
  if (!PW_DIR) {
    record("tampilan", "screenshot", false, "PW_DIR tidak diatur, screenshot dilewati")
    return
  }
  const cfg = path.join(os.tmpdir(), `akses-shot-${process.pid}.json`)
  writeFileSync(cfg, JSON.stringify({ admin: admin.cookie, op: opCookie, opName: users.opL.name, out: OUT, web: WEB }), { mode: 0o600 })
  try {
    const out = execFileSync("node", [path.join(PW_DIR, "akses-shot.mjs"), cfg], { cwd: PW_DIR, encoding: "utf8", timeout: 300_000 })
    const res = JSON.parse(out.trim().split("\n").at(-1)!)
    for (const s of res.shots) {
      const ok = s.consoleErrors.length === 0 && !s.horizontalScroll && !s.error
      record("tampilan", `${s.file}`, ok, s.error ? `galat: ${s.error}` : `console error ${s.consoleErrors.length}${s.consoleErrors.length ? ` (${s.consoleErrors[0].slice(0, 120)})` : ""}, scroll horizontal ${s.horizontalScroll ? "ADA" : "tidak"}${s.note ? `; ${s.note}` : ""}`)
    }
  } catch (err) {
    record("tampilan", "screenshot", false, `skrip screenshot gagal: ${(err as Error).message.slice(0, 300)}`)
  } finally {
    rmSync(cfg, { force: true })
  }
}

// ───────────────────────── skenario ─────────────────────────
async function scenario() {
  await admin.login(S.adminEmail, S.adminPass)

  // pengguna lama: semuanya 'all' sebelum uji membuat akun
  const before = (await admin.ok("GET", "/api/users")).users.filter((u: any) => !u.email.startsWith(`${TAG}-`))
  record("migrasi", "semua pengguna lama access_scope = 'all'", before.every((u: any) => u.scope === "all"), `${before.length} pengguna, cakupan: ${[...new Set(before.map((u: any) => u.scope))].join(", ")}`)

  say("siapkan database dan koneksi")
  await seedPg(DB_A, "pelanggan_a")
  await seedPg(DB_C, "pelanggan_c")
  await dropMy(DB_B)
  await myDo((c) => c.query(`CREATE DATABASE \`${DB_B}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`))
  ids.A = (await admin.ok("POST", "/api/connections", connBody(`${TAG} A (PG)`, "pg", DB_A))).connection.id
  ids.B = (await admin.ok("POST", "/api/connections", connBody(`${TAG} B (MySQL)`, "my", DB_B))).connection.id
  ids.C = (await admin.ok("POST", "/api/connections", connBody(`${TAG} C (PG)`, "pg", DB_C))).connection.id
  for (const k of ["A", "B", "C"] as const) {
    const t = await admin.ok("POST", `/api/connections/${ids[k]}/test`)
    if (!t.ok) throw new Error(`tes koneksi ${k} gagal: ${t.error}`)
  }

  say("pipeline A→B (snapshot_cdc) dan C→B (snapshot)")
  const ab = await createPipelineAndJob(`${TAG} A→B`, ids.A, ids.B, "pelanggan_a", "snapshot_cdc")
  ids.pAB = ab.pipelineId
  ids.jAB = ab.jobId
  const cb = await createPipelineAndJob(`${TAG} C→B`, ids.C, ids.B, "pelanggan_c", "snapshot")
  ids.pCB = cb.pipelineId
  ids.jCB = cb.jobId
  await waitFor("snapshot C→B selesai", 600_000, async () => {
    const j = await jobStatus(admin, ids.jCB)
    if (j.status === "failed") throw new Error(`job C→B gagal: ${j.error}`)
    return j.status === "completed"
  }, 2000)
  const vCB = await validateFull(admin, ids.jCB)
  ids.vCB = vCB.id
  say(`validasi C→B oleh admin: ${vCB.status}, beda ${vCB.diff}`)
  await waitFor("A→B masuk fase CDC", 600_000, async () => {
    const j = await jobStatus(admin, ids.jAB)
    if (j.status === "failed") throw new Error(`job A→B gagal: ${j.error}`)
    return j.status === "running" && j.phase === "cdc"
  }, 2000)

  say("buat pengguna uji")
  const opL = await createUser("opL", "Uji Akses Operator Terbatas", "operator", "limited", [ids.A, ids.B])
  const viewL = await createUser("viewL", "Uji Akses Viewer Terbatas", "viewer", "limited", [ids.A])
  const opAll = await createUser("opAll", "Uji Akses Operator Semua", "operator", "all", [])
  const created = (await admin.ok("GET", "/api/users")).users.filter((u: any) => u.email.startsWith(`${TAG}-`))
  const scopeOf = (id: string) => created.find((u: any) => u.id === id)
  record("pengguna", "akun uji tersimpan dengan cakupan yang diminta", sameSet(scopeOf(users.opL.id).connectionIds, [ids.A, ids.B]) && scopeOf(users.viewL.id).scope === "limited" && scopeOf(users.opAll.id).scope === "all", "operator terbatas {A,B}, viewer terbatas {A}, operator semua")

  const C_MARKERS = [ids.C, ids.pCB, ids.jCB, ids.vCB, `${TAG} C (PG)`, `${TAG} C→B`, DB_C]
  const leaksC = (body: unknown) => {
    const s = JSON.stringify(body)
    return C_MARKERS.filter((m) => s.includes(m))
  }

  // ── operator terbatas {A, B} ──
  const G = "operator terbatas"
  say(`== ${G}`)
  {
    const conns = (await opL.ok("GET", "/api/connections")).connections.map((c: any) => c.id)
    record(G, "daftar koneksi hanya A dan B", sameSet(conns, [ids.A, ids.B]), `${conns.length} koneksi`, conns.includes(ids.C))
    const pipes = (await opL.ok("GET", "/api/pipelines")).pipelines.map((p: any) => p.id)
    record(G, "daftar pipeline hanya A→B", sameSet(pipes, [ids.pAB]), `${pipes.length} pipeline`, pipes.includes(ids.pCB))
    const jobs = (await opL.ok("GET", "/api/jobs")).jobs.map((j: any) => j.id)
    record(G, "daftar job hanya A→B", sameSet(jobs, [ids.jAB]), `${jobs.length} job`, jobs.includes(ids.jCB))
    const dash = await opL.ok("GET", "/api/dashboard")
    const dl = leaksC(dash)
    const dashAB = JSON.stringify(dash).includes(ids.jAB) || JSON.stringify(dash).includes(`${TAG} A→B`)
    record(G, "beranda tanpa C, pipeline/job C→B", dl.length === 0, dl.length ? `memuat: ${dl.join(", ")}` : `tidak memuat C; job A→B ${dashAB ? "tampil" : "tidak tampil"}`, dl.length > 0)

    // job A→B: buka, jeda, lanjutkan, log, metrik, validasi
    const d = await opL.req("GET", `/api/jobs/${ids.jAB}`)
    record(G, "buka job A→B", d.status === 200, `HTTP ${d.status}`)
    await opL.ok("POST", `/api/jobs/${ids.jAB}/pause`)
    const paused = await waitFor("job A→B dijeda", 120_000, async () => ((await jobStatus(opL, ids.jAB)).status === "paused" ? true : null)).catch(() => false)
    record(G, "jeda job A→B", paused === true, paused ? "status paused" : "tidak menjadi paused dalam 120 dtk")
    // perubahan di sumber selama jeda dan sesudahnya
    await pgDo(DB_A, async (c) => {
      await c.query(`INSERT INTO pelanggan_a (id, nama, saldo) SELECT g, 'baru ' || g, 1 FROM generate_series(${ROWS + 1}, ${ROWS + 100}) g`)
      await c.query(`UPDATE pelanggan_a SET saldo = saldo + 10, diubah = now() WHERE id BETWEEN 1 AND 100`)
      await c.query(`DELETE FROM pelanggan_a WHERE id BETWEEN 4901 AND 4950`)
    })
    await opL.ok("POST", `/api/jobs/${ids.jAB}/resume`)
    const resumed = await waitFor("job A→B berjalan lagi", 180_000, async () => {
      const j = await jobStatus(opL, ids.jAB)
      return j.status === "running" && j.phase === "cdc" ? true : null
    }).catch(() => false)
    record(G, "lanjutkan job A→B", resumed === true, resumed ? "kembali running (CDC)" : "tidak kembali running dalam 180 dtk")
    const logs = await opL.req("GET", `/api/jobs/${ids.jAB}/logs?limit=50`)
    record(G, "lihat log job A→B", logs.status === 200 && Array.isArray(logs.body?.logs ?? logs.body?.entries ?? logs.body), `HTTP ${logs.status}`)
    const thr = await opL.req("GET", `/api/jobs/${ids.jAB}/throughput?hours=1`)
    record(G, "lihat metrik (throughput) job A→B", thr.status === 200, `HTTP ${thr.status}`)
    await pgDo(DB_A, (c) => c.query(`UPDATE pelanggan_a SET nama = nama || ' *' WHERE id BETWEEN 200 AND 299`))
    await sleep(8000)
    let v = await validateFull(opL, ids.jAB)
    if (v.diff !== 0) {
      await sleep(20_000)
      v = await validateFull(opL, ids.jAB)
    }
    record(G, "validasi full job A→B = 0 beda", v.status === "passed" && v.diff === 0, `${v.status}, beda ${v.diff}, sumber ${v.src.join("/")} target ${v.tgt.join("/")}`)
    const vr = await opL.req("GET", `/api/validations/${v.id}`)
    record(G, "buka hasil validasi A→B", vr.status === 200, `HTTP ${vr.status}`)

    // semua rute ke C, pipeline C→B, dan job C→B → 404
    const sample = encodeURIComponent("public.pelanggan_c")
    const connRoutes: [string, string, unknown?][] = [
      ["GET", `/api/connections/${ids.C}`],
      ["PUT", `/api/connections/${ids.C}`, connBody(`${TAG} C (PG)`, "pg", DB_C)],
      ["GET", `/api/connections/${ids.C}/schema`],
      ["POST", `/api/connections/${ids.C}/schema`, { tables: ["public.pelanggan_c"] }],
      ["POST", `/api/connections/${ids.C}/test`, {}],
      ["POST", `/api/connections/${ids.C}/prerequisites`, {}],
      ["POST", `/api/connections/${ids.C}/check-unique`, { table: "public.pelanggan_c", columns: ["id"] }],
      ["GET", `/api/connections/${ids.C}/tables/${sample}/sample`],
    ]
    const pipeRoutes: [string, string, unknown?][] = [
      ["GET", `/api/pipelines/${ids.pCB}`],
      ["GET", `/api/pipelines/${ids.pCB}/versions`],
      ["PUT", `/api/pipelines/${ids.pCB}`, { name: "x", sourceConnectionId: ids.A, targetConnectionId: ids.B, definition: cb.definition }],
    ]
    const jobRoutes: [string, string, unknown?][] = [
      ["GET", `/api/jobs/${ids.jCB}`],
      ["PATCH", `/api/jobs/${ids.jCB}`, { name: "x" }],
      ["GET", `/api/jobs/${ids.jCB}/logs?limit=10`],
      ["GET", `/api/jobs/${ids.jCB}/errors?limit=10`],
      ["GET", `/api/jobs/${ids.jCB}/throughput?hours=1`],
      ["GET", `/api/jobs/${ids.jCB}/validations`],
      ["POST", `/api/jobs/${ids.jCB}/validations`, { mode: "count" }],
      ["POST", `/api/jobs/${ids.jCB}/errors/retry`, {}],
      ["POST", `/api/jobs/${ids.jCB}/errors/ignore`, {}],
      ["POST", `/api/jobs/${ids.jCB}/start`, {}],
      ["POST", `/api/jobs/${ids.jCB}/pause`, {}],
      ["POST", `/api/jobs/${ids.jCB}/resume`, {}],
      ["POST", `/api/jobs/${ids.jCB}/stop`, {}],
      ["POST", `/api/jobs/${ids.jCB}/restart-snapshot`, {}],
      ["POST", `/api/jobs/${ids.jCB}/use-latest-pipeline`, {}],
      ["POST", `/api/jobs/${ids.jCB}/cancel`, {}],
      ["GET", `/api/validations/${ids.vCB}`],
    ]
    for (const [m, u, b] of [...connRoutes, ...pipeRoutes, ...jobRoutes]) await expectNotFound(`${G}: rute di luar cakupan`, opL, m, u, b)
    // yang merusak paling akhir
    await expectNotFound(`${G}: rute di luar cakupan`, opL, "DELETE", `/api/jobs/${ids.jCB}`)
    await expectNotFound(`${G}: rute di luar cakupan`, opL, "DELETE", `/api/pipelines/${ids.pCB}`)
    await expectNotFound(`${G}: rute di luar cakupan`, opL, "DELETE", `/api/connections/${ids.C}`)
    const stillThere = (await admin.ok("GET", `/api/jobs/${ids.jCB}`)).job.name === `${TAG} C→B`
    record(`${G}: rute di luar cakupan`, "objek C, C→B tetap utuh sesudah semua percobaan", stillThere, stillThere ? "job C→B tidak berubah (nama sama)" : "job C→B berubah")

    // id C lewat body
    const B2 = `${G}: id lewat body`
    const { password: _pw, ...cNoPass } = connBody(`${TAG} C (PG)`, "pg", DB_C)
    await expectNotFound(B2, opL, "POST", "/api/connections/test", { ...cNoPass, id: ids.C }, "tes koneksi dengan id C (password tersimpan)")
    await expectNotFound(B2, opL, "POST", "/api/pipelines/draft", { sourceConnectionId: ids.C, targetConnectionId: ids.B, tables: ["public.pelanggan_c"], targetNamespace: DB_B }, "draf pipeline dari C")
    await expectNotFound(B2, opL, "POST", "/api/pipelines/plan", { sourceConnectionId: ids.C, targetConnectionId: ids.B, definition: cb.definition }, "rencana pipeline dari C")
    await expectNotFound(B2, opL, "POST", "/api/pipelines/preview", { sourceConnectionId: ids.C, targetConnectionId: ids.B, definition: cb.definition, table: "public.pelanggan_c" }, "pratinjau pipeline dari C")
    await expectNotFound(B2, opL, "POST", "/api/pipelines", { name: `${TAG} curang`, sourceConnectionId: ids.C, targetConnectionId: ids.B, definition: cb.definition }, "buat pipeline dari C")
    await expectNotFound(B2, opL, "PUT", `/api/pipelines/${ids.pAB}`, { name: `${TAG} A→B`, sourceConnectionId: ids.C, targetConnectionId: ids.B, definition: cb.definition }, "ubah pipeline A→B agar bersumber C")
    await expectNotFound(B2, opL, "POST", "/api/jobs", { name: `${TAG} curang`, pipelineId: ids.pCB, mode: "snapshot", start: false }, "buat job dari pipeline C→B")
    await expectNotFound(B2, opL, "POST", "/api/jobs", { name: `${TAG} curang`, pipelineId: ids.pAB, mode: "snapshot", start: false, dependsOn: [ids.jCB] }, "buat job yang bergantung pada job C→B")
    await expectNotFound(B2, opL, "PATCH", `/api/jobs/${ids.jAB}`, { dependsOn: [ids.jCB] }, "ubah job A→B agar bergantung pada job C→B")
    const pipesAfter = (await admin.ok("GET", "/api/pipelines")).pipelines.filter((p: any) => p.name === `${TAG} curang`)
    record(B2, "tidak ada pipeline/job 'curang' yang terbentuk", pipesAfter.length === 0, `${pipesAfter.length} pipeline curang`, pipesAfter.length > 0)

    // nama job dependensi di luar cakupan (dependsOn dipasang admin)
    await admin.ok("PATCH", `/api/jobs/${ids.jAB}`, { dependsOn: [ids.jCB] })
    const dAB = await opL.ok("GET", `/api/jobs/${ids.jAB}`)
    const lAB = await opL.ok("GET", "/api/jobs")
    const depLeak = [...leaksC(dAB), ...leaksC(lAB)]
    record(`${G}: tambahan`, "nama job dependensi di luar cakupan tidak terlihat", depLeak.length === 0, depLeak.length ? `detail/daftar job A→B memuat: ${[...new Set(depLeak)].join(", ")}` : "tidak memuat id atau nama job C→B", depLeak.length > 0)
    // menyimpan pengaturan dari form (yang hanya mengirim dependensi yang terlihat) tidak menghapus dependensi tersembunyi
    await opL.req("PATCH", `/api/jobs/${ids.jAB}`, { name: `${TAG} A→B`, dependsOn: [] })
    const kept = (await admin.ok("GET", `/api/jobs/${ids.jAB}`)).job.dependsOn.map((d: any) => d.id)
    record(`${G}: tambahan`, "dependensi tersembunyi tetap ada sesudah operator menyimpan job", sameSet(kept, [ids.jCB]), `dependensi menurut admin: ${kept.length}`)
    await admin.ok("PATCH", `/api/jobs/${ids.jAB}`, { dependsOn: [] })
    // pesan penolakan hapus koneksi B (dipakai A→B dan C→B) tidak menyebut C→B
    const delB = await opL.req("DELETE", `/api/connections/${ids.B}`)
    const delLeak = leaksC(delB.body)
    record(`${G}: tambahan`, "pesan penolakan hapus koneksi B tidak menyebut pipeline/job C→B", delB.status === 409 && delLeak.length === 0, `HTTP ${delB.status}: ${String(delB.body?.error ?? "").slice(0, 160)}`, delLeak.length > 0)

    // koneksi baru otomatis masuk cakupan
    const D = await opL.req("POST", "/api/connections", connBody(`${TAG} D (PG, dibuat operator)`, "pg", DB_A))
    ids.D = D.body?.connection?.id ?? ""
    const connsAfter = (await opL.ok("GET", "/api/connections")).connections.map((c: any) => c.id)
    const grants = (await admin.ok("GET", "/api/users")).users.find((u: any) => u.id === users.opL.id)?.connectionIds ?? []
    record(G, "koneksi baru buatannya otomatis masuk cakupan", D.status === 200 && connsAfter.includes(ids.D) && grants.includes(ids.D), `HTTP ${D.status}; tampil di daftarnya: ${connsAfter.includes(ids.D)}; tercatat di cakupan: ${grants.includes(ids.D)}`)
    const vD = await viewL.req("GET", `/api/connections/${ids.D}`)
    record(G, "koneksi D tidak terlihat pengguna terbatas lain", vD.status === 404, `viewer terbatas: HTTP ${vD.status}`, vD.status < 300)

    screenshots(opL.cookie)
  }

  // ── viewer terbatas {A} ──
  const V = "viewer terbatas"
  say(`== ${V}`)
  {
    const conns = (await viewL.ok("GET", "/api/connections")).connections.map((c: any) => c.id)
    record(V, "daftar koneksi hanya A", sameSet(conns, [ids.A]), `${conns.length} koneksi`, conns.some((x: string) => x !== ids.A))
    const pipes = (await viewL.ok("GET", "/api/pipelines")).pipelines
    record(V, "tidak melihat pipeline A→B (B tidak diberikan)", pipes.length === 0, `${pipes.length} pipeline`, pipes.length > 0)
    const jobs = (await viewL.ok("GET", "/api/jobs")).jobs
    record(V, "tidak melihat job A→B", jobs.length === 0, `${jobs.length} job`, jobs.length > 0)
    const dash = JSON.stringify(await viewL.ok("GET", "/api/dashboard"))
    const dl = [ids.jAB, ids.pAB, `${TAG} A→B`, ...C_MARKERS].filter((m) => dash.includes(m))
    record(V, "beranda tanpa job/pipeline A→B dan C", dl.length === 0, dl.length ? `memuat: ${dl.join(", ")}` : "bersih", dl.length > 0)
    await expectNotFound(V, viewL, "GET", `/api/jobs/${ids.jAB}`, undefined, "buka job A→B → 404")
    await expectNotFound(V, viewL, "GET", `/api/pipelines/${ids.pAB}`, undefined, "buka pipeline A→B → 404")
    const VM = `${V}: tidak bisa mengubah`
    await expectForbidden(VM, viewL, "PUT", `/api/connections/${ids.A}`, connBody(`${TAG} A (PG)`, "pg", DB_A), "ubah koneksi A")
    await expectForbidden(VM, viewL, "DELETE", `/api/connections/${ids.A}`, undefined, "hapus koneksi A")
    await expectForbidden(VM, viewL, "POST", "/api/connections", connBody(`${TAG} viewer`, "pg", DB_A), "buat koneksi")
    await expectForbidden(VM, viewL, "POST", "/api/connections/test", { ...connBody(`${TAG} viewer`, "pg", DB_A) }, "tes koneksi baru")
    await expectForbidden(VM, viewL, "POST", "/api/pipelines/draft", { sourceConnectionId: ids.A, targetConnectionId: ids.A, tables: ["public.pelanggan_a"], targetNamespace: "public" }, "draf pipeline")
    await expectForbidden(VM, viewL, "POST", "/api/pipelines", { name: `${TAG} viewer`, sourceConnectionId: ids.A, targetConnectionId: ids.A, definition: ab.definition }, "buat pipeline")
    await expectForbidden(VM, viewL, "POST", "/api/jobs", { name: `${TAG} viewer`, pipelineId: ids.pAB, mode: "snapshot", start: false }, "buat job")
    await expectForbidden(VM, viewL, "POST", `/api/jobs/${ids.jAB}/pause`, {}, "jeda job A→B")
    await expectForbidden(VM, viewL, "GET", "/api/users", undefined, "daftar pengguna (khusus admin)")
    await expectForbidden(VM, viewL, "GET", "/api/audit", undefined, "audit log (khusus admin)")

    // admin memberi B: langsung terlihat tanpa login ulang
    await admin.ok("PATCH", `/api/users/${users.viewL.id}`, { connectionIds: [ids.A, ids.B] })
    const jobs2 = (await viewL.ok("GET", "/api/jobs")).jobs.map((j: any) => j.id)
    const dj = await viewL.req("GET", `/api/jobs/${ids.jAB}`)
    record(V, "sesudah admin memberi B: langsung melihat job A→B (sesi yang sama)", sameSet(jobs2, [ids.jAB]) && dj.status === 200, `daftar ${jobs2.length} job, detail HTTP ${dj.status}`)
    await expectForbidden(VM, viewL, "POST", `/api/jobs/${ids.jAB}/pause`, {}, "sesudah diberi B, tetap tidak bisa menjeda job A→B")
    const vCBnow = await viewL.req("GET", `/api/jobs/${ids.jCB}`)
    record(V, "sesudah diberi B, job C→B tetap tidak terlihat", vCBnow.status === 404, `HTTP ${vCBnow.status}`, vCBnow.status < 300)
  }

  // ── operator semua & perubahan cakupan ──
  const A2 = "operator semua"
  {
    const conns = (await opAll.ok("GET", "/api/connections")).connections.map((c: any) => c.id)
    const jobs = (await opAll.ok("GET", "/api/jobs")).jobs.map((j: any) => j.id)
    record(A2, "melihat semua koneksi dan job uji", [ids.A, ids.B, ids.C].every((x) => conns.includes(x)) && [ids.jAB, ids.jCB].every((x) => jobs.includes(x)), `${conns.length} koneksi, ${jobs.length} job`)
    const r = await opAll.req("GET", `/api/validations/${ids.vCB}`)
    record(A2, "buka validasi C→B", r.status === 200, `HTTP ${r.status}`)
  }
  await admin.ok("PATCH", `/api/users/${users.opL.id}`, { scope: "all" })
  {
    const conns = (await opL.ok("GET", "/api/connections")).connections.map((c: any) => c.id)
    const jobs = (await opL.ok("GET", "/api/jobs")).jobs.map((j: any) => j.id)
    const r = await opL.req("GET", `/api/jobs/${ids.jCB}`)
    const u = (await admin.ok("GET", "/api/users")).users.find((x: any) => x.id === users.opL.id)
    record("perubahan cakupan", "operator terbatas diubah ke 'semua': langsung melihat semuanya (sesi yang sama)", conns.includes(ids.C) && jobs.includes(ids.jCB) && r.status === 200, `C terlihat ${conns.includes(ids.C)}, job C→B di daftar ${jobs.includes(ids.jCB)}, detail HTTP ${r.status}; hak koneksi tersisa ${u.connectionIds.length}`)
  }
}

// ───────────────────────── selesai & bersihkan ─────────────────────────
async function finishAndCleanup() {
  const G = "pembersihan"
  try {
    if (!admin.cookie) await admin.login(S.adminEmail, S.adminPass)
  } catch (err) {
    say(`login admin gagal saat pembersihan: ${(err as Error).message}`)
    return
  }
  const all = (await admin.ok("GET", "/api/jobs")).jobs.filter((j: any) => j.name.startsWith(TAG))
  for (const j of all) {
    if (j.status === "running" && (j.mode === "snapshot_cdc" || j.mode === "cdc")) {
      const t = Date.now()
      await admin.req("POST", `/api/jobs/${j.id}/stop`, {})
      const st = await waitFor("CDC berhenti", 180_000, async () => {
        const s = (await jobStatus(admin, j.id)).status
        return ["completed", "failed", "cancelled"].includes(s) ? s : null
      }).catch(() => "timeout")
      record(G, `hentikan CDC ${j.name}`, st === "completed", `${st} dalam ${Math.round((Date.now() - t) / 100) / 10} dtk`)
    } else if (["running", "queued", "paused"].includes(j.status)) {
      await admin.req("POST", `/api/jobs/${j.id}/cancel`, {})
      await waitFor("batal", 180_000, async () => ["completed", "failed", "cancelled"].includes((await jobStatus(admin, j.id)).status)).catch(() => null)
    }
  }
  for (const db of [DB_A, DB_C]) {
    const left = await pgDo("postgres", async (c) => (await c.query(`SELECT slot_name FROM pg_replication_slots WHERE database = $1`, [db])).rows, true).catch(() => [])
    const pubs = await pgDo(db, async (c) => (await c.query(`SELECT pubname FROM pg_publication`)).rows, true).catch(() => null)
    if (pubs !== null) record(G, `tanpa slot/publication sisa di ${db}`, left.length === 0 && pubs.length === 0, `slot ${left.length}, publication ${pubs.length}`)
  }
  for (const j of all) await admin.req("DELETE", `/api/jobs/${j.id}`)
  for (const p of (await admin.ok("GET", "/api/pipelines")).pipelines.filter((p: any) => p.name.startsWith(TAG))) await admin.req("DELETE", `/api/pipelines/${p.id}`)
  for (const c of (await admin.ok("GET", "/api/connections")).connections.filter((c: any) => c.name.startsWith(TAG))) await admin.req("DELETE", `/api/connections/${c.id}`)
  // akun uji: nonaktifkan, cakupan dikosongkan, password diganti acak lagi (tidak disimpan)
  for (const u of (await admin.ok("GET", "/api/users")).users.filter((u: any) => u.email.startsWith(`${TAG}-`))) {
    await admin.req("PATCH", `/api/users/${u.id}`, { active: false, password: randomBytes(24).toString("base64url") + "a1", scope: "all" })
  }
  await dropPg(DB_A)
  await dropPg(DB_C)
  await dropMy(DB_B)
  const usersLeft = (await admin.ok("GET", "/api/users")).users.filter((u: any) => u.email.startsWith(`${TAG}-`) && u.active)
  const conLeft = (await admin.ok("GET", "/api/connections")).connections.filter((c: any) => c.name.startsWith(TAG))
  const jobsLeft = (await admin.ok("GET", "/api/jobs")).jobs.filter((j: any) => j.name.startsWith(TAG))
  const dbs = await pgDo("postgres", async (c) => (await c.query(`SELECT datname FROM pg_database WHERE datname LIKE 'st\\_akses\\_%'`)).rows.length, true)
  const mdbs = await myDo(async (c) => ((await c.query(`SHOW DATABASES LIKE 'st\\_akses\\_%'`)) as any)[0].length)
  record(G, "job/pipeline/koneksi uji terhapus, akun uji nonaktif, database st_akses_* terhapus", !usersLeft.length && !conLeft.length && !jobsLeft.length && !dbs && !mdbs, `akun aktif ${usersLeft.length}, koneksi ${conLeft.length}, job ${jobsLeft.length}, DB PG ${dbs}, DB MySQL ${mdbs}`)
}

function save(error?: string) {
  mkdirSync(OUT, { recursive: true })
  const summary = {
    total: checks.length,
    lolos: checks.filter((c) => c.ok).length,
    gagal: checks.filter((c) => !c.ok).length,
    bocor: checks.filter((c) => c.leak).length,
  }
  writeFileSync(path.join(OUT, "hasil.json"), JSON.stringify({ startedAt: new Date(t0).toISOString(), durationS: Math.round((Date.now() - t0) / 1000), error: error ? redact(error) : null, summary, checks }, null, 2))
  say(`ringkasan: ${summary.lolos}/${summary.total} lolos, ${summary.gagal} gagal, ${summary.bocor} kebocoran → ${OUT}/hasil.json`)
}

;(async () => {
  if (process.argv[2] === "cleanup") {
    await finishAndCleanup()
    return
  }
  let error: string | undefined
  try {
    await scenario()
  } catch (err) {
    error = (err as Error).message
    say(`GALAT: ${error}`)
  }
  try {
    await finishAndCleanup()
  } catch (err) {
    say(`pembersihan gagal: ${(err as Error).message}`)
    error = (error ? `${error}; ` : "") + `pembersihan: ${(err as Error).message}`
  }
  save(error)
  process.exit(error || checks.some((c) => !c.ok) ? 1 : 0)
})()
