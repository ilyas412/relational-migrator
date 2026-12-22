/**
 * Uji lanjut CDC MongoDB lintas versi driver: job mg-pg dimulai oleh instance A (kode lama), instance A dimatikan
 * paksa, sumber diubah selama mati, lalu instance B (kode baru) melanjutkan dari checkpoint/resume token milik A.
 *
 *   UJI_API=http://127.0.0.1:4100 npx tsx scripts/uji-lanjut-driver.ts siapkan      # di instance A
 *   npx tsx scripts/uji-lanjut-driver.ts selama-mati                                # A mati: ubah sumber
 *   UJI_API=http://127.0.0.1:4100 npx tsx scripts/uji-lanjut-driver.ts periksa      # di instance B
 *   UJI_API=http://127.0.0.1:4100 npx tsx scripts/uji-lanjut-driver.ts bersih
 *
 * Database uji: MongoDB rm_drv_src (cluster bersama, 3.000 dokumen) dan PostgreSQL st_drv_tgt. Instance uji harus
 * memakai database metadata sendiri (bukan universal_migrator); admin pertama dibuat lewat /api/auth/setup bila belum
 * ada. Kredensial dari ~/rahasia.txt dan ~/mongo-rm.uri, tidak pernah dicetak. Keadaan antar langkah disimpan di
 * UJI_STATE (bawaan ../laporan/mongodb-driver/hasil/lanjut-driver.json).
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import path from "node:path"
import pg from "pg"
import { MongoClient, Decimal128, Long } from "mongodb"

const home = process.env.HOME!
const raw = readFileSync(path.join(home, "rahasia.txt"), "utf8")
const secret = (k: string) => raw.split("\n").find((l) => l.startsWith(k + "="))!.slice(k.length + 1).trim()
const mongoRaw = readFileSync(path.join(home, "mongo-rm.uri"), "utf8").trim()
const um = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@(.*)$/.exec(mongoRaw)
if (!um) throw new Error("format ~/mongo-rm.uri tidak dikenali")
const [mu, mp] = um[2].split(":")
const MONGO = { user: decodeURIComponent(mu), pass: decodeURIComponent(mp ?? ""), uriNoCred: um[1] + um[3], host: um[3].split(/[,/:]/)[0] }
const SECRETS = [secret("postgres_rm_password"), secret("postgres_superuser_password"), secret("app_admin_password"), MONGO.pass, mongoRaw].filter((v) => v.length >= 6)
const redact = (s: string) => SECRETS.reduce((a, v) => a.split(v).join("***"), s)

const API = process.env.UJI_API ?? "http://127.0.0.1:4100"
const STATE = process.env.UJI_STATE ?? path.resolve(import.meta.dirname, "../../laporan/mongodb-driver/hasil/lanjut-driver.json")
const SRC_DB = "rm_drv_src"
const TGT_DB = "st_drv_tgt"
const N = 3000
const t0 = Date.now()
const say = (m: string) => console.log(`[lanjut +${Math.round((Date.now() - t0) / 1000)}s] ${redact(m)}`)

type State = { jobId?: string; ids?: Record<string, string>; steps: Record<string, unknown> }
const state: State = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { steps: {} }
const save = () => {
  mkdirSync(path.dirname(STATE), { recursive: true })
  writeFileSync(STATE, redact(JSON.stringify(state, null, 2)))
}

let cookie = ""
async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(API + url, {
    method,
    headers: body === undefined ? { cookie } : { "content-type": "application/json", cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const sc = res.headers.get("set-cookie")
  if (sc) cookie = sc.split(";")[0]
  const text = await res.text()
  if (!res.ok) throw new Error(redact(`${method} ${url} → ${res.status}: ${text.slice(0, 600)}`))
  return (text ? JSON.parse(text) : null) as T
}
async function login() {
  const creds = { email: secret("app_admin_email"), password: secret("app_admin_password") }
  const me = await fetch(API + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...creds, name: "Admin Uji" }) })
  if (me.ok) say("admin pertama instance uji dibuat")
  await api("POST", "/api/auth/login", creds)
}
async function waitFor<T>(what: string, ms: number, fn: () => Promise<T | null>, every = 1000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`waktu habis menunggu: ${what}`)
    await new Promise((r) => setTimeout(r, every))
  }
}
const mongo = async () => new MongoClient(mongoRaw, { serverSelectionTimeoutMS: 15_000 }).connect()
const pgAdmin = async (db = "postgres") => {
  const c = new pg.Client({ host: "127.0.0.1", user: secret("postgres_superuser"), password: secret("postgres_superuser_password"), database: db })
  await c.connect()
  return c
}
const doc = (i: number, ver: number) => ({ _id: i, label: `dok ${i} v${ver}`, n: Long.fromNumber(i * 1000 + ver), nilai: Decimal128.fromString(`${i}.${String(ver).padStart(2, "0")}`) })

/** Bandingkan sumber dan target: jumlah, himpunan _id, dan jumlah n (dihitung terpisah, bukan oleh aplikasi). */
async function compare() {
  const m = await mongo()
  const src = await m.db(SRC_DB).collection("items").find({}, { projection: { _id: 1, n: 1, label: 1 } }).toArray()
  await m.close()
  const map = state.steps.mapping as { table: string; id: string; n: string; label: string }
  const c = await pgAdmin(TGT_DB)
  const rows = (await c.query(`SELECT "${map.id}"::bigint AS id, "${map.n}"::bigint AS n, "${map.label}" AS label FROM "${map.table}"`)).rows
  await c.end()
  const s = new Map(src.map((d) => [Number(d._id), `${Number(d.n)}|${d.label}`]))
  const t = new Map(rows.map((r) => [Number(r.id), `${Number(r.n)}|${r.label}`]))
  let beda = 0
  for (const [k, v] of s) if (t.get(k) !== v) beda++
  for (const k of t.keys()) if (!s.has(k)) beda++
  return { sumber: s.size, target: t.size, beda }
}
async function jobDetail() {
  return api("GET", `/api/jobs/${state.jobId}`)
}
/** Posisi CDC tersimpan: resume token (_data) bila sudah ada perubahan yang ditulis, selain itu titik mulai. */
const tokenOf = (d: any) => {
  const p = d.cdc?.position
  const data = p?.token?._data
  if (data) return `resume token ${String(data).slice(0, 20)}… (${String(data).length} karakter)`
  return p ? `posisi ${JSON.stringify(p).slice(0, 80)}` : `belum ada posisi; titik mulai ${JSON.stringify(d.cdc?.start ?? null).slice(0, 80)}`
}

async function siapkan() {
  await login()
  const m = await mongo()
  await m.db(SRC_DB).dropDatabase()
  await m.db(SRC_DB).collection("items").insertMany(Array.from({ length: N }, (_, k) => doc(k + 1, 0)))
  await m.close()
  const c = await pgAdmin()
  await c.query(`DROP DATABASE IF EXISTS ${TGT_DB} WITH (FORCE)`)
  await c.query(`CREATE DATABASE ${TGT_DB} OWNER "${secret("postgres_rm_user")}"`)
  await c.end()
  const ids: Record<string, string> = {}
  ids.src = (await api("POST", "/api/connections", { name: "drv sumber", type: "mongodb", host: MONGO.host, port: 27017, database: SRC_DB, username: MONGO.user, password: MONGO.pass, options: { uri: MONGO.uriNoCred } })).connection.id
  ids.tgt = (await api("POST", "/api/connections", { name: "drv target", type: "postgresql", host: "127.0.0.1", port: 5432, database: TGT_DB, username: secret("postgres_rm_user"), password: secret("postgres_rm_password"), options: {} })).connection.id
  for (const k of ["src", "tgt"]) {
    const t = await api("POST", `/api/connections/${ids[k]}/test`)
    if (!t.ok) throw new Error(`tes koneksi ${k} gagal: ${t.error}`)
  }
  const tables = [`${SRC_DB}.items`]
  await api("GET", `/api/connections/${ids.src}/schema?tables=${encodeURIComponent(tables.join(","))}&refresh=1`)
  const draft = await api("POST", "/api/pipelines/draft", { sourceConnectionId: ids.src, targetConnectionId: ids.tgt, tables, targetNamespace: "public" })
  const t = draft.definition.tables[0]
  const col = (s: string) => t.columns.find((c: any) => c.source === s)?.target
  state.steps.mapping = { table: t.target.name, id: col("_id"), n: col("n"), label: col("label") }
  ids.pipeline = (await api("POST", "/api/pipelines", { name: "drv mg-pg", sourceConnectionId: ids.src, targetConnectionId: ids.tgt, definition: draft.definition })).pipeline.id
  const { job } = await api("POST", "/api/jobs", { name: "drv mg-pg", pipelineId: ids.pipeline, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
  state.jobId = job.id
  state.ids = ids
  save()
  await waitFor("snapshot selesai, CDC berjalan", 10 * 60_000, async () => {
    const d = await jobDetail()
    if (d.job.status === "failed") throw new Error(`job gagal: ${d.job.error}`)
    return d.job.phase === "cdc" ? d : null
  })
  // perubahan pertama, diterapkan oleh instance A
  const m2 = await mongo()
  const coll = m2.db(SRC_DB).collection("items")
  await coll.insertMany(Array.from({ length: 100 }, (_, k) => doc(N + k + 1, 1)))
  for (let i = 1; i <= 50; i++) await coll.replaceOne({ _id: i }, doc(i, 1))
  await coll.deleteMany({ _id: { $gt: 2900, $lte: 2950 } })
  await m2.close()
  const cmp = await waitFor("perubahan pertama sampai target", 120_000, async () => {
    const r = await compare()
    return r.beda === 0 ? r : null
  }, 2000)
  // tunggu checkpoint melewati perubahan terakhir (posisi tersimpan setelah ditulis ke target)
  await new Promise((r) => setTimeout(r, 5000))
  const d = await jobDetail()
  state.steps.siapkan = { status: d.job.status, fase: d.job.phase, banding: cmp, checkpointA: tokenOf(d), positionLabel: d.checkpoint?.positionLabel }
  save()
  say(`siap: job ${state.jobId} CDC, ${JSON.stringify(cmp)}, checkpoint A ${tokenOf(d)}`)
}

async function selamaMati() {
  const m = await mongo()
  const coll = m.db(SRC_DB).collection("items")
  await coll.insertMany(Array.from({ length: 200 }, (_, k) => doc(N + 1000 + k + 1, 2)))
  for (let i = 51; i <= 150; i++) await coll.updateOne({ _id: i }, { $set: { label: `dok ${i} v2`, n: Long.fromNumber(i * 1000 + 2) } })
  await coll.deleteMany({ _id: { $gt: 2800, $lte: 2850 } })
  const total = await coll.countDocuments()
  await m.close()
  state.steps.selamaMati = { insert: 200, update: 100, delete: 50, dokumenSumber: total }
  save()
  say(`saat instance mati: 200 insert, 100 update, 50 delete; sumber ${total} dokumen`)
}

async function periksa() {
  await login()
  const before = await jobDetail()
  say(`setelah start instance B: status ${before.job.status}, fase ${before.job.phase}, checkpoint ${tokenOf(before)}`)
  const cmp = await waitFor("perubahan selama mati sampai target", 5 * 60_000, async () => {
    const d = await jobDetail()
    if (d.job.status === "failed") throw new Error(`job gagal: ${d.job.error}`)
    const r = await compare()
    return r.beda === 0 && d.job.phase === "cdc" ? r : null
  }, 2000)
  // perubahan langsung, diterapkan oleh instance B
  const m = await mongo()
  const coll = m.db(SRC_DB).collection("items")
  await coll.insertMany(Array.from({ length: 50 }, (_, k) => doc(N + 2000 + k + 1, 3)))
  await coll.updateMany({ _id: { $lte: 20 } }, { $set: { label: "v3" } })
  await m.close()
  const cmp2 = await waitFor("perubahan langsung di instance B", 120_000, async () => {
    const r = await compare()
    return r.beda === 0 ? r : null
  }, 2000)
  const { id: vid } = await api("POST", `/api/jobs/${state.jobId}/validations`, { mode: "full" })
  const v = await waitFor("validasi full", 10 * 60_000, async () => {
    const { validation } = await api("GET", `/api/validations/${vid}`)
    return validation.status === "running" ? null : validation
  }, 2000)
  await new Promise((r) => setTimeout(r, 5000))
  const after = await jobDetail()
  const snapRestarts = (after.events ?? []).filter((e: any) => /ulangi snapshot|resnapshot/i.test(e.message ?? "")).length
  state.steps.periksa = {
    statusSetelahStart: before.job.status,
    checkpointSaatStart: tokenOf(before),
    bandingSetelahLanjut: cmp,
    bandingPerubahanLangsung: cmp2,
    validasi: { status: v.status, ringkas: v.summary ?? v.result ?? null },
    checkpointB: tokenOf(after),
    fase: after.job.phase,
    errorRecords: after.tables?.reduce((a: number, t: any) => a + (t.rowsError ?? 0), 0),
    ulangSnapshot: snapRestarts,
  }
  save()
  say(`lanjut: ${JSON.stringify(cmp)}; langsung: ${JSON.stringify(cmp2)}; validasi ${v.status}; error records ${state.steps.periksa && (state.steps.periksa as any).errorRecords}`)
  if (v.status !== "passed" || (state.steps.periksa as any).errorRecords) process.exitCode = 1
}

async function bersih() {
  await login().catch(() => {})
  if (state.jobId) {
    await api("POST", `/api/jobs/${state.jobId}/cancel`).catch(() => {})
    await waitFor("job berhenti", 60_000, async () => {
      const d = await jobDetail().catch(() => null)
      return !d || !["running", "queued", "paused"].includes(d.job.status) ? true : null
    }).catch(() => {})
    await api("DELETE", `/api/jobs/${state.jobId}`).catch(() => {})
  }
  if (state.ids?.pipeline) await api("DELETE", `/api/pipelines/${state.ids.pipeline}`).catch(() => {})
  for (const k of ["src", "tgt"]) if (state.ids?.[k]) await api("DELETE", `/api/connections/${state.ids[k]}`).catch(() => {})
  const m = await mongo()
  await m.db(SRC_DB).dropDatabase()
  const left = (await m.db().admin().listDatabases()).databases.filter((d) => d.name === SRC_DB).length
  await m.close()
  const c = await pgAdmin()
  await c.query(`DROP DATABASE IF EXISTS ${TGT_DB} WITH (FORCE)`)
  await c.end()
  state.steps.bersih = { mongoSisa: left }
  save()
  say(`bersih: ${SRC_DB} sisa ${left}, ${TGT_DB} dihapus`)
}

const step = process.argv[2]
const fns: Record<string, () => Promise<void>> = { siapkan, "selama-mati": selamaMati, periksa, bersih }
if (!fns[step]) {
  console.error("langkah: siapkan | selama-mati | periksa | bersih")
  process.exit(2)
}
fns[step]().catch((e) => {
  say(`GALAT: ${(e as Error).stack ?? e}`)
  process.exit(1)
})
