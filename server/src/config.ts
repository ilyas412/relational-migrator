import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import { parseTrustedProxies } from "./security/trusted-proxies.js"

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/** Loads `server/.env` (KEY=VALUE lines) without overriding variables already set. */
function loadDotEnv(file: string) {
  if (!fs.existsSync(file)) return
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (process.env[key] === undefined) process.env[key] = value
  }
}

loadDotEnv(path.join(serverRoot, ".env"))

function intEnv(name: string, fallback: number, min = 0): number {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`Variabel ${name} harus bilangan bulat >= ${min}, sekarang: ${raw}`)
  }
  return n
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return fallback
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase())
}

/**
 * Secret key for encrypting connection passwords (AES-256-GCM).
 * Taken from RM_SECRET_KEY (base64, 32 bytes). When missing, a key is generated once
 * and stored in server/.data/secret.key so restarts keep working.
 */
function loadSecretKey(): Buffer {
  const fromEnv = process.env.RM_SECRET_KEY
  if (fromEnv) {
    const key = Buffer.from(fromEnv, "base64")
    if (key.length !== 32) {
      throw new Error("RM_SECRET_KEY harus 32 byte dalam base64 (contoh: openssl rand -base64 32)")
    }
    return key
  }
  const dir = path.join(serverRoot, ".data")
  const file = path.join(dir, "secret.key")
  if (fs.existsSync(file)) {
    const key = Buffer.from(fs.readFileSync(file, "utf8").trim(), "base64")
    if (key.length !== 32) throw new Error(`Isi ${file} rusak: harus 32 byte base64`)
    return key
  }
  fs.mkdirSync(dir, { recursive: true })
  const key = crypto.randomBytes(32)
  fs.writeFileSync(file, key.toString("base64") + "\n", { mode: 0o600 })
  return key
}

export const config = {
  serverRoot,
  host: process.env.HOST ?? "127.0.0.1",
  port: intEnv("PORT", 4000, 1),
  databaseUrl: process.env.DATABASE_URL ?? "postgres://localhost:5432/universal_migrator",
  sessionTtlHours: intEnv("SESSION_TTL_HOURS", 12, 1),
  /** "auto": cookie sesi Secure hanya untuk permintaan HTTPS (X-Forwarded-Proto dari proxy tepercaya). */
  cookieSecure: (process.env.COOKIE_SECURE ?? "").toLowerCase() === "auto" ? ("auto" as const) : boolEnv("COOKIE_SECURE", false),
  /** Proxy yang X-Forwarded-For-nya dipercaya: loopback + RM_TRUSTED_PROXIES (IP/CIDR). */
  trustedProxies: parseTrustedProxies(process.env.RM_TRUSTED_PROXIES),
  logLevel: process.env.LOG_LEVEL ?? "info",
  worker: {
    enabled: boolEnv("WORKER_ENABLED", true),
    /** Jobs taking a snapshot (or starting) at the same time in this process. */
    slots: intEnv("WORKER_SLOTS", 8, 1),
    /**
     * Jobs streaming CDC at the same time in this process. A CDC job runs until it is stopped: counted against
     * WORKER_SLOTS, a few of them blocked every other job forever (stress test T4, finding B7).
     */
    cdcSlots: intEnv("WORKER_CDC_SLOTS", 16, 1),
    id: process.env.WORKER_ID ?? `${os.hostname()}-${process.pid}`,
    pollIntervalMs: intEnv("WORKER_POLL_MS", 2000, 100),
    leaseSeconds: intEnv("WORKER_LEASE_SECONDS", 30, 5),
  },
  notifications: {
    dispatchMs: intEnv("NOTIFY_DISPATCH_MS", 5000, 200),
    alertMs: intEnv("NOTIFY_ALERT_MS", 15000, 200),
  },
  get secretKey(): Buffer {
    return secretKeyCache ?? (secretKeyCache = loadSecretKey())
  },
}

let secretKeyCache: Buffer | undefined

export type AppConfig = typeof config
