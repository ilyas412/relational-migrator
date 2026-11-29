import { runMigrations } from "../db/migrate.js"
import { pool } from "../db/pool.js"

try {
  const applied = await runMigrations()
  console.log(applied.length ? `Migrasi diterapkan: ${applied.join(", ")}` : "Skema metadata sudah terbaru.")
} catch (err) {
  console.error((err as Error).message)
  process.exitCode = 1
} finally {
  await pool.end()
}
