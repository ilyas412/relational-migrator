import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { MysqlConnector } from "../../src/connectors/mysql/connector.js"
import { MY, myAdmin, recreateMyDb, slow } from "./helpers.js"

/**
 * Two tables copied in parallel, each with 4 readers + 1 control connection, share one source pool of
 * maxParallelReaders + 2 = 6 connections. Taking connections one by one, both readers used to end up with 3
 * and wait for the rest forever: the job stayed "running" in the snapshot phase without any error.
 */
const DB = "my_readers"

beforeAll(async () => {
  await recreateMyDb(DB)
  await myAdmin(async (c) => {
    for (const t of ["a", "b"]) {
      await c.query(`CREATE TABLE ${t} (id INT PRIMARY KEY, v VARCHAR(20))`)
      const rows = Array.from({ length: 8000 }, (_, i) => [i + 1, `${t}${i + 1}`])
      await c.query(`INSERT INTO ${t} (id, v) VALUES ?`, [rows])
    }
  }, DB)
})

afterAll(async () => {
  await myAdmin((c) => c.query(`DROP DATABASE IF EXISTS \`${DB}\``))
})

describe("MySQL table readers share the source pool", () => {
  it("opens readers of two tables in parallel without deadlocking the pool", async () => {
    const conn = new MysqlConnector({
      type: "mysql",
      host: MY.host,
      port: MY.port,
      database: DB,
      username: MY.user,
      password: MY.password,
      options: {},
      maxParallelReaders: 4,
    })
    try {
      const tables = await conn.introspect({ tables: [`${DB}.a`, `${DB}.b`] })
      expect(tables.map((t) => t.key).sort()).toEqual([`${DB}.a`, `${DB}.b`])
      const copy = async (key: string) => {
        const table = tables.find((t) => t.key === key)!
        const chunks = await conn.planChunks(table, ["id"], 4)
        expect(chunks.length).toBe(4)
        const reader = await conn.openTableReader(table, ["id"], { consistent: true, readers: 4 })
        let rows = 0
        try {
          await Promise.all(
            chunks.map((ch) =>
              reader.readChunk(ch, 500, async (batch) => {
                rows += batch.length
              }, new AbortController().signal)
            )
          )
        } finally {
          await reader.close()
        }
        return rows
      }
      let timer: NodeJS.Timeout | undefined
      const deadlock = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("pembaca tidak mendapat koneksi: pool macet (deadlock)")), slow(30_000))
      })
      try {
        const counts = await Promise.race([Promise.all([copy(`${DB}.a`), copy(`${DB}.b`)]), deadlock])
        expect(counts).toEqual([8000, 8000])
      } finally {
        clearTimeout(timer)
      }
    } finally {
      await conn.close()
    }
  })

  it("a table whose readers are open can still run queries (row count) while another table waits for connections", async () => {
    // pool of 4: table a holds 2 readers + control; table b gets the 4th connection and waits for more. Counting the
    // rows of a (done when the statistics say 0 rows, e.g. a table just filled) needed a 5th connection: both waited
    // for each other forever.
    const conn = new MysqlConnector({ type: "mysql", host: MY.host, port: MY.port, database: DB, username: MY.user, password: MY.password, options: {}, maxParallelReaders: 2 })
    try {
      const tables = await conn.introspect({ tables: [`${DB}.a`, `${DB}.b`] })
      const a = tables.find((t) => t.key === `${DB}.a`)!
      const b = tables.find((t) => t.key === `${DB}.b`)!
      const readerA = await conn.openTableReader(a, ["id"], { consistent: true, readers: 2 })
      const pendingB = conn.openTableReader(b, ["id"], { consistent: true, readers: 2 })
      await new Promise((r) => setTimeout(r, 300))
      let timer: NodeJS.Timeout | undefined
      const hang = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("countRows menunggu koneksi pool selamanya (deadlock)")), slow(15_000))
      })
      try {
        expect(await Promise.race([conn.countRows(a), hang])).toBe(8000)
      } finally {
        clearTimeout(timer)
      }
      await readerA.close()
      const readerB = await pendingB
      await readerB.close()
    } finally {
      await conn.close()
    }
  })
})

