// QA Q9: JSON numbers went through JS doubles: 12345678901234567890 became 12345678901234567000 (PostgreSQL) or the
// text "12345678901234567890" (MySQL), and full validation passed because it read both sides the same lossy way.
// A number whose text a double does not reproduce is now kept as a JsonNumber: written back as the same numeral
// (JSON.rawJSON), compared by exact decimal value, converted to Long/Decimal128 for MongoDB.

declare global {
  interface JSON {
    rawJSON(text: string): unknown
  }
}

export class JsonNumber {
  constructor(readonly text: string) {}
  toJSON(): unknown {
    return JSON.rawJSON(this.text)
  }
  valueOf(): number {
    return Number(this.text)
  }
  toString(): string {
    return this.text
  }
}

export const isJsonNumber = (v: unknown): v is JsonNumber => v instanceof JsonNumber

/**
 * The JSON value null held in a JSON column, as opposed to SQL NULL (no value). Both were JS null, so PostgreSQL
 * jsonb 'null' arrived as SQL NULL (QA B2). Written back as the JSON text "null"; MongoDB has one null for both.
 */
export class JsonNull {
  toJSON(): null {
    return null
  }
  toString(): string {
    return "null"
  }
}

export const JSON_NULL: JsonNull = Object.freeze(new JsonNull())
export const isJsonNull = (v: unknown): v is JsonNull => v instanceof JsonNull

const RAW_JSON = Symbol("rawJson")

/**
 * Exact text of a JSON value read from a column. PostgreSQL json keeps its text as written (spacing, key order,
 * duplicate keys); parsing and writing it again changes that (QA B2). The parsed value is what processors and
 * expressions see; the text is used only when the value is written whole into a text or json column.
 */
export function rawJsonText(v: unknown): string | undefined {
  return v !== null && typeof v === "object" ? ((v as Record<symbol, unknown>)[RAW_JSON] as string | undefined) : undefined
}

/** JSON.parse without losing digits: numbers a double cannot reproduce exactly become JsonNumber. */
export function parseJsonLossless(text: string): unknown {
  return JSON.parse(text, function (this: unknown, _key: string, value: unknown, ctx?: { source?: string }) {
    if (typeof value === "number" && ctx?.source !== undefined && String(value) !== ctx.source) return new JsonNumber(ctx.source)
    return value
  } as (this: unknown, key: string, value: unknown) => unknown)
}

/** A JSON numeral as its exact decimal value: "1.10" and "1.1e0" both give "1.1"; "-0" gives "0". */
export function normalizeNumeral(text: string): string {
  const m = /^(-?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text.trim())
  if (!m || (!m[2] && !m[3])) return text
  const [, sign, int = "", frac = "", exp = "0"] = m
  const all = int + frac
  const lead = all.length - all.replace(/^0+/, "").length
  // position of the decimal point within the significant digits
  const point = int.length + Number(exp) - lead
  const digits = all.slice(lead).replace(/0+$/, "")
  if (!digits) return "0"
  let out: string
  if (point <= 0) out = "0." + "0".repeat(-point) + digits
  else if (point >= digits.length) out = digits + "0".repeat(point - digits.length)
  else out = digits.slice(0, point) + "." + digits.slice(point)
  return sign + out
}

/**
 * A JSON column value as read from the database. A top-level string stays JSON text ("\"abc\"", quotes included):
 * parsed, it would be the bare text abc, which later reads as (invalid) JSON text instead of a JSON string
 * (QA Rendah: MySQL scalar JSON '"teks"' went to error records).
 */
export function parseJsonColumn(text: string): unknown {
  const v = parseJsonLossless(text)
  if (typeof v === "string") return text.trim()
  if (v === null) return JSON_NULL
  if (typeof v === "object") Object.defineProperty(v, RAW_JSON, { value: text, enumerable: false })
  return v
}
