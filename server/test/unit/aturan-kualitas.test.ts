// Aturan kualitas data (docs/rancangan/aturan-kualitas.md): syarat per tabel dinilai sesudah processor, aksi catat
// saja / Baris gagal / jeda, ambang jumlah dan persen.
import { describe, expect, it } from "vitest"
import type { TableSchema } from "../../src/core/canonical.js"
import { compilePipeline } from "../../src/core/compile.js"
import { draftMapping } from "../../src/core/draft.js"
import { pipelineDefinitionSchema } from "../../src/core/definition.js"
import { compileQualityRules, evaluateQuality, qualityRuleSchema, thresholdReached } from "../../src/core/quality.js"
import { transformEvents } from "../../src/core/transform.js"
import { JobMetrics } from "../../src/engine/support.js"
import { messages } from "../../src/notifications/messages.js"
import { typeMapperFor } from "../../src/pipelines/service.js"
import { countsAcceptable, expectedFor } from "../../src/validation/validator.js"

const src = {
  key: "public.pesanan",
  namespace: "public",
  name: "pesanan",
  kind: "table",
  columns: [
    { name: "id", type: "int32", sourceType: "integer", nullable: false },
    { name: "email", type: "text", sourceType: "text", nullable: true },
    { name: "total", type: "int32", sourceType: "integer", nullable: true },
  ],
  primaryKey: ["id"],
  uniqueKeys: [],
  estimatedRows: 0,
} as TableSchema

const rule = (over: Record<string, unknown>) => qualityRuleSchema.parse({ id: "r", name: "total positif", expression: "total >= 0", ...over })

function compiled(quality?: unknown[], processors: unknown[] = []) {
  const m = { ...draftMapping(src, "postgresql", "postgresql"), processors, ...(quality ? { quality } : {}) }
  const def = pipelineDefinitionSchema.parse({ tables: [m] })
  const c = compilePipeline(def, [src], "postgresql", typeMapperFor("postgresql"))
  return { def, c, t: c.byKey.get("public.pesanan")! }
}

const ins = (id: number, total: number | null, email: string | null = "a@b.id") => ({ op: "insert" as const, tableKey: "public.pesanan", after: { id, email, total } })

describe("aturan kualitas", () => {
  it("pipeline tanpa aturan: definisi tidak mendapat field baru dan tidak ada tahap kualitas", async () => {
    const { def, c, t } = compiled()
    expect("quality" in def.tables[0]).toBe(false)
    expect(t.quality).toEqual([])
    const metrics = new JobMetrics()
    const res = await transformEvents(t, [ins(1, -5)], { phase: "cdc", metrics })
    expect(res.errors).toEqual([])
    expect(res.ops).toHaveLength(1)
    expect(c.errors).toEqual([])
  })

  it("syarat tidak valid ditolak saat disimpan; id ganda jadi galat rencana", () => {
    expect(() => rule({ expression: "total >=" })).toThrow(/Syarat tidak valid/)
    const { c } = compiled([rule({}), rule({})])
    expect(c.errors.map((e) => e.message)).toContain("ID aturan kualitas ganda: r")
  })

  it("kolom yang tidak ada di tabel sumber jadi galat rencana; kolom turunan processor boleh", () => {
    // cek terpasang: salah ketik nama kolom lolos Cek rencana lalu menolak seluruh tabel ke Baris gagal
    const { c } = compiled([rule({ expression: "kolom_tidak_ada > 0 && total >= 0" })])
    expect(c.errors.map((e) => e.message)).toEqual(['Aturan kualitas "total positif": kolom kolom_tidak_ada tidak ada di tabel public.pesanan sesudah processor'])
    const ok = compiled([rule({ expression: "besar == true && total >= 0" })], [
      { id: "s", kind: "set", enabled: true, field: "besar", expression: "total > 100" },
    ])
    expect(ok.c.errors).toEqual([])
  })

  it("aturan dicek terhadap kolom sesudah processor: rename dan remove menghilangkan nama lama", () => {
    // cek terpasang ulang: rename total -> jumlah, syarat pada total lolos Cek rencana lalu menolak seluruh tabel
    const msg = (c: { errors: { message: string }[] }) => c.errors.map((e) => e.message)
    const rename = [{ id: "r1", kind: "rename", enabled: true, renames: [{ from: "total", to: "jumlah" }] }]
    expect(msg(compiled([rule({ expression: "total >= 0" })], rename).c)).toEqual([
      'Aturan kualitas "total positif": kolom total tidak ada di tabel public.pesanan sesudah processor',
    ])
    expect(compiled([rule({ expression: "jumlah >= 0" })], rename).c.errors).toEqual([])
    const remove = [{ id: "x", kind: "remove", enabled: true, fields: ["email"] }]
    expect(msg(compiled([rule({ expression: "email != null" })], remove).c)).toHaveLength(1)
    // processor yang dimatikan tidak berpengaruh
    expect(compiled([rule({ expression: "email != null" })], [{ ...remove[0], enabled: false }]).c.errors).toEqual([])
  })

  it("validasi: baris yang ditolak aturan (Baris gagal / jeda) tidak diharapkan di target; catat saja tetap diharapkan", () => {
    // cek terpasang: validasi penuh melaporkan baris yang sengaja ditolak aturan sebagai "tidak ada di target"
    for (const action of ["reject", "pause"]) {
      const { t } = compiled([rule({ action })])
      expect(expectedFor(t, { id: 1, email: "a@b.id", total: -5 })).toBeNull()
      expect(expectedFor(t, { id: 2, email: "a@b.id", total: 5 })).toMatchObject({ id: 2, total: 5 })
    }
    const { t } = compiled([rule({ action: "log" })])
    expect(expectedFor(t, { id: 1, email: "a@b.id", total: -5 })).toMatchObject({ id: 1, total: -5 })
  })

  it("validasi jumlah: aturan penolak hanya membolehkan target lebih sedikit, tidak lebih banyak", () => {
    // review: selisih ke dua arah ikut diterima, jadi target 105 vs sumber 100 lolos diam-diam
    const reject = { filter: false, rejects: true }
    expect(countsAcceptable(100, 100, reject)).toBe(true)
    expect(countsAcceptable(100, 95, reject)).toBe(true)
    expect(countsAcceptable(100, 105, reject)).toBe(false)
    expect(countsAcceptable(100, 95, { filter: false, rejects: false })).toBe(false)
    // filter: perilaku lama dipertahankan
    expect(countsAcceptable(100, 105, { filter: true, rejects: false })).toBe(true)
  })

  it("catat saja: baris tetap ditulis, pelanggaran dihitung", async () => {
    const { t } = compiled([rule({ action: "log" })])
    const metrics = new JobMetrics()
    const res = await transformEvents(t, [ins(1, 5), ins(2, -1), ins(3, null)], { phase: "cdc", metrics })
    expect(res.errors).toEqual([])
    expect(res.ops).toHaveLength(3)
    expect(metrics.stage("public.pesanan", "kualitas:r")).toMatchObject({ in: 3, errors: 2 }) // null >= 0 bukan benar
  })

  it("Baris gagal / jeda: baris melanggar tidak ditulis, pesan tanpa nilai; delete tidak dinilai", async () => {
    for (const action of ["reject", "pause"]) {
      const { t } = compiled([rule({ action, name: "email wajib", expression: "email != null && length(email) > 3" })])
      const metrics = new JobMetrics()
      const res = await transformEvents(
        t,
        [ins(1, 1), ins(2, 1, null), ins(3, 1, "x"), { op: "delete", tableKey: "public.pesanan", before: { id: 9 }, key: { id: 9 } } as any],
        { phase: "cdc", metrics }
      )
      expect(res.errors.map((e) => [e.eventIndex, e.stage, e.message])).toEqual([
        [1, "kualitas", 'Aturan kualitas "email wajib" dilanggar'],
        [2, "kualitas", 'Aturan kualitas "email wajib" dilanggar'],
      ])
      expect(res.ops.map((o) => o.eventIndex)).toEqual([0, 3])
      expect(metrics.stage("public.pesanan", "kualitas:r")).toMatchObject({ in: 3, errors: 2 })
    }
  })

  it("dinilai sesudah processor (kolom turunan) dan baris tersaring tidak dinilai", async () => {
    const { t } = compiled(
      [rule({ action: "reject", expression: "besar == true" })],
      [
        { id: "f", kind: "filter", enabled: true, expression: "id != 3" },
        { id: "s", kind: "set", enabled: true, field: "besar", expression: "total > 100" },
      ]
    )
    const metrics = new JobMetrics()
    const res = await transformEvents(t, [ins(1, 500), ins(2, 5), ins(3, 5)], { phase: "snapshot", metrics })
    expect(res.errors.map((e) => e.eventIndex)).toEqual([1])
    expect(metrics.stage("public.pesanan", "kualitas:r")).toMatchObject({ in: 2, errors: 1 })
  })

  it("galat saat menilai dihitung melanggar, dengan pesannya", () => {
    const [r] = compileQualityRules([rule({ action: "reject", expression: "left(email, email) != ''" })])
    const c = { in: 0, errors: 0 }
    const msg = evaluateQuality([r], { id: 1, email: "abc" }, () => c)
    expect(c).toEqual({ in: 1, errors: 1 })
    expect(msg).toMatch(/dilanggar \(syarat gagal dinilai: .+\)/)
  })

  it("ambang: jumlah, persen dengan minimal baris", () => {
    expect(thresholdReached({ thresholdCount: 1, minRows: 100 }, { in: 1, errors: 1 })).toBe(true)
    expect(thresholdReached({ thresholdCount: 5, minRows: 100 }, { in: 100, errors: 4 })).toBe(false)
    const pct = { thresholdCount: 1, thresholdPercent: 10, minRows: 100 }
    expect(thresholdReached(pct, { in: 50, errors: 40 })).toBe(false) // belum 100 baris
    expect(thresholdReached(pct, { in: 200, errors: 19 })).toBe(false)
    expect(thresholdReached(pct, { in: 200, errors: 20 })).toBe(true)
  })

  it("notifikasi: nama aturan, jumlah, persen; tanpa nilai baris", () => {
    const e = messages.qualityViolated({ id: "j", name: "job A", mode: "snapshot_cdc" }, "public.pesanan", { id: "r", name: "email wajib", action: "pause" }, 200, 30, true)
    expect(e).toMatchObject({ kind: "quality.violated", severity: "critical", data: { rule: "r", table: "public.pesanan", evaluated: 200, violated: 30 } })
    expect(e.title).toContain("job dijeda")
    expect(e.body).toContain("30 dari 200 baris (15%)")
  })
})
