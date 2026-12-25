import { EJSON } from "bson"
import { bsonType } from "./canonical.js"
import { JSON_NULL, JsonNumber, isJsonNull, isJsonNumber } from "./json.js"

/**
 * Lossless JSON encoding for values stored in the metadata DB (error records, chunk keys,
 * preview data): bigint, Buffer, Date and BSON wrapper types survive a round trip.
 */
export function encodeStorable(value: unknown): unknown {
  if (value === undefined) return { $rm: "undefined" }
  if (value === null) return null
  if (typeof value === "bigint") return { $rm: "bigint", v: value.toString() }
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { $rm: "number", v: "NaN" }
    if (!Number.isFinite(value)) return { $rm: "number", v: value > 0 ? "Infinity" : "-Infinity" }
    if (Object.is(value, -0)) return { $rm: "number", v: "-0" }
    return value
  }
  // jsonb cannot hold U+0000 ("unsupported Unicode escape sequence"): such strings are stored base64-encoded
  if (typeof value === "string") return value.includes("\u0000") ? { $rm: "nulstr", v: Buffer.from(value, "utf8").toString("base64") } : value
  if (typeof value !== "object") return value
  if (Buffer.isBuffer(value)) return { $rm: "binary", v: value.toString("base64") }
  // JSON null and exact JSON numbers (QA Q9, B2) would come back as {} and {"text": …}
  if (isJsonNull(value)) return { $rm: "jsonnull" }
  if (isJsonNumber(value)) return { $rm: "jsonnum", v: value.text }
  if (value instanceof Date) return { $rm: "date", v: Number.isNaN(value.getTime()) ? null : value.toISOString() }
  if (bsonType(value)) return { $rm: "bson", v: EJSON.serialize({ x: value }, { relaxed: false }).x }
  if (Array.isArray(value)) return value.map(encodeStorable)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k.replace(/\u0000/g, "\\u0000")] = encodeStorable(v)
  return out
}

/** Text for metadata text columns (PostgreSQL text cannot hold U+0000). */
export function storableText(s: string): string {
  return s.includes("\u0000") ? s.replace(/\u0000/g, "\\0") : s
}

export function decodeStorable(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(decodeStorable)
  const obj = value as Record<string, unknown>
  if (typeof obj.$rm === "string" && Object.keys(obj).length <= 2) {
    switch (obj.$rm) {
      case "undefined":
        return undefined
      case "bigint":
        return BigInt(obj.v as string)
      case "number":
        return Number(obj.v)
      case "jsonnull":
        return JSON_NULL
      case "jsonnum":
        return new JsonNumber(obj.v as string)
      case "binary":
        return Buffer.from(obj.v as string, "base64")
      case "nulstr":
        return Buffer.from(obj.v as string, "base64").toString("utf8")
      case "date":
        return obj.v === null ? new Date(NaN) : new Date(obj.v as string)
      case "bson":
        return EJSON.deserialize({ x: obj.v }, { relaxed: false }).x
    }
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) out[k] = decodeStorable(v)
  return out
}

/** Human-friendly JSON for the UI (preview tables): readable strings for special values. */
export function toDisplay(value: unknown): unknown {
  if (value === undefined) return null
  if (value === null) return null
  if (typeof value === "bigint") return value.toString()
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value)
  if (typeof value !== "object") return value
  if (Buffer.isBuffer(value)) {
    return value.length > 64 ? `\\x${value.subarray(0, 64).toString("hex")}… (${value.length} byte)` : `\\x${value.toString("hex")}`
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString()
  const t = bsonType(value)
  if (t) {
    const ej = EJSON.serialize({ x: value }, { relaxed: true }).x
    return ej
  }
  if (Array.isArray(value)) return value.map(toDisplay)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = toDisplay(v)
  return out
}
