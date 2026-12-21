/**
 * Uji ujung ke ujung Fase 2 (jadwal dan notifikasi) terhadap aplikasi yang berjalan (API 127.0.0.1:4000).
 *
 *   npx tsx scripts/uji-jadwal-notifikasi.ts            jalankan semua pemeriksaan lalu bersihkan
 *   npx tsx scripts/uji-jadwal-notifikasi.ts cleanup    hanya bersihkan sisa uji
 *
 * Webhook/SMTP ke 127.0.0.1 diblokir bawaan (RM_NOTIFY_ALLOW_PRIVATE=0), jadi terhadap produksi uji ini berhenti
 * dengan galat 400. Jalankan terhadap instance UJI dengan RM_NOTIFY_ALLOW_PRIVATE=1 dan UJI_API=http://127.0.0.1:<port>
 * (lihat laporan/deploy-fase3/LAPORAN.md), jangan melonggarkan produksi.
 *
 * Yang diperiksa:
 * - job terjadwal (cron tiap menit) mulai sendiri tepat waktu, dua kali berturut-turut, dan jadwal berikutnya dihitung ulang;
 * - run terjadwal yang datang saat run sebelumnya masih berjalan dilewati dan dikabarkan (schedule.skipped);
 * - notifikasi job.completed, validation.failed, schedule.skipped sampai ke webhook format json, slack, teams, discord,
 *   dan ke email lewat server SMTP lokal; tautan "buka job" memakai Alamat aplikasi;
 * - "Kirim uji" untuk tiap kanal.
 *
 * Penerima webhook dan SMTP berjalan di proses ini (127.0.0.1). Database uji: st_jadwal_src, st_jadwal_tgt (PostgreSQL).
 * Kredensial dibaca dari ~/rahasia.txt dan tidak pernah dicetak. Hasil: ../laporan/fase2/hasil-jadwal-notifikasi.json.
 */
import http from "node:http"
import net from "node:net"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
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
  adminEmail: secret("app_admin_email"),
  adminPass: secret("app_admin_password"),
}
const SECRET_VALUES = Object.values(S).filter((v) => v.length >= 6)
const redact = (s: string) => SECRET_VALUES.reduce((a, v) => a.split(v).join("***"), s)

const API = process.env.UJI_API ?? "http://127.0.0.1:4000"
const OUT = path.resolve(import.meta.dirname, "../../laporan/fase2")
const DB_SRC = "st_jadwal_src"
const DB_TGT = "st_jadwal_tgt"
const TAG = "uji-jadwal"
const HOOK_PORT = 4998
const SMTP_PORT = 2526
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const t0 = Date.now()
const say = (m: string) => console.log(`[jadwal +${Math.round((Date.now() - t0) / 1000)}s] ${redact(m)}`)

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
async function dropPg(db: string) {
  if (!db.startsWith("st_jadwal_")) throw new Error(`menolak menghapus ${db}`)
  await pgDo("postgres", async (c) => {
    await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [db])
    await c.query(`DROP DATABASE IF EXISTS ${db}`)
  }, true)
}

// ───────────────────────── klien API ─────────────────────────
type Res = { status: number; body: any; text: string }
class Client {
  cookie = ""
  async req(method: string, url: string, body?: unknown): Promise<Res> {
    const hasBody = body !== undefined && method !== "GET" && method !== "DELETE"
    const res = await fetch(`${API}${url}`, {
      method,
      headers: hasBody ? { "content-type": "application/json", cookie: this.cookie } : { cookie: this.cookie },
      body: hasBody ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120_000),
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
  async ok(method: string, url: string, body?: unknown): Promise<any> {
    const r = await this.req(method, url, body)
    if (r.status >= 300) throw new Error(redact(`${method} ${url} → ${r.status}: ${r.text.slice(0, 600)}`))
    return r.body
  }
}
const admin = new Client()

// ───────────────────────── hasil ─────────────────────────
type Check = { group: string; name: string; ok: boolean; detail: string }
const checks: Check[] = []
function record(group: string, name: string, ok: boolean, detail: string) {
  checks.push({ group, name, ok, detail: redact(detail) })
  say(`${ok ? "LOLOS" : "GAGAL"} [${group}] ${name} — ${redact(detail)}`)
}
async function waitFor<T>(label: string, fn: () => Promise<T | null | undefined | false>, timeoutMs: number, everyMs = 1000): Promise<T | null> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const v = await fn().catch(() => null)
    if (v) return v
    await sleep(everyMs)
  }
  say(`batas waktu: ${label}`)
  return null
}

// ───────────────────────── penerima webhook dan SMTP ─────────────────────────
type Hook = { path: string; body: any; at: number }
const hooks: Hook[] = []
const hookServer = http.createServer((req, res) => {
  let body = ""
  req.on("data", (c) => (body += c))
  req.on("end", () => {
    try {
      hooks.push({ path: req.url ?? "", body: JSON.parse(body || "null"), at: Date.now() })
    } catch {
      hooks.push({ path: req.url ?? "", body, at: Date.now() })
    }
    res.writeHead(200).end("ok")
  })
})
type Mail = { from: string; to: string[]; data: string; at: number }
const mails: Mail[] = []
const smtpServer = net.createServer((sock) => {
  let buf = ""
  let inData = false
  let cur: Mail = { from: "", to: [], data: "", at: 0 }
  sock.write("220 uji-smtp siap\r\n")
  sock.on("data", (chunk) => {
    buf += chunk.toString("utf8")
    while (true) {
      if (inData) {
        const end = buf.indexOf("\r\n.\r\n")
        if (end < 0) return
        cur.data += buf.slice(0, end)
        buf = buf.slice(end + 5)
        inData = false
        cur.at = Date.now()
        mails.push(cur)
        cur = { from: "", to: [], data: "", at: 0 }
        sock.write("250 OK diterima\r\n")
        continue
      }
      const nl = buf.indexOf("\r\n")
      if (nl < 0) return
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 2)
      const cmd = line.slice(0, 4).toUpperCase()
      if (cmd === "EHLO" || cmd === "HELO") sock.write("250-uji-smtp\r\n250-8BITMIME\r\n250 SMTPUTF8\r\n")
      else if (cmd === "MAIL") (cur.from = line.slice(10).trim()), sock.write("250 OK\r\n")
      else if (cmd === "RCPT") cur.to.push(line.slice(8).trim()), sock.write("250 OK\r\n")
      else if (cmd === "DATA") (inData = true), sock.write("354 lanjut\r\n")
      else if (cmd === "QUIT") sock.end("221 sampai jumpa\r\n")
      else sock.write("250 OK\r\n")
    }
  })
  sock.on("error", () => {})
})

/** Decoded mail text (quoted-printable / base64 parts are good enough decoded loosely for a contains-check). */
function mailText(m: Mail): string {
  let s = m.data.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
  for (const b64 of m.data.match(/\r\n\r\n([A-Za-z0-9+/=\r\n]{40,})/g) ?? []) {
    try {
      s += "\n" + Buffer.from(b64.replace(/\s/g, ""), "base64").toString("utf8")
    } catch {
      /* not base64 */
    }
  }
  try {
    s = Buffer.from(s, "latin1").toString("utf8")
  } catch {
    /* keep */
  }
  return s
}

// ───────────────────────── pembersihan ─────────────────────────
async function cleanup() {
  const ch = (await admin.ok("GET", "/api/notifications/channels")).channels as any[]
  for (const c of ch.filter((c) => c.name.startsWith(TAG))) await admin.req("DELETE", `/api/notifications/channels/${c.id}`)
  const jobs = (await admin.ok("GET", "/api/jobs")).jobs as any[]
  for (const j of jobs.filter((j) => j.name.startsWith(TAG))) {
    if (["running", "queued", "paused"].includes(j.status)) {
      await admin.req("POST", `/api/jobs/${j.id}/cancel`, {})
      await waitFor(`job ${j.name} berhenti`, async () => !["running", "queued"].includes((await admin.ok("GET", `/api/jobs/${j.id}`)).job.status), 90_000)
    }
    await admin.req("PATCH", `/api/jobs/${j.id}`, { scheduleCron: null })
    await admin.req("DELETE", `/api/jobs/${j.id}`)
  }
  const pipes = (await admin.ok("GET", "/api/pipelines")).pipelines as any[]
  for (const p of pipes.filter((p) => p.name.startsWith(TAG))) await admin.req("DELETE", `/api/pipelines/${p.id}`)
  const conns = (await admin.ok("GET", "/api/connections")).connections as any[]
  for (const c of conns.filter((c) => c.name.startsWith(TAG))) await admin.req("DELETE", `/api/connections/${c.id}`)
  await dropPg(DB_SRC)
  await dropPg(DB_TGT)
}

// ───────────────────────── uji ─────────────────────────
async function main() {
  await admin.ok("POST", "/api/auth/login", { email: S.adminEmail, password: S.adminPass })
  if (process.argv[2] === "cleanup") {
    await cleanup()
    say("pembersihan selesai")
    return
  }
  await cleanup()
  await new Promise<void>((r) => hookServer.listen(HOOK_PORT, "127.0.0.1", r))
  await new Promise<void>((r) => smtpServer.listen(SMTP_PORT, "127.0.0.1", r))
  const hookBase = `http://127.0.0.1:${HOOK_PORT}`
  const appSettings = (await admin.ok("GET", "/api/settings/app")).settings
  const publicUrl = appSettings.publicUrl as string | null
  say(`Alamat aplikasi: ${publicUrl ?? "(kosong)"}, zona jadwal: ${(await admin.ok("GET", "/api/settings/app")).effective.scheduleTimezone}`)

  // data: 300 baris; sumber kedua dibatasi 2 baris/dtk supaya satu run lebih lama dari satu menit
  await pgDo("postgres", async (c) => {
    await c.query(`CREATE DATABASE ${DB_SRC} OWNER ${S.pgUser}`)
    await c.query(`CREATE DATABASE ${DB_TGT} OWNER ${S.pgUser}`)
  }, true)
  await pgDo(DB_SRC, (c) => c.query("CREATE TABLE barang (id int PRIMARY KEY, nama text NOT NULL); INSERT INTO barang SELECT g, 'barang ' || g FROM generate_series(1, 300) g"))
  await pgDo(DB_TGT, (c) => c.query("CREATE SCHEMA cepat; CREATE SCHEMA lambat"))
  const conn = (name: string, database: string, extra: Record<string, unknown> = {}) => ({
    name: `${TAG} ${name}`, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: S.pgUser, password: S.pgPass, options: {}, maxConcurrentJobs: 5, ...extra,
  })
  const src = (await admin.ok("POST", "/api/connections", conn("sumber", DB_SRC))).connection.id
  const srcSlow = (await admin.ok("POST", "/api/connections", conn("sumber lambat", DB_SRC, { rowsPerSecond: 2 }))).connection.id
  const tgt = (await admin.ok("POST", "/api/connections", conn("target", DB_TGT))).connection.id
  const mkJob = async (name: string, from: string, ns: string, cron: string) => {
    const draft = await admin.ok("POST", "/api/pipelines/draft", { sourceConnectionId: from, targetConnectionId: tgt, tables: ["public.barang"], targetNamespace: ns })
    const { pipeline } = await admin.ok("POST", "/api/pipelines", { name: `${TAG} ${name}`, sourceConnectionId: from, targetConnectionId: tgt, definition: draft.definition })
    const { job } = await admin.ok("POST", "/api/jobs", { name: `${TAG} ${name}`, pipelineId: pipeline.id, mode: "snapshot", start: false, scheduleCron: cron, settings: { autoValidate: "none", batchSize: 50, readersPerTable: 1 } })
    return job.id as string
  }

  // kanal: semua kejadian, hanya untuk job uji (diisi setelah job dibuat)
  const jobFast = await mkJob("tiap menit", src, "cepat", "* * * * *")
  const jobSlow = await mkJob("lambat", srcSlow, "lambat", "* * * * *")
  const events = ["job.failed", "job.retrying", "job.completed", "cdc.lag", "validation.failed", "schedule.skipped"]
  const channels: Record<string, string> = {}
  for (const format of ["json", "slack", "teams", "discord"]) {
    const body = { name: `${TAG} ${format}`, type: "webhook", config: { url: `${hookBase}/${format}`, format }, secret: {}, events, jobIds: [jobFast, jobSlow], enabled: true }
    channels[format] = (await admin.ok("POST", "/api/notifications/channels", body)).channel.id
  }
  channels.email = (
    await admin.ok("POST", "/api/notifications/channels", {
      name: `${TAG} email`, type: "email", config: { host: "127.0.0.1", port: SMTP_PORT, security: "none", username: "", from: "migrator@uji.local", to: ["ops@uji.local"] }, secret: {}, events, jobIds: [jobFast, jobSlow], enabled: true,
    })
  ).channel.id

  // ── kirim uji ──
  for (const [format, id] of Object.entries(channels)) {
    const spec = format === "email"
      ? { channelId: id, type: "email", config: { host: "127.0.0.1", port: SMTP_PORT, security: "none", username: "", from: "migrator@uji.local", to: ["ops@uji.local"] } }
      : { channelId: id, type: "webhook", config: { url: `${hookBase}/${format}`, format } }
    const r = await admin.req("POST", "/api/notifications/test", spec)
    const got = format === "email"
      ? await waitFor("email uji", async () => mails.find((m) => mailText(m).includes(`${TAG} email`)), 15_000)
      : await waitFor(`uji ${format}`, async () => hooks.find((h) => h.path === `/${format}` && JSON.stringify(h.body).includes(`${TAG} ${format}`)), 15_000)
    record("kirim uji", `kanal ${format}`, r.status === 200 && !!got, `HTTP ${r.status}${got ? ", pesan uji diterima dengan nama kanal" : ", pesan uji TIDAK diterima"}`)
  }

  // ── jadwal: mulai sendiri, dua kali ──
  const fast0 = (await admin.ok("GET", `/api/jobs/${jobFast}`)).job
  const next0 = new Date(fast0.nextRunAt)
  record("jadwal", "jadwal berikutnya dihitung saat job dibuat", fast0.status === "draft" && next0.getSeconds() === 0 && next0.getTime() - Date.now() <= 61_000, `status ${fast0.status}, berikutnya ${fast0.nextRunAt}`)
  for (const run of [1, 2]) {
    const done = await waitFor(`run terjadwal ke-${run}`, async () => {
      const { job } = await admin.ok("GET", `/api/jobs/${jobFast}`)
      return job.runCount >= run && job.status === "completed" ? job : null
    }, 150_000, 2000)
    if (!done) {
      record("jadwal", `run terjadwal ke-${run} mulai sendiri dan selesai`, false, "tidak selesai dalam 150 dtk")
      continue
    }
    const runs = (await admin.ok("GET", `/api/jobs/${jobFast}`)).runs as any[]
    const started = runs.map((r) => new Date(r.started_at)).sort((a, b) => a.getTime() - b.getTime())[run - 1]
    const lateS = started ? (started.getTime() - Math.floor(started.getTime() / 60_000) * 60_000) / 1000 : NaN
    const next = new Date(done.nextRunAt)
    record(
      "jadwal",
      `run terjadwal ke-${run} mulai sendiri dan selesai`,
      lateS < 20 && next.getTime() > Date.now() - 5_000 && next.getSeconds() === 0,
      `mulai ${started?.toISOString()} (${lateS.toFixed(1)} dtk setelah pergantian menit), run ke-${done.runCount}, jadwal berikutnya ${done.nextRunAt}`
    )
  }
  const [{ n }] = await pgDo(DB_TGT, async (c) => (await c.query("SELECT count(*)::int AS n FROM cepat.barang")).rows)
  record("jadwal", "data tersalin oleh run terjadwal", n === 300, `${n} dari 300 baris`)
  // jadwal dimatikan: tidak ada run lagi
  await admin.ok("PATCH", `/api/jobs/${jobFast}`, { scheduleCron: null })
  const runsBefore = (await admin.ok("GET", `/api/jobs/${jobFast}`)).job.runCount

  // ── run yang masih berjalan: run terjadwal berikutnya dilewati ──
  const skipped = await waitFor("schedule.skipped", async () => hooks.find((h) => h.path === "/json" && h.body?.event === "schedule.skipped" && h.body?.jobId === jobSlow), 200_000, 2000)
  const slowJob = (await admin.ok("GET", `/api/jobs/${jobSlow}`)).job
  record("jadwal", "run terjadwal saat run sebelumnya masih berjalan dilewati dan dikabarkan", !!skipped && slowJob.runCount === 1, skipped ? `pesan: ${String(skipped.body.message).split("\n")[0]}; run tetap ${slowJob.runCount}` : `tidak ada schedule.skipped; status ${slowJob.status}, run ${slowJob.runCount}`)
  await admin.ok("PATCH", `/api/jobs/${jobSlow}`, { scheduleCron: null })
  await admin.req("POST", `/api/jobs/${jobSlow}/cancel`, {})
  await waitFor("job lambat berhenti", async () => !["running", "queued"].includes((await admin.ok("GET", `/api/jobs/${jobSlow}`)).job.status), 90_000)
  await sleep(65_000 - (Date.now() % 60_000) + 2_000) // lewati satu pergantian menit
  const runsAfter = (await admin.ok("GET", `/api/jobs/${jobFast}`)).job.runCount
  record("jadwal", "jadwal dihapus: tidak ada run lagi", runsAfter === runsBefore, `run sebelum ${runsBefore}, sesudah satu menit ${runsAfter}`)

  // ── validasi gagal ──
  await pgDo(DB_TGT, (c) => c.query("DELETE FROM cepat.barang WHERE id <= 7"))
  const { id: vid } = await admin.ok("POST", `/api/jobs/${jobFast}/validations`, { mode: "count" })
  await waitFor("validasi count", async () => (await admin.ok("GET", `/api/validations/${vid}`)).validation.status !== "running", 60_000)
  const vf = await waitFor("validation.failed", async () => hooks.find((h) => h.path === "/json" && h.body?.event === "validation.failed" && h.body?.jobId === jobFast), 30_000)
  record("notifikasi", "validasi count yang gagal dikabarkan dengan jumlah baris", !!vf && /tabel jumlah barisnya tidak sama/.test(vf.body.message) && !/0 baris tidak cocok/.test(vf.body.message), vf ? String(vf.body.message).replace(/\n/g, " | ") : "tidak ada")

  // ── semua format menerima kejadian nyata ──
  await sleep(5_000)
  const kinds = ["job.completed", "validation.failed", "schedule.skipped"]
  const json = (kind: string, job: string) => hooks.filter((h) => h.path === "/json" && h.body?.event === kind && h.body?.jobId === job)
  const completedJson = json("job.completed", jobFast)
  record("notifikasi", "json: job.completed untuk tiap run terjadwal", completedJson.length >= 2, `${completedJson.length} pesan`)
  const linkOk = completedJson.every((h) => (publicUrl ? h.body.link === `${publicUrl}/jobs/${jobFast}` : h.body.link === null))
  record("notifikasi", "tautan buka job memakai Alamat aplikasi", linkOk, completedJson[0] ? `link: ${completedJson[0].body.link}` : "tidak ada pesan")
  for (const format of ["slack", "teams", "discord"]) {
    const got = hooks.filter((h) => h.path === `/${format}` && !JSON.stringify(h.body).includes("tersambung"))
    const texts = got.map((h) => JSON.stringify(h.body))
    const shapeOk =
      format === "slack"
        ? got.every((h) => typeof h.body.text === "string")
        : format === "discord"
          ? got.every((h) => typeof h.body.content === "string" && h.body.content.length <= 2000)
          : got.every((h) => h.body.type === "message" && h.body.attachments?.[0]?.contentType === "application/vnd.microsoft.card.adaptive" && h.body.attachments[0].content.type === "AdaptiveCard")
    const hasAll = [`${TAG} tiap menit`, "selesai", "dilewati"].every((w) => texts.some((t) => t.includes(w))) && texts.some((t) => /validasi/i.test(t))
    record("notifikasi", `${format}: bentuk pesan benar, memuat job selesai, validasi gagal, jadwal dilewati`, got.length >= 4 && shapeOk && hasAll, `${got.length} pesan, bentuk ${shapeOk ? "benar" : "SALAH"}${hasAll ? "" : ", ada kejadian yang tidak sampai"}`)
  }
  const realMails = mails.filter((m) => !mailText(m).includes("tersambung"))
  const subjects = realMails.map((m) => (/^Subject: (.*)$/m.exec(m.data)?.[1] ?? "").trim())
  const mailAll = realMails.length >= 4 && realMails.some((m) => /dilewati/i.test(mailText(m))) && realMails.some((m) => /validasi/i.test(mailText(m)))
  record("notifikasi", "email: kejadian nyata sampai lewat SMTP, dengan subjek", mailAll && subjects.every(Boolean), `${realMails.length} email; subjek contoh: ${subjects[0] ?? "-"}`)

  // ── riwayat pengiriman ──
  const hist = (await admin.ok("GET", "/api/notifications/history?limit=200")).events as any[]
  const ours = hist.filter((e) => e.jobId === jobFast || e.jobId === jobSlow)
  const deliveries = ours.flatMap((e) => (e.deliveries as any[]).filter((d) => String(d.channelName).startsWith(TAG)))
  const notSent = deliveries.filter((d) => d.status !== "sent")
  const perEvent = ours.every((e) => (e.deliveries as any[]).filter((d) => String(d.channelName).startsWith(TAG)).length === 5)
  record(
    "notifikasi",
    "riwayat: tiap kejadian dikirim ke kelima kanal dan semuanya terkirim",
    ours.length >= 4 && perEvent && notSent.length === 0,
    `${ours.length} kejadian (${[...new Set(ours.map((e) => e.kind))].join(", ")}), ${deliveries.length} pengiriman, belum terkirim ${notSent.length}`
  )
  void kinds
}

let error: string | null = null
try {
  await main()
} catch (e) {
  error = (e as Error).stack ?? String(e)
  say(`GALAT: ${error}`)
} finally {
  if (process.argv[2] !== "cleanup") {
    try {
      await cleanup()
      const left = await pgDo("postgres", async (c) => (await c.query("SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'st_jadwal_%'")).rows[0].n, true)
      const jobsLeft = ((await admin.ok("GET", "/api/jobs")).jobs as any[]).filter((j) => j.name.startsWith(TAG)).length
      const chLeft = ((await admin.ok("GET", "/api/notifications/channels")).channels as any[]).filter((c) => c.name.startsWith(TAG)).length
      record("pembersihan", "kanal, job, pipeline, koneksi, dan database uji terhapus", left === 0 && jobsLeft === 0 && chLeft === 0, `DB ${left}, job ${jobsLeft}, kanal ${chLeft}`)
    } catch (e) {
      record("pembersihan", "pembersihan", false, String(e))
    }
    hookServer.close()
    smtpServer.close()
    if (error) record("jalannya uji", "uji berjalan sampai selesai", false, redact(error).split("\n")[0].slice(0, 300))
    const summary = { total: checks.length, lolos: checks.filter((c) => c.ok).length, gagal: checks.filter((c) => !c.ok).length }
    mkdirSync(OUT, { recursive: true })
    writeFileSync(path.join(OUT, "hasil-jadwal-notifikasi.json"), JSON.stringify({ startedAt: new Date(t0).toISOString(), durationS: Math.round((Date.now() - t0) / 1000), error: error ? redact(error) : null, summary, checks }, null, 2))
    say(`ringkasan: ${summary.lolos}/${summary.total} lolos, ${summary.gagal} gagal → ${path.join(OUT, "hasil-jadwal-notifikasi.json")}`)
  }
  process.exit(error || checks.some((c) => !c.ok) ? 1 : 0)
}
