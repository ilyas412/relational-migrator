// Uji kebocoran: satu job snapshot+CDC PostgreSQL → PostgreSQL di rm-api (127.0.0.1:4000) selama DURASI menit,
// penulisan ±LAJU op/dtk. Tiap 10 dtk: RSS dan jumlah fd proses rm-api (/proc/<pid>), koneksi ke database sumber dan
// target (pg_stat_activity), slot replikasi. Job dijeda lalu dilanjutkan SIKLUS kali; setelah tiap jeda koneksi dan
// fd harus kembali ke dasar. Akhir: tabel dibandingkan baris per baris, job dihapus, slot harus hilang.
//
//   npx tsx scripts/uji-bocor.ts [durasi_menit=60] [laju=200] [siklus=20]
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs"
import { execFileSync } from "node:child_process"
import path from "node:path"
import pg from "pg"

const DURASI = Number(process.argv[2] ?? 60)
const LAJU = Number(process.argv[3] ?? 200)
const SIKLUS = Number(process.argv[4] ?? 20)
const SRC = "st_bocor_src"
const TGT = "st_bocor_tgt"
const API = "http://127.0.0.1:4000"
const OUT = path.resolve(import.meta.dirname, "../../laporan/stabilitas/hasil/bocor.json")
const raw = readFileSync(process.env.HOME + "/rahasia.txt", "utf8")
const secret = (k: string) => raw.split("\n").find((l) => l.startsWith(k + "="))!.slice(k.length + 1).trim()
const PGU = secret("postgres_superuser")
const PGP = secret("postgres_superuser_password")
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const say = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`)

async function pgc(db: string) {
  const c = new pg.Client({ host: "127.0.0.1", user: PGU, password: PGP, database: db, application_name: "uji-bocor" })
  await c.connect()
  return c
}
let cookie = ""
async function api(method: string, p: string, body?: unknown) {
  const r = await fetch(API + p, { method, headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(`${method} ${p} ${r.status} ${JSON.stringify(j)}`)
  return j
}
const apiPid = () => Number(execFileSync("systemctl", ["show", "-p", "MainPID", "--value", "rm-api"], { encoding: "utf8" }).trim())
function proc(pid: number) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8")
  return { rssMb: Math.round(Number(/VmRSS:\s+(\d+)/.exec(status)![1]) / 1024), fd: readdirSync(`/proc/${pid}/fd`).length }
}

async function main() {
  const login = await fetch(API + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: secret("app_admin_email"), password: secret("app_admin_password") }) })
  cookie = login.headers.get("set-cookie")!.split(";")[0]
  await cleanup()

  // database uji
  const admin = await pgc("postgres")
  for (const db of [SRC, TGT]) {
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [db])
    await admin.query(`DROP DATABASE IF EXISTS ${db}`)
    await admin.query(`CREATE DATABASE ${db}`)
  }
  const s = await pgc(SRC)
  await s.query("CREATE TABLE items (id bigint PRIMARY KEY, v text NOT NULL, n int NOT NULL, t timestamptz NOT NULL DEFAULT now())")
  await s.query("INSERT INTO items SELECT g, md5(g::text), g % 1000, now() FROM generate_series(1, 50000) g")
  await s.end()

  const active = (await api("GET", "/api/jobs?status=running,queued,paused")).jobs
  if (active.length) throw new Error(`ada job aktif: ${active.map((j: any) => j.name).join(", ")}`)

  const sample = async (label: string) => {
    const pid = apiPid()
    const p = proc(pid)
    const { rows } = await admin.query(
      `SELECT (SELECT count(*) FROM pg_stat_activity WHERE datname = $1 AND application_name <> 'uji-bocor')::int AS src,
              (SELECT count(*) FROM pg_stat_activity WHERE datname = $2 AND application_name <> 'uji-bocor')::int AS tgt,
              (SELECT count(*) FROM pg_replication_slots WHERE slot_name LIKE 'rm_slot_%')::int AS slots,
              (SELECT count(*) FROM pg_replication_slots WHERE slot_name LIKE 'rm_slot_%' AND active)::int AS slots_aktif`,
      [SRC, TGT]
    )
    return { t: Math.round((Date.now() - t0) / 1000), label, pid, ...p, ...rows[0] }
  }
  const t0 = Date.now()
  const dasar = await sample("dasar sebelum job")
  say(`dasar: ${JSON.stringify(dasar)}`)

  const conn = async (name: string, db: string) =>
    (await api("POST", "/api/connections", { name, type: "postgresql", host: "127.0.0.1", port: 5432, database: db, username: PGU, password: PGP, options: {}, maxConcurrentJobs: 2 })).connection.id
  const src = await conn("bocor sumber", SRC)
  const tgt = await conn("bocor target", TGT)
  const draft = await api("POST", "/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.items"], targetNamespace: "public" })
  const { pipeline } = await api("POST", "/api/pipelines", { name: "bocor", sourceConnectionId: src, targetConnectionId: tgt, definition: draft.definition })
  const { job } = await api("POST", "/api/jobs", { name: "bocor", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { autoValidate: "none" } })
  const detail = async () => (await api("GET", `/api/jobs/${job.id}`)).job
  for (let i = 0; i < 300 && !((await detail()).phase === "cdc"); i++) await sleep(1000)
  say("snapshot selesai, CDC berjalan")

  // penulis: 2 sesi, LAJU op/dtk total, campuran 60% insert / 30% update / 10% delete
  let stop = false
  let nextId = 1_000_000
  let ops = 0
  const writer = async (k: number) => {
    const c = await pgc(SRC)
    const per = LAJU / 2
    let tick = Date.now()
    while (!stop) {
      const r = Math.random()
      if (r < 0.6) await c.query("INSERT INTO items(id, v, n) VALUES ($1::bigint, md5($1::bigint::text), $2)", [nextId++, k])
      else if (r < 0.9) await c.query("UPDATE items SET n = n + 1, t = now() WHERE id = (SELECT id FROM items OFFSET floor(random() * 1000) LIMIT 1)")
      else await c.query("DELETE FROM items WHERE id = (SELECT id FROM items ORDER BY id OFFSET floor(random() * 1000) LIMIT 1)")
      ops++
      tick += 1000 / per
      const wait = tick - Date.now()
      if (wait > 0) await sleep(wait)
      else if (wait < -2000) tick = Date.now()
    }
    await c.end()
  }
  const writers = [writer(1), writer(2)]

  const samples: any[] = []
  const cycles: any[] = []
  const endAt = Date.now() + DURASI * 60_000
  const cycleEvery = (DURASI * 60_000) / (SIKLUS + 1)
  let nextCycle = Date.now() + cycleEvery
  let nextSample = Date.now()
  let lastPrint = 0
  while (Date.now() < endAt) {
    if (Date.now() >= nextSample) {
      const j = await detail()
      const x = { ...(await sample(j.phase)), ops, lagDtk: j.cdcLagSeconds ?? j.lagSeconds ?? null }
      samples.push(x)
      nextSample += 10_000
      if (Date.now() - lastPrint > 300_000) {
        say(`sampel: ${JSON.stringify(x)}`)
        lastPrint = Date.now()
      }
    }
    if (cycles.length < SIKLUS && Date.now() >= nextCycle) {
      const t = Date.now()
      await api("POST", `/api/jobs/${job.id}/pause`)
      for (let i = 0; i < 120 && (await detail()).status !== "paused"; i++) await sleep(500)
      const pausedMs = Date.now() - t
      await sleep(5000)
      const saatJeda = await sample("dijeda")
      await api("POST", `/api/jobs/${job.id}/resume`)
      const t2 = Date.now()
      for (let i = 0; i < 240; i++) {
        const d = await detail()
        if (d.status === "running" && d.phase === "cdc") break
        await sleep(500)
      }
      cycles.push({ ke: cycles.length + 1, jedaMs: pausedMs, lanjutMs: Date.now() - t2, saatJeda })
      say(`siklus ${cycles.length}/${SIKLUS}: jeda ${pausedMs} ms, lanjut ${Date.now() - t2} ms, saat jeda src=${saatJeda.src} tgt=${saatJeda.tgt} fd=${saatJeda.fd} rss=${saatJeda.rssMb}`)
      nextCycle += cycleEvery
    }
    await sleep(500)
  }
  stop = true
  await Promise.all(writers)
  say(`penulisan selesai: ${ops} operasi`)

  // tunggu sama
  const cmp = async () => {
    const a = await pgc(SRC)
    const b = await pgc(TGT)
    const q = "SELECT count(*)::int AS n, coalesce(sum(hashtext(id::text || v || n::text)::bigint), 0)::text AS h FROM items"
    const [x, y] = [(await a.query(q)).rows[0], (await b.query(q)).rows[0]]
    await a.end()
    await b.end()
    return { sumber: x, target: y, sama: x.n === y.n && x.h === y.h }
  }
  let akhir = await cmp()
  for (let i = 0; i < 120 && !akhir.sama; i++) {
    await sleep(2000)
    akhir = await cmp()
  }
  say(`perbandingan akhir: ${JSON.stringify(akhir)}`)
  const sebelumHapus = await sample("sebelum job dihapus")
  await api("POST", `/api/jobs/${job.id}/cancel`).catch(() => {})
  for (let i = 0; i < 60 && !["cancelled", "completed", "failed"].includes((await detail()).status); i++) await sleep(1000)
  await api("DELETE", `/api/jobs/${job.id}`)
  await api("DELETE", `/api/pipelines/${pipeline.id}`)
  await api("DELETE", `/api/connections/${src}`)
  await api("DELETE", `/api/connections/${tgt}`)
  await sleep(10_000)
  const setelah = await sample("setelah job dihapus")
  const rss = samples.map((x) => x.rssMb)
  const res = {
    waktu: new Date().toISOString(),
    durasiMenit: DURASI,
    lajuDiminta: LAJU,
    operasi: ops,
    lajuNyata: Math.round(ops / (DURASI * 60)),
    dasar,
    sebelumHapus,
    setelah,
    perbandingan: akhir,
    rss: { min: Math.min(...rss), maks: Math.max(...rss), awal: rss[0], akhir: rss[rss.length - 1] },
    fdMaks: Math.max(...samples.map((x) => x.fd)),
    koneksiSumberMaks: Math.max(...samples.map((x) => x.src)),
    koneksiTargetMaks: Math.max(...samples.map((x) => x.tgt)),
    siklus: cycles,
    sampel: samples,
  }
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(res, null, 2))
  say(`hasil: ${OUT}`)
  for (const db of [SRC, TGT]) {
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [db])
    await admin.query(`DROP DATABASE IF EXISTS ${db}`)
  }
  await admin.end()
}

/** Sisa run sebelumnya yang gagal di tengah (job "bocor", pipeline, dua koneksi): batalkan lalu hapus. */
async function cleanup() {
  const jobs = ((await api("GET", "/api/jobs")).jobs as any[]).filter((j) => j.name === "bocor")
  for (const j of jobs) {
    if (["running", "queued", "paused"].includes(j.status)) {
      await api("POST", `/api/jobs/${j.id}/cancel`).catch(() => {})
      for (let i = 0; i < 60; i++) {
        if (["cancelled", "completed", "failed"].includes((await api("GET", `/api/jobs/${j.id}`)).job.status)) break
        await sleep(1000)
      }
    }
    await api("DELETE", `/api/jobs/${j.id}`).catch((e) => say(`hapus job sisa: ${e.message}`))
  }
  for (const p of ((await api("GET", "/api/pipelines")).pipelines as any[]).filter((x) => x.name === "bocor"))
    await api("DELETE", `/api/pipelines/${p.id}`).catch((e) => say(`hapus pipeline sisa: ${e.message}`))
  for (const c of ((await api("GET", "/api/connections")).connections as any[]).filter((x) => /^bocor (sumber|target)$/.test(x.name)))
    await api("DELETE", `/api/connections/${c.id}`).catch((e) => say(`hapus koneksi sisa: ${e.message}`))
  if (jobs.length) say(`sisa run sebelumnya dibersihkan: ${jobs.length} job`)
}

main().catch(async (err) => {
  console.error(err)
  await cleanup().catch(() => {})
  process.exit(1)
})
