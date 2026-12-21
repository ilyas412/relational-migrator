import crypto from "node:crypto"
import nodemailer from "nodemailer"
import { z } from "zod"
import { renderText, severityIcon, type OutgoingMessage } from "./messages.js"
import { BlockedDestinationError, assertPublicHost } from "../security/destinations.js"

/** Per-type settings. Everything secret lives in the matching secret schema and is stored encrypted. */
export const telegramConfig = z.object({
  chatId: z
    .string()
    .trim()
    .min(1, "Chat ID wajib diisi")
    .max(64)
    .regex(/^(-?\d+|@[A-Za-z0-9_]{5,})$/, "Chat ID berupa angka (contoh -1001234567890) atau @nama_kanal"),
})
export const telegramSecret = z.object({
  botToken: z
    .string()
    .trim()
    .regex(/^\d{5,}:[A-Za-z0-9_-]{30,}$/, "Token bot tidak valid (bentuknya 123456789:AA..., dari @BotFather)"),
})

const email = z.string().trim().email("Alamat email tidak valid")
export const emailConfig = z.object({
  host: z.string().trim().min(1, "Host SMTP wajib diisi").max(255),
  port: z.number().int().min(1).max(65_535),
  security: z.enum(["tls", "starttls", "none"]),
  username: z.string().trim().max(255).optional().default(""),
  from: email,
  to: z.array(email).min(1, "Isi minimal satu penerima").max(20),
})
export const emailSecret = z.object({ password: z.string().max(500).optional() })

export const webhookConfig = z.object({
  url: z
    .string()
    .trim()
    .url("URL tidak valid")
    .max(2_000)
    .refine((u) => /^https?:\/\//i.test(u), "URL harus diawali http:// atau https://"),
  format: z.enum(["json", "slack", "teams", "discord"]),
})
export const webhookSecret = z.object({ signingKey: z.string().max(500).optional() })

export const CHANNEL_TYPES = ["telegram", "email", "webhook"] as const
export type ChannelType = (typeof CHANNEL_TYPES)[number]

export const channelSchemas = {
  telegram: { config: telegramConfig, secret: telegramSecret, secretFields: ["botToken"] },
  email: { config: emailConfig, secret: emailSecret, secretFields: ["password"] },
  webhook: { config: webhookConfig, secret: webhookSecret, secretFields: ["signingKey"] },
} as const

export interface ChannelSpec {
  type: ChannelType
  config: Record<string, unknown>
  secret: Record<string, string | undefined>
}

/** An error that will not go away by sending again (bad token, chat not found, rejected address…). */
export class PermanentError extends Error {
  readonly permanent = true
}

const TIMEOUT_MS = 15_000

async function readBody(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 500)
  } catch {
    return ""
  }
}

function networkError(target: string, err: unknown): Error {
  const e = err as Error & { cause?: { code?: string; message?: string } }
  if (e.name === "TimeoutError" || e.name === "AbortError") return new Error(`${target} tidak menjawab dalam ${TIMEOUT_MS / 1000} detik`)
  const detail = e.cause?.code ?? e.cause?.message ?? e.message
  return new Error(`Tidak bisa menghubungi ${target}: ${detail}`)
}

async function sendTelegram(config: z.infer<typeof telegramConfig>, secret: z.infer<typeof telegramSecret>, m: OutgoingMessage) {
  const base = process.env.TELEGRAM_API_BASE || "https://api.telegram.org"
  let res: Response
  try {
    res = await fetch(`${base}/bot${secret.botToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: config.chatId, text: renderText(m).slice(0, 4_000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    throw networkError("Telegram", err)
  }
  if (res.ok) return
  let description = await readBody(res)
  try {
    description = (JSON.parse(description) as { description?: string }).description ?? description
  } catch {
    /* not JSON */
  }
  const msg = `Telegram menolak (${res.status}): ${description}`
  // 400 chat not found, 401 bad token, 403 bot blocked / not in group, 404 bad token: sending again will not help
  if ([400, 401, 403, 404].includes(res.status)) throw new PermanentError(msg)
  throw new Error(msg)
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)

export function renderEmailHtml(m: OutgoingMessage): string {
  const color = { critical: "#c2410c", warning: "#b45309", success: "#15803d", info: "#1d4ed8" }[m.severity]
  const lines = m.body
    .split("\n")
    .map((l) => `<p style="margin:0 0 8px">${escapeHtml(l)}</p>`)
    .join("")
  const link = m.link
    ? `<p style="margin:16px 0 0"><a href="${escapeHtml(m.link)}" style="color:${color}">Buka job di aplikasi</a></p>`
    : ""
  return `<!doctype html><html><body style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:14px;line-height:1.5;color:#1f2937">
<div style="max-width:560px;border-left:4px solid ${color};padding:4px 0 4px 16px">
<h2 style="margin:0 0 12px;font-size:16px;color:${color}">${escapeHtml(m.title)}</h2>${lines}${link}
</div><p style="margin-top:24px;font-size:12px;color:#6b7280">Dikirim oleh Portage.</p></body></html>`
}

async function sendEmail(config: z.infer<typeof emailConfig>, secret: z.infer<typeof emailSecret>, m: OutgoingMessage) {
  await assertDestination({ type: "email", config })
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.security === "tls",
    requireTLS: config.security === "starttls",
    ignoreTLS: config.security === "none",
    auth: config.username ? { user: config.username, pass: secret.password ?? "" } : undefined,
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS * 2,
  })
  try {
    await transport.sendMail({
      from: config.from,
      to: config.to,
      subject: `${severityIcon(m.severity)} ${m.title}`,
      text: renderText(m),
      html: renderEmailHtml(m),
    })
  } catch (err) {
    const e = err as Error & { code?: string; responseCode?: number }
    const msg = `SMTP ${config.host}:${config.port}: ${e.message}`
    // wrong login or an address the server refuses outright (5xx) will fail the same way again
    if (e.code === "EAUTH" || e.code === "EENVELOPE" || (e.responseCode && e.responseCode >= 500 && e.responseCode !== 554)) {
      throw new PermanentError(msg)
    }
    throw new Error(msg)
  } finally {
    transport.close()
  }
}

/** The JSON a "json" webhook receives. Stable: integrations may depend on it. */
export function webhookPayload(m: OutgoingMessage) {
  return {
    event: m.kind,
    severity: m.severity,
    title: m.title,
    message: m.body,
    link: m.link,
    jobId: m.jobId,
    eventId: m.eventId,
    createdAt: m.createdAt,
    data: m.data,
  }
}

/**
 * Microsoft Teams: webhooks made with Workflows ("Post to a channel when a webhook request is received") accept only
 * an Adaptive Card message, and refuse the plain {text} of the Slack format. Older incoming-webhook connectors
 * accept the same card.
 */
export function teamsPayload(m: OutgoingMessage) {
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          msteams: { width: "Full" },
          body: [
            { type: "TextBlock", text: `${severityIcon(m.severity)} ${m.title}`, weight: "Bolder", size: "Medium", wrap: true },
            ...m.body.split("\n").filter(Boolean).map((line) => ({ type: "TextBlock", text: line, wrap: true, spacing: "Small" })),
          ],
          actions: m.link ? [{ type: "Action.OpenUrl", title: "Buka job", url: m.link }] : [],
        },
      },
    ],
  }
}

/** Signature over `<timestamp>.<body>` so a receiver can verify the sender and reject replays. */
export function signWebhook(key: string, timestamp: string, body: string): string {
  return `sha256=${crypto.createHmac("sha256", key).update(`${timestamp}.${body}`).digest("hex")}`
}

async function sendWebhook(config: z.infer<typeof webhookConfig>, secret: z.infer<typeof webhookSecret>, m: OutgoingMessage) {
  const text = renderText(m)
  const payload =
    config.format === "slack"
      ? { text }
      : config.format === "teams"
        ? teamsPayload(m)
        : config.format === "discord"
          ? { content: text.slice(0, 2_000) }
          : webhookPayload(m)
  const body = JSON.stringify(payload)
  const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "relational-migrator" }
  if (secret.signingKey) {
    const ts = String(Math.floor(Date.now() / 1000))
    headers["x-rm-timestamp"] = ts
    headers["x-rm-signature"] = signWebhook(secret.signingKey, ts, body)
  }
  // outside the try below: a blocked destination is a permanent refusal, not a network error to retry
  await assertDestination({ type: "webhook", config })
  let res: Response
  try {
    res = await fetch(config.url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (err) {
    throw networkError(new URL(config.url).host, err)
  }
  if (res.ok) return
  const msg = `Webhook menjawab ${res.status}: ${await readBody(res)}`
  if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw new PermanentError(msg)
  throw new Error(msg)
}

/**
 * Refuses webhook URLs and SMTP hosts that resolve to internal addresses (see security/destinations.ts). A blocked
 * destination is a permanent failure: retrying cannot change it.
 */
export async function assertDestination(spec: { type: string; config: Record<string, unknown> }): Promise<void> {
  const host = spec.type === "webhook" ? new URL(String(spec.config.url)).hostname : spec.type === "email" ? String(spec.config.host) : null
  if (!host) return
  try {
    await assertPublicHost(host)
  } catch (err) {
    if (err instanceof BlockedDestinationError) throw new PermanentError(err.message)
    throw err
  }
}

/** Validates a channel spec; throws a ZodError with readable messages. */
export function parseChannel(spec: { type: ChannelType; config: unknown; secret: unknown }): ChannelSpec {
  const s = channelSchemas[spec.type]
  return {
    type: spec.type,
    config: s.config.parse(spec.config) as Record<string, unknown>,
    secret: s.secret.parse(spec.secret ?? {}) as Record<string, string | undefined>,
  }
}

export async function sendToChannel(spec: ChannelSpec, m: OutgoingMessage): Promise<void> {
  const c = parseChannel(spec)
  switch (c.type) {
    case "telegram":
      return sendTelegram(c.config as z.infer<typeof telegramConfig>, c.secret as z.infer<typeof telegramSecret>, m)
    case "email":
      return sendEmail(c.config as z.infer<typeof emailConfig>, c.secret as z.infer<typeof emailSecret>, m)
    case "webhook":
      return sendWebhook(c.config as z.infer<typeof webhookConfig>, c.secret as z.infer<typeof webhookSecret>, m)
  }
}
