import { pool, type Queryable } from "../db/pool.js"
import { markSourceRead } from "./source-error.js"
import { decryptSecret, encryptSecret } from "../security/secrets.js"
import type { ConnectionConfig, ConnectionOptions, DbType } from "../connectors/types.js"
import type { TableSchema } from "../core/canonical.js"
import { withConnector } from "../connectors/registry.js"
import { notFound } from "../http/errors.js"

export interface ConnectionRow {
  id: string
  name: string
  type: DbType
  host: string
  port: number
  database: string
  username: string | null
  password_enc: string | null
  options: ConnectionOptions
  max_concurrent_jobs: number
  max_parallel_readers: number
  rows_per_second: number
  created_at: string
  updated_at: string
}

export function toConfig(row: ConnectionRow): ConnectionConfig {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    host: row.host,
    port: row.port,
    database: row.database,
    username: row.username,
    password: row.password_enc ? decryptSecret(row.password_enc) : null,
    options: row.options ?? {},
    maxParallelReaders: row.max_parallel_readers,
    rowsPerSecond: row.rows_per_second,
  }
}

const URI_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)([^@/?#]*)@/i

/**
 * A connection string with `user:password@` (MongoDB "uri" option) would keep the password in plain text in the
 * options column and show it to everyone who can read the connection. The credentials move to username/password
 * (the password is stored encrypted like any other) and the string keeps only host and options.
 */
export function liftUriCredentials<T extends { username?: string | null; password?: string | null; options?: { uri?: string } }>(body: T): T {
  const uri = body.options?.uri
  const m = uri ? URI_USERINFO.exec(uri) : null
  if (!uri || !m) return body
  const colon = m[2].indexOf(":")
  const user = decodeURIComponent(colon >= 0 ? m[2].slice(0, colon) : m[2])
  const pass = colon >= 0 ? decodeURIComponent(m[2].slice(colon + 1)) : undefined
  return {
    ...body,
    username: body.username || user || body.username,
    password: body.password || pass || body.password,
    options: { ...body.options, uri: m[1] + uri.slice(m[0].length) },
  }
}

/** Masks a password still inside a connection string (rows saved before liftUriCredentials). */
export function redactUri(uri: string): string {
  return uri.replace(URI_USERINFO, (_all, scheme: string, info: string) => (info.includes(":") ? `${scheme}${info.slice(0, info.indexOf(":"))}:***@` : `${scheme}${info}@`))
}

/** One-time move of credentials out of stored connection strings (connections saved before this check existed). */
export async function migrateUriCredentials(): Promise<number> {
  const { rows } = await pool.query<ConnectionRow>("SELECT * FROM connections WHERE options->>'uri' ~ '^[A-Za-z][A-Za-z0-9+.-]*://[^@/?#]*@'")
  for (const row of rows) {
    const current = { username: row.username, password: row.password_enc ? decryptSecret(row.password_enc) : null, options: row.options ?? {} }
    const lifted = liftUriCredentials(current)
    await pool.query("UPDATE connections SET username = $2, password_enc = $3, options = $4, updated_at = now() WHERE id = $1", [
      row.id,
      lifted.username ?? null,
      encryptPassword(lifted.password),
      JSON.stringify(lifted.options),
    ])
  }
  return rows.length
}

export function publicConnection(row: ConnectionRow) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    host: row.host,
    port: row.port,
    database: row.database,
    username: row.username,
    hasPassword: Boolean(row.password_enc),
    options: row.options?.uri ? { ...row.options, uri: redactUri(row.options.uri) } : (row.options ?? {}),
    maxConcurrentJobs: row.max_concurrent_jobs,
    maxParallelReaders: row.max_parallel_readers,
    rowsPerSecond: row.rows_per_second,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function getConnection(id: string, db: Queryable = pool): Promise<ConnectionRow> {
  const { rows } = await db.query<ConnectionRow>("SELECT * FROM connections WHERE id = $1", [id])
  if (!rows[0]) throw notFound("Koneksi tidak ditemukan")
  return rows[0]
}

export async function getConnectionConfig(id: string): Promise<ConnectionConfig> {
  return toConfig(await getConnection(id))
}

export function encryptPassword(password: string | null | undefined): string | null {
  return password ? encryptSecret(password) : null
}

export interface CachedSchema {
  tables: TableSchema[]
  refreshedAt: string
}

/**
 * Updates the cached schema of some tables (read by a job for its own tables) and keeps every other table of the
 * connection as it was. Done in one statement so concurrent jobs on the same connection do not drop each other's tables.
 */
export async function mergeSchemaCache(connectionId: string, tables: TableSchema[]): Promise<void> {
  await pool.query(
    `INSERT INTO schema_cache(connection_id, schema, refreshed_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (connection_id) DO UPDATE SET schema = (
       SELECT coalesce(jsonb_agg(t ORDER BY t->>'key'), '[]'::jsonb) FROM (
         SELECT t FROM jsonb_array_elements(schema_cache.schema) t
          WHERE NOT (t->>'key' = ANY (SELECT e->>'key' FROM jsonb_array_elements($2::jsonb) e))
         UNION ALL
         SELECT e FROM jsonb_array_elements($2::jsonb) e
       ) x(t)
     )`,
    [connectionId, JSON.stringify(tables)]
  )
}

/**
 * Cached schema that is guaranteed to contain `tables` (keys) when they exist at the source: only tables missing
 * from the cache (or all of `tables` with `refresh`) are read from the source and merged in, never the whole database.
 */
export async function getSchemaFor(connectionId: string, tables: string[], refresh = false): Promise<CachedSchema> {
  const { rows } = await pool.query("SELECT schema, refreshed_at FROM schema_cache WHERE connection_id = $1", [connectionId])
  const cached = (rows[0]?.schema as TableSchema[] | undefined) ?? []
  const have = new Set(cached.map((t) => t.key))
  const wanted = [...new Set(tables)]
  const toRead = refresh ? wanted : wanted.filter((k) => !have.has(k))
  if (rows[0] && !toRead.length) return { tables: cached, refreshedAt: rows[0].refreshed_at }
  const cfg = await getConnectionConfig(connectionId)
  // only the source's answer is marked (not config/connector creation or the metadata DB): see source-error.ts
  const read = toRead.length
    ? await withConnector(cfg, (c) =>
        c.introspect({ tables: toRead }).catch((err: unknown) => {
          throw markSourceRead(err)
        })
      )
    : []
  await mergeSchemaCache(connectionId, read)
  const fresh = await pool.query("SELECT schema, refreshed_at FROM schema_cache WHERE connection_id = $1", [connectionId])
  return { tables: fresh.rows[0].schema as TableSchema[], refreshedAt: fresh.rows[0].refreshed_at }
}

/** Listing entries, with the full schema (columns, keys) wherever one has been read before. Listing sizes win. */
export function overlayCatalog(listing: TableSchema[], cached: TableSchema[]): TableSchema[] {
  const detailed = new Map(cached.filter((t) => !t.light).map((t) => [t.key, t]))
  return listing.map((t) => {
    const d = detailed.get(t.key)
    return d ? { ...d, estimatedRows: t.estimatedRows } : t
  })
}

/**
 * What the table picker and schema browser show. For sources where reading a schema is expensive (MongoDB) this is a
 * cheap listing of names and sizes, with full schemas only for tables read before (by a pipeline or a job); the schema
 * of any other table is read on demand with getSchemaFor. Other sources read and cache everything (it is cheap).
 */
export async function getCatalog(connectionId: string, refresh = false): Promise<CachedSchema> {
  const cfg = await getConnectionConfig(connectionId)
  const listing = await withConnector(cfg, async (c) => (c.listTables ? await c.listTables() : null))
  if (!listing) return getSchema(connectionId, refresh)
  const load = async () => {
    const { rows } = await pool.query("SELECT schema, refreshed_at FROM schema_cache WHERE connection_id = $1", [connectionId])
    return { cached: (rows[0]?.schema as TableSchema[] | undefined) ?? [], refreshedAt: (rows[0]?.refreshed_at as string | undefined) ?? new Date().toISOString() }
  }
  let state = await load()
  if (refresh) {
    // refresh only what was read before (the tables pipelines and jobs use), never the whole database
    const live = new Set(listing.map((t) => t.key))
    const keys = state.cached.filter((t) => !t.light && live.has(t.key)).map((t) => t.key)
    if (keys.length) {
      const read = await withConnector(cfg, (c) => c.introspect({ tables: keys }))
      await mergeSchemaCache(connectionId, read)
      state = await load()
    }
  }
  // the listing was just read from the source, so that is when this catalog was read
  return { tables: overlayCatalog(listing, state.cached), refreshedAt: new Date().toISOString() }
}

/** Shared schema repository: introspects once, reused by every pipeline/job. */
export async function getSchema(connectionId: string, refresh = false): Promise<CachedSchema> {
  if (!refresh) {
    const { rows } = await pool.query("SELECT schema, refreshed_at FROM schema_cache WHERE connection_id = $1", [connectionId])
    if (rows[0]) return { tables: rows[0].schema as TableSchema[], refreshedAt: rows[0].refreshed_at }
  }
  const cfg = await getConnectionConfig(connectionId)
  const tables = await withConnector(cfg, (c) => c.introspect())
  const { rows } = await pool.query(
    `INSERT INTO schema_cache(connection_id, schema, refreshed_at) VALUES ($1, $2, now())
     ON CONFLICT (connection_id) DO UPDATE SET schema = EXCLUDED.schema, refreshed_at = now()
     RETURNING refreshed_at`,
    [connectionId, JSON.stringify(tables)]
  )
  return { tables, refreshedAt: rows[0].refreshed_at }
}
