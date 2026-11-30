// A resumed job must not collide with the walsender of its previous run (pause → resume right away).
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createConnector, isTransientError } from "../../src/connectors/registry.js"
import { waitSlotFree } from "../../src/connectors/postgres/connector.js"
import { PG, pgAdmin, recreatePgDb, slow } from "./helpers.js"

const DB = "slot_release"
const cfg = { type: "postgresql" as const, host: PG.host, port: PG.port, database: DB, username: PG.user, password: PG.password, options: {} }

let conn: ReturnType<typeof createConnector>
let resources: Record<string, unknown>
let start: Record<string, unknown>

beforeAll(async () => {
  await recreatePgDb(DB)
  await pgAdmin((c) => c.query("CREATE TABLE t (id integer PRIMARY KEY, v text)"), DB)
  conn = createConnector(cfg)
  const tables = await conn.introspect({ tables: ["public.t"] })
  const prepared = await conn.prepareCdc({ jobSeq: 9001, jobKey: "slotrelease", tables, resources: {} })
  resources = prepared.resources
  start = prepared.start
}, slow(60_000))

afterAll(async () => {
  await conn?.cleanupCdc(resources).catch(() => {})
  await conn?.close().catch(() => {})
})

const activePid = async () =>
  (await pgAdmin(async (c) => (await c.query("SELECT active_pid FROM pg_replication_slots WHERE slot_name = $1", [resources.slot])).rows, DB))[0]?.active_pid ?? null

describe("replication slot released by the previous run", () => {
  it("'slot is active for PID' counts as a temporary failure (retried), other errors do not change", () => {
    expect(isTransientError(Object.assign(new Error('replication slot "rm_slot_1" is active for PID 4242'), { code: "55006" }))).toBe(true)
    expect(isTransientError(new Error('replication slot "rm_slot_1" is active for PID 4242'))).toBe(true)
    expect(isTransientError(new Error('replication slot "rm_slot_1" does not exist'))).toBe(false)
    expect(isTransientError(new Error("syntax error"))).toBe(false)
  })

  it("waitSlotFree returns at once for a free or missing slot, and waits for a busy one", async () => {
    const calls: number[] = []
    const fake = (busyFor: number) => {
      const t0 = Date.now()
      return {
        async query() {
          calls.push(1)
          return { rows: Date.now() - t0 < busyFor ? [{ active_pid: 77 }] : [{ active_pid: null }] }
        },
      }
    }
    const t0 = Date.now()
    await waitSlotFree({ query: async () => ({ rows: [] }) }, "x", 5_000)
    await waitSlotFree(fake(0), "x", 5_000)
    expect(Date.now() - t0).toBeLessThan(500)
    const t1 = Date.now()
    await waitSlotFree(fake(600), "x", 5_000)
    expect(Date.now() - t1).toBeGreaterThanOrEqual(550)
    const t2 = Date.now()
    await waitSlotFree(fake(60_000), "x", 400) // gives up quietly
    expect(Date.now() - t2).toBeLessThan(1500)
  })

  it("a second stream waits while the first still holds the slot, then takes over", async () => {
    const noop = async () => {}
    const first = await conn.streamChanges({ from: start, tables: await conn.introspect({ tables: ["public.t"] }), resources, onTransaction: noop })
    // wait until the server really shows the first walsender on the slot
    const t0 = Date.now()
    while ((await activePid()) === null && Date.now() - t0 < slow(15_000)) await new Promise((r) => setTimeout(r, 100))
    expect(await activePid()).not.toBeNull()

    const other = createConnector(cfg)
    try {
      setTimeout(() => void first.stop(), 1_500) // the previous run lets go a moment later
      const started = Date.now()
      const second = await other.streamChanges({ from: start, tables: await other.introspect({ tables: ["public.t"] }), resources, onTransaction: noop })
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_000) // it waited instead of failing
      await new Promise((r) => setTimeout(r, 500))
      await Promise.race([second.done, new Promise((r) => setTimeout(r, 300))]) // would reject if the slot were refused
      await second.stop()
      expect(await activePid()).toBeNull() // stop() returns after the slot is really free
    } finally {
      await other.close().catch(() => {})
    }
  }, slow(60_000))
})
