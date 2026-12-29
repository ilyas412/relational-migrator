import { allowedConnectionIds, assertConnectionAccess, isLimited, scopeCondition } from "../auth/access.js"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { longQuery, pool } from "../db/pool.js"
import { parseBody, requireUser, uuidParam } from "../http/context.js"
import { badRequest, conflict, HttpError } from "../http/errors.js"
import { audit } from "../audit.js"
import { DEFAULT_PORTS, withConnector } from "../connectors/registry.js"
import type { ConnectionConfig } from "../connectors/types.js"
import { liftUriCredentials, encryptPassword, getCatalog, getConnection, getConnectionConfig, getSchemaFor, publicConnection, toConfig } from "./repo.js"
import { toDisplay } from "../core/serde.js"
import { assertCanSeeRowValues } from "../security/row-values.js"
import { loginBlocked, recordLoginFailure } from "../auth/sessions.js"

/** Tes koneksi dengan nilai bebas per pengguna per 15 menit (jendela pembatas login). */
export const MAX_CONNECTION_TESTS = 30

const optionsSchema = z
  .object({
    ssl: z.enum(["disable", "require", "verify"]).optional(),
    schemas: z.array(z.string().trim().min(1)).optional(),
    authSource: z.string().trim().optional(),
    replicaSet: z.string().trim().optional(),
    directConnection: z.boolean().optional(),
    uri: z.string().trim().optional(),
    sampleSize: z.number().int().min(10).max(50000).optional(),
    cdbService: z.string().trim().max(128).optional(),
  })
  .default({})

const baseSchema = z.object({
  name: z.string().trim().min(1, "Nama koneksi wajib diisi").max(100),
  type: z.enum(["postgresql", "mysql", "mongodb", "oracle", "sqlserver"]),
  host: z.string().trim().min(1, "Host wajib diisi").max(255),
  port: z.number().int().min(1).max(65535).optional(),
  database: z.string().trim().min(1, "Nama database wajib diisi").max(128),
  username: z.string().trim().max(128).nullable().optional(),
  password: z.string().max(1024).nullable().optional(),
  options: optionsSchema,
  maxConcurrentJobs: z.number().int().min(1).max(100).default(2),
  maxParallelReaders: z.number().int().min(1).max(64).default(4),
  rowsPerSecond: z.number().int().min(0).max(10_000_000).default(0),
})

function friendlyDbError(err: unknown): string {
  const e = err as { code?: string; message?: string }
  const msg = e?.message ?? String(err)
  if (e?.code === "ECONNREFUSED") return `Tidak bisa terhubung ke server (koneksi ditolak). Periksa host dan port. Detail: ${msg}`
  if (e?.code === "ENOTFOUND") return `Host tidak ditemukan. Detail: ${msg}`
  if (e?.code === "28P01" || e?.code === "ER_ACCESS_DENIED_ERROR" || /Authentication failed/i.test(msg)) {
    return `Username atau password salah. Detail: ${msg}`
  }
  if (e?.code === "3D000" || e?.code === "ER_BAD_DB_ERROR") return `Database tidak ada. Detail: ${msg}`
  if (/ORA-01017/.test(msg)) return `Username atau password salah. Detail: ${msg}`
  if (/ORA-12514|NJS-518/.test(msg)) return `Service name tidak dikenal oleh listener Oracle. Isi nama service PDB (mis. FREEPDB1, ORCLPDB1) di kolom Service name. Detail: ${msg}`
  if (/ORA-28000/.test(msg)) return `Akun Oracle terkunci. Detail: ${msg}`
  return msg
}

function limitConnectionTests(key: string) {
  if (loginBlocked(key, MAX_CONNECTION_TESTS)) {
    throw new HttpError(429, "Terlalu banyak tes koneksi. Coba lagi 15 menit lagi.")
  }
  recordLoginFailure(key)
}

async function testConfig(cfg: ConnectionConfig) {
  try {
    return { ok: true as const, ...(await withConnector(cfg, (c) => c.test())) }
  } catch (err) {
    return { ok: false as const, error: friendlyDbError(err) }
  }
}

export async function connectionRoutes(app: FastifyInstance) {
  app.get("/api/connections", async (req) => {
    const user = requireUser(req)
    const values: unknown[] = []
    const scope = scopeCondition(await allowedConnectionIds(user), ["c.id"], values)
    const { rows } = await pool.query(
      `SELECT c.*, (SELECT count(*) FROM jobs j WHERE j.status = 'running' AND (j.source_connection_id = c.id OR j.target_connection_id = c.id))::int AS running_jobs,
              s.refreshed_at AS schema_refreshed_at, coalesce(jsonb_array_length(s.schema), 0) AS table_count
         FROM connections c LEFT JOIN schema_cache s ON s.connection_id = c.id
        WHERE ${scope}
        ORDER BY c.name`,
      values
    )
    return {
      connections: rows.map((r) => ({
        ...publicConnection(r),
        runningJobs: r.running_jobs,
        schemaRefreshedAt: r.schema_refreshed_at,
        tableCount: r.table_count,
      })),
    }
  })

  app.get("/api/connections/:id", async (req) => {
    requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    return { connection: publicConnection(await getConnection(id)) }
  })

  // Test a connection that is not saved yet (or edited values of a saved one).
  app.post("/api/connections/test", async (req) => {
    const user = requireUser(req, "operator")
    // host dan kredensial bebas: tanpa batas, endpoint ini bisa dipakai memindai jaringan atau menebak password database
    limitConnectionTests(`conntest|${user.id}`)
    const body = liftUriCredentials(parseBody(baseSchema.extend({ id: z.string().uuid().optional() }), req.body))
    // the stored password of a saved connection is only used for someone allowed to use that connection
    if (body.id) await assertConnectionAccess(user, body.id)
    let password = body.password ?? null
    if (body.id && (password === null || password === undefined)) {
      // keep the stored password when the form leaves it empty
      password = toConfig(await getConnection(body.id)).password ?? null
    }
    const cfg: ConnectionConfig = {
      type: body.type,
      host: body.host,
      port: body.port ?? DEFAULT_PORTS[body.type],
      database: body.database,
      username: body.username ?? null,
      password,
      options: body.options,
    }
    return testConfig(cfg)
  })

  app.post("/api/connections", async (req) => {
    const user = requireUser(req, "operator")
    const body = liftUriCredentials(parseBody(baseSchema, req.body))
    try {
      const { rows } = await pool.query(
        `INSERT INTO connections(name, type, host, port, database, username, password_enc, options,
                                 max_concurrent_jobs, max_parallel_readers, rows_per_second, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
        [
          body.name,
          body.type,
          body.host,
          body.port ?? DEFAULT_PORTS[body.type],
          body.database,
          body.username || null,
          encryptPassword(body.password),
          JSON.stringify(body.options),
          body.maxConcurrentJobs,
          body.maxParallelReaders,
          body.rowsPerSecond,
          user.id,
        ]
      )
      // a limited user keeps access to what they create
      if (isLimited(user)) {
        await pool.query("INSERT INTO user_connection_access(user_id, connection_id, granted_by) VALUES ($1, $2, $1) ON CONFLICT DO NOTHING", [user.id, rows[0].id])
      }
      await audit(user, "create_connection", "connection", rows[0].id, { name: body.name, type: body.type })
      return { connection: publicConnection(rows[0]) }
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw conflict("Nama koneksi sudah dipakai")
      throw err
    }
  })

  app.put("/api/connections/:id", async (req) => {
    const user = requireUser(req, "operator")
    const { id } = parseBody(uuidParam, req.params)
    const body = liftUriCredentials(parseBody(baseSchema.extend({ keepPassword: z.boolean().default(true) }), req.body))
    const current = await getConnection(id)
    if (current.type !== body.type) {
      const { rows } = await pool.query("SELECT 1 FROM pipelines WHERE source_connection_id = $1 OR target_connection_id = $1 LIMIT 1", [id])
      if (rows.length) throw badRequest("Jenis database tidak bisa diubah karena koneksi sudah dipakai pipeline")
    }
    const passwordEnc =
      body.password !== undefined && body.password !== null && body.password !== ""
        ? encryptPassword(body.password)
        : body.keepPassword
          ? current.password_enc
          : null
    try {
      const { rows } = await pool.query(
        `UPDATE connections SET name = $1, type = $2, host = $3, port = $4, database = $5, username = $6, password_enc = $7,
                options = $8, max_concurrent_jobs = $9, max_parallel_readers = $10, rows_per_second = $11, updated_at = now()
          WHERE id = $12 RETURNING *`,
        [
          body.name,
          body.type,
          body.host,
          body.port ?? DEFAULT_PORTS[body.type],
          body.database,
          body.username || null,
          passwordEnc,
          JSON.stringify(body.options),
          body.maxConcurrentJobs,
          body.maxParallelReaders,
          body.rowsPerSecond,
          id,
        ]
      )
      // connection target changed → cached schema is no longer valid
      if (current.host !== body.host || current.port !== rows[0].port || current.database !== body.database) {
        await pool.query("DELETE FROM schema_cache WHERE connection_id = $1", [id])
      }
      await audit(user, "update_connection", "connection", id, { name: body.name })
      return { connection: publicConnection(rows[0]) }
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw conflict("Nama koneksi sudah dipakai")
      throw err
    }
  })

  app.delete("/api/connections/:id", async (req) => {
    const user = requireUser(req, "operator")
    const { id } = parseBody(uuidParam, req.params)
    const { rows } = await pool.query<{ name: string; src: string; tgt: string }>(
      `SELECT name, source_connection_id AS src, target_connection_id AS tgt FROM pipelines WHERE source_connection_id = $1 OR target_connection_id = $1
        UNION ALL SELECT name, source_connection_id, target_connection_id FROM jobs WHERE source_connection_id = $1 OR target_connection_id = $1`,
      [id]
    )
    if (rows.length) {
      // names only of the pipelines/jobs this user may see; the others are counted
      const allowed = await allowedConnectionIds(user)
      const shown = [...new Set(rows.filter((r) => allowed === null || (allowed.includes(r.src) && allowed.includes(r.tgt))).map((r) => r.name))]
      const hidden = rows.filter((r) => allowed !== null && !(allowed.includes(r.src) && allowed.includes(r.tgt))).length
      const list = [...shown.slice(0, 5), ...(hidden ? [`${hidden} pipeline/job lain di luar akses Anda`] : [])]
      throw conflict(`Koneksi masih dipakai oleh: ${list.join(", ")}. Hapus pipeline/job tersebut dulu.`)
    }
    const res = await pool.query(longQuery("DELETE FROM connections WHERE id = $1 RETURNING name", [id]))
    if (!res.rowCount) throw new HttpError(404, "Koneksi tidak ditemukan")
    await audit(user, "delete_connection", "connection", id, { name: res.rows[0].name })
    return { ok: true }
  })

  app.post("/api/connections/:id/test", async (req) => {
    const user = requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    // kredensial tersimpan tidak bisa ditebak lewat sini, tetapi tiap tes membuka koneksi ke server database itu.
    // Dihitung per koneksi: skrip matriks/ketahanan menguji 2 koneksi baru per arah, puluhan arah per jam.
    limitConnectionTests(`conntest|${user.id}|${id}`)
    return testConfig(await getConnectionConfig(id))
  })

  app.get("/api/connections/:id/schema", async (req) => {
    requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    const q = parseBody(z.object({ refresh: z.enum(["0", "1"]).optional(), tables: z.string().max(20_000).optional() }), req.query)
    try {
      // ?tables=a.b,c.d: read/refresh only those tables (a full read of a large MongoDB database can take long)
      const only = q.tables?.split(",").map((t) => t.trim()).filter(Boolean)
      if (only?.length) return await getSchemaFor(id, only, q.refresh === "1")
      return await getCatalog(id, q.refresh === "1")
    } catch (err) {
      if (err instanceof HttpError) throw err
      throw badRequest(`Gagal membaca skema: ${friendlyDbError(err)}`)
    }
  })

  /**
   * Same as GET …/schema?tables=…, with the table list in the body: a pipeline with ~1,000+ tables makes the
   * query string longer than the HTTP header limit (431 Request Header Fields Too Large).
   */
  app.post("/api/connections/:id/schema", async (req) => {
    requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    const body = parseBody(
      z.object({ tables: z.array(z.string().trim().min(1).max(1000)).min(1).max(20_000), refresh: z.boolean().default(false) }),
      req.body
    )
    try {
      return await getSchemaFor(id, [...new Set(body.tables)], body.refresh)
    } catch (err) {
      if (err instanceof HttpError) throw err
      throw badRequest(`Gagal membaca skema: ${friendlyDbError(err)}`)
    }
  })

  app.post("/api/connections/:id/prerequisites", async (req) => {
    requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    const body = parseBody(z.object({ tables: z.array(z.string()).default([]), cdc: z.boolean().default(true) }), req.body)
    const schema = await getSchemaFor(id, body.tables)
    const tables = schema.tables.filter((t) => body.tables.includes(t.key))
    const cfg = await getConnectionConfig(id)
    try {
      return { checks: await withConnector(cfg, (c) => c.checkPrerequisites(tables, body.cdc)) }
    } catch (err) {
      throw badRequest(`Gagal memeriksa prasyarat: ${friendlyDbError(err)}`)
    }
  })

  app.get("/api/connections/:id/tables/:table/sample", async (req) => {
    assertCanSeeRowValues(requireUser(req))
    const { id } = parseBody(uuidParam.extend({ table: z.string() }), req.params)
    const q = parseBody(z.object({ limit: z.coerce.number().int().min(1).max(200).default(20) }), req.query)
    const table = (req.params as { table: string }).table
    const schema = await getSchemaFor(id, [table])
    const t = schema.tables.find((x) => x.key === table)
    if (!t) throw badRequest("Tabel tidak ditemukan di skema; muat ulang skema")
    const cfg = await getConnectionConfig(id)
    const rows = await withConnector(cfg, (c) => c.sampleRows(t, q.limit))
    return { columns: t.columns.map((c) => c.name), rows: rows.map((r) => toDisplay(r)) }
  })

  // Checks that a set of columns identifies rows uniquely (custom key strategy).
  app.post("/api/connections/:id/check-unique", async (req) => {
    requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    const body = parseBody(z.object({ table: z.string(), columns: z.array(z.string()).min(1) }), req.body)
    const schema = await getSchemaFor(id, [body.table])
    const t = schema.tables.find((x) => x.key === body.table)
    if (!t) throw badRequest("Tabel tidak ditemukan")
    for (const c of body.columns) if (!t.columns.some((x) => x.name === c)) throw badRequest(`Kolom ${c} tidak ada`)
    const cfg = await getConnectionConfig(id)
    const conn = await getConnection(id)
    if (conn.type === "mongodb") return { unique: true, duplicates: 0, nulls: 0, note: "MongoDB memakai _id" }
    return withConnector(cfg, async (c) => {
      const pool2 = conn.type === "postgresql" ? await (c as unknown as { getPool(): Promise<import("pg").Pool> }).getPool() : null
      if (pool2) {
        const q = (s: string) => `"${s.replace(/"/g, '""')}"`
        const cols = body.columns.map(q).join(", ")
        const ref = `${q(t.namespace)}.${q(t.name)}`
        const { rows } = await pool2.query(
          `SELECT (SELECT count(*) FROM (SELECT ${cols} FROM ${ref} GROUP BY ${cols} HAVING count(*) > 1) d)::int AS dups,
                  (SELECT count(*) FROM ${ref} WHERE ${body.columns.map((x) => `${q(x)} IS NULL`).join(" OR ")})::int AS nulls`
        )
        return { unique: rows[0].dups === 0 && rows[0].nulls === 0, duplicates: rows[0].dups, nulls: rows[0].nulls }
      }
      if (conn.type === "sqlserver" || conn.type === "oracle") {
        // SQL Server [name] / Oracle "NAME"; both connectors expose query(sql) returning rows
        const q = conn.type === "sqlserver" ? (s: string) => `[${s.replace(/]/g, "]]")}]` : (s: string) => `"${s.replace(/"/g, '""')}"`
        const cols = body.columns.map(q).join(", ")
        const ref = `${q(t.namespace)}.${q(t.name)}`
        const run = (c as unknown as { query(sql: string): Promise<Record<string, unknown>[]> }).query.bind(c)
        const rows = await run(
          `SELECT (SELECT COUNT(*) FROM (SELECT ${cols} FROM ${ref} GROUP BY ${cols} HAVING COUNT(*) > 1) d) AS DUPS,
                  (SELECT COUNT(*) FROM ${ref} WHERE ${body.columns.map((x) => `${q(x)} IS NULL`).join(" OR ")}) AS NULLS${conn.type === "oracle" ? " FROM dual" : ""}`
        )
        const dups = Number(rows[0].DUPS)
        const nulls = Number(rows[0].NULLS)
        return { unique: dups === 0 && nulls === 0, duplicates: dups, nulls }
      }
      const my = (c as unknown as { getPool(): import("mysql2/promise").Pool }).getPool()
      const q = (s: string) => "`" + s.replace(/`/g, "``") + "`"
      const cols = body.columns.map(q).join(", ")
      const ref = `${q(t.namespace)}.${q(t.name)}`
      const [rows] = await my.query<import("mysql2/promise").RowDataPacket[]>(
        `SELECT (SELECT COUNT(*) FROM (SELECT ${cols} FROM ${ref} GROUP BY ${cols} HAVING COUNT(*) > 1) d) AS dups,
                (SELECT COUNT(*) FROM ${ref} WHERE ${body.columns.map((x) => `${q(x)} IS NULL`).join(" OR ")}) AS nulls`
      )
      const dups = Number(rows[0].dups)
      const nulls = Number(rows[0].nulls)
      return { unique: dups === 0 && nulls === 0, duplicates: dups, nulls }
    })
  })
}
