// Aturan massal (docs/rancangan/aturan-massal.md): resolved into each mapping at compile time; a value set per table wins.
import { describe, expect, it } from "vitest"
import type { TableSchema } from "../../src/core/canonical.js"
import { applyBulkRules, bulkRulesSchema } from "../../src/core/bulk-rules.js"
import { compilePipeline } from "../../src/core/compile.js"
import { draftMapping } from "../../src/core/draft.js"
import { pipelineDefinitionSchema, type PipelineDefinition } from "../../src/core/definition.js"
import { typeMapperFor } from "../../src/pipelines/service.js"
import type { DbType } from "../../src/connectors/types.js"

const table = (key: string, cols: [string, string, string][], pk = ["id"]): TableSchema =>
  ({
    key,
    namespace: key.split(".")[0],
    name: key.split(".")[1],
    kind: "table",
    columns: cols.map(([name, type, sourceType]) => ({ name, type, sourceType, nullable: name !== "id" })),
    primaryKey: pk,
    uniqueKeys: [],
    estimatedRows: 0,
  }) as TableSchema

const pelanggan = table("public.pelanggan", [
  ["id", "int32", "integer"],
  ["nama", "string", "character varying(100)"],
  ["email", "string", "character varying(200)"],
  ["telp_rumah", "string", "character varying(20)"],
  ["saldo", "decimal", "numeric(12,2)"],
])
const pesanan = table("public.pesanan", [
  ["id", "int32", "integer"],
  ["email", "text", "text"],
  ["catatan", "text", "text"],
])

function setup(rules: unknown, src: DbType = "postgresql", tgt: DbType = "postgresql", tables = [pelanggan, pesanan]) {
  const def = pipelineDefinitionSchema.parse({ tables: tables.map((t) => draftMapping(t, src, tgt)), rules })
  return { def, schemas: new Map(tables.map((t) => [t.key, t])), src, tgt }
}
const apply = (s: ReturnType<typeof setup>) => applyBulkRules(s.def, { sourceType: s.src, targetType: s.tgt, schemas: s.schemas })

describe("aturan massal", () => {
  it("tanpa aturan: definisi tidak berubah sama sekali (pipeline lama)", () => {
    const s = setup(undefined)
    expect(apply(s).definition).toBe(s.def)
    expect(apply(setup({})).changes).toEqual([])
  })

  it("nama tabel: cari-ganti, awalan, akhiran; pola tabel", () => {
    const s = setup({ tableNames: [{ tables: "pel*", find: "an", replace: "AN", prefix: "stg_", suffix: "_v1" }] })
    const r = apply(s)
    expect(r.definition.tables.map((t) => t.target.name)).toEqual(["stg_pelANggAN_v1", "pesanan"])
    expect(r.changes).toEqual([{ table: "public.pelanggan", kind: "tableName", before: "pelanggan", after: "stg_pelANggAN_v1" }])
  })

  it("nama kolom: regex dan beberapa aturan berurutan", () => {
    const s = setup({
      columnNames: [
        { columns: "telp_*", find: "^telp_", replace: "telepon_", regex: true },
        { tables: "public.pelanggan", columns: "*", suffix: "_x" },
      ],
    })
    const cols = apply(s).definition.tables[0].columns.map((c) => c.target)
    expect(cols).toEqual(["id_x", "nama_x", "email_x", "telepon_rumah_x", "saldo_x"])
    expect(apply(s).definition.tables[1].columns.map((c) => c.target)).toEqual(["id", "email", "catatan"])
  })

  it("regex dan pola lambat (ReDoS) tidak menahan proses; grup $1 tetap jalan", () => {
    const evil = "a".repeat(60) + "!"
    const s = setup(
      {
        tableNames: [{ tables: "*a*a*a*a*a*a*a*a*a*a*a*a*b", find: "^(a+)+$", replace: "x", regex: true }],
        columnNames: [{ columns: "*", find: "^(a+)+$", replace: "x", regex: true }, { columns: "telp_*", find: "^telp_(.*)$", replace: "hp_$1", regex: true }],
      },
      "postgresql",
      "postgresql",
      [table(`public.${evil}`, [["id", "int32", "integer"], [evil, "string", "text"]]), pelanggan]
    )
    const t = performance.now()
    const r = apply(s)
    expect(performance.now() - t).toBeLessThan(1_000)
    expect(r.definition.tables[1].columns.find((c) => c.source === "telp_rumah")?.target).toBe("hp_rumah")
  })

  it("aturan per tabel mengalahkan aturan massal", () => {
    const s = setup({ tableNames: [{ prefix: "stg_" }], columnNames: [{ columns: "nama", prefix: "c_" }], columnTypes: [{ columns: "saldo", type: "text" }], masks: [{ columns: "email", mode: "full" }] })
    const t = s.def.tables[0]
    t.target.name = "klien"
    t.columns.find((c) => c.source === "nama")!.target = "nama_lengkap"
    t.columns.find((c) => c.source === "saldo")!.type = "float64"
    t.processors.push({ id: "m1", enabled: true, kind: "mask", field: "email", mode: "email", keepStart: 0, keepEnd: 4, maskChar: "#" })
    const r = apply(s)
    const out = r.definition.tables[0]
    expect(out.target.name).toBe("klien")
    expect(out.columns.find((c) => c.source === "nama")!.target).toBe("nama_lengkap")
    expect(out.columns.find((c) => c.source === "saldo")!.type).toBe("float64")
    expect(out.processors.filter((p) => p.kind === "mask")).toHaveLength(1)
    expect(r.changes.filter((c) => c.table === "public.pelanggan" && c.skipped).map((c) => c.kind).sort()).toEqual(["columnName", "columnType", "mask", "tableName"])
    // the other table still gets the bulk rules
    expect(r.definition.tables[1].target.name).toBe("stg_pesanan")
    expect(r.definition.tables[1].processors).toHaveLength(1)
    // the stored definition itself is not modified
    expect(s.def.tables[1].target.name).toBe("pesanan")
  })

  it("tipe: pola kolom dan tipe asal; kolom kunci tidak diubah", () => {
    const s = setup({ columnTypes: [{ columns: "*", sourceType: "character varying*", type: "text" }, { columns: "id", type: "int64" }] })
    const r = apply(s)
    const t = r.definition.tables[0]
    expect(t.columns.filter((c) => c.type === "text").map((c) => c.source)).toEqual(["nama", "email", "telp_rumah"])
    expect(t.columns.find((c) => c.source === "id")!.type).toBeUndefined()
    expect(r.changes.find((c) => c.column === "id")!.skipped).toMatch(/kunci/)
  })

  it("masking: hanya kolom teks, bukan kunci; hash menjadi text agar muat", () => {
    const s = setup({ masks: [{ columns: "*", mode: "hash" }] })
    const r = apply(s)
    const t = r.definition.tables[0]
    expect(t.processors.map((p) => (p as { field: string }).field)).toEqual(["nama", "email", "telp_rumah"])
    expect(t.columns.find((c) => c.source === "email")!.type).toBe("text")
    expect(r.changes.find((c) => c.column === "saldo")!.skipped).toMatch(/bukan kolom teks/)
    expect(r.changes.find((c) => c.table === "public.pelanggan" && c.column === "id")!.skipped).toMatch(/kunci/)
  })

  it("huruf besar/kecil mengikuti target: PostgreSQL → Oracle dan Oracle → PostgreSQL", () => {
    const toOra = apply(setup({ tableNames: [{ prefix: "stg_" }], columnNames: [{ columns: "nama", prefix: "c_" }] }, "postgresql", "oracle"))
    expect(toOra.definition.tables[0].target.name).toBe("STG_PELANGGAN")
    expect(toOra.definition.tables[0].columns.find((c) => c.source === "nama")!.target).toBe("C_NAMA")
    const ora = table("APP.PELANGGAN", [["ID", "int32", "NUMBER(10)"], ["NAMA", "string", "VARCHAR2(100)"]], ["ID"])
    const fromOra = apply(setup({ tableNames: [{ prefix: "stg_" }], columnNames: [{ columns: "nama", prefix: "c_" }] }, "oracle", "postgresql", [ora]))
    expect(fromOra.definition.tables[0].target.name).toBe("stg_pelanggan")
    expect(fromOra.definition.tables[0].columns.map((c) => c.target)).toEqual(["id", "c_nama"])
  })

  it("MongoDB → relasional: nama kolom hasil perataan path ikut aturan", () => {
    const mg = { ...table("db.users", [["_id", "objectid", "objectId"]], ["_id"]), kind: "collection", columns: [{ name: "_id", type: "objectid", sourceType: "objectId", nullable: false }, { name: "alamat", type: "document", sourceType: "object", nullable: true, children: [{ name: "kota", type: "string", sourceType: "string", nullable: true }] }] } as TableSchema
    const r = apply(setup({ columnNames: [{ columns: "kota", prefix: "x_" }] }, "mongodb", "postgresql", [mg]))
    expect(r.definition.tables[0].columns.find((c) => c.source === "alamat.kota")!.target).toBe("x_alamat_kota")
  })

  it("compilePipeline memakai aturan: nama target dan masking masuk rencana; tabel baru (draft) ikut", () => {
    const s = setup({ tableNames: [{ prefix: "stg_" }], masks: [{ tables: "pesanan", columns: "email", mode: "full" }] }, "postgresql", "mysql", [pelanggan])
    const def: PipelineDefinition = { ...s.def, tables: [...s.def.tables, draftMapping(pesanan, "postgresql", "mysql")] }
    const c = compilePipeline(def, [pelanggan, pesanan], "postgresql", typeMapperFor("mysql"))
    expect(c.errors).toEqual([])
    expect(c.plans.map((p) => p.name).sort()).toEqual(["stg_pelanggan", "stg_pesanan"])
    expect(c.byKey.get("public.pesanan")!.processors).toHaveLength(1)
  })

  it("regex tidak valid ditolak saat disimpan", () => {
    expect(bulkRulesSchema.safeParse({ tableNames: [{ find: "(", regex: true }] }).success).toBe(false)
    expect(bulkRulesSchema.safeParse({ tableNames: [{ find: "(", regex: false }] }).success).toBe(true)
  })
})
