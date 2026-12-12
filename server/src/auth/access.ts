/**
 * Per-user access (Fase 2, hak akses). A user's role says what they may do; their scope says on what.
 * A "limited" user sees only the connections granted to them, and the pipelines/jobs whose source AND target
 * are among those connections. Anything outside the scope answers 404, so its existence does not leak.
 * Admins always have the full scope.
 */
import { pool } from "../db/pool.js"
import { notFound } from "../http/errors.js"
import type { SessionUser } from "./sessions.js"

export type AccessScope = "all" | "limited"

export const isLimited = (user: SessionUser) => user.role !== "admin" && user.scope === "limited"

/** Connection ids a user may use, or null for every connection. Read per call: grants take effect at once. */
export async function allowedConnectionIds(user: SessionUser): Promise<string[] | null> {
  if (!isLimited(user)) return null
  const { rows } = await pool.query<{ connection_id: string }>("SELECT connection_id FROM user_connection_access WHERE user_id = $1", [user.id])
  return rows.map((r) => r.connection_id)
}

/**
 * SQL condition limiting rows to the scope, for list queries. `cols` are the connection-id columns that must all be
 * in scope (a pipeline or job needs both its source and its target). Pushes the id list into `values`.
 */
export function scopeCondition(allowed: string[] | null, cols: string[], values: unknown[]): string {
  if (allowed === null) return "TRUE"
  values.push(allowed)
  const p = `$${values.length}::uuid[]`
  return cols.map((c) => `${c} = ANY(${p})`).join(" AND ")
}

async function check(user: SessionUser, ids: (string | null | undefined)[], message: string) {
  const allowed = await allowedConnectionIds(user)
  if (allowed === null) return
  const set = new Set(allowed)
  if (ids.some((id) => !id || !set.has(id))) throw notFound(message)
}

export async function assertConnectionAccess(user: SessionUser, ...ids: (string | null | undefined)[]) {
  await check(user, ids, "Koneksi tidak ditemukan")
}

export async function assertPipelineAccess(user: SessionUser, pipelineId: string) {
  if (!isLimited(user)) return
  const { rows } = await pool.query("SELECT source_connection_id, target_connection_id FROM pipelines WHERE id = $1", [pipelineId])
  await check(user, rows[0] ? [rows[0].source_connection_id, rows[0].target_connection_id] : [null], "Pipeline tidak ditemukan")
}

export async function assertJobAccess(user: SessionUser, jobId: string) {
  if (!isLimited(user)) return
  const { rows } = await pool.query("SELECT source_connection_id, target_connection_id FROM jobs WHERE id = $1", [jobId])
  await check(user, rows[0] ? [rows[0].source_connection_id, rows[0].target_connection_id] : [null], "Job tidak ditemukan")
}

export async function assertValidationAccess(user: SessionUser, validationId: string) {
  if (!isLimited(user)) return
  const { rows } = await pool.query(
    "SELECT j.source_connection_id, j.target_connection_id FROM validations v JOIN jobs j ON j.id = v.job_id WHERE v.id = $1",
    [validationId]
  )
  await check(user, rows[0] ? [rows[0].source_connection_id, rows[0].target_connection_id] : [null], "Validasi tidak ditemukan")
}

/**
 * Of the given job ids, those the user may see (both ends of the job in scope), or null for every job. Jobs referenced
 * by other jobs (dependencies) must not reveal their name or status to someone who cannot open them.
 */
export async function visibleJobIds(user: SessionUser, jobIds: string[]): Promise<Set<string> | null> {
  const allowed = await allowedConnectionIds(user)
  if (allowed === null) return null
  if (!jobIds.length) return new Set()
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM jobs WHERE id = ANY($1::uuid[]) AND source_connection_id = ANY($2::uuid[]) AND target_connection_id = ANY($2::uuid[])",
    [jobIds, allowed]
  )
  return new Set(rows.map((r) => r.id))
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * One guard for every route with an :id of a connection, pipeline, job or validation, so a new endpoint under those
 * paths is covered without remembering to add a check. Body-referenced ids are checked in the routes themselves.
 */
export async function guardRouteAccess(user: SessionUser | null, routeUrl: string | undefined, params: unknown) {
  if (!user || !isLimited(user) || !routeUrl) return
  const id = (params as { id?: unknown } | undefined)?.id
  if (typeof id !== "string" || !UUID.test(id)) return
  if (routeUrl.startsWith("/api/connections/:id")) return assertConnectionAccess(user, id)
  if (routeUrl.startsWith("/api/pipelines/:id")) return assertPipelineAccess(user, id)
  if (routeUrl.startsWith("/api/jobs/:id")) return assertJobAccess(user, id)
  if (routeUrl.startsWith("/api/validations/:id")) return assertValidationAccess(user, id)
}
