// Usulan Testing (uji tabel-baru-cdc e9507f7): API menerima newTables.mode "auto" untuk job CDC saja lalu diam-diam
// memperlakukannya sebagai "beri tahu". Sekarang ditolak saat job dibuat atau pengaturannya diubah.
import { describe, expect, it } from "vitest"
import { newTablesProblem } from "../../src/core/definition.js"
import { jobSettingsPatchSchema } from "../../src/core/definition.js"
import { parseSettingsPatch } from "../../src/jobs/settings-patch.js"

describe("newTablesProblem", () => {
  it("auto untuk job CDC saja ditolak dengan pesan yang menyebut Snapshot + CDC", () => {
    expect(newTablesProblem("cdc", { mode: "auto" })).toMatch(/Tambahkan otomatis butuh mode Snapshot \+ CDC/)
  })
  it("mode lain dan kombinasi lain diterima", () => {
    expect(newTablesProblem("snapshot_cdc", { mode: "auto" })).toBeNull()
    expect(newTablesProblem("cdc", { mode: "notify" })).toBeNull()
    expect(newTablesProblem("cdc", { mode: "ignore" })).toBeNull()
    expect(newTablesProblem("cdc", undefined)).toBeNull()
    expect(newTablesProblem("snapshot", { mode: "auto" })).toBeNull() // snapshot tidak memakai pengaturan ini
  })
})

// gagal/tabel-baru-auto-cdc Temuan 1: partial() di zod 4 tetap mengisi bawaan, jadi PATCH sebagian menimpa pengaturan lain
describe("PATCH pengaturan sebagian", () => {
  it("hanya kunci yang dikirim yang berubah; pengaturan lain (termasuk newTables auto) tetap", () => {
    const stored = { batchSize: 100, tableParallelism: 6, maxRetries: 9, autoValidate: "none", newTables: { mode: "auto", patterns: ["app_*"] } }
    const patch = jobSettingsPatchSchema.parse({ batchSize: 700 })
    expect(patch).toEqual({ batchSize: 700 })
    const merged = parseSettingsPatch(stored, patch)
    expect(merged).toMatchObject({ batchSize: 700, tableParallelism: 6, maxRetries: 9, autoValidate: "none" })
    expect(merged.newTables).toEqual({ mode: "auto", patterns: ["app_*"] })
  })
  it("galat gabungan menyebut kolomnya (400 'Data tidak valid: settings.batchSize …'), bukan pesan umum", () => {
    expect(() => parseSettingsPatch({ batchSize: 100 }, { batchSize: -1 })).toThrow(/Data tidak valid: settings\.batchSize/)
    expect(parseSettingsPatch({ maxRetries: 9 }, { batchSize: 700 })).toMatchObject({ batchSize: 700, maxRetries: 9 })
  })
  it("nilai tidak valid tetap ditolak", () => {
    expect(() => parseSettingsPatch({}, jobSettingsPatchSchema.parse({ batchSize: -1 }))).toThrow()
    expect(() => parseSettingsPatch({}, jobSettingsPatchSchema.parse({ batchSize: "x" }))).toThrow()
    expect(() => parseSettingsPatch({}, jobSettingsPatchSchema.parse({ newTables: { mode: "semua" } }))).toThrow()
  })
})
