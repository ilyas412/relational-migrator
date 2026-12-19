import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

/**
 * TEST_SLOW_FACTOR scales every timeout of the integration tests (per-test timeouts, waits for jobs, server
 * startup) — never the assertions. Default 1; slow machines (e.g. a VM whose disk does few fsyncs per second)
 * set it in the environment or in server/.env, e.g. TEST_SLOW_FACTOR=4.
 */
function slowFactor(): number {
  let raw = process.env.TEST_SLOW_FACTOR
  if (raw === undefined) {
    const envFile = path.join(path.dirname(fileURLToPath(import.meta.url)), ".env")
    if (fs.existsSync(envFile)) raw = /^\s*TEST_SLOW_FACTOR\s*=\s*([0-9.]+)\s*$/m.exec(fs.readFileSync(envFile, "utf8"))?.[1]
  }
  const n = Number(raw ?? 1)
  return Number.isFinite(n) && n >= 1 ? n : 1
}

/** Oracle / SQL Server tests run only when ORACLE_TEST_URL / SQLSERVER_TEST_URL is set (environment or server/.env); without it they are skipped. */
function loadOracleEnv() {
  const envFile = path.join(path.dirname(fileURLToPath(import.meta.url)), ".env")
  if (!fs.existsSync(envFile)) return
  const text = fs.readFileSync(envFile, "utf8")
  for (const key of ["ORACLE_TEST_URL", "ORACLE_ADMIN_URL", "SQLSERVER_TEST_URL", "SQLSERVER_ADMIN_URL"]) {
    if (process.env[key] !== undefined) continue
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*$`, "m").exec(text)
    if (m) process.env[key] = m[1]
  }
}
loadOracleEnv()

const factor = slowFactor()
// test workers inherit the environment of this process (helpers.ts reads it)
process.env.TEST_SLOW_FACTOR = String(factor)

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // macOS AppleDouble files (._name) appear when the project is copied from a Mac; they are not tests
    exclude: ["**/node_modules/**", "**/._*"],
    testTimeout: 120_000 * factor,
    hookTimeout: 120_000 * factor,
    // Integration tests share real databases, so run files one at a time.
    fileParallelism: false,
    pool: "forks",
  },
})
