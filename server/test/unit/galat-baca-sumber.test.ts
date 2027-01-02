// Draf pipeline: hanya galat dari konektor sumber (sesi di-KILL, koneksi putus, tanpa hak) yang jadi 400; galat lain
// (koneksi dihapus → 404, DB metadata aplikasi mati → 500 yang tercatat di log) tetap seperti semula.
import { describe, expect, it } from "vitest"
import { isSourceReadError, markSourceRead } from "../../src/connections/source-error.js"
import { isTransientError } from "../../src/connectors/registry.js"
import { schemaReadHttpError } from "../../src/pipelines/service.js"
import { HttpError, notFound } from "../../src/http/errors.js"

describe("galat baca sumber", () => {
  it("galat konektor ditandai tanpa mengubah pesan, kode, atau sifat sementaranya", () => {
    const raw = Object.assign(new Error("Cannot continue the execution because the session is in the kill state."), { code: "EREQUEST" })
    const marked = markSourceRead(raw)
    expect(marked).toBe(raw)
    expect(isSourceReadError(marked)).toBe(true)
    expect((marked as { code?: string }).code).toBe("EREQUEST")
    expect(isTransientError(marked)).toBe(true)
    expect(isSourceReadError(new Error("x"))).toBe(false)
    expect(isSourceReadError(null)).toBe(false)
    expect(markSourceRead("teks")).toBe("teks")
    expect(isSourceReadError(markSourceRead(Object.freeze(new Error("x"))))).toBe(false) // beku: tetap 500 seperti dulu
  })
  it("rute draf: galat sumber → 400 dengan pesan; lainnya tidak diubah", () => {
    const e = schemaReadHttpError(markSourceRead(new Error("Cannot continue the execution because the session is in the kill state.")))
    expect(e).toBeInstanceOf(HttpError)
    expect(e?.status).toBe(400)
    expect(e?.message).toMatch(/^Gagal membaca skema sumber: kemungkinan gangguan sementara/)
    expect(schemaReadHttpError(notFound("Koneksi tidak ditemukan"))).toBeNull()
    expect(schemaReadHttpError(new Error("connect ECONNREFUSED 127.0.0.1:5432"))).toBeNull() // DB metadata: tetap 500
  })
})
