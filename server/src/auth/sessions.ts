import crypto from "node:crypto"
import { pool } from "../db/pool.js"
import { config } from "../config.js"

export type Role = "admin" | "operator" | "viewer"

export interface SessionUser {
  id: string
  email: string
  name: string
  role: Role
  /** "limited": only granted connections and what uses them (see access.ts). Admins are always "all". */
  scope: "all" | "limited"
}

export const SESSION_COOKIE = "rm_session"
/**
 * Nama cookie sesi yang diberi Secure. Nama terpisah karena browser menolak cookie HTTP yang menimpa cookie Secure
 * bernama sama: tanpa ini, setelah login lewat HTTPS orang tidak bisa login lewat http://<nama>:3000.
 */
export const SECURE_SESSION_COOKIE = "__Secure-rm_session"

/** Token sesi dari permintaan; cookie Secure didahulukan (HTTPS mengirim keduanya). */
export function sessionToken(req: { cookies?: Record<string, string | undefined> }): string | undefined {
  return req.cookies?.[SECURE_SESSION_COOKIE] ?? req.cookies?.[SESSION_COOKIE]
}

/** Apakah cookie sesi untuk permintaan ini diberi Secure (COOKIE_SECURE=true/false/auto). */
export function secureCookieFor(req: { protocol: string }): boolean {
  return config.cookieSecure === "auto" ? req.protocol === "https" : config.cookieSecure
}

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

export async function createSession(userId: string, ip: string | undefined, userAgent: string | undefined) {
  const token = crypto.randomBytes(32).toString("base64url")
  const expires = new Date(Date.now() + config.sessionTtlHours * 3600_000)
  await pool.query(
    `INSERT INTO sessions(id, user_id, expires_at, ip, user_agent) VALUES ($1, $2, $3, $4, $5)`,
    [sha256(token), userId, expires.toISOString(), ip ?? null, userAgent?.slice(0, 300) ?? null]
  )
  return { token, expires }
}

export async function findSessionUser(token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null
  const { rows } = await pool.query<SessionUser & { active: boolean; access_scope: "all" | "limited" }>(
    `SELECT u.id, u.email, u.name, u.role, u.active, u.access_scope
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id = $1 AND s.expires_at > now()`,
    [sha256(token)]
  )
  const row = rows[0]
  if (!row || !row.active) return null
  return { id: row.id, email: row.email, name: row.name, role: row.role, scope: row.role === "admin" ? "all" : row.access_scope }
}

export async function deleteSession(token: string | undefined) {
  if (!token) return
  await pool.query("DELETE FROM sessions WHERE id = $1", [sha256(token)])
}

export async function deleteUserSessions(userId: string) {
  await pool.query("DELETE FROM sessions WHERE user_id = $1", [userId])
}

export async function purgeExpiredSessions() {
  await pool.query("DELETE FROM sessions WHERE expires_at < now()")
}

const rank: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 }
export const hasRole = (user: SessionUser, min: Role) => rank[user.role] >= rank[min]

/**
 * Simple in-memory limiter for failed logins, per 15 minutes: 5 failures per ip+email, 20 per email from any
 * address (an attacker who changes IP still cannot keep guessing one account's password), and 100 per ip over all
 * emails (one address cannot spray many accounts). The ip is req.ip: the real client behind Nginx/Next.js, never a
 * client-supplied X-Forwarded-For (see TRUST_PROXY in http/server.ts).
 */
type Limiter = { entries: Map<string, { count: number; first: number }>; lastSweep: number }
const loginLimiter: Limiter = { entries: new Map(), lastSweep: Date.now() }
// Tes koneksi di map sendiri: banjir tes koneksi (operator/viewer) tidak bisa membuang kunci login orang lain.
const connTestLimiter: Limiter = { entries: new Map(), lastSweep: Date.now() }
const limiterFor = (key: string) => (key.startsWith("conntest|") ? connTestLimiter : loginLimiter)
const WINDOW_MS = 15 * 60_000
const MAX_FAILURES = 5
export const MAX_ACCOUNT_FAILURES = 20
export const MAX_IP_FAILURES = 100

/** Limiter keys for one login attempt: ip+email, account-wide, and ip-wide ("*" is never a valid email). */
export function loginKeys(ip: string, email: string) {
  return { pair: `${ip}|${email}`, account: `*|${email}`, ip: `${ip}|*` }
}

export function loginBlocked(key: string, max = MAX_FAILURES): boolean {
  const failures = limiterFor(key).entries
  const entry = failures.get(key)
  if (!entry) return false
  if (Date.now() - entry.first > WINDOW_MS) {
    failures.delete(key)
    return false
  }
  return entry.count >= max
}

/** Batas ukuran tiap map: kunci memuat nilai dari peminta (email, id koneksi), jadi tanpa batas map bisa tumbuh terus. */
export const MAX_LIMITER_ENTRIES = 100_000

export function recordLoginFailure(key: string) {
  const limiter = limiterFor(key)
  const failures = limiter.entries
  const now = Date.now()
  const entry = failures.get(key)
  if (entry && now - entry.first <= WINDOW_MS) {
    entry.count++
    return
  }
  failures.delete(key) // dimasukkan ulang di akhir, supaya urutan map tetap dari yang paling lama
  // Sapuan O(n) paling sering sekali per 15 menit; saat penuh hanya buang entri tertua, O(1) per kunci baru.
  if (now - limiter.lastSweep > WINDOW_MS) {
    limiter.lastSweep = now
    for (const [k, e] of failures) if (now - e.first > WINDOW_MS) failures.delete(k)
  }
  if (failures.size >= MAX_LIMITER_ENTRIES) failures.delete(failures.keys().next().value!)
  failures.set(key, { count: 1, first: now })
}

/** Untuk tes: jumlah entri limiter login dan tes koneksi. */
export const limiterSize = () => loginLimiter.entries.size + connTestLimiter.entries.size

export function clearLoginFailures(key: string) {
  limiterFor(key).entries.delete(key)
}
