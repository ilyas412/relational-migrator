import { describe, expect, it } from "vitest"
import { Decimal128, Int32, Long, ObjectId, UUID, Double } from "bson"
import {
  coerce,
  normalizeDecimalString,
  roundDecimal,
  toCanonicalTimestamp,
  toCanonicalTimestamptz,
  toCanonicalDate,
  toCanonicalTime,
  normalizeForCompare,
  timestampToDate,
  ConversionError,
} from "../../src/core/canonical.js"
import { encodeStorable, decodeStorable } from "../../src/core/serde.js"

describe("decimal helpers", () => {
  it("normalizes decimal text", () => {
    expect(normalizeDecimalString("001.500")).toBe("1.5")
    expect(normalizeDecimalString("-0.000")).toBe("0")
    expect(normalizeDecimalString("1e3")).toBe("1000")
    expect(normalizeDecimalString("1.5E-2")).toBe("0.015")
    expect(normalizeDecimalString("-12.3400e+1")).toBe("-123.4")
    expect(normalizeDecimalString(".5")).toBe("0.5")
    expect(() => normalizeDecimalString("abc")).toThrow()
  })
  it("rounds half away from zero", () => {
    expect(roundDecimal("1.005", 2)).toBe("1.01")
    expect(roundDecimal("-1.005", 2)).toBe("-1.01")
    expect(roundDecimal("2.4", 0)).toBe("2")
    expect(roundDecimal("2.5", 0)).toBe("3")
    expect(roundDecimal("0.004", 2)).toBe("0")
    expect(roundDecimal("9.999", 2)).toBe("10")
    expect(roundDecimal("12.3", 4)).toBe("12.3")
  })
})

describe("timestamps", () => {
  it("keeps microseconds and converts zones to UTC", () => {
    expect(toCanonicalTimestamp("2024-01-31 23:59:59.123456")).toBe("2024-01-31T23:59:59.123456")
    expect(toCanonicalTimestamp("2024-01-31 10:00:00")).toBe("2024-01-31T10:00:00.000000")
    expect(toCanonicalTimestamptz("2024-01-01 07:00:00.5+07")).toBe("2024-01-01T00:00:00.500000Z")
    expect(toCanonicalTimestamptz("2024-01-01T00:30:00-05:30")).toBe("2024-01-01T06:00:00.000000Z")
    expect(toCanonicalTimestamptz("2024-03-01 00:00:00")).toBe("2024-03-01T00:00:00.000000Z")
    expect(toCanonicalTimestamptz(new Date("2024-05-05T05:05:05.123Z"))).toBe("2024-05-05T05:05:05.123000Z")
    expect(toCanonicalTimestamp("infinity")).toBe("infinity")
  })
  it("handles dates and times", () => {
    expect(toCanonicalDate("2024-02-29")).toBe("2024-02-29")
    expect(toCanonicalDate("2024-02-29 23:00:00-02")).toBe("2024-03-01")
    expect(toCanonicalDate(new Date("2024-01-02T03:04:05Z"))).toBe("2024-01-02")
    expect(toCanonicalTime("10:20:30.120000")).toBe("10:20:30.12")
    expect(toCanonicalTime("10:20")).toBe("10:20:00")
    expect(toCanonicalTime("10:20:30+07")).toBe("10:20:30")
    expect(toCanonicalTime("838:59:59")).toBe("838:59:59")
  })
  it("converts to Date for MongoDB with millisecond precision", () => {
    expect(timestampToDate("2024-01-01T00:00:00.123999Z").toISOString()).toBe("2024-01-01T00:00:00.123Z")
    expect(timestampToDate("0099-01-01T00:00:00.000000").toISOString()).toBe("0099-01-01T00:00:00.000Z")
  })
})

describe("coerce", () => {
  it("integers with range checks", () => {
    expect(coerce("42", "int32")).toBe(42)
    expect(coerce(42n, "int16")).toBe(42)
    expect(coerce(new Int32(7), "int64")).toBe(7n)
    expect(coerce(Long.fromString("9007199254740993"), "int64")).toBe(9007199254740993n)
    expect(() => coerce(40000, "int16")).toThrow(ConversionError)
    expect(() => coerce("1.5", "int32")).toThrow(ConversionError)
    expect(coerce("2.000", "int32")).toBe(2)
  })
  it("decimals keep exactness and apply scale/precision", () => {
    expect(coerce(0.1, "decimal")).toBe("0.1")
    expect(coerce(Decimal128.fromString("123.4500"), "decimal")).toBe("123.45")
    expect(coerce("12.345", "decimal", { precision: 5, scale: 2 })).toBe("12.35")
    expect(() => coerce("12345.6", "decimal", { precision: 5, scale: 2 })).toThrow(ConversionError)
    // QA Rendah: NaN and ±Infinity pass (PostgreSQL numeric, Decimal128 hold them); other text still fails
    expect(coerce("NaN", "decimal")).toBe("NaN")
    expect(coerce("-Infinity", "decimal")).toBe("-Infinity")
    expect(() => coerce("abc", "decimal")).toThrow(ConversionError)
  })
  it("floats", () => {
    expect(coerce(new Double(1.5), "float64")).toBe(1.5)
    expect(coerce("1.1", "float32")).toBe(Math.fround(1.1))
    expect(coerce("NaN", "float64")).toBeNaN()
  })
  it("booleans", () => {
    expect(coerce(1, "boolean")).toBe(true)
    expect(coerce("f", "boolean")).toBe(false)
    expect(() => coerce(2, "boolean")).toThrow(ConversionError)
  })
  it("strings, json, uuid, objectid", () => {
    expect(coerce(12n, "text")).toBe("12")
    expect(coerce({ a: 1n, b: new ObjectId("65a1b2c3d4e5f60718293a4b") }, "text")).toBe('{"a":1,"b":"65a1b2c3d4e5f60718293a4b"}')
    expect(() => coerce("abcdef", "string", { length: 3 })).toThrow(ConversionError)
    expect(coerce('{"x":[1,2]}', "json")).toEqual({ x: [1, 2] })
    expect(coerce("5D1F0B7E-6A2B-4C3D-8E9F-0A1B2C3D4E5F", "uuid")).toBe("5d1f0b7e-6a2b-4c3d-8e9f-0a1b2c3d4e5f")
    expect(coerce(new UUID("5d1f0b7e-6a2b-4c3d-8e9f-0a1b2c3d4e5f"), "uuid")).toBe("5d1f0b7e-6a2b-4c3d-8e9f-0a1b2c3d4e5f")
    expect(coerce(new ObjectId("65a1b2c3d4e5f60718293a4b"), "objectid")).toBe("65a1b2c3d4e5f60718293a4b")
    expect(coerce(new ObjectId("65a1b2c3d4e5f60718293a4b"), "text")).toBe("65a1b2c3d4e5f60718293a4b")
  })
})

describe("normalizeForCompare", () => {
  it("treats equivalent representations as equal", () => {
    expect(normalizeForCompare("1.50", "decimal")).toBe(normalizeForCompare(new Decimal128("1.5"), "decimal"))
    expect(normalizeForCompare(5, "int64")).toBe(normalizeForCompare(5n, "int64"))
    expect(normalizeForCompare(new Long(5), "int32")).toBe(normalizeForCompare("5", "int32"))
    expect(normalizeForCompare("2024-01-01T00:00:00.000000Z", "timestamptz")).toBe(
      normalizeForCompare(new Date("2024-01-01T00:00:00Z"), "timestamptz")
    )
    expect(normalizeForCompare({ b: 1, a: [1, 2] }, "json")).toBe(normalizeForCompare('{"a":[1,2],"b":1}', "json"))
    expect(normalizeForCompare(1.1, "float32")).toBe(normalizeForCompare(Math.fround(1.1), "float32"))
    expect(normalizeForCompare(true, "boolean")).toBe(normalizeForCompare(1, "boolean"))
    expect(normalizeForCompare(null, "text")).toBe("null")
  })
  it("distinguishes different values", () => {
    expect(normalizeForCompare("1.5", "decimal")).not.toBe(normalizeForCompare("1.51", "decimal"))
    expect(normalizeForCompare("a", "text")).not.toBe(normalizeForCompare("A", "text"))
  })
})

describe("serde", () => {
  it("round-trips special values", () => {
    const value = {
      a: 12345678901234567890n,
      b: Buffer.from([1, 2, 3]),
      c: new Date("2024-01-01T00:00:00Z"),
      d: new ObjectId("65a1b2c3d4e5f60718293a4b"),
      e: Decimal128.fromString("1.23"),
      f: [NaN, Infinity, null, "x"],
      g: undefined,
    }
    const back = decodeStorable(JSON.parse(JSON.stringify(encodeStorable(value)))) as typeof value
    expect(back.a).toBe(12345678901234567890n)
    expect(Buffer.isBuffer(back.b) && back.b.equals(Buffer.from([1, 2, 3]))).toBe(true)
    expect(back.c.toISOString()).toBe("2024-01-01T00:00:00.000Z")
    expect((back.d as ObjectId).toHexString()).toBe("65a1b2c3d4e5f60718293a4b")
    expect(back.e.toString()).toBe("1.23")
    expect(back.f[0]).toBeNaN()
    expect(back.f[1]).toBe(Infinity)
    expect("g" in back && back.g === undefined).toBe(true)
  })
})
