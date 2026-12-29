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
 * Simple in-memory limiter for failed logins, per 15 minutes: 5 failures per ip+email, and 20 per email from any
 * address (an attacker who changes IP still cannot keep guessing one account's password).
 */
const failures = new Map<string, { count: number; first: number }>()
const WINDOW_MS = 15 * 60_000
const MAX_FAILURES = 5
export const MAX_ACCOUNT_FAILURES = 20

/** Limiter keys for one login attempt: the ip+email key and the account-wide key. */
export function loginKeys(ip: string, email: string) {
  return { pair: `${ip}|${email}`, account: `*|${email}` }
}

export function loginBlocked(key: string, max = MAX_FAILURES): boolean {
  const entry = failures.get(key)
  if (!entry) return false
  if (Date.now() - entry.first > WINDOW_MS) {
    failures.delete(key)
    return false
  }
  return entry.count >= max
}

/** Batas ukuran map: kunci memuat nilai dari peminta (email, id koneksi), jadi tanpa batas map bisa tumbuh terus. */
export const MAX_LIMITER_ENTRIES = 100_000
let lastSweep = Date.now()

export function recordLoginFailure(key: string) {
  const now = Date.now()
  const entry = failures.get(key)
  if (entry && now - entry.first <= WINDOW_MS) {
    entry.count++
    return
  }
  failures.delete(key) // dimasukkan ulang di akhir, supaya urutan map tetap dari yang paling lama
  if (now - lastSweep > WINDOW_MS || failures.size >= MAX_LIMITER_ENTRIES) {
    lastSweep = now
    for (const [k, e] of failures) if (now - e.first > WINDOW_MS) failures.delete(k)
    // masih penuh (banyak kunci baru dalam 15 menit): buang yang paling lama
    for (const k of failures.keys()) {
      if (failures.size < MAX_LIMITER_ENTRIES) break
      failures.delete(k)
    }
  }
  failures.set(key, { count: 1, first: now })
}

/** Untuk tes: jumlah entri limiter. */
export const limiterSize = () => failures.size

export function clearLoginFailures(key: string) {
  failures.delete(key)
}
