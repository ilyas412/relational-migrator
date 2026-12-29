import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { pool, withTransaction, type Queryable } from "../db/pool.js"
import { hashPassword, passwordProblem } from "../security/passwords.js"
import { deleteUserSessions } from "../auth/sessions.js"
import { parseBody, requireUser, uuidParam } from "../http/context.js"
import { badRequest, conflict, notFound } from "../http/errors.js"
import { audit } from "../audit.js"

const role = z.enum(["admin", "operator", "viewer"])
const scope = z.enum(["all", "limited"])
const connectionIds = z.array(z.string().uuid()).max(5000)

const USER_COLS = "u.id, u.email, u.name, u.role, u.active, u.access_scope AS scope, u.created_at, u.last_login_at"
const WITH_GRANTS = `SELECT ${USER_COLS},
       coalesce((SELECT array_agg(a.connection_id ORDER BY a.granted_at) FROM user_connection_access a WHERE a.user_id = u.id), '{}') AS "connectionIds"
  FROM users u`

async function loadUser(db: Queryable, id: string) {
  const { rows } = await db.query(`${WITH_GRANTS} WHERE u.id = $1`, [id])
  return rows[0]
}

/** Replaces a user's granted connections (only what exists is kept). */
async function setGrants(db: Queryable, userId: string, ids: string[], actorId: string) {
  const unique = [...new Set(ids)]
  if (unique.length) {
    const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM connections WHERE id = ANY($1::uuid[])", [unique])
    if (rows[0].n !== unique.length) throw badRequest("Ada koneksi yang dipilih sudah tidak ada")
  }
  await db.query("DELETE FROM user_connection_access WHERE user_id = $1 AND NOT (connection_id = ANY($2::uuid[]))", [userId, unique])
  await db.query(
    `INSERT INTO user_connection_access(user_id, connection_id, granted_by)
     SELECT $1, unnest($2::uuid[]), $3 ON CONFLICT DO NOTHING`,
    [userId, unique, actorId]
  )
}

export async function userRoutes(app: FastifyInstance) {
  app.get("/api/users", async (req) => {
    requireUser(req, "admin")
    const { rows } = await pool.query(`${WITH_GRANTS} ORDER BY u.created_at`)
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
        scope: scope.default("all"),
        connectionIds: connectionIds.default([]),
      }),
      req.body
    )
    const problem = passwordProblem(body.password, body)
    if (problem) throw badRequest(problem)
    const access = body.role === "admin" ? "all" : body.scope
    try {
      const hash = await hashPassword(body.password)
      const user = await withTransaction(async (c) => {
        const { rows } = await c.query(
          `INSERT INTO users(email, name, role, password_hash, access_scope) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [body.email, body.name, body.role, hash, access]
        )
        await setGrants(c, rows[0].id, access === "limited" ? body.connectionIds : [], actor.id)
        return loadUser(c, rows[0].id)
      })
      await audit(actor, "create_user", "user", user.id, {
        email: body.email,
        role: body.role,
        scope: access,
        connections: access === "limited" ? user.connectionIds.length : "semua",
      })
      return { user }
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
        scope: scope.optional(),
        connectionIds: connectionIds.optional(),
      }),
      req.body
    )
    const { rows: current } = await pool.query("SELECT id, email, name, role, active, access_scope FROM users WHERE id = $1", [id])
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
      const problem = passwordProblem(body.password, { email: current[0].email, name: body.name ?? current[0].name })
      if (problem) throw badRequest(problem)
      add("password_hash", await hashPassword(body.password))
    }
    // an admin always sees everything; becoming admin clears the limit
    const newRole = body.role ?? current[0].role
    const newScope = newRole === "admin" ? "all" : (body.scope ?? current[0].access_scope)
    if (newScope !== current[0].access_scope) add("access_scope", newScope)
    const grantsChange = body.connectionIds !== undefined || newScope !== current[0].access_scope
    if (!sets.length && !grantsChange) throw badRequest("Tidak ada perubahan")
    const user = await withTransaction(async (c) => {
      if (sets.length) {
        values.push(id)
        await c.query(`UPDATE users SET ${sets.join(", ")}, updated_at = now() WHERE id = $${values.length}`, values)
      }
      if (newScope === "all") await c.query("DELETE FROM user_connection_access WHERE user_id = $1", [id])
      else if (body.connectionIds !== undefined) await setGrants(c, id, body.connectionIds, actor.id)
      return loadUser(c, id)
    })
    if (body.active === false || body.password !== undefined || body.role !== undefined) await deleteUserSessions(id)
    await audit(actor, "update_user", "user", id, {
      name: body.name,
      role: body.role,
      active: body.active,
      passwordReset: body.password !== undefined,
      scope: newScope !== current[0].access_scope ? newScope : undefined,
      connections: grantsChange && newScope === "limited" ? user.connectionIds.length : undefined,
    })
    return { user }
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
