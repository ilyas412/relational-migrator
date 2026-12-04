import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { MysqlConnector } from "../../src/connectors/mysql/connector.js"
import { PacketTooLargeError } from "../../src/connectors/mysql/packet.js"
import { isTransientError } from "../../src/connectors/registry.js"
import type { TargetTablePlan } from "../../src/connectors/types.js"
import { MY, myAdmin, recreateMyDb } from "./helpers.js"

/**
 * A batch whose INSERT text exceeds the server's max_allowed_packet used to be sent as one statement: the server
 * dropped the connection, the client saw `write EPIPE` (a "temporary" fault) and the job retried the same batch
 * until it failed, without writing a row. The rows are sized from the server's own limit, so the test does not
 * change the server configuration.
 */
const DB = "rm_my_packet"
let packet = 0

const plan: TargetTablePlan = {
  id: `${DB}.big`,
  kind: "table",
  namespace: DB,
  name: "big",
  columns: [
    { name: "id", type: "int32", nativeType: "INT", nullable: false },
    { name: "body", type: "text", nativeType: "LONGTEXT", nullable: true },
  ],
  primaryKey: ["id"],
  indexes: [],
  action: "create",
}

const connector = () =>
  new MysqlConnector({ type: "mysql", host: MY.host, port: MY.port, database: DB, username: MY.user, password: MY.password, options: {} })

beforeAll(async () => {
  await recreateMyDb(DB)
  packet = await myAdmin(async (c) => {
    const [rows] = (await c.query("SELECT @@global.max_allowed_packet AS p")) as unknown as [{ p: number }[]]
    return Number(rows[0].p)
  })
})

afterAll(async () => {
  await myAdmin((c) => c.query(`DROP DATABASE IF EXISTS \`${DB}\``))
})

describe("MySQL target: statements stay under max_allowed_packet", () => {
  it("writes a batch larger than max_allowed_packet by splitting it, and upserts it again", async () => {
    const size = Math.floor(packet * 0.35)
    // three rows ≈ 1.05 × max_allowed_packet: one statement would be refused by the server
    const rows = [1, 2, 3].map((id) => ({ id, body: String.fromCharCode(96 + id).repeat(size) }))
    const conn = connector()
    try {
      await conn.ensureTables([plan])
      await conn.write(rows.map((row) => ({ kind: "insert" as const, table: plan.id, row })))
      await conn.write(rows.map((row) => ({ kind: "upsert" as const, table: plan.id, row: { ...row, body: row.body.slice(0, -1) + "!" }, keyColumns: ["id"] })))
    } finally {
      await conn.close()
    }
    const got = await myAdmin(async (c) => {
      const [r] = (await c.query(`SELECT id, LENGTH(body) AS len, RIGHT(body, 1) AS last FROM \`${DB}\`.big ORDER BY id`)) as unknown as [
        { id: number; len: number; last: string }[],
      ]
      return r
    })
    expect(got).toEqual([1, 2, 3].map((id) => ({ id, len: size, last: "!" })))
  })

  it("refuses one row larger than max_allowed_packet with a permanent error, and writes nothing of the batch", async () => {
    const conn = connector()
    try {
      await conn.ensureTables([plan])
      let err: unknown
      try {
        await conn.write([
          { kind: "upsert", table: plan.id, row: { id: 10, body: "small" }, keyColumns: ["id"] },
          { kind: "upsert", table: plan.id, row: { id: 11, body: "z".repeat(packet + 1024) }, keyColumns: ["id"] },
        ])
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(PacketTooLargeError)
      // not a network fault: the writer isolates the row as an error record instead of retrying the job forever
      expect(isTransientError(err)).toBe(false)
      // the connection is still usable afterwards (nothing was sent that the server would drop)
      await conn.write([{ kind: "upsert", table: plan.id, row: { id: 12, body: "after" }, keyColumns: ["id"] }])
    } finally {
      await conn.close()
    }
    const ids = await myAdmin(async (c) => {
      const [r] = (await c.query(`SELECT id FROM \`${DB}\`.big WHERE id >= 10 ORDER BY id`)) as unknown as [{ id: number }[]]
      return r.map((x) => x.id)
    })
    // the batch is one transaction: the small row of the refused batch is rolled back too
    expect(ids).toEqual([12])
  })
})
