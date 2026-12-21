// Notifications end to end: events from real jobs reach a webhook receiver; lag alerts; schedule skips; secrets stay
// on the server; failed deliveries are retried.
import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, pgAdmin, recreatePgDb, runValidation, startServer, waitFor, waitJob, slow, type Server } from "./helpers.js"

const META = "rm_meta_notif"
let server: Server
let api: Api
const ids: Record<string, string> = {}

interface Received {
  path: string
  body: any
  headers: http.IncomingHttpHeaders
}
const received: Received[] = []
let receiver: http.Server
let hookBase = ""
/** Paths that answer 500 while listed (a receiver that is down). */
const failing = new Set<string>()

const pgConn = (name: string, database: string, extra: Record<string, unknown> = {}) => ({
  name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {}, maxConcurrentJobs: 5, ...extra,
})
const meta = <T>(sql: string, params: unknown[] = []) => pgAdmin(async (c) => (await c.query(sql, params)).rows as T[], META)
const eventsOf = (kind: string, jobId?: string) =>
  received.filter((r) => r.path === "/all" && r.body.event === kind && (!jobId || r.body.jobId === jobId))

beforeAll(async () => {
  receiver = http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      const path = req.url ?? ""
      if (failing.has(path)) {
        res.writeHead(500).end("down")
        return
      }
      received.push({ path, body: JSON.parse(body || "null"), headers: req.headers })
      res.writeHead(200).end("ok")
    })
  })
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r))
  hookBase = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`

  await Promise.all([recreatePgDb("notif_src"), recreatePgDb("notif_tgt")])
  await pgAdmin(
    (c) => c.query(`CREATE TABLE items (id integer PRIMARY KEY, v text); INSERT INTO items SELECT g, 'v' || g FROM generate_series(1, 500) g;`),
    "notif_src"
  )
  // the webhook receiver of this test listens on 127.0.0.1, an internal address blocked by default
  server = await startServer(META, 4021, { NOTIFY_DISPATCH_MS: "300", NOTIFY_ALERT_MS: "500", RM_NOTIFY_ALLOW_PRIVATE: "1" })
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  ids.src = (await api.post("/api/connections", pgConn("src", "notif_src"))).connection.id
  ids.tgt = (await api.post("/api/connections", pgConn("tgt", "notif_tgt"))).connection.id
  ids.tgt2 = (await api.post("/api/connections", pgConn("tgt2", "notif_tgt"))).connection.id
}, slow(120_000))

afterAll(async () => {
  await server?.stop()
  await new Promise((r) => receiver?.close(r))
})

async function makeJob(name: string, target: string, mode: string, extra: Record<string, unknown> = {}) {
  const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.src, targetConnectionId: ids[target], tables: ["public.items"] })
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: ids.src, targetConnectionId: ids[target], definition: draft.definition })
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode, ...extra })
  return job.id as string
}

describe("notifications", () => {
  it("settings: link address, lag limits and schedule time zone; only admins change them", async () => {
    const { settings, effective } = await api.get("/api/settings/app")
    expect(settings).toEqual({ publicUrl: null, lagThresholdSeconds: 300, lagSustainMinutes: 5, scheduleTimezone: null })
    expect(effective.scheduleTimezone).toBeTruthy()
    const saved = await api.put("/api/settings/app", {
      publicUrl: "http://192.168.0.62:3000/",
      lagThresholdSeconds: 10,
      lagSustainMinutes: 0,
      scheduleTimezone: "Asia/Jakarta",
    })
    expect(saved.settings.publicUrl).toBe("http://192.168.0.62:3000")
    expect(saved.effective.scheduleTimezone).toBe("Asia/Jakarta")
    await api.put("/api/settings/app", { scheduleTimezone: "Mars/Olympus" }, 400)

    const preview = await api.post("/api/schedule/preview", { cron: "0 2 * * *" })
    expect(preview.timezone).toBe("Asia/Jakarta")
    expect(preview.nextRuns).toHaveLength(5)
    expect(new Date(preview.nextRuns[0]).getUTCHours()).toBe(19)
    expect((await api.post("/api/schedule/preview", { cron: "61 * * * *" })).error).toMatch(/tidak valid/)

    await api.post("/api/users", { name: "Lihat", email: "lihat@test.id", role: "viewer", password: "rahasia12345" })
    const viewer = new Api(server.base)
    await viewer.post("/api/auth/login", { email: "lihat@test.id", password: "rahasia12345" })
    await viewer.get("/api/notifications/channels", 403)
    await viewer.put("/api/settings/app", { lagThresholdSeconds: 60 }, 403)
  })

  it("channels: secrets are stored encrypted and never returned; bad settings are refused; test message", async () => {
    await api.post(
      "/api/notifications/channels",
      { name: "Bot", type: "telegram", config: { chatId: "abc" }, secret: { botToken: "x" }, events: ["job.failed"] },
      400
    )
    const { channel } = await api.post("/api/notifications/channels", {
      name: "Semua",
      type: "webhook",
      config: { url: `${hookBase}/all`, format: "json" },
      secret: { signingKey: "kunci-rahasia-webhook" },
      events: ["job.failed", "job.retrying", "job.completed", "cdc.lag", "validation.failed", "schedule.skipped"],
    })
    ids.channel = channel.id
    expect(channel.secretSet).toEqual({ signingKey: true })
    const list = await api.get("/api/notifications/channels")
    expect(JSON.stringify(list)).not.toContain("kunci-rahasia-webhook")
    const [row] = await meta<{ secret: string }>("SELECT secret FROM notification_channels WHERE id = $1", [channel.id])
    expect(row.secret).not.toContain("kunci-rahasia-webhook")
    expect(row.secret.startsWith("v1:")).toBe(true)

    // the stored secret is used for the test when the form does not send it again
    await api.post("/api/notifications/test", { channelId: channel.id, type: "webhook", config: { url: `${hookBase}/all`, format: "json" } })
    const test = received.find((r) => r.body?.event === "test")
    expect(test?.headers["x-rm-signature"]).toMatch(/^sha256=/)
    expect(test?.body.message).toContain('Kanal "Semua"')
    const failed = await api.post(
      "/api/notifications/test",
      { name: "x", type: "webhook", config: { url: "http://127.0.0.1:9/x", format: "json" } },
      400
    )
    expect(failed.error).toMatch(/Uji kirim gagal: Tidak bisa menghubungi/)

    // editing without sending the secret keeps it; null clears it
    await api.patch(`/api/notifications/channels/${channel.id}`, {
      name: "Semua",
      config: { url: `${hookBase}/all`, format: "json" },
      events: ["job.failed", "job.retrying", "job.completed", "cdc.lag", "validation.failed", "schedule.skipped"],
    })
    expect((await api.get("/api/notifications/channels")).channels[0].secretSet.signingKey).toBe(true)
  })

  it("job completed, then a validation that finds a difference: both reported with a link", async () => {
    const id = await makeJob("salin-items", "tgt", "snapshot", { start: true, settings: { autoValidate: "none" } })
    ids.done = id
    await waitJob(api, id, ["completed"])
    const done = await waitFor(async () => eventsOf("job.completed", id)[0], 30_000, "notifikasi job selesai")
    expect(done.body.title).toBe('Job "salin-items" selesai')
    expect(done.body.message).toContain("500 baris")
    expect(done.body.link).toBe(`http://192.168.0.62:3000/jobs/${id}`)

    await pgAdmin((c) => c.query("DELETE FROM items WHERE id <= 3"), "notif_tgt")
    const v = await runValidation(api, id, "count")
    expect(v.status).toBe("failed")
    const vf = await waitFor(async () => eventsOf("validation.failed", id)[0], 30_000, "notifikasi validasi")
    expect(vf.body.severity).toBe("critical")
    expect(vf.body.message).toContain("1 tabel jumlah barisnya tidak sama")
    expect(vf.body.message).not.toContain("0 baris tidak cocok")
  })

  it("a connection that stays down: one 'retrying' message, then 'failed'", async () => {
    const id = await makeJob("ke-target-mati", "tgt2", "snapshot", { settings: { maxRetries: 1, autoValidate: "none" } })
    await api.put(`/api/connections/${ids.tgt2}`, { ...pgConn("tgt2", "notif_tgt"), port: 1, keepPassword: true })
    await api.post(`/api/jobs/${id}/start`)
    await waitJob(api, id, ["failed"], 90_000)
    const failedMsg = await waitFor(async () => eventsOf("job.failed", id)[0], 30_000, "notifikasi gagal")
    expect(failedMsg.body.message).toContain("1x")
    expect(eventsOf("job.retrying", id)).toHaveLength(1)
  })

  it("CDC lag: reported once when over the limit, then once when it recovers", async () => {
    const id = await makeJob("lag-palsu", "tgt", "snapshot_cdc")
    // a job that looks like it is streaming with a large lag (owned by a worker that renews nothing here)
    const setLag = (lagMs: number) =>
      meta(
        `INSERT INTO job_metrics(job_id, metrics, updated_at) VALUES ($1, $2, now())
         ON CONFLICT (job_id) DO UPDATE SET metrics = EXCLUDED.metrics, updated_at = now()`,
        [id, JSON.stringify({ phase: "cdc", cdc: { lagMs, state: lagMs ? "catching_up" : "idle" } })]
      )
    await meta(`UPDATE jobs SET status = 'running', worker_id = 'hantu', lease_until = now() + interval '1 hour' WHERE id = $1`, [id])
    try {
      await setLag(60_000)
      const lag = await waitFor(async () => eventsOf("cdc.lag", id)[0], 30_000, "notifikasi lag")
      expect(lag.body.severity).toBe("warning")
      expect(lag.body.title).toContain("1 menit")
      await setLag(90_000)
      await new Promise((r) => setTimeout(r, 2_000))
      expect(eventsOf("cdc.lag", id)).toHaveLength(1)
      await setLag(0)
      const ok = await waitFor(async () => eventsOf("cdc.lag_recovered", id)[0], 30_000, "notifikasi pulih")
      expect(ok.body.message).toContain("1 menit 30 detik")
      expect(await meta("SELECT 1 FROM job_alerts WHERE job_id = $1", [id])).toHaveLength(0)
    } finally {
      await meta(`UPDATE jobs SET status = 'draft', worker_id = NULL, lease_until = NULL WHERE id = $1`, [id])
    }
  })

  it("a scheduled run that finds the job still busy is skipped and reported", async () => {
    const id = await makeJob("terjadwal", "tgt", "snapshot", { scheduleCron: "0 2 * * *" })
    const { job } = await api.get(`/api/jobs/${id}`)
    expect(new Date(job.nextRunAt).getUTCHours()).toBe(19) // 02:00 Asia/Jakarta
    await meta(`UPDATE jobs SET status = 'running', worker_id = 'hantu', lease_until = now() + interval '1 hour', next_run_at = now() - interval '1 minute' WHERE id = $1`, [id])
    try {
      const skipped = await waitFor(async () => eventsOf("schedule.skipped", id)[0], 30_000, "notifikasi jadwal dilewati")
      expect(skipped.body.message).toContain("masih berjalan")
      const [row] = await meta<{ next_run_at: string | null }>("SELECT next_run_at FROM jobs WHERE id = $1", [id])
      expect(row.next_run_at).toBeNull()
    } finally {
      await meta(`UPDATE jobs SET status = 'draft', worker_id = NULL, lease_until = NULL WHERE id = $1`, [id])
    }
  })

  it("a scheduled job starts by itself when its time comes, and each run computes the next one", async () => {
    const id = await makeJob("jadwal jalan", "tgt", "snapshot", { scheduleCron: "0 2 * * *", start: false })
    const first = (await api.get(`/api/jobs/${id}`)).job
    expect(first).toMatchObject({ status: "draft", runCount: 0 })
    expect(new Date(first.nextRunAt).getUTCHours()).toBe(19) // 02:00 Asia/Jakarta
    for (const run of [1, 2]) {
      // the time has come: nobody presses Start
      await meta(`UPDATE jobs SET next_run_at = now() - interval '1 second' WHERE id = $1`, [id])
      const job = await waitFor(async () => {
        const { job } = await api.get(`/api/jobs/${id}`)
        if (job.status === "failed") throw new Error(`job gagal: ${job.error}`)
        return job.status === "completed" && job.runCount === run ? job : null
      }, 60_000, `run terjadwal ke-${run} selesai`)
      // the next run is again 02:00 Asia/Jakarta, in the future
      expect(new Date(job.nextRunAt).getTime()).toBeGreaterThan(Date.now())
      expect(new Date(job.nextRunAt).getUTCHours()).toBe(19)
      expect(new Date(job.nextRunAt).getUTCMinutes()).toBe(0)
      await waitFor(async () => eventsOf("job.completed", id).length >= run, 30_000, `notifikasi selesai run ke-${run}`)
    }
    const [{ n }] = await pgAdmin(async (c) => (await c.query("SELECT count(*)::int AS n FROM items")).rows, "notif_tgt")
    expect(n).toBe(500)
  })

  it("a receiver that is down: the delivery waits and is retried; history shows it; manual retry sends it", async () => {
    failing.add("/down")
    const { channel } = await api.post("/api/notifications/channels", {
      name: "Sedang mati",
      type: "webhook",
      config: { url: `${hookBase}/down`, format: "slack" },
      events: ["job.completed"],
      jobIds: [ids.done],
    })
    await api.post(`/api/jobs/${ids.done}/start`)
    await waitJob(api, ids.done, ["completed"])
    const delivery = await waitFor(
      async () => {
        const { events } = await api.get("/api/notifications/history?limit=50")
        for (const e of events) for (const d of e.deliveries) if (d.channelId === channel.id && d.attempts >= 1 && d.status === "pending") return d
        return null
      },
      30_000,
      "pengiriman tertunda"
    )
    expect(delivery.lastError).toMatch(/500/)
    // another job's events do not go to a channel limited to one job
    const otherEvents = await meta<{ n: number }>(
      `SELECT count(*)::int AS n FROM notification_deliveries d JOIN notification_events e ON e.id = d.event_id
        WHERE d.channel_id = $1 AND e.job_id <> $2`,
      [channel.id, ids.done]
    )
    expect(otherEvents[0].n).toBe(0)

    failing.delete("/down")
    await api.post(`/api/notifications/deliveries/${delivery.id}/retry`)
    await waitFor(async () => received.find((r) => r.path === "/down"), 30_000, "pengiriman ulang")
    expect(received.find((r) => r.path === "/down")!.body.text).toContain("selesai")
    const [d] = await meta<{ status: string }>("SELECT status FROM notification_deliveries WHERE id = $1", [delivery.id])
    expect(d.status).toBe("sent")
  })

  it("every change is in the audit log, without the secret", async () => {
    const rows = await meta<{ action: string; details: unknown }>(
      "SELECT action, details FROM audit_log WHERE action LIKE 'notification%' OR action = 'app_settings_update'"
    )
    const actions = rows.map((r) => r.action)
    expect(actions).toEqual(expect.arrayContaining(["notification_channel_create", "notification_channel_update", "notification_test", "notification_retry", "app_settings_update"]))
    expect(JSON.stringify(rows)).not.toContain("kunci-rahasia-webhook")
  })
})
