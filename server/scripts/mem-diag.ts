/**
 * Diagnosis B6 (memory not released after a large job). Starts a separate API (dist build, metadata DB st_mem_meta)
 * with --heapsnapshot-signal, runs PG→PG snapshot_cdc + full validation on large rows, deletes the job, then reports
 * RSS / heap and writes heap snapshots (before and after the job) into --out.
 *
 *   npx tsx scripts/mem-diag.ts --rows=200 --mb=1 --out=/path
 */
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { Api, pgAdmin, recreatePgDb, waitFor } from "../test/integration/helpers.js"

const opt = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d
const ROWS = Number(opt("rows", "200"))
const MB = Number(opt("mb", "1"))
const OUT = path.resolve(opt("out", "."))
const PORT = Number(opt("port", "4031"))
const MODE = opt("mode", "snapshot_cdc")
const EXTRA = opt("node", "")
/** --env=K=V;K2=V2 extra environment for the server (e.g. glibc malloc tuning) */
const ENV = Object.fromEntries(opt("env", "").split(";").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]))
const META = "st_mem_meta"
const SRC = "st_mem_src"
const TGT = "st_mem_tgt"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const t0 = Date.now()
const say = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${s}`)

function procMem(pid: number) {
  const s = fs.readFileSync(`/proc/${pid}/status`, "utf8")
  const kb = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(s)?.[1] ?? 0)
  // anonymous memory outside the V8 heap is mostly malloc arenas ([heap] and the per-thread arenas)
  let heapMB = 0
  try {
    const smaps = fs.readFileSync(`/proc/${pid}/smaps`, "utf8")
    const m = /\[heap\]\n(?:.*\n)*?Rss:\s+(\d+)/.exec(smaps)
    heapMB = m ? Math.round(Number(m[1]) / 1024) : 0
  } catch {}
  return { rssMB: Math.round(kb("VmRSS") / 1024), hwmMB: Math.round(kb("VmHWM") / 1024), brkHeapMB: heapMB }
}

async function snapshot(pid: number, label: string) {
  const before = new Set(fs.readdirSync(OUT))
  process.kill(pid, "SIGUSR2")
  const file = await waitFor(
    async () => {
      const f = fs.readdirSync(OUT).find((x) => x.endsWith(".heapsnapshot") && !before.has(x))
      if (!f) return null
      const size = fs.statSync(path.join(OUT, f)).size
      await sleep(1500)
      return fs.statSync(path.join(OUT, f)).size === size && size > 0 ? f : null
    },
    300_000,
    "heap snapshot"
  )
  const dest = path.join(OUT, `${label}.heapsnapshot`)
  fs.renameSync(path.join(OUT, file), dest)
  say(`heap snapshot ${label}: ${(fs.statSync(dest).size / 1e6).toFixed(0)} MB file, proses ${JSON.stringify(procMem(pid))}`)
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  await Promise.all([recreatePgDb(META), recreatePgDb(SRC), recreatePgDb(TGT)])
  await pgAdmin(async (c) => {
    await c.query(`CREATE TABLE big (id bigint PRIMARY KEY, body text, n int)`)
    await c.query(
      `INSERT INTO big SELECT g, (SELECT string_agg(md5(g::text || ':' || k), '') FROM generate_series(1, $2::int) k), g FROM generate_series(1, $1::int) g`,
      [ROWS, Math.floor((MB * 1024 * 1024) / 32)]
    )
  }, SRC)
  say(`seed ${ROWS} × ${MB} MB`)

  const serverDir = path.resolve(import.meta.dirname, "..")
  const args = ["--heapsnapshot-signal=SIGUSR2", ...(EXTRA ? EXTRA.split(",") : []), path.join(serverDir, "dist/index.js")]
  let output = ""
  const child = spawn(process.execPath, args, {
    cwd: OUT,
    env: {
      ...process.env,
      NODE_ENV: "production",
      DATABASE_URL: `postgres://postgres@127.0.0.1:5432/${META}`,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      WORKER_ID: "mem-diag",
      WORKER_POLL_MS: "300",
      LOG_LEVEL: "warn",
      ...ENV,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stdout.on("data", (d) => (output += d))
  child.stderr.on("data", (d) => (output += d))
  const pid = child.pid!
  const api = new Api(`http://127.0.0.1:${PORT}`)
  try {
    await waitFor(async () => (await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok, 120_000, "server")
    await api.post("/api/auth/setup", { name: "Admin", email: "admin@mem.id", password: "rahasia12345" })
    const conn = (name: string, database: string) => ({ name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {} })
    const src = (await api.post("/api/connections", conn("src", SRC))).connection.id
    const tgt = (await api.post("/api/connections", conn("tgt", TGT))).connection.id
    await api.get(`/api/connections/${src}/schema?refresh=1`)
    if (MODE === "snapshot_cdc") await api.post(`/api/connections/${src}/prerequisites`, { tables: ["public.big"], cdc: true })
    await sleep(5000)
    say(`idle awal ${JSON.stringify(procMem(pid))}`)
    if (!process.argv.includes("--no-heap")) await snapshot(pid, "1-awal")

    const REPEAT = Number(opt("repeat", "1"))
    for (let round = 1; round <= REPEAT; round++) {
      const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.big"] })
      const { pipeline } = await api.post("/api/pipelines", { name: `mem${round}`, sourceConnectionId: src, targetConnectionId: tgt, definition: draft.definition })
      const { job } = await api.post("/api/jobs", { name: `mem${round}`, pipelineId: pipeline.id, mode: MODE, start: true, settings: { autoValidate: "none" } })
      let peak = 0
      await waitFor(
        async () => {
          peak = Math.max(peak, procMem(pid).rssMB)
          const { job: j } = await api.get(`/api/jobs/${job.id}`)
          if (j.status === "failed") throw new Error(`job gagal: ${j.error}`)
          return MODE === "snapshot_cdc" ? j.snapshotCompletedAt && j.phase === "cdc" : j.status === "completed"
        },
        1_800_000,
        "snapshot"
      )
      say(`snapshot selesai, RSS puncak ${peak} MB`)
      if (MODE === "snapshot_cdc") {
        await pgAdmin((c) => c.query(`UPDATE big SET body = left(body, 1000000) || ' ubah', n = n + 1 WHERE id <= 100`), SRC)
        await sleep(30_000)
      }
      const { id: vid } = await api.post(`/api/jobs/${job.id}/validations`, { mode: "full" })
      const v = await waitFor(
        async () => {
          peak = Math.max(peak, procMem(pid).rssMB)
          const { validation } = await api.get(`/api/validations/${vid}`)
          return validation.status === "running" ? null : validation
        },
        1_800_000,
        "validasi"
      )
      say(`validasi ${v.status}, RSS puncak ${peak} MB`)
      if (MODE === "snapshot_cdc") {
        await api.post(`/api/jobs/${job.id}/stop`).catch(() => api.post(`/api/jobs/${job.id}/cancel`))
        await waitFor(async () => ["stopped", "cancelled", "completed"].includes((await api.get(`/api/jobs/${job.id}`)).job.status), 300_000, "job berhenti")
      }
      await api.call("DELETE", `/api/jobs/${job.id}`, {})
      say(`job dihapus ${JSON.stringify(procMem(pid))}`)
      await sleep(60_000)
      say(`putaran ${round}: 60 dtk setelah job dihapus ${JSON.stringify(procMem(pid))}`)
      if (round === 1 && REPEAT > 1 && !process.argv.includes("--no-heap")) await snapshot(pid, "2a-setelah-putaran-1")
    }
    if (!process.argv.includes("--no-heap")) await snapshot(pid, "2-setelah-job")
    say(`setelah snapshot (GC penuh) ${JSON.stringify(procMem(pid))}`)
  } finally {
    const ev = await pgAdmin(
      async (c) => (await c.query(`SELECT kind, count(*)::int AS n, count(*) FILTER (WHERE job_id IS NULL)::int AS tanpa_job FROM notification_events GROUP BY kind ORDER BY kind`)).rows,
      META
    ).catch((e) => [{ error: String(e) }])
    say(`notification_events: ${JSON.stringify(ev)}`)
    child.kill("SIGTERM")
    await new Promise((r) => child.once("exit", r))
    fs.writeFileSync(path.join(OUT, "server.log"), output)
    await sleep(2000)
    for (const db of [META, SRC, TGT]) {
      await pgAdmin(async (c) => {
        await c.query(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND NOT active`, [db]).catch(() => {})
        await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [db])
        await c.query(`DROP DATABASE IF EXISTS ${db}`)
      })
    }
    for (const p of await pgAdmin(async (c) => (await c.query(`SELECT pubname FROM pg_publication`)).rows).catch(() => [])) void p
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e)
    process.exit(1)
  }
)
