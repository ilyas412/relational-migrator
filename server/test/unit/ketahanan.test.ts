import { describe, expect, it } from "vitest"
import { Double, Long } from "bson"
import type { ColumnDef, TableSchema } from "../../src/core/canonical.js"
import { toCanonicalDate, toCanonicalTimestamp } from "../../src/core/canonical.js"
import { decodeStorable, encodeStorable, storableText } from "../../src/core/serde.js"
import type { TableMapping } from "../../src/core/definition.js"
import { diffColumns, evolveMapping, isWidening, observedDrift, widenFromDocuments } from "../../src/engine/schema-evolution.js"
import { targetName } from "../../src/core/draft.js"
import { groupBulk } from "../../src/connectors/mongodb/connector.js"
import { truncatedTable } from "../../src/connectors/mysql/cdc.js"
import { canonicalMysqlValue, isZeroDate, mysqlColumnFromType } from "../../src/connectors/mysql/types.js"

const col = (name: string, sourceType: string, extra: Partial<ColumnDef> = {}): ColumnDef => ({ name, sourceType, type: "int32", nullable: true, ...extra })
const table = (columns: ColumnDef[]): TableSchema => ({ key: "db.t", namespace: "db", name: "t", kind: "table", columns, primaryKey: ["id"], uniqueKeys: [], estimatedRows: 0 })
const mapping = (cols: string[]): TableMapping => ({
  source: "db.t",
  enabled: true,
  target: { name: "t" },
  mode: "table",
  identity: { strategy: "primaryKey", columns: ["id"] },
  columns: cols.map((c) => ({ source: c, target: c, include: true })),
  processors: [],
  arrayTables: [],
  keepUnmapped: false,
  targetAction: "create",
})

describe("perubahan skema sumber", () => {
  const before = table([col("id", "int"), col("qty", "int"), col("name", "varchar(100)", { type: "string", length: 100 }), col("note", "text", { type: "text" })])

  it("mengenali kolom baru, kolom hilang, dan tipe yang diperbesar", () => {
    const after = table([col("id", "int"), col("quantity", "int"), col("name", "varchar(400)", { type: "string", length: 400 }), col("note", "text", { type: "text" }), col("color", "varchar(20)", { type: "string", length: 20 })])
    const d = diffColumns(before, after)
    expect(d.added.map((c) => c.name)).toEqual(["quantity", "color"])
    expect(d.removed).toEqual(["qty"])
    expect(d.widened.map((w) => w.after.name)).toEqual(["name"])
    expect(d.otherTypeChanges).toEqual([])
  })

  it("membedakan pelebaran dari penyempitan", () => {
    expect(isWidening(col("a", "int"), col("a", "bigint", { type: "int64" }))).toBe(true)
    expect(isWidening(col("a", "bigint", { type: "int64" }), col("a", "int"))).toBe(false)
    expect(isWidening(col("a", "varchar(10)", { type: "string", length: 10 }), col("a", "varchar(5)", { type: "string", length: 5 }))).toBe(false)
    expect(isWidening(col("a", "decimal(12,2)", { type: "decimal", precision: 12, scale: 2 }), col("a", "decimal(14,2)", { type: "decimal", precision: 14, scale: 2 }))).toBe(true)
    expect(isWidening(col("a", "decimal(12,2)", { type: "decimal", precision: 12, scale: 2 }), col("a", "decimal(12,4)", { type: "decimal", precision: 12, scale: 4 }))).toBe(false)
    expect(isWidening(col("a", "varchar(10)", { type: "string", length: 10 }), col("a", "text", { type: "text" }))).toBe(true)
  })

  it("pemetaan: kolom baru ditambahkan, kolom hilang dinonaktifkan (kolom target dibiarkan)", () => {
    const after = table([col("id", "int"), col("quantity", "int"), col("name", "varchar(100)"), col("note", "text")])
    const r = evolveMapping(mapping(["id", "qty", "name", "note"]), diffColumns(before, after))
    expect(r.added).toEqual(["quantity"])
    expect(r.removed).toEqual(["qty"])
    expect(r.mapping.columns.find((c) => c.source === "qty")?.include).toBe(false)
    expect(r.mapping.columns.find((c) => c.source === "quantity")).toEqual({ source: "quantity", target: "quantity", include: true })
  })

  it("nama target kolom baru tidak bentrok dengan kolom target yang ada", () => {
    const m = mapping(["id", "qty"])
    m.columns[1].target = "color"
    const r = evolveMapping(m, { added: [col("color", "int")], removed: [], widened: [], otherTypeChanges: [] })
    expect(r.mapping.columns.find((c) => c.source === "color")?.target).toBe("color_2")
  })

  it("nama kolom baru mengikuti aturan nama draf (Oracle HURUF BESAR ↔ huruf kecil)", () => {
    const add = { added: [col("COLOR", "string")], removed: [], widened: [], otherTypeChanges: [] }
    const toPg = evolveMapping(mapping(["id", "qty"]), add, (n) => targetName(n, "oracle", "postgresql"))
    expect(toPg.mapping.columns.find((c) => c.source === "COLOR")?.target).toBe("color")
    const toOra = evolveMapping(mapping(["id", "qty"]), { ...add, added: [col("color", "string")] }, (n) => targetName(n, "postgresql", "oracle"))
    expect(toOra.mapping.columns.find((c) => c.source === "color")?.target).toBe("COLOR")
  })

  it("deteksi dari event: kolom tak dikenal, atau insert tanpa kolom yang dikenal", () => {
    expect(observedDrift(before, [{ op: "update", tableKey: "db.t", after: { id: 1, qty: 2, name: "a", note: null } }])).toBe(false)
    expect(observedDrift(before, [{ op: "update", tableKey: "db.t", after: { id: 1, qty: 2, name: "a", note: null, color: "x" } }])).toBe(true)
    expect(observedDrift(before, [{ op: "insert", tableKey: "db.t", after: { id: 1, name: "a", note: null } }])).toBe(true)
    // update tanpa semua kolom (binlog_row_image=MINIMAL / TOAST) bukan perubahan skema
    expect(observedDrift(before, [{ op: "update", tableKey: "db.t", after: { id: 1, qty: 3 } }])).toBe(false)
  })
})

describe("perubahan tipe field MongoDB", () => {
  const known = table([col("_id", "Int32"), col("qty", "Int32"), col("name", "string", { type: "text" })])
  it("Int32 → Long/Double diperbesar; nilai yang tidak bisa diperbesar tanpa rugi dibiarkan", () => {
    
    const w = widenFromDocuments(known, [{ _id: 1, qty: Long.fromNumber(5_000_000_000), name: "a" }])
    expect(w?.columns.find((c) => c.name === "qty")).toMatchObject({ type: "int64", sourceType: "Int32|Long" })
    const d = widenFromDocuments(known, [{ _id: 1, qty: new Double(5e9), name: "a" }])
    expect(d?.columns.find((c) => c.name === "qty")?.type).toBe("float64")
    expect(widenFromDocuments(known, [{ _id: 1, qty: 3, name: "a" }])).toBeNull()
    // teks di kolom angka → json: bukan pelebaran, tetap error record
    expect(widenFromDocuments(known, [{ _id: 1, qty: "x", name: "a" }])).toBeNull()
  })
})

describe("penulisan bulk MongoDB", () => {
  const r = (id: number) => ({ replaceOne: { filter: { _id: id }, replacement: { v: id }, upsert: true } })
  const d = (id: number) => ({ deleteOne: { filter: { _id: id } } })
  const it2 = (key: string | null, b: object) => ({ key, bulk: [b as never] })

  it("mengelompokkan per jenis perintah tanpa mengubah urutan per dokumen", () => {
    const batches = groupBulk([it2("1", r(1)), it2("2", d(2)), it2("3", r(3)), it2("4", d(4)), it2("2", r(2)), it2("1", d(1))])
    expect(batches.map((b) => b.map((x) => ("replaceOne" in x ? `r${(x as any).replaceOne.filter._id}` : `d${(x as any).deleteOne.filter._id}`)))).toEqual([
      ["r1", "r3"],
      ["d2", "d4", "d1"],
      ["r2"],
    ])
  })

  it("operasi multi-dokumen menjadi batas urutan", () => {
    const many = { updateMany: { filter: {}, update: { $set: { x: 1 } } } }
    const batches = groupBulk([it2("1", r(1)), it2(null, many), it2("2", r(2))])
    expect(batches.length).toBe(1)
    expect(batches[0].length).toBe(3)
    const batches2 = groupBulk([it2("1", d(1)), it2(null, many), it2("2", d(2))])
    expect(batches2.map((b) => b.length)).toEqual([1, 1, 1])
  })
})

describe("nilai yang tidak bisa disimpan apa adanya", () => {
  it("string berisi U+0000 aman untuk jsonb metadata dan kembali utuh", () => {
    const v = { name: "a\u0000b", n: 1 }
    const enc = JSON.stringify(encodeStorable(v))
    expect(enc.includes("\\u0000")).toBe(false)
    expect(decodeStorable(JSON.parse(enc))).toEqual(v)
    expect(storableText("x\u0000y")).toBe("x\\0y")
  })

  it("tanggal kalender tidak valid ditolak, bukan digeser", () => {
    expect(() => toCanonicalTimestamp("2021-02-00 00:00:00")).toThrow(/tidak valid/)
    expect(() => toCanonicalTimestamp("2021-02-30 00:00:00")).toThrow(/tidak valid/)
    expect(() => toCanonicalDate("2021-13-01")).toThrow(/tidak valid/)
    expect(toCanonicalDate("2024-02-29")).toBe("2024-02-29")
    expect(() => toCanonicalDate("2023-02-29")).toThrow(/tidak valid/)
  })

  it("tanggal nol MySQL dibaca NULL; tanggal setengah nol diteruskan apa adanya agar masuk error records", () => {
    expect(isZeroDate("0000-00-00 00:00:00")).toBe(true)
    expect(isZeroDate("0000-00-00")).toBe(true)
    expect(isZeroDate("0000-00-00 00:00:00.000000")).toBe(true)
    expect(isZeroDate("2021-02-00 00:00:00")).toBe(false)
    const ts = { name: "t", sourceType: "datetime(6)", type: "timestamp" as const, nullable: true }
    expect(canonicalMysqlValue("0000-00-00 00:00:00.000000", ts)).toBeNull()
    expect(canonicalMysqlValue("2021-02-00 00:00:00.000000", ts)).toBe("2021-02-00 00:00:00.000000")
  })
})

describe("MySQL binlog", () => {
  it("membaca nama tabel dari TRUNCATE", () => {
    expect(truncatedTable("TRUNCATE TABLE kt_items", "db1")).toBe("db1.kt_items")
    expect(truncatedTable("truncate `db2`.`kt items`", "db1")).toBe("db2.kt items")
    expect(truncatedTable("TRUNCATE db3.t1;", undefined)).toBe("db3.t1")
    expect(truncatedTable("TRUNCATE t1", undefined)).toBeNull()
  })

  it("membangun definisi kolom dari COLUMN_TYPE table map", () => {
    expect(mysqlColumnFromType("q", "bigint")).toMatchObject({ type: "int64", sourceType: "bigint" })
    expect(mysqlColumnFromType("n", "varchar(400)")).toMatchObject({ type: "string", length: 400 })
    expect(mysqlColumnFromType("p", "decimal(14,3)")).toMatchObject({ type: "decimal", precision: 14, scale: 3 })
    expect(mysqlColumnFromType("u", "int unsigned")).toMatchObject({ type: "int64" })
  })
})
