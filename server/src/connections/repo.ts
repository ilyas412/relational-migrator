import { pool, type Queryable } from "../db/pool.js"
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
    options: row.options ?? {},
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
