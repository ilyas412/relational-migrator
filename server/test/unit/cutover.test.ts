// QA Q11: the "Siap pindah" generator. Oracle and MongoDB targets are checked here on their text (Oracle is not
// up together with SQL Server; the live round trips are in test/integration/qa-cutover.test.ts).
import { describe, expect, it } from "vitest"
import type { CompiledPipeline } from "../../src/core/compile.js"
import type { SourceObjects } from "../../src/connectors/types.js"
import { buildCutover } from "../../src/engine/cutover.js"
import { classifyPgDefault } from "../../src/connectors/postgres/connector.js"
import { classifyMysqlDefault } from "../../src/connectors/mysql/connector.js"
import { classifyMsDefault } from "../../src/connectors/sqlserver/connector.js"
import { classifyOraDefault } from "../../src/connectors/oracle/connector.js"

const table = (key: string, name: string, cols: [string, string][]) => ({
  key,
  source: { key },
  columns: cols.map(([c]) => ({ source: c, target: c.toUpperCase() })),
  plan: { name: name.toUpperCase(), namespace: "APP", indexes: [], columns: cols.map(([c, t]) => ({ name: c.toUpperCase(), nativeType: t, nullable: true })) },
})
function compiled(): CompiledPipeline {
  const tables = [
    table("public.pesanan", "pesanan", [["id", "NUMBER(19)"], ["pelanggan_id", "NUMBER(10)"], ["dibuat", "TIMESTAMP(6) WITH TIME ZONE"]]),
    table("public.pelanggan", "pelanggan", [["id", "NUMBER(10)"], ["email", "VARCHAR2(100)"], ["status", "CLOB"]]),
  ]
  return { tables, byKey: new Map(tables.map((t) => [t.key, t])) } as unknown as CompiledPipeline
}
const objects: SourceObjects[] = [
  {
    table: "public.pesanan",
    indexes: [{ name: "ix_pes", columns: ["pelanggan_id"], unique: false }, { name: "ix_expr", columns: [], unique: false, expression: "lower(x)" }],
    foreignKeys: [{ name: "fk_p", columns: ["pelanggan_id"], refTable: "public.pelanggan", refColumns: ["id"], onDelete: "CASCADE", onUpdate: "CASCADE" }],
    defaults: [{ column: "dibuat", expression: "now()", kind: "now" }],
    checks: [],
    identity: "id",
  },
  {
    table: "public.pelanggan",
    indexes: [{ name: "pelanggan_email_key", columns: ["email"], unique: true }],
    foreignKeys: [],
    defaults: [{ column: "status", expression: "'aktif'::text", kind: "literal", literal: "aktif" }],
    checks: [{ name: "ck", expression: "status IN ('aktif')" }],
    identity: "id",
  },
]

describe("cutover script", () => {
  it("Oracle: sequence after the max, DEFAULT .NEXTVAL, translated defaults, FK last without ON UPDATE", () => {
    const s = buildCutover(compiled(), objects, "postgresql", "oracle")
    expect(s.sql).toContain(`CREATE SEQUENCE "APP"."PESANAN_ID_SEQ" START WITH ' || mulai`)
    expect(s.sql).toContain(`MODIFY "ID" DEFAULT "APP"."PESANAN_ID_SEQ".NEXTVAL`)
    expect(s.sql).toContain(`ALTER TABLE "APP"."PESANAN" MODIFY "DIBUAT" DEFAULT SYSTIMESTAMP;`)
    expect(s.sql).toContain(`ALTER TABLE "APP"."PELANGGAN" MODIFY "STATUS" DEFAULT 'aktif';`)
    expect(s.sql).toContain(`CREATE UNIQUE INDEX "pelanggan_email_key" ON "APP"."PELANGGAN" ("EMAIL");`)
    expect(s.sql).toMatch(/CATATAN: Indeks ix_expr \(lower\(x\)\)/)
    expect(s.sql).toMatch(/CATATAN: Check ck di sumber/)
    const fk = `ALTER TABLE "APP"."PESANAN" ADD CONSTRAINT "fk_p" FOREIGN KEY ("PELANGGAN_ID") REFERENCES "APP"."PELANGGAN" ("ID") ON DELETE CASCADE;`
    expect(s.sql).toContain(fk)
    // after the identity change of the referenced table
    expect(s.sql.indexOf(fk)).toBeGreaterThan(s.sql.indexOf(`"PELANGGAN_ID_SEQ"`))
  })

  it("MongoDB: createIndex for plain indexes, a note for what MongoDB lacks", () => {
    const s = buildCutover(compiled(), objects, "postgresql", "mongodb")
    expect(s.sql).toContain(`db.getCollection("PELANGGAN").createIndex({ "EMAIL": 1 }, { name: "pelanggan_email_key", unique: true })`)
    expect(s.sql).toMatch(/\/\/ CATATAN: MongoDB tidak punya foreign key/)
  })

  it("same dialect keeps checks and other defaults verbatim", () => {
    const s = buildCutover(compiled(), objects, "postgresql", "postgresql")
    expect(s.sql).toContain(`ADD CONSTRAINT "ck" CHECK (status IN ('aktif'));`)
  })

  it("classifies defaults of every source", () => {
    expect(classifyPgDefault("'aktif'::text")).toEqual({ kind: "literal", literal: "aktif" })
    expect(classifyPgDefault("'0'::numeric")).toEqual({ kind: "literal", literal: 0 })
    expect(classifyPgDefault("now()")).toEqual({ kind: "now" })
    expect(classifyPgDefault("CURRENT_TIMESTAMP")).toEqual({ kind: "now" })
    expect(classifyPgDefault("gen_random_uuid()")).toEqual({ kind: "uuid" })
    expect(classifyPgDefault("(-1)")).toEqual({ kind: "literal", literal: -1 })
    expect(classifyPgDefault("false")).toEqual({ kind: "literal", literal: false })
    expect(classifyPgDefault("lower('X'::text)").kind).toBe("other")
    expect(classifyMysqlDefault("x", false, "varchar")).toEqual({ kind: "literal", literal: "x" })
    expect(classifyMysqlDefault("0", false, "int")).toEqual({ kind: "literal", literal: 0 })
    expect(classifyMysqlDefault("0", false, "varchar")).toEqual({ kind: "literal", literal: "0" })
    expect(classifyMysqlDefault("CURRENT_TIMESTAMP", true, "timestamp")).toEqual({ kind: "now" })
    expect(classifyMysqlDefault("uuid()", true, "char")).toEqual({ kind: "uuid" })
    expect(classifyMysqlDefault("(`a` + 1)", true, "int").kind).toBe("other")
    expect(classifyMsDefault("('aktif')")).toEqual({ kind: "literal", literal: "aktif" })
    expect(classifyMsDefault("((0))")).toEqual({ kind: "literal", literal: 0 })
    expect(classifyMsDefault("(getdate())")).toEqual({ kind: "now" })
    expect(classifyMsDefault("(newid())")).toEqual({ kind: "uuid" })
    expect(classifyOraDefault("'aktif' ")).toEqual({ kind: "literal", literal: "aktif" })
    expect(classifyOraDefault("SYSDATE")).toEqual({ kind: "now" })
    expect(classifyOraDefault("SYS_GUID()")).toEqual({ kind: "uuid" })
  })
})
