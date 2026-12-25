// QA B2/A5: values PostgreSQL → PostgreSQL that arrived in another form (see qa-bentuk-nilai.test.ts).
import { describe, expect, it } from "vitest"
import { coerce, normalizeForCompare, stableStringify, toPlainJson } from "../../src/core/canonical.js"
import { pgSameType } from "../../src/core/compile.js"
import { JSON_NULL, JsonNumber, isJsonNull, parseJsonColumn, rawJsonText } from "../../src/core/json.js"
import { decodeStorable, encodeStorable } from "../../src/core/serde.js"
import { toPgParam } from "../../src/connectors/postgres/connector.js"
import { toMysqlParam } from "../../src/connectors/mysql/types.js"
import { toOracleBind } from "../../src/connectors/oracle/types.js"
import { toSqlServerBind } from "../../src/connectors/sqlserver/types.js"
import { toBson } from "../../src/connectors/mongodb/types.js"

describe("JSON null is a value, not SQL NULL", () => {
  it("a JSON column holding null reads as JSON_NULL; coerce keeps it; every relational target writes the text null", () => {
    expect(parseJsonColumn("null")).toBe(JSON_NULL)
    expect(parseJsonColumn(" null ")).toBe(JSON_NULL)
    expect(coerce("null", "json")).toBe(JSON_NULL)
    expect(coerce(JSON_NULL, "json")).toBe(JSON_NULL)
    expect(JSON.stringify(toPlainJson(JSON_NULL))).toBe("null")
    expect(toPgParam(JSON_NULL, "json")).toBe("null")
    expect(toMysqlParam(JSON_NULL, "json")).toBe("null")
    expect(toSqlServerBind(JSON_NULL, "json")).toBe("null")
    expect(toOracleBind(JSON_NULL, "json")).toBe("null")
    expect(coerce(JSON_NULL, "text")).toBe("null")
  })
  it("MongoDB has one null for both", () => {
    expect(toBson(JSON_NULL, "json")).toBeNull()
  })
  it("compares equal to null (MongoDB cannot tell them apart); nested nulls stay ordinary", () => {
    expect(stableStringify(JSON_NULL)).toBe("null")
    expect(normalizeForCompare(JSON_NULL, "json")).toBe(normalizeForCompare(parseJsonColumn("null"), "json"))
    expect(parseJsonColumn('{"a":null}')).toEqual({ a: null })
  })
  it("survives the metadata round trip (error records, retries), as do exact JSON numbers", () => {
    expect(isJsonNull(decodeStorable(JSON.parse(JSON.stringify(encodeStorable(JSON_NULL)))))).toBe(true)
    const n = decodeStorable(JSON.parse(JSON.stringify(encodeStorable({ x: new JsonNumber("12345678901234567890") })))) as { x: unknown }
    expect(n.x).toBeInstanceOf(JsonNumber)
    expect(String(n.x)).toBe("12345678901234567890")
  })
})

describe("json keeps its own text", () => {
  it("the parsed value carries the exact text, hidden from processors; written as text it is that text", () => {
    const text = '{"b":1, "a":2, "a":3}'
    const v = parseJsonColumn(text)
    expect(v).toEqual({ b: 1, a: 3 })
    expect(Object.keys(v as object)).toEqual(["b", "a"])
    expect(rawJsonText(v)).toBe(text)
    expect(coerce(v, "text")).toBe(text)
    expect(rawJsonText(parseJsonColumn(" [ 1 ,2 ] "))).toBe(" [ 1 ,2 ] ")
    // a copy made by a processor is a new value: written normally
    expect(coerce({ ...(v as object) }, "text")).toBe('{"b":1,"a":3}')
  })
})

describe("numeric keeps its scale; -0 keeps its sign", () => {
  it("decimal text keeps its fraction digits; comparison still by value", () => {
    expect(coerce("1.50", "decimal")).toBe("1.50")
    expect(coerce("0.00", "decimal")).toBe("0.00")
    expect(coerce("-0.00", "decimal")).toBe("0.00")
    expect(coerce("007.10", "decimal")).toBe("7.10")
    expect(coerce("1.5e1", "decimal")).toBe("15")
    expect(coerce("1.505", "decimal", { precision: 10, scale: 2 })).toBe("1.51")
    expect(coerce(1.5, "decimal")).toBe("1.5")
    expect(normalizeForCompare("1.50", "decimal")).toBe(normalizeForCompare("1.5", "decimal"))
  })
  it("every relational target is sent -0 in a form it keeps", () => {
    expect(Object.is(coerce("-0", "float64"), -0)).toBe(true)
    expect(toPgParam(-0, "float64")).toBe("-0")
    expect(toPgParam(0, "float64")).toBe(0)
    expect(toMysqlParam(-0, "float64")).toBe("-0")
    expect(Object.is(toSqlServerBind(-0, "float64"), -0)).toBe(true) // bound as text by the connector
    expect(encodeStorable(-0)).toEqual({ $rm: "number", v: "-0" })
    expect(Object.is(decodeStorable({ $rm: "number", v: "-0" }), -0)).toBe(true)
  })
})

describe("PostgreSQL → PostgreSQL keeps built-in types the canonical model does not hold", () => {
  it.each([
    ["json", "text", "json"],
    ["inet", "text", "inet"],
    ["cidr", "text", "cidr"],
    ["character(5)", "string", "character(5)"],
    ["interval", "text", "interval"],
    ["interval day to second(3)", "text", "interval day to second(3)"],
    ["bit(3)", "text", "bit(3)"],
    ["bit varying", "text", "bit varying"],
    ["tstzrange", "text", "tstzrange"],
    ["time with time zone", "text", "timetz(6)"],
  ])("%s", (sourceType, type, nativeType) => {
    expect(pgSameType({ sourceType, type: type === "string" ? "string" : "text", length: 5 })).toEqual({ type, nativeType })
  })
  it.each(["jsonb", "text", "numeric", "mood", "inet[]", "geometry", "hstore", "money"])("%s stays as before", (sourceType) => {
    expect(pgSameType({ sourceType, type: "text" })).toBeNull()
  })
})
