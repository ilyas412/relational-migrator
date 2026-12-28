// Kebijakan password: server dan form web memberi hasil yang sama.
import { describe, expect, it } from "vitest"
import { passwordProblem } from "../../src/security/passwords.js"
import { passwordHint } from "../../../lib/password.js"

const who = { email: "budi.santoso@contoh.id", name: "Budi Santoso" }
const cases: [string, typeof who | undefined, string | null][] = [
  ["pendek1", undefined, "Password minimal 10 karakter"],
  ["hanyahurufsaja", undefined, "Password harus berisi huruf dan angka"],
  ["Password2026!", undefined, "Password terlalu umum, mudah ditebak"],
  ["123admin4567", undefined, "Password terlalu umum, mudah ditebak"],
  ["qwerty123456", undefined, "Password terlalu umum, mudah ditebak"],
  ["xbudi.santoso1", who, "Password tidak boleh memuat email atau nama"],
  ["Santoso20261", who, "Password tidak boleh memuat email atau nama"],
  ["BUDI99887766", who, "Password tidak boleh memuat email atau nama"],
  ["kopi-pagi-2026", who, null],
  ["rahasia12345", { email: "admin@test.id", name: "Admin" }, null], // dipakai tes integrasi
  ["adminpanel2026", undefined, null], // kata umum hanya ditolak bila itu satu-satunya isi huruf
  ["Bo2026abcdefg", { email: "bo@x.id", name: "Bo" }, null], // nama < 4 huruf tidak diperiksa
]

describe("kebijakan password", () => {
  it.each(cases)("%s", (pw, w, expected) => {
    expect(passwordProblem(pw, w)).toBe(expected)
    expect(passwordHint(pw, w)).toBe(expected)
  })
})
