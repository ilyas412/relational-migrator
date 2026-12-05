import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { MysqlConnector } from "../../src/connectors/mysql/connector.js"
import { INNODB_ROW_LIMIT, fitMysqlRow, mysqlRowSize } from "../../src/connectors/mysql/rowsize.js"
import type { TargetTablePlan } from "../../src/connectors/types.js"
import { compilePipeline } from "../../src/core/compile.js"
import { draftMapping } from "../../src/core/draft.js"
import { typeMapperFor } from "../../src/pipelines/service.js"
import { wideTable } from "../wide-table.js"
import { MY, myAdmin, recreateMyDb } from "./helpers.js"

/**
 * A wide PostgreSQL table (stress test T3c: 200 columns, 50 × varchar(50)) could not be created in MySQL:
 * "Row size too large (> 8126)", because utf8mb4 VARCHAR(50) takes 200 bytes in the row each.
 */
const DB = "rm_my_rowsize"

const connector = () =>
  new MysqlConnector({ type: "mysql", host: MY.host, port: MY.port, database: DB, username: MY.user, password: MY.password, options: {} })

const compileWide = (cols: number, len: number) => {
  const t = { ...wideTable(cols, len), key: `public.w_${cols}_${len}`, name: `w_${cols}_${len}` }
  const compiled = compilePipeline({ tables: [draftMapping(t, "postgresql", "mysql")] }, [t], "postgresql", typeMapperFor("mysql"))
  expect(compiled.errors).toEqual([])
  return { ...compiled.plans[0], namespace: DB, id: `${DB}.${t.name}` } as TargetTablePlan
}

const create = async (p: TargetTablePlan) => {
  const c = connector()
  try {
    await c.ensureTables([p])
  } finally {
    await c.close()
  }
}

beforeAll(async () => {
  await recreateMyDb(DB)
})

afterAll(async () => {
  await myAdmin((c) => c.query(`DROP DATABASE IF EXISTS \`${DB}\``))
})

describe("MySQL target: wide tables stay under the row size limits", () => {
  it("the stress test's wide table cannot be created with the per-column types alone", async () => {
    const p = compileWide(200, 50)
    // undo the fix to show what the server says about the original plan
    const raw: TargetTablePlan = { ...p, name: "w_raw", id: `${DB}.w_raw`, columns: p.columns.map((c) => (c.nativeType === "TEXT" ? { ...c, nativeType: "VARCHAR(50)" } : c)) }
    await expect(create(raw)).rejects.toThrow(/Row size too large/)
  })

  it.each([
    [200, 50],
    [200, 60],
    [400, 20],
    [120, 255],
    [40, 2000],
  ])("creates a %i-column table with varchar(%i) columns, and writes a full row", async (cols, len) => {
    const p = compileWide(cols, len)
    await create(p)
    // a row with every VARCHAR/TEXT column at its maximum length (InnoDB checks real rows too)
    const row: Record<string, unknown> = { id: 1 }
    for (const c of p.columns) {
      if (c.name === "id") continue
      if (c.type === "string") row[c.name] = "é".repeat(c.length ?? len)
      else if (c.type === "int32") row[c.name] = 2147483647
      else if (c.type === "decimal") row[c.name] = "9999999999.99"
      else row[c.name] = "2026-01-01T00:00:00.000000"
    }
    const conn = connector()
    try {
      await conn.ensureTables([p])
      await conn.write([{ kind: "upsert", table: p.id, row, keyColumns: ["id"] }])
    } finally {
      await conn.close()
    }
    const n = await myAdmin(async (c) => {
      const [r] = (await c.query(`SELECT COUNT(*) AS n FROM \`${DB}\`.\`${p.name}\``)) as unknown as [{ n: number }[]]
      return Number(r[0].n)
    })
    expect(n).toBe(1)
  })

  it("the estimate is never below what InnoDB enforces", async () => {
    // the most VARCHAR(50) columns MySQL accepts next to a BIGINT key
    let ok = 0
    for (let n = 30; n <= 45; n++) {
      const p: TargetTablePlan = {
        id: `${DB}.probe${n}`,
        kind: "table",
        namespace: DB,
        name: `probe${n}`,
        columns: [{ name: "id", type: "int64", nativeType: "BIGINT", nullable: false }, ...Array.from({ length: n }, (_, i) => ({ name: `v${i}`, type: "string" as const, nativeType: "VARCHAR(50)", nullable: true }))],
        primaryKey: ["id"],
        indexes: [],
        action: "create",
      }
      try {
        await create(p)
        ok = n
      } catch (e) {
        expect(String(e)).toMatch(/Row size too large/)
        // the first refused table must also be over the limit for the estimate, and fixing it must work
        expect(mysqlRowSize(p).innodb).toBeGreaterThan(INNODB_ROW_LIMIT)
        fitMysqlRow(p, new Set())
        await create(p)
        break
      }
    }
    expect(ok).toBeGreaterThan(30)
  })
})
