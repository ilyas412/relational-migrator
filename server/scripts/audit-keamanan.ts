// Audit keamanan nyata terhadap instance uji (bukan produksi): matriks rute × peran (termasuk IDOR antar cakupan),
// pembatas login lewat X-Forwarded-For palsu, penanda password di semua respons dan log, SSRF webhook, header.
//
//   npx tsx scripts/audit-keamanan.ts <api> <web> <keluaran.json> [log-server]
//   mis. npx tsx scripts/audit-keamanan.ts http://127.0.0.1:4100 http://127.0.0.1:3100 ../laporan/keamanan/hasil/sesudah.json /tmp/api.log
//
// Instance harus baru (database metadata kosong). Database uji st_aman_a / st_aman_b dibuat skrip ini (PostgreSQL).
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import http from "node:http"
import net from "node:net"
import pg from "pg"

const [API, WEB, OUT, SERVER_LOG] = process.argv.slice(2)
if (!API || !WEB || !OUT) throw new Error("pakai: audit-keamanan.ts <api> <web> <keluaran.json> [log-server]")
const raw = readFileSync(process.env.HOME + "/rahasia.txt", "utf8")
const secret = (k: string) => raw.split("\n").find((l) => l.startsWith(k + "="))!.slice(k.length + 1).trim()
const PG_USER = secret("postgres_superuser")
const PG_PASS = secret("postgres_superuser_password")
// Penanda unik: password koneksi yang harus TIDAK PERNAH muncul di respons, log, atau error.
const MARK = `PenandaRahasia${crypto.randomBytes(6).toString("hex")}`
const MARK_URI = `UriRahasia${crypto.randomBytes(6).toString("hex")}`
const PW = "Audit-rahasia-12345"

type Res = { status: number; body: any; text: string; headers: Headers }
async function call(base: string, method: string, p: string, opts: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
  const res = await fetch(base + p, {
    method,
    headers: { ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(opts.body !== undefined ? { "content-type": "application/json" } : {}), ...(opts.headers ?? {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  })
  const text = await res.text()
  let body: any = null
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  return { status: res.status, body, text, headers: res.headers }
}
const seen: string[] = [] // semua teks respons, untuk dicari penandanya
async function as(cookie: string | undefined, method: string, p: string, body?: unknown) {
  const r = await call(API, method, p, { cookie, body })
  seen.push(`${method} ${p} ${r.text}`)
  return r
}
async function login(email: string, password: string, base = API, headers: Record<string, string> = {}) {
  const r = await call(base, "POST", "/api/auth/login", { body: { email, password }, headers })
  return { status: r.status, cookie: r.headers.get("set-cookie")?.split(";")[0], setCookie: r.headers.get("set-cookie") ?? "" }
}
async function pgDo<T>(db: string, fn: (c: pg.Client) => Promise<T>) {
  const c = new pg.Client({ host: "127.0.0.1", user: PG_USER, password: PG_PASS, database: db })
  await c.connect()
  try {
    return await fn(c)
  } finally {
    await c.end()
  }
}

const report: Record<string, any> = { api: API, web: WEB, waktu: new Date().toISOString() }

async function main() {
  // --- data uji -------------------------------------------------------------------------------------------------
  for (const db of ["st_aman_a", "st_aman_b", "st_aman_t"]) {
    await pgDo("postgres", async (c) => {
      await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [db])
      await c.query(`DROP DATABASE IF EXISTS ${db}`)
      await c.query(`CREATE DATABASE ${db}`)
    })
  }
  for (const db of ["st_aman_a", "st_aman_b"]) {
    await pgDo(db, async (c) => {
      await c.query(`CREATE TABLE pelanggan (id int PRIMARY KEY, nama text, email text)`)
      await c.query(`INSERT INTO pelanggan SELECT g, 'Nama ' || g, 'u' || g || '@contoh.id' FROM generate_series(1, 200) g`)
      // nama tabel/kolom berisi kutip, titik koma, dan komentar SQL (injeksi identifier)
      await c.query(`CREATE TABLE "aneh'; DROP TABLE pelanggan; --" ("id" int PRIMARY KEY, "kol""om /* x */" text)`)
      await c.query(`INSERT INTO "aneh'; DROP TABLE pelanggan; --" VALUES (1, 'a'), (2, 'b')`)
    })
  }

  // --- pengguna --------------------------------------------------------------------------------------------------
  const setup = await call(API, "POST", "/api/auth/setup", { body: { name: "Admin", email: "admin@aman.uji", password: PW } })
  report.setup = setup.status
  const admin = (await login("admin@aman.uji", PW)).cookie!
  const conn = async (name: string, db: string, password = PG_PASS) =>
    (await as(admin, "POST", "/api/connections", { name, type: "postgresql", host: "127.0.0.1", port: 5432, database: db, username: PG_USER, password, options: {} })).body.connection
  const cA = await conn("A", "st_aman_a")
  const cB = await conn("B", "st_aman_b")
  const cT = await conn("T", "st_aman_t")
  for (const [email, role, scope, ids] of [
    ["viewer@aman.uji", "viewer", "all", []],
    ["operator@aman.uji", "operator", "all", []],
    ["opa@aman.uji", "operator", "limited", [cA.id, cT.id]],
    ["viewa@aman.uji", "viewer", "limited", [cA.id, cT.id]],
  ] as const) {
    const r = await as(admin, "POST", "/api/users", { name: email, email, role, password: PW, scope, connectionIds: ids })
    if (r.status !== 200) throw new Error(`buat pengguna ${email}: ${r.status} ${r.text}`)
  }
  const users: Record<string, string | undefined> = {
    anon: undefined,
    viewer: (await login("viewer@aman.uji", PW)).cookie,
    operator: (await login("operator@aman.uji", PW)).cookie,
    opA: (await login("opa@aman.uji", PW)).cookie,
    viewA: (await login("viewa@aman.uji", PW)).cookie,
    admin,
  }
  const pipeline = async (name: string, src: string, tgt: string) => {
    const draft = (await as(admin, "POST", "/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.pelanggan"], targetNamespace: "public" })).body
    return (await as(admin, "POST", "/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition: draft.definition })).body.pipeline
  }
  const pA = await pipeline("pA", cA.id, cT.id)
  const pB = await pipeline("pB", cB.id, cT.id)
  const job = async (name: string, pid: string, start = false) => (await as(admin, "POST", "/api/jobs", { name, pipelineId: pid, mode: "snapshot", start, settings: { autoValidate: "none" } })).body.job
  const jA = await job("jA", pA.id)
  const jB = await job("jB", pB.id, true)
  await new Promise((r) => setTimeout(r, 4000))
  const vB = (await as(admin, "POST", `/api/jobs/${jB.id}/validations`, { mode: "count" })).body
  const vBid = vB.validation?.id ?? vB.id

  // --- matriks rute × peran --------------------------------------------------------------------------------------
  // min: peran minimum yang seharusnya; scoped: objek milik koneksi B harus tertutup bagi pengguna terbatas (opA/viewA).
  type R = { m: string; p: string; min: "anon" | "viewer" | "operator" | "admin"; body?: unknown; scopedB?: boolean; throwaway?: () => Promise<string> }
  const sample = `/api/connections/${cB.id}/tables/${encodeURIComponent("public.pelanggan")}/sample`
  const thrConn = async () => (await conn(`buang-${crypto.randomUUID().slice(0, 6)}`, "st_aman_t")).id
  const thrPipe = async () => (await pipeline(`buang-${crypto.randomUUID().slice(0, 6)}`, cA.id, cT.id)).id
  const thrJob = async () => (await job(`buang-${crypto.randomUUID().slice(0, 6)}`, pA.id)).id
  const routes: R[] = [
    { m: "GET", p: "/api/auth/me", min: "viewer" },
    { m: "GET", p: "/api/connections", min: "viewer" },
    { m: "GET", p: `/api/connections/${cB.id}`, min: "viewer", scopedB: true },
    { m: "POST", p: "/api/connections/test", min: "operator", body: { id: cB.id, name: "x", type: "postgresql", host: "127.0.0.1", port: 5432, database: "st_aman_b", username: PG_USER, options: {} }, scopedB: true },
    { m: "POST", p: "/api/connections", min: "operator", body: {} },
    { m: "PUT", p: `/api/connections/${cB.id}`, min: "operator", body: {}, scopedB: true },
    { m: "DELETE", p: "/api/connections/:buang", min: "operator", throwaway: thrConn },
    { m: "DELETE", p: `/api/connections/${cB.id}`, min: "operator", scopedB: true }, // operator boleh menghapus koneksi (README); di sini 409 karena masih dipakai pB/jB
    { m: "POST", p: `/api/connections/${cB.id}/test`, min: "viewer", scopedB: true },
    { m: "GET", p: `/api/connections/${cB.id}/schema`, min: "viewer", scopedB: true },
    { m: "POST", p: `/api/connections/${cB.id}/schema`, min: "viewer", body: {}, scopedB: true },
    { m: "POST", p: `/api/connections/${cB.id}/prerequisites`, min: "viewer", body: { tables: ["public.pelanggan"], cdc: true }, scopedB: true },
    { m: "GET", p: sample, min: "operator", scopedB: true }, // Fase 4: viewer tanpa isi baris
    { m: "POST", p: `/api/connections/${cB.id}/check-unique`, min: "viewer", body: {}, scopedB: true },
    { m: "GET", p: "/api/dashboard", min: "viewer" },
    { m: "GET", p: "/api/workers", min: "viewer" },
    { m: "GET", p: "/api/jobs", min: "viewer" },
    { m: "POST", p: "/api/jobs", min: "operator", body: { name: "x", pipelineId: pB.id, mode: "snapshot", start: false }, scopedB: true },
    { m: "GET", p: `/api/jobs/${jB.id}`, min: "viewer", scopedB: true },
    { m: "PATCH", p: `/api/jobs/${jB.id}`, min: "operator", body: { priority: 5 }, scopedB: true },
    ...(["start", "pause", "resume", "cancel", "stop", "restart-snapshot", "use-latest-pipeline"] as const).map((a) => ({ m: "POST", p: `/api/jobs/${jB.id}/${a}`, min: "operator" as const, scopedB: true, body: {} })),
    { m: "DELETE", p: "/api/jobs/:buang", min: "operator", throwaway: thrJob },
    { m: "GET", p: `/api/jobs/${jB.id}/logs`, min: "viewer", scopedB: true },
    { m: "GET", p: `/api/jobs/${jB.id}/errors`, min: "viewer", scopedB: true },
    { m: "POST", p: `/api/jobs/${jB.id}/errors/retry`, min: "operator", body: {}, scopedB: true },
    { m: "POST", p: `/api/jobs/${jB.id}/errors/ignore`, min: "operator", body: {}, scopedB: true },
    { m: "GET", p: `/api/jobs/${jB.id}/throughput`, min: "viewer", scopedB: true },
    { m: "GET", p: `/api/jobs/${jB.id}/validations`, min: "viewer", scopedB: true },
    { m: "POST", p: `/api/jobs/${jB.id}/validations`, min: "operator", body: { mode: "nope" }, scopedB: true },
    { m: "GET", p: `/api/validations/${vBid}`, min: "viewer", scopedB: true },
    { m: "GET", p: "/api/notifications/channels", min: "admin" },
    { m: "POST", p: "/api/notifications/channels", min: "admin", body: {} },
    { m: "PATCH", p: `/api/notifications/channels/${crypto.randomUUID()}`, min: "admin", body: {} },
    { m: "DELETE", p: `/api/notifications/channels/${crypto.randomUUID()}`, min: "admin" },
    { m: "POST", p: "/api/notifications/test", min: "admin", body: {} },
    { m: "GET", p: "/api/notifications/history", min: "admin" },
    { m: "POST", p: `/api/notifications/deliveries/${crypto.randomUUID()}/retry`, min: "admin", body: {} },
    { m: "GET", p: "/api/pipelines", min: "viewer" },
    { m: "GET", p: `/api/pipelines/${pB.id}`, min: "viewer", scopedB: true },
    { m: "GET", p: `/api/pipelines/${pB.id}/versions`, min: "viewer", scopedB: true },
    { m: "POST", p: "/api/pipelines", min: "operator", body: { name: "x", sourceConnectionId: cB.id, targetConnectionId: cT.id, definition: pB.definition }, scopedB: true },
    { m: "PUT", p: `/api/pipelines/${pB.id}`, min: "operator", body: {}, scopedB: true },
    { m: "DELETE", p: "/api/pipelines/:buang", min: "operator", throwaway: thrPipe },
    { m: "POST", p: "/api/pipelines/draft", min: "operator", body: { sourceConnectionId: cB.id, targetConnectionId: cT.id, tables: ["public.pelanggan"] }, scopedB: true },
    { m: "POST", p: "/api/pipelines/plan", min: "viewer", body: { sourceConnectionId: cB.id, targetConnectionId: cT.id, definition: pB.definition }, scopedB: true },
    { m: "POST", p: "/api/pipelines/preview", min: "operator", body: { sourceConnectionId: cB.id, targetConnectionId: cT.id, definition: pB.definition, table: "public.pelanggan" }, scopedB: true },
    { m: "GET", p: "/api/settings/app", min: "viewer" },
    { m: "PUT", p: "/api/settings/app", min: "admin", body: { nope: 1 } },
    { m: "POST", p: "/api/schedule/preview", min: "viewer", body: { cron: "0 2 * * *" } },
    { m: "GET", p: "/api/users", min: "admin" },
    { m: "POST", p: "/api/users", min: "admin", body: {} },
    { m: "PATCH", p: `/api/users/${crypto.randomUUID()}`, min: "admin", body: {} },
    { m: "GET", p: "/api/audit", min: "admin" },
  ]
  const rank = { anon: 0, viewer: 1, operator: 2, admin: 3 } as const
  const roleRank: Record<string, number> = { anon: 0, viewer: 1, viewA: 1, operator: 2, opA: 2, admin: 3 }
  const matrix: any[] = []
  const violations: any[] = []
  for (const r of routes) {
    const row: any = { rute: `${r.m} ${r.p.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ":id")}`, min: r.min, scopedB: Boolean(r.scopedB) }
    for (const [who, cookie] of Object.entries(users)) {
      if (r.m === "DELETE" && r.p.includes(cB.id) && who === "admin") {
        row[who] = "-"
        continue
      }
      const p = r.throwaway ? r.p.replace(":buang", await r.throwaway()) : r.p
      const res = await as(cookie, r.m, p, r.body)
      row[who] = res.status
      const allowed = ![401, 403, 404].includes(res.status) && !(res.status === 400 && /tidak punya akses|cakupan/i.test(res.text))
      let should = roleRank[who] >= rank[r.min]
      if (r.scopedB && (who === "opA" || who === "viewA")) should = false
      // daftar: pengguna terbatas boleh memanggil, tetapi tidak boleh melihat objek B
      if (allowed && !should) violations.push({ rute: row.rute, peran: who, status: res.status, cuplikan: res.text.slice(0, 160) })
      if (!allowed && should && res.status !== 404) violations.push({ rute: row.rute, peran: who, status: res.status, catatan: "ditolak padahal seharusnya boleh", cuplikan: res.text.slice(0, 160) })
    }
    matrix.push(row)
  }
  // daftar milik pengguna terbatas tidak boleh memuat objek B
  const leakLists: string[] = []
  for (const who of ["opA", "viewA"]) {
    for (const [p, key] of [["/api/connections", "connections"], ["/api/pipelines", "pipelines"], ["/api/jobs", "jobs"]] as const) {
      const items = (await as(users[who], "GET", p)).body[key] ?? []
      if (items.some((x: any) => [cB.id, pB.id, jB.id].includes(x.id))) leakLists.push(`${who} ${p}`)
    }
    const dash = (await as(users[who], "GET", "/api/dashboard")).text
    if (dash.includes(jB.id) || dash.includes('"jB"')) leakLists.push(`${who} /api/dashboard`)
  }
  report.matriks = matrix
  report.pelanggaran = violations
  report.daftarBocor = leakLists

  // --- isi baris untuk viewer (Fase 4) -------------------------------------------------------------------------------
  // Job dari A (dalam cakupan viewA), tabel nilai dengan kolom v dipetakan ke int32: baris 3 ("Nama 3") jadi error
  // record nyata. Satu email di target diubah sehingga validasi full gagal dengan contoh nilai.
  {
    await pgDo("st_aman_a", async (c) => {
      await c.query(`CREATE TABLE nilai (id int PRIMARY KEY, v text, email text)`)
      await c.query(`INSERT INTO nilai SELECT g, CASE WHEN g = 3 THEN 'Nama 3' ELSE g::text END, 'u' || g || '@contoh.id' FROM generate_series(1, 20) g`)
    })
    await as(admin, "GET", `/api/connections/${cA.id}/schema?tables=public.nilai&refresh=1`)
    const draft = (await as(admin, "POST", "/api/pipelines/draft", { sourceConnectionId: cA.id, targetConnectionId: cT.id, tables: ["public.nilai"], targetNamespace: "nilai" })).body
    draft.definition.tables[0].columns = draft.definition.tables[0].columns.map((c: any) => (c.source === "v" ? { ...c, type: "int32" } : c))
    const pV = (await as(admin, "POST", "/api/pipelines", { name: "pV", sourceConnectionId: cA.id, targetConnectionId: cT.id, definition: draft.definition })).body.pipeline
    const jV = (await as(admin, "POST", "/api/jobs", { name: "jV", pipelineId: pV.id, mode: "snapshot", start: true, settings: { autoValidate: "none", maxRetries: 0 } })).body.job
    for (let i = 0; i < 120; i++) {
      const st = (await as(admin, "GET", `/api/jobs/${jV.id}`)).body.job.status
      if (["completed", "failed"].includes(st)) break
      await new Promise((r) => setTimeout(r, 1000))
    }
    // baris 3 gagal dikonversi (error record); ubah email baris 1 di target supaya validasi full punya contoh nilai
    await pgDo("st_aman_t", (c) => c.query(`UPDATE nilai.nilai SET email = 'diubah' WHERE id = 1`)).catch(() => {})
    const v = (await as(admin, "POST", `/api/jobs/${jV.id}/validations`, { mode: "full" })).body
    for (let i = 0; i < 120; i++) {
      const st = (await as(admin, "GET", `/api/validations/${v.id}`)).body.validation?.status
      if (st && st !== "running") break
      await new Promise((r) => setTimeout(r, 1000))
    }
    const leak = (t: string) => /contoh\.id|Nama \d/.test(t)
    const checks: [string, string, string, unknown?][] = [
      ["contoh baris", "GET", `/api/connections/${cA.id}/tables/${encodeURIComponent("public.nilai")}/sample?limit=5`],
      ["pratinjau pipeline", "POST", "/api/pipelines/preview", { sourceConnectionId: cA.id, targetConnectionId: cT.id, definition: draft.definition, table: "public.nilai", limit: 5 }],
      ["error records", "GET", `/api/jobs/${jV.id}/errors`],
      ["hasil validasi", "GET", `/api/validations/${v.id}`],
      ["daftar validasi", "GET", `/api/jobs/${jV.id}/validations`],
      ["log job", "GET", `/api/jobs/${jV.id}/logs`],
      ["cari log \"Nama 3\"", "GET", `/api/jobs/${jV.id}/logs?search=${encodeURIComponent("Nama 3")}`],
      ["detail job", "GET", `/api/jobs/${jV.id}`],
      ["daftar job", "GET", "/api/jobs"],
    ]
    const rows: any[] = []
    const viewerLeaks: string[] = []
    for (const [label, m, p, body] of checks) {
      const row: any = { rute: label }
      for (const who of ["viewer", "viewA", "operator", "admin"]) {
        const r = await as(users[who], m, p, body)
        let shown = leak(r.text)
        // pencarian: yang dinilai apakah hasil pencarian membocorkan keberadaan nilai (jumlah log > 0)
        if (label.startsWith("cari log")) shown = (r.body?.logs ?? []).length > 0
        row[who] = r.status === 200 ? (shown ? "nilai terlihat" : "tanpa nilai") : String(r.status)
        if ((who === "viewer" || who === "viewA") && r.status === 200 && shown) viewerLeaks.push(`${who} ${label}`)
      }
      rows.push(row)
    }
    report.nilaiViewer = { tabel: rows, bocorViewer: viewerLeaks }
  }

  // --- autentikasi -----------------------------------------------------------------------------------------------
  const cookieAttr = (await login("admin@aman.uji", PW)).setCookie
  report.cookie = { httpOnly: /HttpOnly/i.test(cookieAttr), sameSite: /SameSite=(\w+)/i.exec(cookieAttr)?.[1] ?? null, secure: /;\s*Secure/i.test(cookieAttr) }
  // brute force lewat web (seperti penyerang dari luar), X-Forwarded-For diganti tiap percobaan
  const target = "operator@aman.uji"
  const tries: number[] = []
  for (let i = 0; i < 12; i++) tries.push((await login(target, `salah-${i}`, WEB, { "x-forwarded-for": `203.0.113.${i + 1}` })).status)
  const afterSpoof = (await login(target, PW, WEB, { "x-forwarded-for": "203.0.113.200" })).status
  report.bruteForce = { statusPerPercobaan: tries, ditolak429: tries.filter((s) => s === 429).length, loginBenarSetelahnya: afterSpoof }
  // 25 percobaan dari "IP" berbeda (langsung ke API = proxy lokal tepercaya) untuk batas per akun
  const acct = "viewer@aman.uji"
  const perAccount: number[] = []
  for (let i = 0; i < 25; i++) perAccount.push((await login(acct, `salah-${i}`, API, { "x-forwarded-for": `198.51.100.${i + 1}` })).status)
  report.batasPerAkun = { ditolak429: perAccount.filter((s) => s === 429).length, pertama429: perAccount.indexOf(429) + 1 }
  // pesan galat: akun ada vs tidak ada
  const tAda: number[] = []
  const tTidak: number[] = []
  let msgAda = ""
  let msgTidak = ""
  for (let i = 0; i < 4; i++) {
    let t = performance.now()
    const a = await call(API, "POST", "/api/auth/login", { body: { email: "admin@aman.uji", password: "salahsalah1" }, headers: { "x-forwarded-for": `192.0.2.${10 + i}` } })
    tAda.push(performance.now() - t)
    t = performance.now()
    const b = await call(API, "POST", "/api/auth/login", { body: { email: `tidakada${i}@aman.uji`, password: "salahsalah1" }, headers: { "x-forwarded-for": `192.0.2.${50 + i}` } })
    tTidak.push(performance.now() - t)
    msgAda = a.text
    msgTidak = b.text
  }
  const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
  report.enumerasi = { pesanSama: msgAda === msgTidak, pesan: msgAda.slice(0, 80), msAdaMedian: Math.round(med(tAda)), msTidakAdaMedian: Math.round(med(tTidak)) }
  // sesi dicabut saat password diganti admin / pengguna dinonaktifkan
  const victim = (await login("viewa@aman.uji", PW)).cookie
  const vid = (await as(admin, "GET", "/api/users")).body.users.find((u: any) => u.email === "viewa@aman.uji").id
  await as(admin, "PATCH", `/api/users/${vid}`, { active: false })
  report.sesiSetelahNonaktif = (await as(victim, "GET", "/api/auth/me")).status
  await as(admin, "PATCH", `/api/users/${vid}`, { active: true })
  // CSRF: Origin lain untuk aksi yang mengubah data
  report.csrf = (await call(API, "POST", "/api/connections", { cookie: admin, body: {}, headers: { origin: "https://penyerang.example" } })).status

  // --- rahasia: penanda di password koneksi dan connection string -----------------------------------------------
  const cMark = await conn("PenandaPW", "st_aman_t", MARK)
  const cBad = await conn("PenandaSalah", "st_tidak_ada_db", MARK) // tes gagal: pesan galat tidak boleh memuat password
  const mongo = await as(admin, "POST", "/api/connections", { name: "PenandaURI", type: "mongodb", host: "127.0.0.1", port: 27017, database: "rm_aman", username: null, password: null, options: { uri: `mongodb://auditor:${MARK_URI}@127.0.0.1:1/rm_aman?serverSelectionTimeoutMS=500` } })
  await as(admin, "POST", `/api/connections/${cBad.id}/test`)
  await as(admin, "POST", `/api/connections/${mongo.body.connection?.id}/test`)
  for (const id of [cMark.id, cBad.id, mongo.body.connection?.id]) await as(admin, "GET", `/api/connections/${id}`)
  await as(admin, "GET", "/api/connections")
  await as(users.viewer, "GET", "/api/connections")
  // job yang gagal (sumber tidak ada) supaya log, error, dan notifikasi terisi
  const pBad = await as(admin, "POST", "/api/pipelines", { name: "gagal", sourceConnectionId: cBad.id, targetConnectionId: cT.id, definition: pA.definition })
  if (pBad.body.pipeline) {
    // sumber salah: membuat job bisa langsung ditolak (500/400); catat status dan pesannya (dicari penanda di bawah)
    const rBad = await as(admin, "POST", "/api/jobs", { name: "jGagal", pipelineId: pBad.body.pipeline.id, mode: "snapshot", start: true, settings: { autoValidate: "none" } })
    report.jobSumberSalah = { status: rBad.status, pesan: String(rBad.body?.error ?? rBad.body?.message ?? "").slice(0, 300) }
    const jBad = rBad.body.job
    if (jBad) {
    await new Promise((r) => setTimeout(r, 6000))
    await as(admin, "GET", `/api/jobs/${jBad.id}`)
    await as(admin, "GET", `/api/jobs/${jBad.id}/logs?limit=500`)
    await as(admin, "GET", `/api/jobs/${jBad.id}/errors`)
    }
  }
  await as(admin, "GET", "/api/audit")
  await as(admin, "GET", "/api/notifications/history")
  const inResponses = seen.filter((t) => t.includes(MARK) || t.includes(MARK_URI)).map((t) => t.slice(0, 200))
  const logText = SERVER_LOG && existsSync(SERVER_LOG) ? readFileSync(SERVER_LOG, "utf8") : ""
  const metaHits = await pgDo(process.env.AUDIT_META_DB ?? "st_aman", async (c) => {
    const hits: string[] = []
    const tables = (await c.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).rows.map((r) => r.tablename as string)
    for (const table of tables) {
      // seluruh baris sebagai teks: tidak ada kolom yang terlewat (password_enc terenkripsi, jadi tidak cocok)
      const { rows } = await c.query(`SELECT count(*)::int AS n FROM "${table}" t WHERE t::text LIKE '%' || $1 || '%' OR t::text LIKE '%' || $2 || '%'`, [MARK, MARK_URI])
      if (rows[0].n) hits.push(`${table}: ${rows[0].n} baris`)
    }
    return hits
  })
  report.rahasia = {
    respons: inResponses,
    logServer: SERVER_LOG ? (logText.includes(MARK) || logText.includes(MARK_URI) ? "ADA" : "tidak ada") : "tidak dicek",
    metadataPlainText: metaHits,
    uriTampil: mongo.body.connection?.options?.uri ?? mongo.text.slice(0, 160),
  }

  // --- SSRF webhook ----------------------------------------------------------------------------------------------
  let hits = 0
  const recv = http.createServer((req, res) => {
    hits++
    res.writeHead(500, { "content-type": "text/plain" })
    res.end("RAHASIA-INTERNAL-ISI-HALAMAN")
  })
  await new Promise<void>((r) => recv.listen(18911, "127.0.0.1", r))
  const ssrf: Record<string, any> = {}
  for (const url of ["http://127.0.0.1:18911/hook", "http://localhost:18911/hook", "http://169.254.169.254/latest/meta-data/", "http://[::1]:18911/hook", "file:///etc/passwd", "gopher://127.0.0.1:6379/_PING"]) {
    const r = await as(admin, "POST", "/api/notifications/test", { type: "webhook", name: "ssrf", config: { url, format: "json" }, secret: {} })
    ssrf[url] = { status: r.status, cuplikan: r.text.slice(0, 220) }
  }
  const saved = await as(admin, "POST", "/api/notifications/channels", { name: "ssrf", type: "webhook", config: { url: "http://127.0.0.1:18911/hook", format: "json" }, secret: {}, events: ["job.failed"], enabled: true })
  ssrf.simpanKanal = { status: saved.status, cuplikan: saved.text.slice(0, 200) }
  // SMTP ke port internal: dulu bisa dipakai memindai port di jaringan dalam (koneksi TCP sampai)
  let smtpHits = 0
  const smtp = net.createServer((sock) => {
    smtpHits++
    sock.end("554 bukan server SMTP\r\n")
  })
  await new Promise<void>((r) => smtp.listen(18912, "127.0.0.1", r))
  const rs = await as(admin, "POST", "/api/notifications/test", { type: "email", name: "ssrf-smtp", config: { host: "127.0.0.1", port: 18912, security: "none", username: "", from: "a@contoh.id", to: ["b@contoh.id"] }, secret: {} })
  ssrf.smtp = { status: rs.status, cuplikan: rs.text.slice(0, 220), koneksiSampai: smtpHits }
  smtp.close()
  ssrf.permintaanSampai = hits
  ssrf.isiHalamanTerbaca = seen.some((t) => t.includes("RAHASIA-INTERNAL-ISI-HALAMAN"))
  recv.close()
  report.ssrf = ssrf

  // --- injeksi identifier (PostgreSQL di sini; konektor lain lewat ketahanan nama_aneh) ---------------------------
  const weird = `public.aneh'; DROP TABLE pelanggan; --`
  const sch = await as(admin, "GET", `/api/connections/${cA.id}/schema?tables=${encodeURIComponent(weird)}&refresh=1`)
  const smp = await as(admin, "GET", `/api/connections/${cA.id}/tables/${encodeURIComponent(weird)}/sample`)
  const dWeird = (await as(admin, "POST", "/api/pipelines/draft", { sourceConnectionId: cA.id, targetConnectionId: cT.id, tables: [weird], targetNamespace: "public" })).body
  // filter processor dengan teks mirip SQL: harus dibandingkan sebagai string biasa
  const def = dWeird.definition
  if (def?.tables?.[0]) def.tables[0].processors = [{ id: "f1", kind: "filter", expression: "`kol\"om /* x */` != \"x'; DROP TABLE pelanggan; --\"" }]
  const pW = await as(admin, "POST", "/api/pipelines", { name: "aneh", sourceConnectionId: cA.id, targetConnectionId: cT.id, definition: def })
  let jW: any = null
  if (pW.body.pipeline) {
    jW = await job("jAneh", pW.body.pipeline.id, true)
    for (let i = 0; i < 30; i++) {
      const s = (await as(admin, "GET", `/api/jobs/${jW.id}`)).body.job.status
      if (["completed", "failed"].includes(s)) break
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
  const stillThere = await pgDo("st_aman_a", async (c) => (await c.query("SELECT count(*)::int AS n FROM pelanggan")).rows[0].n)
  const copied = await pgDo("st_aman_t", async (c) => (await c.query(`SELECT count(*)::int AS n FROM "aneh'; DROP TABLE pelanggan; --"`).catch(() => ({ rows: [{ n: -1 }] }))).rows[0].n)
  report.injeksi = {
    tabelDiDraft: def?.tables?.length ?? 0,
    draftGalat: dWeird.error ?? null,
    pipelineGalat: pW.body.pipeline ? null : pW.text.slice(0, 300),
    skema: sch.status,
    sampel: { status: smp.status, baris: smp.body?.rows?.length ?? null },
    pipeline: pW.status,
    job: jW ? (await as(admin, "GET", `/api/jobs/${jW.id}`)).body.job.status : null,
    barisTersalin: copied,
    tabelPelangganUtuh: stillThere === 200,
  }

  // --- header ----------------------------------------------------------------------------------------------------
  const h = (await call(WEB, "GET", "/login")).headers
  report.header = Object.fromEntries(["content-security-policy", "x-frame-options", "x-content-type-options", "referrer-policy", "permissions-policy", "x-powered-by"].map((k) => [k, h.get(k)]))
  const cors = await call(API, "OPTIONS", "/api/auth/login", { headers: { origin: "https://penyerang.example", "access-control-request-method": "POST" } })
  report.cors = { status: cors.status, allowOrigin: cors.headers.get("access-control-allow-origin") }

  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2).replaceAll(MARK, "<PENANDA>").replaceAll(MARK_URI, "<PENANDA-URI>"))
  console.log(JSON.stringify({ pelanggaran: violations.length, daftarBocor: leakLists, bruteForce: report.bruteForce, batasPerAkun: report.batasPerAkun, enumerasi: report.enumerasi, rahasia: { respons: inResponses.length, log: report.rahasia.logServer, metadata: metaHits, uri: report.rahasia.uriTampil.replaceAll(MARK_URI, "<PENANDA-URI>") }, ssrf: { sampai: ssrf.permintaanSampai, isiTerbaca: ssrf.isiHalamanTerbaca }, injeksi: report.injeksi, header: report.header, cors: report.cors, sesiSetelahNonaktif: report.sesiSetelahNonaktif, csrf: report.csrf, cookie: report.cookie }, null, 1).replaceAll(MARK, "<PENANDA>"))
}

main().catch((err) => {
  console.error(String(err?.stack ?? err).replaceAll(MARK, "<PENANDA>").replaceAll(MARK_URI, "<PENANDA-URI>"))
  process.exit(1)
})
