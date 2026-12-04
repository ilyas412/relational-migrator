import { describe, expect, it } from "vitest"
import type { TableSchema } from "../../src/core/canonical.js"
import { wideTable } from "../wide-table.js"
import { compilePipeline } from "../../src/core/compile.js"
import { draftMapping } from "../../src/core/draft.js"
import type { TargetTablePlan } from "../../src/connectors/types.js"
import { INNODB_ROW_LIMIT, SERVER_ROW_LIMIT, fitMysqlRow, mysqlColumnSize, mysqlRowSize } from "../../src/connectors/mysql/rowsize.js"
import { typeMapperFor } from "../../src/pipelines/service.js"

const compileToMysql = (t: TableSchema) => compilePipeline({ tables: [draftMapping(t, "postgresql", "mysql")] }, [t], "postgresql", typeMapperFor("mysql"))

const plan = (columns: [string, string][], primaryKey = ["id"]): TargetTablePlan => ({
  id: ".t",
  kind: "table",
  name: "t",
  columns: columns.map(([name, nativeType]) => ({ name, type: "string", nativeType, nullable: name !== "id" })),
  primaryKey,
  indexes: [],
  action: "create",
})

describe("mysqlColumnSize", () => {
  it("counts utf8mb4 VARCHAR up to 255 bytes in the row, longer ones as off-page", () => {
    expect(mysqlColumnSize("VARCHAR(50)")).toEqual({ innodb: 201, server: 201 })
    expect(mysqlColumnSize("VARCHAR(100)").innodb).toBe(42)
    expect(mysqlColumnSize("VARCHAR(100)").server).toBe(402)
    expect(mysqlColumnSize("LONGTEXT")).toEqual({ innodb: 42, server: 12 })
    expect(mysqlColumnSize("DECIMAL(12,2)").innodb).toBe(6)
    expect(mysqlColumnSize("DATETIME(6)").innodb).toBe(8)
    expect(mysqlColumnSize("BIGINT").innodb).toBe(8)
  })
})

describe("fitMysqlRow", () => {
  it("leaves a table that fits unchanged, without warnings", () => {
    const p = plan([["id", "BIGINT"], ...Array.from({ length: 20 }, (_, i) => [`v${i}`, "VARCHAR(50)"] as [string, string])])
    const before = JSON.stringify(p)
    expect(fitMysqlRow(p, new Set())).toEqual([])
    expect(JSON.stringify(p)).toBe(before)
  })

  it("moves VARCHAR columns to TEXT until the row fits the InnoDB limit", () => {
    const p = plan([["id", "BIGINT"], ...Array.from({ length: 50 }, (_, i) => [`v${i}`, "VARCHAR(50)"] as [string, string])])
    expect(mysqlRowSize(p).innodb).toBeGreaterThan(INNODB_ROW_LIMIT)
    const warnings = fitMysqlRow(p, new Set())
    expect(mysqlRowSize(p).innodb).toBeLessThanOrEqual(INNODB_ROW_LIMIT)
    const changed = p.columns.filter((c) => c.nativeType === "TEXT").length
    expect(changed).toBeGreaterThan(0)
    expect(changed).toBeLessThan(50) // only as many as needed
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(new RegExp(`${changed} kolom dibuat sebagai TEXT`))
  })

  it("keeps the server's 65,535-byte limit for long VARCHARs", () => {
    const p = plan([["id", "BIGINT"], ["a", "VARCHAR(10000)"], ["b", "VARCHAR(10000)"]])
    expect(mysqlRowSize(p).server).toBeGreaterThan(SERVER_ROW_LIMIT)
    fitMysqlRow(p, new Set())
    expect(mysqlRowSize(p).server).toBeLessThanOrEqual(SERVER_ROW_LIMIT)
    expect(p.columns.map((c) => c.nativeType)).toContain("TEXT")
  })

  it("never changes key, indexed or user-chosen columns, and warns when nothing else can move", () => {
    const cols = Array.from({ length: 50 }, (_, i) => [`v${i}`, "VARCHAR(50)"] as [string, string])
    const p = plan([["id", "VARCHAR(50)"], ...cols])
    p.indexes.push({ name: "ix", fields: ["v0"], unique: false })
    const keep = new Set(cols.map(([n]) => n).filter((n) => n !== "v0"))
    const warnings = fitMysqlRow(p, keep)
    expect(p.columns.every((c) => c.nativeType === "VARCHAR(50)")).toBe(true)
    expect(warnings.join(" ")).toMatch(/Row size too large/)
  })
})

describe("compile PostgreSQL → MySQL", () => {
  it("plans the stress test's wide table (200 columns, 50 × varchar(50)) within the row limits", () => {
    const compiled = compileToMysql(wideTable())
    expect(compiled.errors).toEqual([])
    const p = compiled.plans[0]
    const size = mysqlRowSize(p)
    expect(size.innodb).toBeLessThanOrEqual(INNODB_ROW_LIMIT)
    expect(size.server).toBeLessThanOrEqual(SERVER_ROW_LIMIT)
    expect(p.columns.find((c) => c.name === "id")?.nativeType).toBe("BIGINT")
    expect(compiled.warnings.some((w) => /kolom dibuat sebagai TEXT/.test(w.message))).toBe(true)
  })

  it("does not touch narrow tables", () => {
    const compiled = compileToMysql(wideTable(20))
    expect(compiled.plans[0].columns.filter((c) => c.nativeType === "TEXT")).toEqual([])
    expect(compiled.warnings.some((w) => /kolom dibuat sebagai TEXT/.test(w.message))).toBe(false)
  })

  it("keeps a type the user chose for a column", () => {
    const t = wideTable()
    const m = draftMapping(t, "postgresql", "mysql")
    m.columns = m.columns.map((c) => (c.source === "c3" ? { ...c, nativeType: "VARCHAR(50)" } : c))
    const compiled = compilePipeline({ tables: [m] }, [t], "postgresql", typeMapperFor("mysql"))
    expect(compiled.plans[0].columns.find((c) => c.name === "c3")?.nativeType).toBe("VARCHAR(50)")
  })
})
