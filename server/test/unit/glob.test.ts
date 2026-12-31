import { describe, expect, it } from "vitest"
import { globMatch } from "../../src/core/glob.js"

describe("globMatch", () => {
  it("cocok seperti glob biasa, tanpa beda huruf besar/kecil", () => {
    expect(globMatch("*", "apa_saja")).toBe(true)
    expect(globMatch("log_*", "LOG_2026")).toBe(true)
    expect(globMatch("log_*", "xlog_2026")).toBe(false)
    expect(globMatch("t?_a", "t1_a")).toBe(true)
    expect(globMatch("t?_a", "t12_a")).toBe(false)
    expect(globMatch("*_arsip", "kt_logs_arsip")).toBe(true)
    expect(globMatch("a*b*c", "aXXbYYc")).toBe(true)
    expect(globMatch("a*b*c", "aXXbYY")).toBe(false)
    expect(globMatch("public.*", "public.orders")).toBe(true)
    expect(globMatch("a.b", "aXb")).toBe(false) // a dot is literal
    expect(globMatch("", "")).toBe(true)
    expect(globMatch("**", "")).toBe(true)
  })

  it("pola banyak bintang pada nama panjang tetap cepat", () => {
    const pattern = "*a".repeat(30) + "*b"
    const name = "a".repeat(5_000)
    const t = performance.now()
    expect(globMatch(pattern, name)).toBe(false)
    expect(performance.now() - t).toBeLessThan(500)
  })
})
