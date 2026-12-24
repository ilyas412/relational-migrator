import { KEEPALIVE_MS } from "../connectors/keepalive.js"
import pg from "pg"
import { config } from "../config.js"
import { log } from "../logger.js"

// Metadata database: keep timestamps as ISO strings and int8 as strings, so nothing is
// silently converted to JS Date/number with precision loss.
const types = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    // timestamptz → ISO 8601 string, timestamp/date → raw text
    if (oid === 1184) return (v: string) => isoTime(v)
    if (oid === 1114 || oid === 1082) return (v: string) => v
    return pg.types.getTypeParser(oid, format ?? "text")
  },
}

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 20,
  idleTimeoutMillis: 30_000,
  application_name: "universal-db-migrator",
  keepAlive: true,
  keepAliveInitialDelayMillis: KEEPALIVE_MS,
  types,
})

pool.on("error", (err) => log.error("metadata pool error", err))
// Checked-out clients have no 'error' listener of pg's own: the metadata database restarting while a transaction
// runs would kill the process (QA Q4). The statement in progress still fails and its caller handles that.
pool.on("connect", (client) => client.on("error", (err) => log.warn("koneksi database metadata terputus", { error: err.message })))

export type Queryable = Pick<pg.Pool, "query"> | pg.PoolClient

export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  let dead: Error | undefined
  try {
    await client.query("BEGIN")
    const result = await fn(client)
    await client.query("COMMIT")
    return result
  } catch (err) {
    try {
      await client.query("ROLLBACK")
    } catch {
      // the connection itself is gone: drop it instead of returning it to the pool (the original error is reported)
      dead = err as Error
    }
    throw err
  } finally {
    client.release(dead)
  }
}

/** Converts a timestamptz text from Postgres ("2024-01-01 10:00:00.123+00") to ISO 8601. */
export function isoTime(v: string | null | undefined): string | null {
  if (!v) return null
  const d = new Date(v.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00"))
  return Number.isNaN(d.getTime()) ? v : d.toISOString()
}
