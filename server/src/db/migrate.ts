import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type pg from "pg"
import { longQuery, pool } from "./pool.js"
import { log } from "../logger.js"

const here = path.dirname(fileURLToPath(import.meta.url))

/** SQL files live in src/db/migrations; when running from dist we still read them from src. */
function migrationsDir(): string {
  const candidates = [
    path.join(here, "migrations"),
    path.resolve(here, "..", "..", "src", "db", "migrations"),
  ]
  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith(".sql"))) return dir
  }
  throw new Error("Folder migrasi SQL tidak ditemukan")
}

export async function runMigrations(): Promise<string[]> {
  const pooled = await pool.connect()
  // migrations (and waiting for another process's migration lock) may take long: no read timeout of the pool
  const client = {
    query: <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]) => pooled.query<R>(longQuery(text, values)),
    release: () => pooled.release(),
  }
  const applied: string[] = []
  try {
    // Only one process migrates at a time.
    await client.query("SELECT pg_advisory_lock(727001)")
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`)
    const done = new Set(
      (await client.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version)
    )
    const dir = migrationsDir()
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()
    for (const file of files) {
      if (done.has(file)) continue
      const sql = fs.readFileSync(path.join(dir, file), "utf8")
      await client.query("BEGIN")
      try {
        await client.query(sql)
        await client.query("INSERT INTO schema_migrations(version) VALUES ($1)", [file])
        await client.query("COMMIT")
        applied.push(file)
        log.info("migrasi diterapkan", { file })
      } catch (err) {
        await client.query("ROLLBACK")
        throw new Error(`Migrasi ${file} gagal: ${(err as Error).message}`)
      }
    }
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock(727001)")
    } finally {
      client.release()
    }
  }
  return applied
}
