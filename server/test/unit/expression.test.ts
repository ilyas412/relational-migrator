import { describe, expect, it } from "vitest"
import { compileExpression, expressionProblem } from "../../src/core/expression.js"
import { compileProcessor, maskValue } from "../../src/core/processors.js"
import { Int32, Decimal128 } from "bson"

const ev = (src: string, rec: Record<string, unknown> = {}) => compileExpression(src).evaluate(rec)

describe("expression language", () => {
  it("arithmetic and precedence", () => {
    expect(ev("1 + 2 * 3")).toBe(7)
    expect(ev("(1 + 2) * 3")).toBe(9)
    expect(ev("-2 * 3")).toBe(-6)
    expect(ev("10 % 4")).toBe(2)
    expect(ev("2 > 1 && 3 > 2 || false")).toBe(true)
    expect(ev("true ? 'a' : 'b'")).toBe("a")
    expect(ev("null ?? 'x'")).toBe("x")
  })
  it("fields, nested paths and backticks", () => {
    const rec = { total: 150, address: { city: "Bandung" }, "nama lengkap": "Siti", n: new Int32(5) }
    expect(ev("total > 100", rec)).toBe(true)
    expect(ev("address.city == 'Bandung'", rec)).toBe(true)
    expect(ev("upper(`nama lengkap`)", rec)).toBe("SITI")
    expect(ev("n * 2", rec)).toBe(10)
    expect(ev("missing", rec)).toBe(null)
    expect(ev("missing.deep.path", rec)).toBe(null)
  })
  it("comparisons are type aware", () => {
    expect(ev("x == 5", { x: 5n })).toBe(true)
    expect(ev("x == '5'", { x: 5 })).toBe(true)
    expect(ev("x > 1", { x: Decimal128.fromString("1.5") })).toBe(true)
    expect(ev("x == null", { x: null })).toBe(true)
    expect(ev("x != null", { x: 0 })).toBe(true)
    expect(ev("big + 1", { big: 9007199254740993n })).toBe(9007199254740994n)
    expect(ev("big * 2", { big: 2n })).toBe(4n)
    expect(ev("big + 0.5", { big: 2n })).toBe(2.5)
  })
  it("in / not in", () => {
    expect(ev("c in ['ID', 'SG']", { c: "ID" })).toBe(true)
    expect(ev("c not in ['ID', 'SG']", { c: "ID" })).toBe(false)
    expect(ev("'ab' in 'xabc'")).toBe(true)
  })
  it("functions", () => {
    expect(ev("concat(a, ' ', b)", { a: "Budi", b: "Santoso" })).toBe("Budi Santoso")
    expect(ev("coalesce(a, b, 'z')", { a: null, b: "y" })).toBe("y")
    expect(ev("substring('abcdef', 1, 3)")).toBe("bcd")
    expect(ev("round(2.345, 2)")).toBe(2.35)
    expect(ev("round(-2.5)")).toBe(-3)
    expect(ev("lpad('7', 3, '0')")).toBe("007")
    expect(ev("regexReplace('a1b22', '[0-9]+', '#')")).toBe("a#b#")
    expect(ev("year('2024-02-03')")).toBe(2024)
    expect(ev("length(split('a,b,c', ','))")).toBe(3)
    expect(ev("sha256('x')")).toHaveLength(64)
    expect(ev("upper(null)")).toBe(null)
  })
  it("rejects unsafe or invalid input", () => {
    expect(expressionProblem("constructor('x')")).toMatch(/Fungsi tidak dikenal/)
    expect(expressionProblem("a +")).toBeTruthy()
    expect(expressionProblem("'unterminated")).toMatch(/tidak ditutup/)
    expect(expressionProblem("a ; b")).toMatch(/Karakter tidak dikenal/)
    expect(ev("__proto__", {})).toBe(null)
    expect(ev("constructor", {})).toBe(null)
    expect(() => ev("1 / 0")).toThrow(/nol/)
  })
})

describe("processors", () => {
  it("filter drops records", () => {
    const p = compileProcessor({ id: "f", kind: "filter", enabled: true, expression: "status == 'active'" })
    expect(p.apply({ status: "active" })).toEqual({ status: "active" })
    expect(p.apply({ status: "inactive" })).toBe(null)
  })
  it("set, default, rename, remove", () => {
    const set = compileProcessor({ id: "s", kind: "set", enabled: true, field: "full", expression: "concat(a, b)" })
    expect(set.apply({ a: "x", b: "y" })).toEqual({ a: "x", b: "y", full: "xy" })
    const def = compileProcessor({ id: "d", kind: "default", enabled: true, field: "x", expression: "'n/a'" })
    expect(def.apply({ x: null })).toEqual({ x: "n/a" })
    expect(def.apply({ x: 1 })).toEqual({ x: 1 })
    const ren = compileProcessor({ id: "r", kind: "rename", enabled: true, renames: [{ from: "a.b", to: "ab" }] })
    expect(ren.apply({ a: { b: 1, c: 2 } })).toEqual({ a: { c: 2 }, ab: 1 })
    const rem = compileProcessor({ id: "x", kind: "remove", enabled: true, fields: ["secret", "n.deep"] })
    expect(rem.apply({ secret: 1, keep: 2, n: { deep: 3, other: 4 } })).toEqual({ keep: 2, n: { other: 4 } })
  })
  it("does not mutate the input record", () => {
    const input = { a: { b: 1 } }
    const p = compileProcessor({ id: "s", kind: "set", enabled: true, field: "a.b", expression: "2" })
    const out = p.apply(input)
    expect(input.a.b).toBe(1)
    expect(out).toEqual({ a: { b: 2 } })
  })
  it("mask modes", () => {
    expect(maskValue("1234567890", "partial", 0, 4, "*")).toBe("******7890")
    expect(maskValue("budi@mail.com", "email", 0, 0, "*")).toBe("b***@mail.com")
    expect(maskValue("abc", "full", 0, 0, "#")).toBe("###")
    expect(maskValue(null, "full", 0, 0, "*")).toBe(null)
    expect(maskValue("x", "hash", 0, 0, "*")).toHaveLength(64)
  })
  it("replace, convert, lookup, flatten, parseJson", () => {
    const rep = compileProcessor({ id: "r", kind: "replace", enabled: true, field: "p", find: "-", replacement: "", regex: false, ignoreCase: false })
    expect(rep.apply({ p: "0812-3456-789" })).toEqual({ p: "08123456789" })
    const repRe = compileProcessor({ id: "r2", kind: "replace", enabled: true, field: "p", find: "^0", replacement: "+62", regex: true, ignoreCase: false })
    expect(repRe.apply({ p: "0812" })).toEqual({ p: "+62812" })
    const repDollar = compileProcessor({ id: "r3", kind: "replace", enabled: true, field: "p", find: "USD", replacement: "$", regex: false, ignoreCase: false })
    expect(repDollar.apply({ p: "10 USD" })).toEqual({ p: "10 $" })
    const conv = compileProcessor({ id: "c", kind: "convert", enabled: true, field: "n", to: "int32" })
    expect(conv.apply({ n: "12" })).toEqual({ n: 12 })
    expect(() => conv.apply({ n: "x" })).toThrow()
    const lk = compileProcessor({
      id: "l",
      kind: "lookup",
      enabled: true,
      field: "code",
      targetField: "name",
      entries: [{ key: "ID", value: "Indonesia" }],
      fallback: "null",
    })
    expect(lk.apply({ code: "ID" })).toEqual({ code: "ID", name: "Indonesia" })
    expect(lk.apply({ code: "XX" })).toEqual({ code: "XX", name: null })
    const fl = compileProcessor({ id: "fl", kind: "flatten", enabled: true, field: "addr", separator: "_", removeOriginal: true })
    expect(fl.apply({ id: 1, addr: { city: "A", geo: { lat: 1 } } })).toEqual({ id: 1, addr_city: "A", addr_geo_lat: 1 })
    const pj = compileProcessor({ id: "pj", kind: "parseJson", enabled: true, field: "j" })
    expect(pj.apply({ j: '{"a":1}' })).toEqual({ j: { a: 1 } })
  })
})
