import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { pool } from "../db/pool.js"
import { hashPassword, passwordProblem } from "../security/passwords.js"
import { deleteUserSessions } from "../auth/sessions.js"
import { parseBody, requireUser, uuidParam } from "../http/context.js"
import { badRequest, conflict, notFound } from "../http/errors.js"
import { audit } from "../audit.js"

const role = z.enum(["admin", "operator", "viewer"])

export async function userRoutes(app: FastifyInstance) {
  app.get("/api/users", async (req) => {
    requireUser(req, "admin")
    const { rows } = await pool.query(
      `SELECT id, email, name, role, active, created_at, last_login_at FROM users ORDER BY created_at`
    )
    return { users: rows }
  })

  app.post("/api/users", async (req) => {
    const actor = requireUser(req, "admin")
    const body = parseBody(
      z.object({
        name: z.string().trim().min(1, "Nama wajib diisi").max(100),
        email: z.string().trim().toLowerCase().email("Email tidak valid"),
        role,
        password: z.string(),
      }),
      req.body
    )
    const problem = passwordProblem(body.password)
    if (problem) throw badRequest(problem)
    try {
      const { rows } = await pool.query(
        `INSERT INTO users(email, name, role, password_hash) VALUES ($1, $2, $3, $4)
         RETURNING id, email, name, role, active, created_at`,
        [body.email, body.name, body.role, await hashPassword(body.password)]
      )
      await audit(actor, "create_user", "user", rows[0].id, { email: body.email, role: body.role })
      return { user: rows[0] }
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw conflict("Email sudah dipakai pengguna lain")
      throw err
    }
  })

  app.patch("/api/users/:id", async (req) => {
    const actor = requireUser(req, "admin")
    const { id } = parseBody(uuidParam, req.params)
    const body = parseBody(
      z.object({
        name: z.string().trim().min(1).max(100).optional(),
        role: role.optional(),
        active: z.boolean().optional(),
        password: z.string().optional(),
      }),
      req.body
    )
    const { rows: current } = await pool.query("SELECT id, role, active FROM users WHERE id = $1", [id])
    if (!current[0]) throw notFound("Pengguna tidak ditemukan")

    // Never leave the system without an active admin.
    const losesAdmin =
      current[0].role === "admin" &&
      current[0].active &&
      ((body.role && body.role !== "admin") || body.active === false)
    if (losesAdmin) {
      const { rows } = await pool.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM users WHERE role = 'admin' AND active AND id <> $1",
        [id]
      )
      if (rows[0].n === "0") throw badRequest("Minimal harus ada satu admin aktif")
    }

    const sets: string[] = []
    const values: unknown[] = []
    const add = (col: string, v: unknown) => {
      values.push(v)
      sets.push(`${col} = $${values.length}`)
    }
    if (body.name !== undefined) add("name", body.name)
    if (body.role !== undefined) add("role", body.role)
    if (body.active !== undefined) add("active", body.active)
    if (body.password !== undefined) {
      const problem = passwordProblem(body.password)
      if (problem) throw badRequest(problem)
      add("password_hash", await hashPassword(body.password))
    }
    if (!sets.length) throw badRequest("Tidak ada perubahan")
    values.push(id)
    const { rows } = await pool.query(
      `UPDATE users SET ${sets.join(", ")}, updated_at = now() WHERE id = $${values.length}
       RETURNING id, email, name, role, active, created_at, last_login_at`,
      values
    )
    if (body.active === false || body.password !== undefined || body.role !== undefined) await deleteUserSessions(id)
    await audit(actor, "update_user", "user", id, {
      name: body.name,
      role: body.role,
      active: body.active,
      passwordReset: body.password !== undefined,
    })
    return { user: rows[0] }
  })

  app.get("/api/audit", async (req) => {
    requireUser(req, "admin")
    const q = parseBody(
      z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }),
      req.query
    )
    const { rows } = await pool.query(
      `SELECT id, user_email, action, entity_type, entity_id, details, created_at
         FROM audit_log ORDER BY id DESC LIMIT $1`,
      [q.limit]
    )
    return { entries: rows }
  })
}
