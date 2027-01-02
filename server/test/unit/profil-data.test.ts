// Profil data (docs/rancangan/profil-data.md): statistik per kolom dan nilai berisiko di tipe target.
import { describe, expect, it } from "vitest"
import type { TableSchema } from "../../src/core/canonical.js"
import { compilePipeline } from "../../src/core/compile.js"
import { draftMapping } from "../../src/core/draft.js"
import { pipelineDefinitionSchema } from "../../src/core/definition.js"
import { JsonNumber } from "../../src/core/json.js"
import { TableProfiler, redactProfile } from "../../src/core/profile.js"
import { maskRowValues } from "../../src/security/row-values.js"
import { profileErrorMessage, sourceErrorMessage, typeMapperFor } from "../../src/pipelines/service.js"
import type { DbType } from "../../src/connectors/types.js"

const src: TableSchema = {
  key: "public.t",
  namespace: "public",
  name: "t",
  kind: "table",
  columns: [
    { name: "id", type: "int32", sourceType: "integer", nullable: false },
    { name: "nama", type: "string", sourceType: "character varying(5)", nullable: true, length: 5 },
    { name: "besar", type: "int64", sourceType: "bigint", nullable: true },
    { name: "harga", type: "decimal", sourceType: "numeric(5,2)", nullable: true, precision: 5, scale: 2 },
    { name: "tgl", type: "timestamptz", sourceType: "timestamptz", nullable: true },
    { name: "data", type: "json", sourceType: "text", nullable: true },
    { name: "wajib", type: "string", sourceType: "text", nullable: true },
  ],
  primaryKey: ["id"],
  uniqueKeys: [],
  estimatedRows: 0,
} as TableSchema

function profiler(edit: (m: ReturnType<typeof draftMapping>) => void = () => {}, tgt: DbType = "postgresql") {
  const m = draftMapping(src, "postgresql", tgt)
  edit(m)
  const def = pipelineDefinitionSchema.parse({ tables: [m] })
  const c = compilePipeline(def, [src], "postgresql", typeMapperFor(tgt))
  expect(c.errors).toEqual([])
  const t = c.byKey.get("public.t")!
  // kolom target NOT NULL diatur langsung di rencana (pengguna menandainya di tab pemetaan)
  for (const col of t.columns) if (col.source === "wajib") col.nullable = false
  return new TableProfiler(t)
}

const rows = [
  { id: 1, nama: "ani", besar: 5n, harga: "10.50", tgl: new Date("2026-01-02T00:00:00Z"), data: '{"a":1}', wajib: "x" },
  { id: 2, nama: "budi", besar: 3_000_000_000n, harga: "999.99", tgl: new Date("2025-06-01T00:00:00Z"), data: "{rusak", wajib: null },
  { id: 3, nama: "ani", besar: null, harga: "2.5", tgl: null, data: null, wajib: "y" },
  { id: 4, nama: "christina", besar: -7n, harga: "1000.00", tgl: new Date("2027-12-31T00:00:00Z"), data: "[1]", wajib: "z" },
  { id: 5, nama: null, besar: 12n, harga: null, tgl: null, data: null, wajib: "z" },
]

const col = (p: ReturnType<TableProfiler["result"]>, name: string) => p.columns.find((c) => c.source === name)!

describe("profil data", () => {
  it("kosong, unik, duplikat, min/maks, panjang", () => {
    const p = profiler()
    p.add(rows)
    const r = p.result()
    expect(r.rowsRead).toBe(5)
    expect(r.rowsProfiled).toBe(5)
    const nama = col(r, "nama")
    expect(nama).toMatchObject({ nulls: 1, nullPct: 20, distinct: 3, duplicates: 1, min: "ani", max: "christina", maxLength: 9 })
    // bigint dibandingkan sebagai angka, bukan teks
    expect(col(r, "besar")).toMatchObject({ nulls: 1, min: "-7", max: "3000000000", distinct: 4, duplicates: 0 })
    // teks desimal dari kolom numerik dibandingkan sebagai angka ("1000.00" > "999.99")
    expect(col(r, "harga")).toMatchObject({ min: "2.5", max: "1000.00" })
    expect(col(r, "tgl")).toMatchObject({ min: "2025-06-01T00:00:00.000Z", max: "2027-12-31T00:00:00.000Z", nullPct: 40 })
    expect(col(r, "id")).toMatchObject({ nulls: 0, distinct: 5, duplicates: 0, min: "1", max: "5", maxLength: null })
  })

  it("nilai berisiko: panjang teks, jangkauan int32, presisi decimal, JSON rusak, NULL ke NOT NULL", () => {
    const p = profiler()
    p.add(rows)
    const r = p.result()
    expect(col(r, "nama").risky).toBe(1) // "christina" > varchar(5)
    expect(col(r, "nama").riskExamples[0]).toMatch(/9 karakter melebihi panjang kolom 5/)
    expect(col(r, "harga").risky).toBe(1) // 1000.00 > numeric(5,2)
    expect(col(r, "data").risky).toBe(1)
    expect(col(r, "wajib")).toMatchObject({ risky: 1, riskExamples: ["kosong (NULL) ke kolom NOT NULL"] })
    expect(col(r, "besar").risky).toBe(0)

    const q = profiler((m) => {
      m.columns.find((c) => c.source === "besar")!.type = "int32"
    })
    q.add(rows)
    const b = col(q.result(), "besar")
    expect(b.risky).toBe(1)
    expect(b.riskExamples[0]).toMatch(/di luar jangkauan int32/)
  })

  it("tipe native eksplisit: panjang varchar dan presisi number ikut dicek", () => {
    const p = profiler((m) => {
      Object.assign(m.columns.find((c) => c.source === "wajib")!, { type: "string", nativeType: "varchar(1)" })
      Object.assign(m.columns.find((c) => c.source === "besar")!, { type: "decimal", nativeType: "numeric(3,0)" })
    })
    p.add(rows)
    const r = p.result()
    expect(col(r, "wajib").riskExamples).toContain("kosong (NULL) ke kolom NOT NULL")
    expect(col(r, "besar").risky).toBe(1) // 3000000000 > numeric(3,0)
    const q = profiler((m) => {
      Object.assign(m.columns.find((c) => c.source === "nama")!, { type: "text", nativeType: "varchar(3)" })
    })
    q.add(rows)
    expect(col(q.result(), "nama")).toMatchObject({ risky: 2 }) // budi, christina
    expect(col(q.result(), "nama").riskExamples[0]).toMatch(/melebihi panjang kolom 3 \(varchar\(3\)\)/)
  })

  it("target Oracle: teks kosong ke kolom NOT NULL berisiko", () => {
    const p = profiler(() => {}, "oracle")
    p.add([{ id: 1, nama: "a", besar: null, harga: null, tgl: null, data: null, wajib: "" }])
    expect(col(p.result(), "wajib").risky).toBe(1)
  })

  it("prosesor: baris tersaring dan galat dihitung terpisah", () => {
    const p = profiler((m) => {
      m.processors = [{ id: "f", kind: "filter", enabled: true, expression: "id != 3" }]
    })
    p.add(rows)
    const r = p.result()
    expect(r).toMatchObject({ rowsRead: 5, rowsProfiled: 4, filtered: 1, processorErrors: 0 })
    expect(col(r, "nama").duplicates).toBe(0)
  })

  it("JsonNumber dan campuran tipe tidak merusak min/maks", () => {
    const p = profiler()
    p.add([
      { id: 1, nama: null, besar: null, harga: new JsonNumber("12345678901234567890"), tgl: null, data: null, wajib: "a" },
      { id: 2, nama: null, besar: null, harga: "1.5", tgl: null, data: null, wajib: "a" },
    ])
    expect(col(p.result(), "harga")).toMatchObject({ min: "1.5", max: "12345678901234567890" })
  })

  it("viewer: nilai dibuang, jumlah tetap", () => {
    const p = profiler()
    p.add(rows)
    const v = redactProfile(p.result())
    expect(v.valuesHidden).toBe(true)
    for (const c of v.columns) {
      expect(c.min).toBeNull()
      expect(c.max).toBeNull()
      expect(c.riskExamples).toEqual([])
    }
    expect(col(v, "nama")).toMatchObject({ nulls: 1, distinct: 3, duplicates: 1, risky: 1, maxLength: 9 })
  })
})

describe("pesan galat profil", () => {
  it("koneksi putus diterangkan dan disarankan coba lagi, detail driver tetap ada", () => {
    const m = profileErrorMessage(new Error("socket hang up"))
    expect(m).toMatch(/^Gagal membuat profil: kemungkinan gangguan sementara pada koneksi atau database\. Coba lagi/)
    expect(m).toContain("(socket hang up)")
  })
  it("galat sementara tanpa pesan memakai kode, bukan kosong", () => {
    const m = profileErrorMessage(Object.assign(new Error(""), { code: "ECONNRESET" }))
    expect(m).toContain("(ECONNRESET)")
  })
  it("lemparan bukan Error tidak membuat galat baru", () => {
    expect(profileErrorMessage("putus")).toBe("Gagal membuat profil: putus")
    expect(profileErrorMessage(null)).toBe("Gagal membuat profil: galat tidak dikenal")
    expect(() => profileErrorMessage(Object.create(null))).not.toThrow()
  })
  it("viewer: nilai dalam pesan gabungan tetap disamarkan", () => {
    const m = maskRowValues(profileErrorMessage(new Error('Key (id)=(42) nilai "rahasia" socket hang up')))!
    expect(m).not.toContain("rahasia")
    expect(m).not.toContain("(42)")
    expect(m).toMatch(/^Gagal membuat profil: kemungkinan gangguan sementara/)
  })
  it("galat lain tetap apa adanya", () => {
    expect(profileErrorMessage(new Error("Tabel public.x tidak ada"))).toBe("Gagal membuat profil: Tabel public.x tidak ada")
  })
})

describe("pesan galat baca sumber (draf pipeline)", () => {
  it("sesi SQL Server di-KILL saat membaca skema → kalimat sementara dengan aksinya", () => {
    const m = sourceErrorMessage("membaca skema sumber", new Error("Cannot continue the execution because the session is in the kill state."))
    expect(m).toMatch(/^Gagal membaca skema sumber: kemungkinan gangguan sementara pada koneksi atau database\. Coba lagi/)
    expect(m).toContain("kill state")
  })
  it("galat lain apa adanya dengan aksinya", () => {
    expect(sourceErrorMessage("membaca skema sumber", new Error("permission denied for table x"))).toBe("Gagal membaca skema sumber: permission denied for table x")
  })
})
