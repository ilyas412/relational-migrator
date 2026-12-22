import { describe, expect, it } from "vitest"
import { HIDDEN, maskRowValues, redactErrorRecord, redactLog, redactValidationResults } from "../../src/security/row-values.js"

const SECRET = "3174012345678901"

describe("maskRowValues: nilai disamarkan, nama objek tetap", () => {
  const cases: [string, string, string[]][] = [
    ["PostgreSQL not-null", `null value in column "nama" of relation "pelanggan" violates not-null constraint. Failing row contains (7, ${SECRET}, null).`, ['column "nama"', 'relation "pelanggan"']],
    ["PostgreSQL unik", `duplicate key value violates unique constraint "pelanggan_ktp_key". Key (ktp)=(${SECRET}) already exists.`, ['constraint "pelanggan_ktp_key"', "Key (ktp)="]],
    ["PostgreSQL tipe", `invalid input syntax for type integer: "${SECRET}"`, ["type integer"]],
    ["MySQL duplikat", `Duplicate entry '${SECRET}' for key 'pelanggan.ktp'`, ["for key 'pelanggan.ktp'"]],
    ["MySQL nilai salah", `Incorrect integer value: '${SECRET}' for column 'umur' at row 1`, ["column 'umur'"]],
    ["SQL Server duplikat", `Violation of UNIQUE KEY constraint 'UQ_ktp'. Cannot insert duplicate key in object 'dbo.pelanggan'. The duplicate key value is (${SECRET}).`, ["constraint 'UQ_ktp'", "object 'dbo.pelanggan'"]],
    ["SQL Server terpotong", `String or binary data would be truncated in table 'rm.dbo.pelanggan', column 'ktp'. Truncated value: '${SECRET}'.`, ["column 'ktp'"]],
    ["MongoDB dup key", `E11000 duplicate key error collection: rm.pelanggan index: ktp_1 dup key: { ktp: "${SECRET}" }`, ["index: ktp_1"]],
    ["konversi aplikasi", `Bukan bilangan bulat: "${SECRET}"`, ["Bukan bilangan bulat"]],
    ["tanggal aplikasi", `Tanggal/waktu tidak valid: "${SECRET}"`, ["Tanggal/waktu tidak valid"]],
  ]
  for (const [name, input, kept] of cases) {
    it(name, () => {
      const out = maskRowValues(input)!
      expect(out).not.toContain(SECRET)
      expect(out).toContain(HIDDEN)
      for (const k of kept) expect(out).toContain(k)
    })
  }
  it("pesan tanpa nilai tidak berubah", () => {
    const s = "ORA-12899: value too large for column RM_X.PELANGGAN.KTP (actual: 20, maximum: 16)"
    expect(maskRowValues(s)).toBe(s)
    expect(maskRowValues(null)).toBeNull()
  })
})

describe("redaksi bentuk respons", () => {
  it("error record: payload dibuang, pesan tersamar", () => {
    const r = redactErrorRecord({ id: 1, payload: { ktp: SECRET }, error: `Bukan angka: "${SECRET}"`, stage: "transform" })
    expect(r.payload).toBeNull()
    expect(JSON.stringify(r)).not.toContain(SECRET)
    expect(r.stage).toBe("transform")
    expect(r.valuesHidden).toBe(true)
  })
  it("hasil validasi: kunci dan nilai contoh dibuang, jumlah dan kolom tetap", () => {
    const out = redactValidationResults([
      { table: "public.t", status: "failed", mismatched: 1, examples: [{ key: { id: SECRET }, column: "nama", expected: SECRET, actual: "lain", problem: "Nilai berbeda" }] },
    ]) as any[]
    expect(JSON.stringify(out)).not.toContain(SECRET)
    expect(out[0].mismatched).toBe(1)
    expect(out[0].examples[0]).toEqual({ column: "nama", problem: "Nilai berbeda", key: HIDDEN })
  })
  it("log: teks di detail bertingkat tersamar, angka tetap", () => {
    const l = redactLog({ message: `1 baris gagal`, details: { error: `Failing row contains (${SECRET})`, n: 3, nested: [{ m: `'${SECRET}'` }] } })
    expect(JSON.stringify(l)).not.toContain(SECRET)
    expect((l.details as any).n).toBe(3)
  })
  it("menyamarkan nilai tanpa kutip di pesan konversi aplikasi", () => {
    for (const m of [
      "kolom v: Nilai 3174099988877766 di luar jangkauan int32",
      "Nilai 12345.678 melebihi presisi decimal(5,2)",
      "Nilai 99999999999999999999 tidak bisa disimpan sebagai desimal",
      "Nilai 7 bukan boolean (hanya 0 atau 1)",
      "Bukan bilangan bulat: 3.5",
    ]) {
      const out = maskRowValues(m)!
      expect(out).toContain(HIDDEN)
      expect(out).not.toMatch(/3174099988877766|12345\.678|99999999999999999999|Nilai 7 |: 3\.5/)
    }
    expect(maskRowValues("Nilai 3174099988877766 di luar jangkauan int32")).toBe(`Nilai ${HIDDEN} di luar jangkauan int32`)
    // tipe dan presisi kolom tetap terlihat
    expect(maskRowValues("Nilai 1.5 melebihi presisi decimal(5,2)")).toContain("decimal(5,2)")
  })
})
