import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { pool, withTransaction } from "../db/pool.js"
import { DUMMY_HASH, hashPassword, passwordProblem, verifyPassword } from "../security/passwords.js"
import {
  SECURE_SESSION_COOKIE,
  SESSION_COOKIE,
  secureCookieFor,
  sessionToken,
  MAX_ACCOUNT_FAILURES,
  MAX_IP_FAILURES,
  clearLoginFailures,
  createSession,
  deleteSession,
  deleteUserSessions,
  loginBlocked,
  loginKeys,
  recordLoginFailure,
} from "./sessions.js"
import { parseBody, requireUser } from "../http/context.js"
import { HttpError, badRequest, conflict, unauthorized } from "../http/errors.js"
import { audit } from "../audit.js"

const email = z.string().trim().toLowerCase().email("Email tidak valid")

function setSessionCookie(req: FastifyRequest, reply: FastifyReply, token: string, expires: Date) {
  const secure = secureCookieFor(req)
  reply.setCookie(secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE, token, { path: "/", httpOnly: true, sameSite: "lax", secure, expires })
}

export async function authRoutes(app: FastifyInstance) {
  app.get("/api/auth/status", async (req) => {
    const { rows } = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM users")
    return { needsSetup: rows[0].n === "0", user: req.user }
  })

  // First-run setup: creates the first admin. Only allowed while there are no users.
  app.post("/api/auth/setup", async (req, reply) => {
    const body = parseBody(
      z.object({ name: z.string().trim().min(1, "Nama wajib diisi").max(100), email, password: z.string() }),
      req.body
    )
    const problem = passwordProblem(body.password, body)
    if (problem) throw badRequest(problem)
    const hash = await hashPassword(body.password)
    const user = await withTransaction(async (c) => {
      await c.query("LOCK TABLE users IN EXCLUSIVE MODE")
      const { rows } = await c.query<{ n: string }>("SELECT count(*)::text AS n FROM users")
      if (rows[0].n !== "0") throw conflict("Setup sudah pernah dilakukan. Silakan login.")
      const res = await c.query(
        // setup signs the new admin in right away, so this is their first login
        `INSERT INTO users(email, name, password_hash, role, last_login_at) VALUES ($1, $2, $3, 'admin', now())
         RETURNING id, email, name, role`,
        [body.email, body.name, hash]
      )
      return { ...res.rows[0], scope: "all" as const }
    })
    const session = await createSession(user.id, req.ip, req.headers["user-agent"])
    setSessionCookie(req, reply, session.token, session.expires)
    await audit(user, "setup_admin", "user", user.id)
    return { user }
  })

  app.post("/api/auth/login", async (req, reply) => {
    const body = parseBody(z.object({ email, password: z.string().min(1, "Password wajib diisi") }), req.body)
    const keys = loginKeys(req.ip, body.email)
    if (loginBlocked(keys.pair) || loginBlocked(keys.account, MAX_ACCOUNT_FAILURES) || loginBlocked(keys.ip, MAX_IP_FAILURES)) {
      throw new HttpError(429, "Terlalu banyak percobaan login. Coba lagi 15 menit lagi.")
    }
    const { rows } = await pool.query(
      "SELECT id, email, name, role, access_scope, password_hash, active FROM users WHERE email = $1",
      [body.email]
    )
    const row = rows[0]
    // an unknown email costs the same scrypt work as a wrong password, so response time does not reveal accounts
    const ok = await verifyPassword(body.password, row?.password_hash ?? DUMMY_HASH)
    if (!row || !ok || !row.active) {
      recordLoginFailure(keys.pair)
      recordLoginFailure(keys.account)
      recordLoginFailure(keys.ip)
      throw unauthorized(row && ok && !row.active ? "Akun ini dinonaktifkan" : "Email atau password salah")
    }
    // only the pair key: a successful login with one's own account must not reset the ip-wide count
    clearLoginFailures(keys.pair)
    await pool.query("UPDATE users SET last_login_at = now() WHERE id = $1", [row.id])
    const session = await createSession(row.id, req.ip, req.headers["user-agent"])
    setSessionCookie(req, reply, session.token, session.expires)
    const user = { id: row.id, email: row.email, name: row.name, role: row.role, scope: row.role === "admin" ? "all" : row.access_scope }
    await audit(user, "login", "user", row.id)
    return { user }
  })

  app.post("/api/auth/logout", async (req, reply) => {
    await deleteSession(sessionToken(req))
    reply.clearCookie(SESSION_COOKIE, { path: "/" })
    reply.clearCookie(SECURE_SESSION_COOKIE, { path: "/", secure: true })
    return { ok: true }
  })

  app.get("/api/auth/me", async (req) => {
    return { user: requireUser(req) }
  })

  app.post("/api/auth/password", async (req) => {
    const user = requireUser(req)
    const body = parseBody(z.object({ currentPassword: z.string(), newPassword: z.string() }), req.body)
    // sesi yang dicuri tidak boleh dipakai menebak password saat ini tanpa batas
    const pwKey = `password|${user.id}`
    if (loginBlocked(pwKey)) throw new HttpError(429, "Terlalu banyak percobaan password salah. Coba lagi 15 menit lagi.")
    const { rows } = await pool.query("SELECT password_hash FROM users WHERE id = $1", [user.id])
    if (!rows[0] || !(await verifyPassword(body.currentPassword, rows[0].password_hash))) {
      recordLoginFailure(pwKey)
      throw badRequest("Password saat ini salah")
    }
    clearLoginFailures(pwKey)
    const problem = passwordProblem(body.newPassword, user)
    if (problem) throw badRequest(problem)
    await pool.query("UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2", [
      await hashPassword(body.newPassword),
      user.id,
    ])
    // Log out every session of this user (including this one); the UI asks to log in again.
    await deleteUserSessions(user.id)
    await audit(user, "change_password", "user", user.id)
    return { ok: true, reloginRequired: true }
  })
}
