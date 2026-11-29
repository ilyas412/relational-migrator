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
  types,
})

pool.on("error", (err) => log.error("metadata pool error", err))

export type Queryable = Pick<pg.Pool, "query"> | pg.PoolClient

export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const result = await fn(client)
    await client.query("COMMIT")
    return result
  } catch (err) {
    try {
      await client.query("ROLLBACK")
    } catch {
      // ignore rollback errors, original error is more useful
    }
    throw err
  } finally {
    client.release()
  }
}

/** Converts a timestamptz text from Postgres ("2024-01-01 10:00:00.123+00") to ISO 8601. */
export function isoTime(v: string | null | undefined): string | null {
  if (!v) return null
  const d = new Date(v.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00"))
  return Number.isNaN(d.getTime()) ? v : d.toISOString()
}
