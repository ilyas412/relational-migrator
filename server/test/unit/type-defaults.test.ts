// Default types for new pipelines (laporan/matriks-db T1 and T2).
// T1: MySQL BOOLEAN (= TINYINT(1)) became smallint / Int32 0-1 in the target; new pipelines map it to boolean.
// T2: a MongoDB Decimal128 has no scale per field; the plan says so and suggests a type from the sample, without
// ever rounding values by itself.
import { Decimal128 } from "bson"
import { describe, expect, it } from "vitest"
import type { ColumnDef, TableSchema } from "../../src/core/canonical.js"
import { compilePipeline } from "../../src/core/compile.js"
import { draftMapping } from "../../src/core/draft.js"
import { inferColumns } from "../../src/connectors/mongodb/types.js"
import { mysqlToCanonical } from "../../src/connectors/mysql/types.js"
import { typeMapperFor } from "../../src/pipelines/service.js"

const myCol = (name: string, dataType: string, columnType: string): ColumnDef => ({
  name,
  sourceType: columnType,
  nullable: true,
  ...mysqlToCanonical(dataType, columnType, null, null, null),
})

const mysqlTable: TableSchema = {
  key: "db.t",
  namespace: "db",
  name: "t",
  kind: "table",
  columns: [
    { ...myCol("id", "int", "int"), nullable: false },
    myCol("aktif", "tinyint", "tinyint(1)"),
    myCol("level", "tinyint", "tinyint(4)"),
    myCol("flag_u", "tinyint", "tinyint(1) unsigned"),
  ],
  primaryKey: ["id"],
  uniqueKeys: [],
  estimatedRows: 0,
} as TableSchema

describe("MySQL TINYINT(1) in new pipelines", () => {
  for (const target of ["postgresql", "mysql", "mongodb"] as const) {
    it(`is mapped to boolean for ${target}; other tinyints keep their numeric type`, () => {
      const m = draftMapping(mysqlTable, "mysql", target)
      const byName = Object.fromEntries(m.columns.map((c) => [c.source, c]))
      expect(byName.aktif.type).toBe("boolean")
      expect(byName.level.type).toBeUndefined()
      expect(byName.flag_u.type).toBeUndefined()
      expect(byName.id.type).toBeUndefined()
    })
  }

  it("the plan creates a boolean column and explains what happens to other values", () => {
    const def = { tables: [draftMapping(mysqlTable, "mysql", "postgresql")] }
    const c = compilePipeline(def, [mysqlTable], "mysql", typeMapperFor("postgresql"))
    expect(c.errors).toEqual([])
    const col = c.tables[0].plan!.columns.find((x) => x.name === "aktif")!
    expect(col.type).toBe("boolean")
    expect(col.nativeType).toBe("boolean")
    const w = c.warnings.find((x) => x.column === "aktif")!
    expect(w.message).toContain("TINYINT(1)")
    expect(w.message).toContain("selain 0 dan 1")
  })

  it("an existing pipeline (column without a type) keeps the numeric type", () => {
    const def = { tables: [{ ...draftMapping(mysqlTable, "mysql", "postgresql"), columns: mysqlTable.columns.map((c) => ({ source: c.name, target: c.name, include: true })) }] }
    const c = compilePipeline(def, [mysqlTable], "mysql", typeMapperFor("postgresql"))
    expect(c.tables[0].plan!.columns.find((x) => x.name === "aktif")!.nativeType).toBe("smallint")
  })
})

describe("MongoDB Decimal128 without a scale", () => {
  const docs = [
    { _id: 1, saldo: Decimal128.fromString("-4208.10"), n: 1 },
    { _id: 2, saldo: Decimal128.fromString("0.10"), n: 2 },
    { _id: 3, saldo: Decimal128.fromString("123456.5") },
    { _id: 4, saldo: Decimal128.fromString("1.5E+3") },
  ]

  it("the sample records the most digits before and after the point, trailing zeros included", () => {
    const saldo = inferColumns(docs).find((c) => c.name === "saldo")!
    expect(saldo.type).toBe("decimal")
    expect(saldo).toMatchObject({ sampleIntegerDigits: 6, sampleScale: 2 })
    // never turned into a scale that would round later values
    expect(saldo.scale).toBeUndefined()
    expect(saldo.precision).toBeUndefined()
  })

  const table = (): TableSchema =>
    ({ key: "db.c", namespace: "db", name: "c", kind: "collection", columns: inferColumns(docs), primaryKey: ["_id"], uniqueKeys: [], estimatedRows: 4 }) as TableSchema

  it("PostgreSQL: unscaled numeric, with advice built from the sample", () => {
    const t = table()
    const c = compilePipeline({ tables: [draftMapping(t, "mongodb", "postgresql")] }, [t], "mongodb", typeMapperFor("postgresql"))
    expect(c.tables[0].plan!.columns.find((x) => x.name === "saldo")!.nativeType).toBe("numeric")
    const w = c.warnings.find((x) => x.column === "saldo")!.message
    expect(w).toContain("0.10 menjadi 0.1")
    expect(w).toContain("6 digit di depan dan 2 digit di belakang koma")
    expect(w).toContain("numeric(18,2)")
  })

  it("MySQL: DECIMAL(65,30), and the 35 digit limit before the point is stated", () => {
    const t = table()
    const c = compilePipeline({ tables: [draftMapping(t, "mongodb", "mysql")] }, [t], "mongodb", typeMapperFor("mysql"))
    expect(c.tables[0].plan!.columns.find((x) => x.name === "saldo")!.nativeType).toBe("DECIMAL(65,30)")
    const messages = c.warnings.filter((x) => x.column === "saldo").map((x) => x.message).join(" | ")
    expect(messages).toContain("35 digit")
    expect(messages).toContain("DECIMAL(18,2)")
  })

  it("no advice once the user has set a native type", () => {
    const t = table()
    const m = draftMapping(t, "mongodb", "postgresql")
    m.columns = m.columns.map((c) => (c.source === "saldo" ? { ...c, nativeType: "numeric(18,2)" } : c))
    const c = compilePipeline({ tables: [m] }, [t], "mongodb", typeMapperFor("postgresql"))
    expect(c.warnings.filter((x) => x.column === "saldo")).toEqual([])
  })
})
