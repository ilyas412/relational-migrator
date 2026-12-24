import { describe, expect, it } from "vitest"
import { JsonNumber, normalizeNumeral, parseJsonLossless } from "../../src/core/json.js"
import { normalizeForCompare, toPlainJson } from "../../src/core/canonical.js"

describe("lossless JSON numbers (QA Q9)", () => {
  it("keeps digits a double loses and writes them back unchanged", () => {
    const v = parseJsonLossless('{"a":12345678901234567890,"z":1.10,"n":5,"f":0.5,"d":0.12345678901234567891}') as Record<string, unknown>
    expect(v.a).toBeInstanceOf(JsonNumber)
    expect(v.n).toBe(5)
    expect(v.f).toBe(0.5)
    expect(JSON.stringify(v)).toBe('{"a":12345678901234567890,"z":1.10,"n":5,"f":0.5,"d":0.12345678901234567891}')
  })
  it("normalizes numerals to their exact decimal value", () => {
    expect(normalizeNumeral("1.10")).toBe("1.1")
    expect(normalizeNumeral("1.1e0")).toBe("1.1")
    expect(normalizeNumeral("12345678901234567890")).toBe("12345678901234567890")
    expect(normalizeNumeral("1e3")).toBe("1000")
    expect(normalizeNumeral("0.00120")).toBe("0.0012")
    expect(normalizeNumeral("-0")).toBe("0")
    expect(normalizeNumeral("-1.5E-3")).toBe("-0.0015")
    expect(normalizeNumeral("100")).toBe("100")
    expect(normalizeNumeral("0")).toBe("0")
  })
  it("compares by exact value: 1.10 equals 1.1, a rounded big number does not", () => {
    const a = parseJsonLossless('{"a":12345678901234567890,"z":1.10}')
    expect(normalizeForCompare(a, "json")).toBe(normalizeForCompare('{"z":1.1,"a":12345678901234567890}', "json"))
    expect(normalizeForCompare(a, "json")).not.toBe(normalizeForCompare('{"a":12345678901234567000,"z":1.1}', "json"))
  })
  it("big integers stay numbers in plain JSON", () => {
    expect(JSON.stringify(toPlainJson({ a: 12345678901234567890n }))).toBe('{"a":12345678901234567890}')
  })
})
