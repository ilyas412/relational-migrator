// A job deleted right after it finished: its "completed" notification used to be refused by the foreign key
// ("gagal mencatat notifikasi … notification_events_job_id_fkey"), and an event recorded a moment earlier was deleted
// with the job together with its pending deliveries (stress test, finding B11).
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { pgAdmin, recreatePgDb } from "./helpers.js"

const META = "rm_meta_notif_del"
// must be set before the app modules load (server/.env only fills variables that are not set)
process.env.DATABASE_URL = `postgres://postgres@127.0.0.1:5432/${META}`
// its webhook points at 127.0.0.1 on purpose (an unreachable port); keep the behaviour from before the internal-address block
process.env.RM_NOTIFY_ALLOW_PRIVATE = "1"

type Pool = typeof import("../../src/db/pool.js")
type Service = typeof import("../../src/notifications/service.js")
let db: Pool
let svc: Service
const meta = async <T = any>(sql: string, params: unknown[] = []) => (await db.pool.query(sql, params)).rows as T[]

beforeAll(async () => {
  await recreatePgDb(META)
  db = await import("../../src/db/pool.js")
  const { runMigrations } = await import("../../src/db/migrate.js")
  svc = await import("../../src/notifications/service.js")
  // never touch another metadata database
  expect((await meta<{ d: string }>("SELECT current_database() AS d"))[0].d).toBe(META)
  await runMigrations()
})

afterAll(async () => {
  await db?.pool.end()
  await pgAdmin(async (c) => {
    await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [META])
    await c.query(`DROP DATABASE IF EXISTS ${META}`)
  })
})

async function makeJob(name: string): Promise<string> {
  const conn = async (n: string) =>
    (await meta<{ id: string }>(`INSERT INTO connections(name, type, host, port, database) VALUES ($1, 'postgresql', '127.0.0.1', 5432, 'x') RETURNING id`, [n]))[0].id
  const src = await conn(`${name}-src`)
  const tgt = await conn(`${name}-tgt`)
  const [p] = await meta<{ id: string }>(
    `INSERT INTO pipelines(name, source_connection_id, target_connection_id, definition) VALUES ($1, $2, $3, '{}') RETURNING id`,
    [name, src, tgt]
  )
  const [j] = await meta<{ id: string }>(
    `INSERT INTO jobs(name, pipeline_id, pipeline_version, source_connection_id, target_connection_id, definition, mode, status)
     VALUES ($1, $2, 1, $3, $4, '{}', 'snapshot', 'completed') RETURNING id`,
    [name, p.id, src, tgt]
  )
  return j.id
}

async function channelFor(jobIds: string[]): Promise<string> {
  const [c] = await meta<{ id: string }>(
    `INSERT INTO notification_channels(name, type, config, events, job_ids, enabled) VALUES ($1, 'webhook', '{"url":"http://127.0.0.1:9/x"}', $2, $3, true) RETURNING id`,
    [`ch-${randomUUID()}`, ["job.completed"], jobIds]
  )
  return c.id
}

const completed = (jobId: string) => ({
  kind: "job.completed" as const,
  severity: "success" as const,
  jobId,
  title: "Job selesai",
  body: "selesai",
})

describe("notifications of a deleted job", () => {
  it("an event for a job that is already deleted is kept (without the reference) and still delivered", async () => {
    const jobId = await makeJob("gone")
    const channel = await channelFor([jobId])
    await meta("DELETE FROM jobs WHERE id = $1", [jobId])
    const id = await svc.emitEvent(completed(jobId))
    expect(id).not.toBeNull()
    const [e] = await meta("SELECT job_id, title FROM notification_events WHERE id = $1", [id])
    expect(e).toEqual({ job_id: null, title: "Job selesai" })
    // a channel limited to that job still gets it
    const d = await meta("SELECT channel_id, status FROM notification_deliveries WHERE event_id = $1", [id])
    expect(d).toEqual([{ channel_id: channel, status: "pending" }])
  })

  it("deleting a job keeps its notifications and their pending deliveries", async () => {
    const jobId = await makeJob("kept")
    await channelFor([])
    const id = await svc.emitEvent(completed(jobId))
    expect((await meta("SELECT job_id FROM notification_events WHERE id = $1", [id]))[0].job_id).toBe(jobId)
    await meta("DELETE FROM jobs WHERE id = $1", [jobId])
    expect(await meta("SELECT job_id FROM notification_events WHERE id = $1", [id])).toEqual([{ job_id: null }])
    expect((await meta("SELECT count(*)::int AS n FROM notification_deliveries WHERE event_id = $1 AND status = 'pending'", [id]))[0].n).toBe(1)
  })

  it("an event of an existing job keeps its reference", async () => {
    const jobId = await makeJob("live")
    const id = await svc.emitEvent(completed(jobId))
    expect((await meta("SELECT job_id FROM notification_events WHERE id = $1", [id]))[0].job_id).toBe(jobId)
  })

  it("inside a transaction a failed notification does not abort the caller's transaction", async () => {
    const jobId = await makeJob("tx")
    const result = await db.withTransaction(async (c) => {
      await c.query("UPDATE jobs SET error = 'x' WHERE id = $1", [jobId])
      // an invalid severity violates a CHECK constraint
      const failed = await svc.emitEvent({ ...completed(jobId), severity: "bogus" as never }, c)
      const ok = await svc.emitEvent(completed(jobId), c)
      await c.query("UPDATE jobs SET error = 'y' WHERE id = $1", [jobId])
      return { failed, ok }
    })
    expect(result.failed).toBeNull()
    expect(result.ok).not.toBeNull()
    expect((await meta("SELECT error FROM jobs WHERE id = $1", [jobId]))[0].error).toBe("y")
  })
})
