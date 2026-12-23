import http from "node:http"
import net from "node:net"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { parseChannel, PermanentError, sendToChannel, signWebhook, renderEmailHtml } from "../../src/notifications/channels.js"
import { formatDurationId, messages, renderText, subscriptionOf, type OutgoingMessage } from "../../src/notifications/messages.js"
import { stepLagAlert, type AlertState } from "../../src/notifications/service.js"
import { nextCronRuns } from "../../src/scheduler/scheduler.js"

// the local webhook/SMTP receivers of these tests listen on 127.0.0.1, an internal address blocked by default
process.env.RM_NOTIFY_ALLOW_PRIVATE = "1"

const job = { id: "11111111-1111-1111-1111-111111111111", name: "nyata", mode: "snapshot_cdc" }

const msg = (over: Partial<OutgoingMessage> = {}): OutgoingMessage => ({
  eventId: 7,
  kind: "job.failed",
  severity: "critical",
  title: 'Job "nyata" gagal',
  body: "Error: <boom> & co",
  link: "http://192.168.0.62:3000/jobs/abc",
  jobId: "abc",
  createdAt: "2026-11-29T14:00:00.000Z",
  data: { error: "boom" },
  ...over,
})

describe("lag alert state machine", () => {
  const opts = { thresholdMs: 300_000, sustainMs: 5 * 60_000 }
  const t0 = 1_000_000

  it("does not report a short spike; reports once after the lag stays high; reports recovery once", () => {
    let s: AlertState | null = null
    let step = stepLagAlert(s, 400_000, t0, opts)
    expect(step.action).toBe("none")
    s = step.state
    expect(s).toMatchObject({ since: t0, firing: false })

    step = stepLagAlert(s, 500_000, t0 + 4 * 60_000, opts) // not long enough yet
    expect(step.action).toBe("none")
    s = step.state

    step = stepLagAlert(s, 450_000, t0 + 5 * 60_000, opts)
    expect(step.action).toBe("fire")
    s = step.state
    expect(s).toMatchObject({ firing: true, peakLagMs: 500_000 })

    step = stepLagAlert(s, 900_000, t0 + 7 * 60_000, opts) // still high: no second message
    expect(step.action).toBe("none")
    s = step.state
    expect(s!.peakLagMs).toBe(900_000)

    step = stepLagAlert(s, 2_000, t0 + 10 * 60_000, opts)
    expect(step).toEqual({ action: "resolve", state: null, peakLagMs: 900_000, durationMs: 10 * 60_000 })
  })

  it("a spike that ends before the sustain time is dropped quietly", () => {
    const s = stepLagAlert(null, 400_000, t0, opts).state
    expect(stepLagAlert(s, 1_000, t0 + 60_000, opts)).toEqual({ action: "none", state: null })
  })

  it("sustain 0 reports at once; an unknown reading changes nothing", () => {
    expect(stepLagAlert(null, 300_000, t0, { ...opts, sustainMs: 0 }).action).toBe("fire")
    const s: AlertState = { since: t0, firing: true, firedAt: t0, peakLagMs: 400_000 }
    expect(stepLagAlert(s, null, t0 + 1, opts)).toEqual({ action: "none", state: s })
  })
})

describe("messages", () => {
  it("recoveries go to whoever subscribed to the problem; tests to nobody", () => {
    expect(subscriptionOf("cdc.lag_recovered")).toBe("cdc.lag")
    expect(subscriptionOf("job.failed")).toBe("job.failed")
    expect(subscriptionOf("test")).toBeNull()
  })

  it("durations read naturally in Indonesian", () => {
    expect(formatDurationId(45_000)).toBe("45 detik")
    expect(formatDurationId(5 * 60_000)).toBe("5 menit")
    expect(formatDurationId(90_000)).toBe("1 menit 30 detik")
    expect(formatDurationId(2 * 3600_000 + 5 * 60_000)).toBe("2 jam 5 menit")
  })

  it("a failure that only a new snapshot can fix does not tell the user to resume", () => {
    const resumable = messages.jobFailed(job, "connect ECONNREFUSED", 0)
    expect(resumable.body).toContain('klik "Lanjutkan"')
    const gone = messages.jobFailed(job, 'Tabel/koleksi target produk dihapus ...; pilih "Ulangi snapshot" untuk menyalin ulang.', 0)
    expect(gone.body).toContain('klik "Ulangi snapshot"')
    expect(gone.body).not.toContain('klik "Lanjutkan"')
  })

  it("job messages carry the job, the error, and what to do next; long errors are clipped", () => {
    const failed = messages.jobFailed(job, "x".repeat(2000), 5)
    expect(failed.severity).toBe("critical")
    expect(failed.body).toContain("Snapshot + CDC")
    expect(failed.body).toContain("5x")
    expect(failed.body.length).toBeLessThan(1000)
    const lag = messages.cdcLag(job, 420_000, 300_000, 5)
    expect(lag.title).toContain("7 menit")
    const done = messages.jobCompleted(job, { rowsWritten: 80833, rowsError: 0, tables: 3, durationMs: 65_000 })
    expect(done.body).toContain("80.833 baris")
    expect(done.severity).toBe("success")
    expect(messages.jobCompleted(job, { rowsWritten: 1, rowsError: 2, tables: 1, durationMs: null }).severity).toBe("warning")
  })

  it("a count-mode validation reports differing row counts, not '0 rows differ'", () => {
    const summary = { tables: 3, failed: 1, errored: 0, mismatched: 0 }
    const m = messages.validationFailed(job, { id: "v1", mode: "count", status: "failed", summary, countDiffs: 1 })
    expect(m.body).not.toContain("0 baris tidak cocok")
    expect(m.body).toContain("1 dari 3 tabel berbeda, 1 tabel jumlah barisnya tidak sama")
    const full = messages.validationFailed(job, { id: "v2", mode: "full", status: "failed", summary: { ...summary, mismatched: 12 } })
    expect(full.body).toContain("12 baris tidak cocok")
  })

  it("text has the icon, body and link; the email escapes HTML", () => {
    const text = renderText(msg())
    expect(text.startsWith("🔴 Job")).toBe(true)
    expect(text).toContain("http://192.168.0.62:3000/jobs/abc")
    const html = renderEmailHtml(msg())
    expect(html).toContain("&lt;boom&gt; &amp; co")
    expect(html).not.toContain("<boom>")
  })
})

describe("channel settings", () => {
  it("rejects bad settings with readable messages", () => {
    expect(() => parseChannel({ type: "telegram", config: { chatId: "abc" }, secret: { botToken: "123:abc" } })).toThrow(/Chat ID|Token/)
    expect(() => parseChannel({ type: "email", config: { host: "smtp.x", port: 587, security: "starttls", from: "a@b.co", to: [] }, secret: {} })).toThrow(/minimal satu/)
    expect(() => parseChannel({ type: "webhook", config: { url: "ftp://x", format: "json" }, secret: {} })).toThrow(/http/)
    const ok = parseChannel({ type: "telegram", config: { chatId: "-1001234567890" }, secret: { botToken: `123456789:${"A".repeat(35)}` } })
    expect(ok.config.chatId).toBe("-1001234567890")
  })
})

describe("cron preview", () => {
  it("reads the expression in the schedule time zone", () => {
    const from = new Date("2026-11-29T00:00:00Z")
    const [a, b] = nextCronRuns("0 2 * * *", 2, from, "Asia/Jakarta")
    expect(a.toISOString()).toBe("2026-11-29T19:00:00.000Z") // 02:00 WIB = 19:00 UTC the day before
    expect(b.toISOString()).toBe("2026-11-30T19:00:00.000Z")
    expect(nextCronRuns("0 2 * * *", 1, from, "UTC")[0].toISOString()).toBe("2026-11-29T02:00:00.000Z")
  })

  it("refuses expressions that are not 5 fields", () => {
    expect(() => nextCronRuns("0 0 2 * * *", 1)).toThrow(/5 bagian/)
    expect(() => nextCronRuns("bukan cron", 1)).toThrow()
  })
})

// ---------------------------------------------------------------------------------------------------------------
// Sending, against local fakes of Telegram, a webhook receiver and an SMTP server.

interface Hit {
  url: string
  headers: http.IncomingHttpHeaders
  body: string
}
let httpServer: http.Server
let base = ""
const hits: Hit[] = []
let nextStatus = 200

let smtp: net.Server
let smtpPort = 0
const mails: string[] = []

beforeAll(async () => {
  httpServer = http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      hits.push({ url: req.url ?? "", headers: req.headers, body })
      const status = nextStatus
      nextStatus = 200
      res.writeHead(status, { "content-type": "application/json" })
      res.end(status === 200 ? '{"ok":true}' : '{"ok":false,"description":"Bad Request: chat not found"}')
    })
  })
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r))
  base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`
  process.env.TELEGRAM_API_BASE = base

  // just enough SMTP to accept one message per connection
  smtp = net.createServer((sock) => {
    let data = false
    let buf = ""
    let mail = ""
    sock.write("220 fake ESMTP\r\n")
    sock.on("data", (chunk) => {
      buf += chunk.toString()
      let i
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 2)
        if (data) {
          if (line === ".") {
            data = false
            mails.push(mail)
            sock.write("250 OK queued\r\n")
          } else mail += line + "\n"
          continue
        }
        const cmd = line.slice(0, 4).toUpperCase()
        if (cmd === "EHLO" || cmd === "HELO") sock.write("250-fake\r\n250 8BITMIME\r\n")
        else if (cmd === "MAIL" || cmd === "RCPT") sock.write("250 OK\r\n")
        else if (cmd === "DATA") {
          data = true
          sock.write("354 go ahead\r\n")
        } else if (cmd === "QUIT") {
          sock.write("221 bye\r\n")
          sock.end()
        } else sock.write("250 OK\r\n")
      }
    })
  })
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r))
  smtpPort = (smtp.address() as AddressInfo).port
})

afterAll(async () => {
  delete process.env.TELEGRAM_API_BASE
  await new Promise((r) => httpServer.close(r))
  await new Promise((r) => smtp.close(r))
})

const token = `123456789:${"A".repeat(35)}`

describe("sending", () => {
  it("telegram: sendMessage with chat id and plain text", async () => {
    hits.length = 0
    await sendToChannel({ type: "telegram", config: { chatId: "-100123" }, secret: { botToken: token } }, msg())
    expect(hits[0].url).toBe(`/bot${token}/sendMessage`)
    const body = JSON.parse(hits[0].body)
    expect(body.chat_id).toBe("-100123")
    expect(body.text).toContain('Job "nyata" gagal')
  })

  it("telegram: 'chat not found' is permanent (not retried)", async () => {
    nextStatus = 400
    const err = await sendToChannel({ type: "telegram", config: { chatId: "-100123" }, secret: { botToken: token } }, msg()).catch((e) => e)
    expect(err).toBeInstanceOf(PermanentError)
    expect(err.message).toContain("chat not found")
  })

  it("webhook json: stable payload and a verifiable signature; 5xx is retried, 4xx is not", async () => {
    hits.length = 0
    const spec = { type: "webhook" as const, config: { url: `${base}/hook`, format: "json" }, secret: { signingKey: "rahasia" } }
    await sendToChannel(spec, msg())
    const h = hits[0]
    const payload = JSON.parse(h.body)
    expect(payload).toMatchObject({ event: "job.failed", severity: "critical", jobId: "abc", eventId: 7, link: "http://192.168.0.62:3000/jobs/abc" })
    expect(h.headers["x-rm-signature"]).toBe(signWebhook("rahasia", String(h.headers["x-rm-timestamp"]), h.body))

    nextStatus = 503
    const e5 = await sendToChannel(spec, msg()).catch((e) => e)
    expect(e5).toBeInstanceOf(Error)
    expect(e5).not.toBeInstanceOf(PermanentError)
    nextStatus = 404
    expect(await sendToChannel(spec, msg()).catch((e) => e)).toBeInstanceOf(PermanentError)
  })

  it("webhook slack/discord formats", async () => {
    hits.length = 0
    await sendToChannel({ type: "webhook", config: { url: `${base}/s`, format: "slack" }, secret: {} }, msg())
    await sendToChannel({ type: "webhook", config: { url: `${base}/d`, format: "discord" }, secret: {} }, msg())
    expect(JSON.parse(hits[0].body).text).toContain("🔴")
    expect(JSON.parse(hits[1].body).content).toContain("🔴")
    expect(hits[0].headers["x-rm-signature"]).toBeUndefined()
  })

  it("webhook teams: an Adaptive Card message (Teams Workflows refuse plain text)", async () => {
    hits.length = 0
    await sendToChannel({ type: "webhook", config: { url: `${base}/t`, format: "teams" }, secret: {} }, msg())
    const body = JSON.parse(hits[0].body)
    expect(body.type).toBe("message")
    expect(body.attachments).toHaveLength(1)
    const card = body.attachments[0]
    expect(card.contentType).toBe("application/vnd.microsoft.card.adaptive")
    expect(card.content).toMatchObject({ type: "AdaptiveCard", version: "1.4" })
    expect(card.content.body[0]).toMatchObject({ type: "TextBlock", weight: "Bolder", wrap: true })
    expect(card.content.body[0].text).toContain('🔴 Job "nyata" gagal')
    expect(card.content.body.length).toBeGreaterThan(1)
    expect(card.content.actions).toEqual([{ type: "Action.OpenUrl", title: "Buka job", url: "http://192.168.0.62:3000/jobs/abc" }])
    // no link (no Alamat aplikasi): no button
    hits.length = 0
    await sendToChannel({ type: "webhook", config: { url: `${base}/t`, format: "teams" }, secret: {} }, { ...msg(), link: null })
    expect(JSON.parse(hits[0].body).attachments[0].content.actions).toEqual([])
  })

  it("email over SMTP: subject with icon, text and HTML parts", async () => {
    mails.length = 0
    await sendToChannel(
      { type: "email", config: { host: "127.0.0.1", port: smtpPort, security: "none", from: "rm@contoh.id", to: ["ops@contoh.id"] }, secret: {} },
      msg()
    )
    expect(mails).toHaveLength(1)
    expect(mails[0]).toMatch(/Subject: .*Job/)
    expect(mails[0]).toContain("ops@contoh.id")
    expect(mails[0]).toContain("text/html")
  })

  it("unreachable endpoints give a readable, retryable error", async () => {
    const err = await sendToChannel({ type: "webhook", config: { url: "http://127.0.0.1:9/x", format: "json" }, secret: {} }, msg()).catch((e) => e)
    expect(err.message).toMatch(/Tidak bisa menghubungi 127\.0\.0\.1:9/)
    expect(err).not.toBeInstanceOf(PermanentError)
  })
})
