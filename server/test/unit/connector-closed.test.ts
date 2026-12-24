// QA Tahap 4 (ketahanan sql-pg "transaksi_terbuka"): a CDC backlog probe still running when the job ended reopened the
// SQL Server pool after close(); its session stayed on the server. A closed connector of any type no longer opens one.
import { describe, expect, it } from "vitest"
import { ConnectorClosedError } from "../../src/connectors/closed.js"
import { createConnector } from "../../src/connectors/registry.js"
import type { DbType } from "../../src/connectors/types.js"

// port 1 on localhost: nothing listens, so a connector that tried to connect would fail with ECONNREFUSED instead
const cfg = (type: DbType) => ({ type, host: "127.0.0.1", port: 1, database: "rm_tidak_ada", username: "x", password: "x", options: {} })

describe("connector after close()", () => {
  for (const type of ["postgresql", "mysql", "sqlserver", "oracle", "mongodb"] as DbType[]) {
    it(`${type}: queries fail with ConnectorClosedError without opening a connection`, async () => {
      const c = createConnector(cfg(type)) as unknown as { close(): Promise<void>; getPool?: () => unknown; getClient?: () => Promise<unknown> }
      await c.close()
      const open = async () => (c.getPool ? await c.getPool() : await c.getClient!())
      await expect(open()).rejects.toBeInstanceOf(ConnectorClosedError)
    })
  }
})

describe("a write that races the job's cleanup", () => {
  it("is rethrown as transient: no row goes to the error records (the batch is read again on resume)", async () => {
    const { writeWithIsolation } = await import("../../src/engine/writer.js")
    const target = { write: async () => { throw new ConnectorClosedError() } } as never
    const failed: number[] = []
    const ops = Array.from({ length: 4 }, (_, i) => ({ op: { kind: "insert" as const, table: "t", row: { id: i } }, eventIndex: i }))
    await expect(writeWithIsolation(target, ops, (idx) => failed.push(...idx))).rejects.toBeInstanceOf(ConnectorClosedError)
    expect(failed).toEqual([])
  })
})
