// MySQL catalog (stress test B9): information_schema.TABLES.TABLE_ROWS refreshes the cached statistics of every table
// whose cache is missing (new tables) or expired (once a day by default), one data dictionary commit per table:
// ±64–79 ms per table on the test VM, 129 s for 2,000 tables. The estimates now come from InnoDB's persistent
// statistics.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { MysqlConnector } from "../../src/connectors/mysql/connector.js"
import { MY, myAdmin, recreateMyDb, slow } from "./helpers.js"

const DB = "my_katalog"
const N = 60

beforeAll(async () => {
  await recreateMyDb(DB)
  await myAdmin(async (c) => {
    for (let i = 1; i <= N; i += 20)
      await Promise.all(
        Array.from({ length: Math.min(20, N - i + 1) }, (_, k) =>
          c.query(`CREATE TABLE t${String(i + k).padStart(3, "0")} (id INT PRIMARY KEY, v VARCHAR(20), code VARCHAR(10), UNIQUE KEY u_code (code))`)
        )
      )
    await c.query("CREATE TABLE big (id INT PRIMARY KEY, v VARCHAR(20))")
    await c.query("INSERT INTO big (id, v) VALUES ?", [Array.from({ length: 5000 }, (_, i) => [i + 1, `v${i}`])])
    await c.query("CREATE TABLE parts (id INT PRIMARY KEY, v VARCHAR(20)) PARTITION BY HASH(id) PARTITIONS 4")
    await c.query("INSERT INTO parts (id, v) VALUES ?", [Array.from({ length: 4000 }, (_, i) => [i + 1, `p${i}`])])
    await c.query("CREATE TABLE old_engine (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=MyISAM")
    await c.query("INSERT INTO old_engine (id, v) VALUES ?", [Array.from({ length: 300 }, (_, i) => [i + 1, `m${i}`])])
    await c.query("ANALYZE TABLE big, parts")
  }, DB)
}, slow(300_000))

afterAll(async () => {
  await myAdmin((c) => c.query(`DROP DATABASE IF EXISTS \`${DB}\``))
})

describe("MySQL catalog with many new tables (B9)", () => {
  it("reads the schema without computing information_schema statistics table by table, with row estimates", async () => {
    // the tables were just created: information_schema has no cached statistics for them yet (as after the expiry).
    // Computing them is cheap, storing them in the data dictionary costs one commit per table (±79 ms on the VM disk).
    const conn = new MysqlConnector({ type: "mysql", host: MY.host, port: MY.port, database: DB, username: MY.user, password: MY.password, options: {} })
    try {
      const t0 = Date.now()
      const tables = await conn.introspect()
      const ms = Date.now() - t0
      expect(tables).toHaveLength(N + 3)
      // before: ±64 ms per table (every TABLE_ROWS computed); now a handful of catalog queries
      // a fixed bound (not scaled by TEST_SLOW_FACTOR): ±60 ms per table before, ±90 ms in all now
      expect(ms).toBeLessThan(1500)
      const est = (name: string) => tables.find((t) => t.name === name)!.estimatedRows
      expect(est("big")).toBeGreaterThan(4000)
      expect(est("parts")).toBeGreaterThan(3000)
      expect(est("old_engine")).toBe(300)
      expect(tables.find((t) => t.name === "t001")!.uniqueKeys.length).toBe(1)
    } finally {
      await conn.close()
    }
  }, slow(60_000))
})
