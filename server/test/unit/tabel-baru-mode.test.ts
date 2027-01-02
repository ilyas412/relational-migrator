// Usulan Testing (uji tabel-baru-cdc e9507f7): API menerima newTables.mode "auto" untuk job CDC saja lalu diam-diam
// memperlakukannya sebagai "beri tahu". Sekarang ditolak saat job dibuat atau pengaturannya diubah.
import { describe, expect, it } from "vitest"
import { newTablesProblem } from "../../src/core/definition.js"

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
