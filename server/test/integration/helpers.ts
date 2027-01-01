import { spawn, type ChildProcess } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import mysql from "mysql2/promise"

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

/** Timeout multiplier for slow machines (TEST_SLOW_FACTOR, see vitest.config.ts); scales waits, never assertions. */
export const SLOW_FACTOR = Math.max(1, Number(process.env.TEST_SLOW_FACTOR ?? 1) || 1)
export const slow = (ms: number) => Math.round(ms * SLOW_FACTOR)

export const PG = { host: "127.0.0.1", port: 5432, user: "postgres", password: "" }
export const MY = { host: "127.0.0.1", port: 3306, user: "root", password: "rootpw" }

export async function pgAdmin<T>(fn: (c: pg.Client) => Promise<T>, database = "postgres"): Promise<T> {
  const c = new pg.Client({ ...PG, database })
  // A terminated backend must reject the pending query, not raise an uncaught 'error' that fails the whole file.
  c.on("error", () => {})
  await c.connect()
  try {
    return await fn(c)
  } finally {
    await c.end()
  }
}

export async function recreatePgDb(name: string) {
  await pgAdmin(async (c) => {
    await c.query(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND NOT active`, [name])
    await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name])
    await c.query(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1`, [name]).catch(() => {})
    await c.query(`DROP DATABASE IF EXISTS ${name}`)
    await c.query(`CREATE DATABASE ${name}`)
  })
}

/**
 * Drops the replication slots of test-owned source databases. Tests stop their servers without cancelling CDC
 * jobs, and an abandoned slot keeps the server's WAL forever. A walsender still attached is terminated first.
 */
export async function dropTestSlots(databases: string[]) {
  // The app's own CDC cleanup may terminate the same walsender at the same moment; a lost admin connection is
  // retried with a fresh one instead of failing the test.
  for (let attempt = 1; ; attempt++) {
    try {
      return await pgAdmin(async (c) => {
        await c.query(`SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE database = ANY($1) AND active_pid IS NOT NULL AND active_pid <> pg_backend_pid()`, [databases])
        for (let i = 0; i < 20; i++) {
          const { rows } = await c.query(`SELECT slot_name, active FROM pg_replication_slots WHERE database = ANY($1)`, [databases])
          if (!rows.length) return
          for (const r of rows.filter((r) => !r.active)) await c.query("SELECT pg_drop_replication_slot($1)", [r.slot_name]).catch(() => {})
          await new Promise((r) => setTimeout(r, 250))
        }
      })
    } catch (e) {
      if (attempt >= 3) throw e
      await new Promise((r) => setTimeout(r, 500))
    }
  }
}

export async function myAdmin<T>(fn: (c: mysql.Connection) => Promise<T>, database?: string): Promise<T> {
  const c = await mysql.createConnection({ allowPublicKeyRetrieval: true, ...MY, database, multipleStatements: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: false })
  try {
    await c.query("SET time_zone = '+00:00'")
    return await fn(c)
  } finally {
    await c.end()
  }
}

export async function recreateMyDb(name: string) {
  await myAdmin(async (c) => {
    await c.query(`DROP DATABASE IF EXISTS \`${name}\``)
    await c.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4`)
  })
}

export interface Server {
  base: string
  stop(): Promise<void>
  /** Simulates a crash (SIGKILL). */
  kill(): Promise<void>
  logs(): string
  /** OS process id of the server (unchanged for its whole life: nothing restarts it in tests). */
  pid: number
  /** True once the server process has exited (crashed or stopped). */
  exited(): boolean
}

export async function startServer(
  metaDb: string,
  port: number,
  extraEnv: Record<string, string> = {},
  fresh = true
): Promise<Server> {
  if (fresh) await recreatePgDb(metaDb)
  let output = ""
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: serverDir,
    env: {
      ...process.env,
      DATABASE_URL: `postgres://postgres@127.0.0.1:5432/${metaDb}`,
      PORT: String(port),
      HOST: "127.0.0.1",
      WORKER_POLL_MS: "300",
      WORKER_ID: `test-${port}`,
      LOG_LEVEL: "warn",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stdout?.on("data", (d) => (output += d.toString()))
  child.stderr?.on("data", (d) => (output += d.toString()))
  const base = `http://127.0.0.1:${port}`
  // Startup includes tsx compilation and the metadata migrations; on slow disks that can take well over 20 s.
  const startupMs = Number(process.env.TEST_SERVER_STARTUP_MS ?? slow(90_000))
  const startedAt = Date.now()
  let healthy = false
  while (!healthy) {
    try {
      healthy = (await fetch(`${base}/api/health`)).ok
    } catch {
      // not yet
    }
    if (healthy) break
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`server exited: ${output}`)
    if (Date.now() - startedAt > startupMs) {
      child.kill("SIGKILL")
      throw new Error(`server on port ${port} not healthy after ${startupMs} ms: ${output}`)
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  // a process killed by a signal has exitCode null and signalCode set; waiting for "exit" again would hang forever
  const exited = () => child.exitCode !== null || child.signalCode !== null
  const end = async (signal: NodeJS.Signals) => {
    if (exited()) return
    const done = new Promise((r) => child.once("exit", r))
    child.kill(signal)
    await done
  }
  return {
    base,
    logs: () => output,
    pid: child.pid!,
    exited,
    stop: () => end("SIGTERM"),
    kill: () => end("SIGKILL"),
  }
}

export class Api {
  private cookie = ""
  constructor(private readonly base: string) {}

  async call<T = any>(method: string, url: string, body?: unknown, expectStatus = 200): Promise<T> {
    const res = await fetch(`${this.base}${url}`, {
      method,
      headers: { "content-type": "application/json", cookie: this.cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const setCookie = res.headers.get("set-cookie")
    if (setCookie) this.cookie = setCookie.split(";")[0]
    const text = await res.text()
    const data = text ? JSON.parse(text) : null
    if (res.status !== expectStatus) {
      throw new Error(`${method} ${url} → ${res.status}: ${text}`)
    }
    return data as T
  }
  get = <T = any>(url: string, status = 200) => this.call<T>("GET", url, undefined, status)
  post = <T = any>(url: string, body?: unknown, status = 200) => this.call<T>("POST", url, body ?? {}, status)
  put = <T = any>(url: string, body?: unknown, status = 200) => this.call<T>("PUT", url, body ?? {}, status)
  patch = <T = any>(url: string, body?: unknown, status = 200) => this.call<T>("PATCH", url, body ?? {}, status)
  del = <T = any>(url: string, status = 200) => this.call<T>("DELETE", url, undefined, status)
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 60_000, label = "kondisi"): Promise<T> {
  timeoutMs = slow(timeoutMs)
  const start = Date.now()
  let last: unknown
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn()
      if (v) return v as T
    } catch (err) {
      last = err
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`timeout menunggu ${label}${last ? `: ${(last as Error).message}` : ""}`)
}

export async function waitJob(api: Api, id: string, statuses: string[], timeoutMs = 90_000) {
  return waitFor(
    async () => {
      const { job } = await api.get(`/api/jobs/${id}`)
      if (job.status === "failed" && !statuses.includes("failed")) throw new Error(`job gagal: ${job.error}`)
      return statuses.includes(job.status) ? job : null
    },
    timeoutMs,
    `job ${id} → ${statuses.join("/")}`
  )
}

export async function waitSnapshot(api: Api, id: string, timeoutMs = 90_000) {
  return waitFor(
    async () => {
      const { job } = await api.get(`/api/jobs/${id}`)
      if (job.status === "failed") throw new Error(`job gagal: ${job.error}`)
      return job.snapshotCompletedAt && job.phase === "cdc" ? job : null
    },
    timeoutMs,
    `snapshot job ${id}`
  )
}

export async function runValidation(api: Api, jobId: string, mode: "count" | "sample" | "full") {
  const { id } = await api.post(`/api/jobs/${jobId}/validations`, { mode })
  return waitFor(
    async () => {
      const { validation } = await api.get(`/api/validations/${id}`)
      return validation.status === "running" ? null : validation
    },
    120_000,
    "validasi"
  )
}
