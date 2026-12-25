import { JSON_NULL, JsonNumber, isJsonNull, isJsonNumber, normalizeNumeral, parseJsonLossless, rawJsonText } from "./json.js"
/**
 * Canonical (database-neutral) type system and value conversions.
 *
 * Every connector reads values into these JavaScript representations:
 *   int16/int32 → number         int64 → bigint            decimal → string (exact)
 *   float32/64  → number         boolean → boolean         string/text → string
 *   date → "YYYY-MM-DD"          time → "HH:MM:SS[.ffffff]"
 *   timestamp   → "YYYY-MM-DDTHH:MM:SS.ffffff"   (no time zone)
 *   timestamptz → "YYYY-MM-DDTHH:MM:SS.ffffffZ"  (always UTC)
 *   binary → Buffer              json → parsed JS value    uuid → lowercase string
 *   objectid → 24-char hex       array/document → JS array/object
 * MongoDB sources keep their BSON wrapper objects (ObjectId, Decimal128, Long, ...);
 * coerce() understands those too.
 */

export const CANONICAL_TYPES = [
  "int16",
  "int32",
  "int64",
  "decimal",
  "float32",
  "float64",
  "boolean",
  "string",
  "text",
  "date",
  "time",
  "timestamp",
  "timestamptz",
  "binary",
  "json",
  "uuid",
  "objectid",
  "array",
  "document",
] as const

export type CanonicalType = (typeof CANONICAL_TYPES)[number]

export interface ColumnDef {
  name: string
  /** Native type as the database reports it, e.g. "numeric(10,2)". */
  sourceType: string
  type: CanonicalType
  nullable: boolean
  length?: number
  precision?: number
  scale?: number
  autoIncrement?: boolean
  /**
   * Computed by the database (PostgreSQL GENERATED … STORED, MySQL GENERATED). Change streams may leave it out
   * (pgoutput does before PostgreSQL 18): CDC then reads its value from the source (QA Q7).
   */
  generated?: boolean
  /** MySQL spatial column: CDC reads its value back from the source (the binlog decoder loses the SRID; QA Q8). */
  spatial?: boolean
  /** Arrays: element type. */
  elementType?: CanonicalType
  /** MongoDB documents: nested fields. */
  children?: ColumnDef[]
  /** MongoDB arrays of documents: fields of the elements. */
  elementChildren?: ColumnDef[]
  /** MongoDB inference: fraction of sampled documents that had this field. */
  presence?: number
  /** MongoDB inference: BSON types seen when more than one. */
  mixedTypes?: string[]
  /**
   * MongoDB inference, Decimal128 fields: the most digits seen before and after the decimal point in the sample
   * (trailing zeros count: "0.10" has 2). Only a hint for the plan: MongoDB has no scale per field, so it is never
   * used to round values.
   */
  sampleIntegerDigits?: number
  sampleScale?: number
}

export interface UniqueKey {
  name: string
  columns: string[]
  /** true when any column of the key allows NULL (then it can't identify rows). */
  nullable: boolean
}

export interface ForeignKey {
  name: string
  columns: string[]
  /** Referenced table key "<namespace>.<name>". */
  refTable: string
  refColumns: string[]
}

export interface TableSchema {
  /** Stable identifier: "<namespace>.<name>". */
  key: string
  namespace: string
  name: string
  kind: "table" | "collection"
  columns: ColumnDef[]
  primaryKey: string[]
  uniqueKeys: UniqueKey[]
  estimatedRows: number
  /** Foreign keys (relational sources) — used to suggest embedding. */
  foreignKeys?: ForeignKey[]
  /** PostgreSQL REPLICA IDENTITY setting. */
  replicaIdentity?: "default" | "full" | "index" | "nothing"
  /** Listing entry only (name and size): the columns have not been read from the source yet. */
  light?: boolean
}

export type Row = Record<string, unknown>

export class ConversionError extends Error {}

// ---------------------------------------------------------------------------
// BSON helpers (duck-typed so this module does not depend on the driver)
// ---------------------------------------------------------------------------

export function bsonType(v: unknown): string | undefined {
  if (v && typeof v === "object" && "_bsontype" in v) return (v as { _bsontype: string })._bsontype
  return undefined
}

interface BsonBinaryLike {
  _bsontype: "Binary"
  sub_type: number
  buffer: Uint8Array
}

function binaryBytes(v: unknown): Buffer | undefined {
  if (Buffer.isBuffer(v)) return v
  if (bsonType(v) === "Binary") {
    const b = v as BsonBinaryLike
    return Buffer.from(b.buffer.buffer, b.buffer.byteOffset, b.buffer.byteLength)
  }
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength)
  return undefined
}

function uuidFromBytes(bytes: Buffer): string {
  const h = bytes.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** Unwraps BSON numeric/primitive wrappers into JS values (number, bigint, string). */
export function unwrapBson(v: unknown): unknown {
  const t = bsonType(v)
  if (!t) return v
  const o = v as Record<string, unknown> & { toString(): string; toHexString?(): string; valueOf?(): unknown }
  switch (t) {
    case "Int32":
    case "Double":
      return Number((o as { value: number }).value)
    case "Long":
      return BigInt(o.toString())
    case "Decimal128":
      return normalizeDecimalString(o.toString())
    case "ObjectId":
    case "ObjectID":
      return (o as { toHexString(): string }).toHexString()
    case "Binary": {
      const b = v as BsonBinaryLike
      const bytes = binaryBytes(v)!
      if ((b.sub_type === 4 || b.sub_type === 3) && bytes.length === 16) return uuidFromBytes(bytes)
      return bytes
    }
    case "Timestamp":
      return BigInt(o.toString())
    case "BSONRegExp": {
      const r = v as unknown as { pattern: string; options: string }
      return `/${r.pattern}/${r.options}`
    }
    case "Code":
      return String((v as unknown as { code: unknown }).code)
    case "MinKey":
      return "$minKey"
    case "MaxKey":
      return "$maxKey"
    case "BSONSymbol":
      return String((v as unknown as { value: unknown }).value)
    default:
      return o.toString()
  }
}

// ---------------------------------------------------------------------------
// Decimal helpers (exact, string based)
// ---------------------------------------------------------------------------

const DECIMAL_RE = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/

/** Canonical decimal text: no exponent, no leading zeros, no trailing fraction zeros, "-0" → "0". */
export function normalizeDecimalString(input: string): string {
  const s = input.trim()
  if (/^[+-]?(nan|infinity|inf)$/i.test(s)) {
    if (/nan/i.test(s)) return "NaN"
    return s.startsWith("-") ? "-Infinity" : "Infinity"
  }
  const m = DECIMAL_RE.exec(s)
  if (!m || (m[2] === "" && (m[3] === undefined || m[3] === ""))) {
    throw new ConversionError(`Bukan angka desimal: "${input}"`)
  }
  const sign = m[1] === "-" ? "-" : ""
  let intPart = m[2] || "0"
  let frac = m[3] ?? ""
  const exp = m[4] ? parseInt(m[4], 10) : 0
  if (exp > 0) {
    const shift = Math.min(exp, frac.length)
    intPart += frac.slice(0, shift) + "0".repeat(exp - shift)
    frac = frac.slice(shift)
  } else if (exp < 0) {
    const shift = -exp
    const padded = intPart.padStart(shift + 1, "0")
    frac = padded.slice(padded.length - shift) + frac
    intPart = padded.slice(0, padded.length - shift)
  }
  intPart = intPart.replace(/^0+(?=\d)/, "")
  frac = frac.replace(/0+$/, "")
  const body = frac ? `${intPart}.${frac}` : intPart
  return body === "0" ? "0" : sign + body
}

/**
 * Normalized decimal text with the fraction digits of the source text put back: numeric 1.50 stays 1.50 in a
 * numeric column without fixed scale (QA B2). Only for plain decimal text; comparisons still use the normalized value.
 */
function keepScale(normalized: string, original: unknown): string {
  const u = unwrapBson(original)
  if (typeof u !== "string" || !/^-?\d+(\.\d+)?$/.test(normalized)) return normalized
  const m = /^\s*[+-]?\d*\.(\d+)\s*$/.exec(u)
  if (!m) return normalized
  const have = normalized.includes(".") ? normalized.length - normalized.indexOf(".") - 1 : 0
  if (m[1].length <= have) return normalized
  return (have ? normalized : normalized + ".") + "0".repeat(m[1].length - have)
}

/** Converts a JS number to exact decimal text without exponent. */
export function numberToDecimalString(n: number): string {
  if (!Number.isFinite(n)) return Number.isNaN(n) ? "NaN" : n > 0 ? "Infinity" : "-Infinity"
  return normalizeDecimalString(String(n))
}

/** Rounds decimal text to `scale` fraction digits (half away from zero). */
export function roundDecimal(value: string, scale: number): string {
  const norm = normalizeDecimalString(value)
  if (!/^-?\d+(\.\d+)?$/.test(norm)) return norm
  const negative = norm.startsWith("-")
  const abs = negative ? norm.slice(1) : norm
  const [i, f = ""] = abs.split(".")
  if (f.length <= scale) return norm
  const kept = f.slice(0, scale)
  const nextDigit = f.charCodeAt(scale) - 48
  let digits = BigInt(i + kept)
  if (nextDigit >= 5) digits += 1n
  let str = digits.toString().padStart(scale + 1, "0")
  const intPart = scale > 0 ? str.slice(0, str.length - scale) : str
  const fracPart = scale > 0 ? str.slice(str.length - scale) : ""
  str = fracPart ? `${intPart}.${fracPart}` : intPart
  const result = normalizeDecimalString(str)
  return negative && result !== "0" ? `-${result}` : result
}

/** Number of integer digits and fraction digits of normalized decimal text. */
export function decimalDigits(value: string): { integer: number; fraction: number } {
  const abs = value.replace(/^-/, "")
  const [i, f = ""] = abs.split(".")
  return { integer: i === "0" ? 0 : i.length, fraction: f.length }
}

// ---------------------------------------------------------------------------
// Date/time helpers
// ---------------------------------------------------------------------------

const TS_RE =
  /^(-?\d{4,6})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?(?::?\d{2})?)?$/i

interface ParsedTimestamp {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  /** Fraction of a second, 6 digits (microseconds). */
  micros: string
  /** Offset east of UTC in seconds, undefined when the text had no zone. */
  offsetSeconds?: number
}

function parseTimestampText(text: string): ParsedTimestamp | null {
  // QA Q18: PostgreSQL writes years before Christ as "0044-03-15 12:00:00 BC" (no year 0): ISO/astronomical year 1 - n
  const bc = BC_RE.exec(text.trim())
  const m = TS_RE.exec(bc ? bc[1] : text.trim())
  if (!m) return null
  let offsetSeconds: number | undefined
  if (m[8]) {
    if (m[8].toUpperCase() === "Z") offsetSeconds = 0
    else {
      const sign = m[8][0] === "-" ? -1 : 1
      const digits = m[8].slice(1).replace(/:/g, "")
      const hh = Number(digits.slice(0, 2))
      const mm = Number(digits.slice(2, 4) || "0")
      const ss = Number(digits.slice(4, 6) || "0")
      offsetSeconds = sign * (hh * 3600 + mm * 60 + ss)
    }
  }
  if (bc && Number(m[1]) < 1) return null
  const parts = {
    year: bc ? 1 - Number(m[1]) : Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: Number(m[4] ?? 0),
    minute: Number(m[5] ?? 0),
    second: Number(m[6] ?? 0),
    micros: (m[7] ?? "").padEnd(6, "0").slice(0, 6),
    offsetSeconds,
  }
  // Date would silently roll "2021-02-00" over to 2021-01-31 and "2021-02-30" to March: reject instead
  const daysInMonth = parts.month === 2 ? (isLeap(parts.year) ? 29 : 28) : ([31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][parts.month - 1] ?? 0)
  if (parts.month < 1 || parts.month > 12 || parts.day < 1 || parts.day > daysInMonth || parts.hour > 23 || parts.minute > 59 || parts.second > 59) {
    throw new ConversionError(`Tanggal/waktu tidak valid: "${text.trim()}"`)
  }
  return parts
}

const isLeap = (y: number) => (((y % 4) + 4) % 4 === 0 && y % 100 !== 0) || ((y % 400) + 400) % 400 === 0
const BC_RE = /^(.*\S)\s+BC$/i

/** QA Q18: a canonical date/timestamp whose ISO year is 0 or less, written the PostgreSQL way ("… BC"); else null. */
export function isoToPgEra(v: string): string | null {
  const m = /^(-?)(\d{4,6})(-\d{2}-\d{2})(?:T(\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z)?)?$/.exec(v)
  if (!m) return null
  const year = (m[1] ? -1 : 1) * Number(m[2])
  if (year > 0) return null
  return `${String(1 - year).padStart(4, "0")}${m[3]}${m[4] ? ` ${m[4]}${m[5] ? "+00" : ""}` : ""} BC`
}

/** "2000-01-01 BC" (PostgreSQL date text) → ISO "-1999-01-01"; other text unchanged. */
export function pgDateToIso(v: string): string {
  const m = /^(\d{4,})(-\d{2}-\d{2}) BC$/i.exec(v.trim())
  if (!m) return v
  const y = 1 - Number(m[1])
  return `${y < 0 ? "-" : ""}${String(Math.abs(y)).padStart(4, "0")}${m[2]}`
}

const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, "0")

function formatUtc(epochMs: number, micros: string, withZ: boolean): string {
  const d = new Date(epochMs)
  const y = d.getUTCFullYear()
  const year = y < 0 ? `-${pad(-y, 4)}` : pad(y, 4)
  return `${year}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(
    d.getUTCMinutes()
  )}:${pad(d.getUTCSeconds())}.${micros}${withZ ? "Z" : ""}`
}

function epochFromParts(p: ParsedTimestamp): number {
  const d = new Date(0)
  d.setUTCFullYear(p.year, p.month - 1, p.day)
  d.setUTCHours(p.hour, p.minute, p.second, 0)
  return d.getTime() - (p.offsetSeconds ?? 0) * 1000
}

const SPECIAL_TIME = /^[+-]?infinity$/i

/** "YYYY-MM-DDTHH:MM:SS.ffffff" (UTC wall time when the input had a zone). */
export function toCanonicalTimestamp(v: unknown): string {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new ConversionError("Tanggal tidak valid")
    return formatUtc(v.getTime(), String(v.getUTCMilliseconds()).padStart(3, "0") + "000", false)
  }
  if (typeof v === "number") return toCanonicalTimestamp(new Date(v))
  if (typeof v === "string") {
    if (SPECIAL_TIME.test(v.trim())) return v.trim().toLowerCase()
    const p = parseTimestampText(v)
    if (!p) throw new ConversionError(`Format waktu tidak dikenal: "${v}"`)
    return formatUtc(epochFromParts(p), p.micros, false)
  }
  throw new ConversionError(`Tidak bisa diubah menjadi timestamp: ${describe(v)}`)
}

/** "YYYY-MM-DDTHH:MM:SS.ffffffZ"; text without a zone is treated as UTC. */
export function toCanonicalTimestamptz(v: unknown): string {
  if (v instanceof Date || typeof v === "number") return toCanonicalTimestamp(v) + "Z"
  if (typeof v === "string") {
    if (SPECIAL_TIME.test(v.trim())) return v.trim().toLowerCase()
    const p = parseTimestampText(v)
    if (!p) throw new ConversionError(`Format waktu tidak dikenal: "${v}"`)
    return formatUtc(epochFromParts(p), p.micros, true)
  }
  throw new ConversionError(`Tidak bisa diubah menjadi timestamptz: ${describe(v)}`)
}

export function toCanonicalDate(v: unknown): string {
  if (v instanceof Date || typeof v === "number") return toCanonicalTimestamp(v).slice(0, 10)
  if (typeof v === "string") {
    const s = v.trim()
    if (SPECIAL_TIME.test(s)) return s.toLowerCase()
    const p = parseTimestampText(s)
    if (!p) throw new ConversionError(`Format tanggal tidak dikenal: "${v}"`)
    // A pure date keeps its calendar day; a timestamp with zone is converted to UTC first.
    if (p.offsetSeconds === undefined) return `${p.year < 0 ? "-" : ""}${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`
    return formatUtc(epochFromParts(p), p.micros, false).slice(0, 10)
  }
  throw new ConversionError(`Tidak bisa diubah menjadi tanggal: ${describe(v)}`)
}

const TIME_RE = /^(-?\d{1,3}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i

/** "HH:MM:SS" or "HH:MM:SS.ffffff" (fraction trimmed of trailing zeros). Zone suffix is dropped. */
export function toCanonicalTime(v: unknown): string {
  if (v instanceof Date) return toCanonicalTimestamp(v).slice(11).replace(/\.?0+$/, "")
  if (typeof v === "string") {
    const m = TIME_RE.exec(v.trim())
    if (!m) {
      const p = parseTimestampText(v)
      if (p) return toCanonicalTime(new Date(epochFromParts(p)))
      throw new ConversionError(`Format jam tidak dikenal: "${v}"`)
    }
    const frac = (m[4] ?? "").padEnd(6, "0").slice(0, 6).replace(/0+$/, "")
    const base = `${m[1].startsWith("-") ? "-" : ""}${pad(Number(m[1].replace("-", "")))}:${m[2]}:${m[3] ?? "00"}`
    return frac ? `${base}.${frac}` : base
  }
  throw new ConversionError(`Tidak bisa diubah menjadi jam: ${describe(v)}`)
}

/** Epoch milliseconds of a canonical timestamp/timestamptz (treated as UTC). */
export function timestampToDate(canonical: string): Date {
  const p = parseTimestampText(canonical)
  if (!p) throw new ConversionError(`Format waktu tidak dikenal: "${canonical}"`)
  return new Date(epochFromParts(p) + Math.floor(Number(p.micros) / 1000))
}

// ---------------------------------------------------------------------------
// Generic conversions
// ---------------------------------------------------------------------------

function describe(v: unknown): string {
  if (v === null) return "null"
  if (Buffer.isBuffer(v)) return `biner(${v.length} byte)`
  const t = bsonType(v)
  if (t) return `BSON ${t}`
  if (typeof v === "object") return Array.isArray(v) ? "array" : "objek"
  const s = String(v)
  return `${typeof v} "${s.length > 40 ? s.slice(0, 40) + "…" : s}"`
}

/** Converts any value (incl. BSON, Date, Buffer) into plain JSON-compatible data. */
export function toPlainJson(v: unknown): unknown {
  if (v === null || v === undefined) return null
  if (isJsonNumber(v) || isJsonNull(v)) return v
  if (typeof v === "bigint") {
    // a big integer stays a number (QA Q9), not text
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : new JsonNumber(v.toString())
  }
  if (typeof v === "number") return Number.isFinite(v) ? v : String(v)
  if (typeof v !== "object") return v
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
  const bytes = binaryBytes(v)
  if (bytes) {
    const t = bsonType(v)
    const u = unwrapBson(v)
    if (t === "Binary" && typeof u === "string") return u
    return bytes.toString("base64")
  }
  // Decimal128 is a number: a JSON number with all its digits, not text (QA Q9); NaN/Infinity stay text
  if (bsonType(v) === "Decimal128") {
    const d = String(unwrapBson(v))
    return /^-?\d/.test(d) ? new JsonNumber(d) : d
  }
  if (bsonType(v)) return toPlainJson(unwrapBson(v))
  if (Array.isArray(v)) return v.map(toPlainJson)
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (val === undefined) continue
    out[k] = toPlainJson(val)
  }
  return out
}

const INT_LIMITS: Record<"int16" | "int32", [number, number]> = {
  int16: [-32768, 32767],
  int32: [-2147483648, 2147483647],
}
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

function toBigIntExact(v: unknown): bigint {
  const u = unwrapBson(v)
  if (typeof u === "bigint") return u
  if (typeof u === "boolean") return u ? 1n : 0n
  if (typeof u === "number") {
    if (!Number.isFinite(u) || !Number.isInteger(u)) throw new ConversionError(`Bukan bilangan bulat: ${u}`)
    return BigInt(u)
  }
  if (typeof u === "string") {
    const d = normalizeDecimalString(u)
    if (!/^-?\d+$/.test(d)) throw new ConversionError(`Bukan bilangan bulat: "${u}"`)
    return BigInt(d)
  }
  throw new ConversionError(`Tidak bisa diubah menjadi bilangan bulat: ${describe(v)}`)
}

function toDecimalText(v: unknown): string {
  const u = unwrapBson(v)
  if (typeof u === "string") return normalizeDecimalString(u)
  if (typeof u === "number") return numberToDecimalString(u)
  if (typeof u === "bigint") return u.toString()
  if (typeof u === "boolean") return u ? "1" : "0"
  throw new ConversionError(`Tidak bisa diubah menjadi desimal: ${describe(v)}`)
}

const TRUE_WORDS = new Set(["true", "t", "1", "yes", "y", "on"])
const FALSE_WORDS = new Set(["false", "f", "0", "no", "n", "off"])

export interface CoerceOptions {
  length?: number
  precision?: number
  scale?: number
  /** Arrays: canonical type of the elements (scalar types are coerced element by element). */
  elementType?: CanonicalType
}

const NESTED: CanonicalType[] = ["json", "document", "array"]

/**
 * Converts a value to the canonical representation of `type`.
 * Throws ConversionError when the value can't be represented (the record then goes to error records).
 */
export function coerce(value: unknown, type: CanonicalType, opts: CoerceOptions = {}): unknown {
  if (value === null || value === undefined) return null
  switch (type) {
    case "int16":
    case "int32": {
      const n = toBigIntExact(value)
      const [min, max] = INT_LIMITS[type]
      if (n < BigInt(min) || n > BigInt(max)) throw new ConversionError(`Nilai ${n} di luar jangkauan ${type}`)
      return Number(n)
    }
    case "int64": {
      const n = toBigIntExact(value)
      if (n < INT64_MIN || n > INT64_MAX) throw new ConversionError(`Nilai ${n} di luar jangkauan int64`)
      return n
    }
    case "decimal": {
      let d = keepScale(toDecimalText(value), value)
      // QA Rendah: PostgreSQL numeric (and MongoDB Decimal128) hold NaN and ±Infinity; a target that cannot store
      // them rejects that row itself, with its own message
      if (/^(NaN|[+-]?Infinity)$/i.test(d)) return d.replace(/^\+/, "").replace(/^nan$/i, "NaN").replace(/infinity/i, "Infinity")
      if (!/^-?\d+(\.\d+)?$/.test(d)) {
        throw new ConversionError(`Nilai ${d} tidak bisa disimpan sebagai desimal`)
      }
      if (opts.scale !== undefined) d = roundDecimal(d, opts.scale)
      if (opts.precision !== undefined) {
        const digits = decimalDigits(d)
        const maxInt = opts.precision - (opts.scale ?? 0)
        if (digits.integer > maxInt) {
          throw new ConversionError(`Nilai ${d} melebihi presisi decimal(${opts.precision},${opts.scale ?? 0})`)
        }
      }
      return d
    }
    case "float32":
    case "float64": {
      const u = unwrapBson(value)
      let n: number
      if (typeof u === "number") n = u
      else if (typeof u === "bigint") n = Number(u)
      else if (typeof u === "boolean") n = u ? 1 : 0
      else if (typeof u === "string") {
        const t = u.trim()
        if (/^[+-]?(nan)$/i.test(t)) n = NaN
        else if (/^[+-]?(inf|infinity)$/i.test(t)) n = t.startsWith("-") ? -Infinity : Infinity
        else {
          n = Number(t)
          if (t === "" || Number.isNaN(n)) throw new ConversionError(`Bukan angka: "${u}"`)
        }
      } else throw new ConversionError(`Tidak bisa diubah menjadi angka: ${describe(value)}`)
      return type === "float32" ? Math.fround(n) : n
    }
    case "boolean": {
      const u = unwrapBson(value)
      if (typeof u === "boolean") return u
      if (typeof u === "number" || typeof u === "bigint") {
        if (Number(u) === 1) return true
        if (Number(u) === 0) return false
        throw new ConversionError(`Nilai ${u} bukan boolean (hanya 0 atau 1)`)
      }
      if (typeof u === "string") {
        const w = u.trim().toLowerCase()
        if (TRUE_WORDS.has(w)) return true
        if (FALSE_WORDS.has(w)) return false
        throw new ConversionError(`Teks "${u}" bukan boolean`)
      }
      if (Buffer.isBuffer(u) && u.length === 1) return u[0] !== 0
      throw new ConversionError(`Tidak bisa diubah menjadi boolean: ${describe(value)}`)
    }
    case "string":
    case "text": {
      let s: string
      if (typeof value === "string") s = value
      else if (value instanceof Date) s = toCanonicalTimestamptz(value)
      else if (Buffer.isBuffer(value)) s = value.toString("base64")
      else if (rawJsonText(value) !== undefined) s = rawJsonText(value)!
      else {
        const u = unwrapBson(value)
        if (typeof u === "string") s = u
        else if (typeof u === "number" || typeof u === "bigint" || typeof u === "boolean") s = String(u)
        else if (Buffer.isBuffer(u)) s = u.toString("base64")
        else s = JSON.stringify(toPlainJson(u))
      }
      if (type === "string" && opts.length !== undefined && [...s].length > opts.length) {
        throw new ConversionError(`Teks ${[...s].length} karakter melebihi panjang kolom ${opts.length}`)
      }
      return s
    }
    case "date":
      return toCanonicalDate(value)
    case "time":
      return toCanonicalTime(value)
    case "timestamp":
      return toCanonicalTimestamp(value)
    case "timestamptz":
      return toCanonicalTimestamptz(value)
    case "binary": {
      const bytes = binaryBytes(value)
      if (bytes) return bytes
      if (typeof value === "string") return Buffer.from(value, "utf8")
      throw new ConversionError(`Tidak bisa diubah menjadi biner: ${describe(value)}`)
    }
    case "json": {
      if (typeof value === "string") {
        let parsed: unknown
        try {
          parsed = parseJsonLossless(value)
        } catch {
          throw new ConversionError("Teks bukan JSON yang valid")
        }
        // the JSON text "null" is a value, not SQL NULL (QA B2)
        return parsed === null ? JSON_NULL : parsed
      }
      return toPlainJson(value)
    }
    case "uuid": {
      const u = unwrapBson(value)
      if (typeof u === "string") {
        const s = u.trim().toLowerCase()
        if (/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/.test(s)) {
          return uuidFromBytes(Buffer.from(s.replace(/-/g, ""), "hex"))
        }
        throw new ConversionError(`Bukan UUID: "${u}"`)
      }
      if (Buffer.isBuffer(u) && u.length === 16) return uuidFromBytes(u)
      throw new ConversionError(`Tidak bisa diubah menjadi UUID: ${describe(value)}`)
    }
    case "objectid": {
      const u = unwrapBson(value)
      if (typeof u === "string" && /^[0-9a-fA-F]{24}$/.test(u)) return u.toLowerCase()
      throw new ConversionError(`Bukan ObjectId: ${describe(value)}`)
    }
    case "array": {
      let arr: unknown[] | null = Array.isArray(value) ? value : null
      if (!arr && typeof value === "string") {
        try {
          const parsed = parseJsonLossless(value)
          if (Array.isArray(parsed)) arr = parsed
        } catch {
          // fall through
        }
      }
      if (!arr) throw new ConversionError(`Bukan array: ${describe(value)}`)
      const et = opts.elementType
      if (et && !NESTED.includes(et)) return arr.map((el) => (Array.isArray(el) ? el : coerce(el, et)))
      return arr
    }
    case "document": {
      if (value && typeof value === "object" && !Array.isArray(value) && !bsonType(value) && !Buffer.isBuffer(value) && !(value instanceof Date)) {
        return value
      }
      if (typeof value === "string") {
        try {
          const parsed = parseJsonLossless(value)
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
        } catch {
          // fall through
        }
      }
      throw new ConversionError(`Bukan dokumen/objek: ${describe(value)}`)
    }
  }
}

// ---------------------------------------------------------------------------
// Normalization for comparisons and hashing
// ---------------------------------------------------------------------------

/** JSON.stringify with sorted object keys (stable across sources). */
export function stableStringify(v: unknown): string {
  if (v === undefined) return "null"
  // numbers by exact decimal value: 1.10 = 1.1, 12345678901234567890 ≠ 12345678901234567000 (QA Q9)
  if (isJsonNumber(v)) return normalizeNumeral(v.text)
  if (isJsonNull(v)) return "null"
  if (v === null || typeof v !== "object") {
    if (typeof v === "bigint") return v.toString()
    if (typeof v === "number" && !Number.isFinite(v)) return JSON.stringify(String(v))
    if (typeof v === "number") return normalizeNumeral(String(v))
    return JSON.stringify(v)
  }
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`
  const keys = Object.keys(v as object).sort()
  return `{${keys
    .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
    .join(",")}}`
}

function isNumericLike(v: unknown): boolean {
  const t = bsonType(v)
  return typeof v === "number" || typeof v === "bigint" || t === "Int32" || t === "Long" || t === "Double" || t === "Decimal128"
}

/**
 * Normalizes a value to a stable string for comparison, interpreting it as `type`
 * (the type it is stored as). Values that represent the same data compare equal even
 * when the drivers return different JS representations (e.g. 1.50 vs "1.5", Date vs text).
 */
export function normalizeForCompare(value: unknown, type?: CanonicalType): string {
  if (value === null || value === undefined) return "null"
  try {
    switch (type) {
      case "int16":
      case "int32":
      case "int64":
        return "n:" + toBigIntExact(value).toString()
      case "decimal":
        return "n:" + toDecimalText(value)
      case "float32": {
        const n = coerce(value, "float32") as number
        return "f:" + String(n)
      }
      case "float64": {
        const n = coerce(value, "float64") as number
        return "f:" + String(n)
      }
      case "boolean":
        return "b:" + String(coerce(value, "boolean"))
      case "date":
        return "d:" + toCanonicalDate(value)
      case "time":
        return "t:" + toCanonicalTime(value)
      case "timestamp":
      case "timestamptz": {
        const s = value instanceof Date || typeof value === "number" ? toCanonicalTimestamp(value) : toCanonicalTimestamp(String(value))
        return "ts:" + s
      }
      case "binary": {
        const bytes = binaryBytes(value)
        return "x:" + (bytes ? bytes.toString("base64") : Buffer.from(String(value), "utf8").toString("base64"))
      }
      case "uuid":
        return "u:" + String(coerce(value, "uuid"))
      case "objectid":
        return "o:" + String(coerce(value, "objectid"))
      case "string":
      case "text":
        return "s:" + String(coerce(value, "text"))
      case "json":
      case "array":
      case "document":
        return "j:" + stableStringify(typeof value === "string" ? safeJsonParse(value) : toPlainJson(value))
      default:
        break
    }
  } catch {
    // fall back to generic normalization below
  }
  // Generic (no declared type): numbers of any representation compare by value.
  if (isNumericLike(value)) {
    const u = unwrapBson(value)
    if (typeof u === "number" && !Number.isInteger(u)) return "f:" + String(u)
    return "n:" + toDecimalText(u)
  }
  if (value instanceof Date) return "ts:" + toCanonicalTimestamp(value)
  if (Buffer.isBuffer(value)) return "x:" + value.toString("base64")
  if (typeof value === "object") return "j:" + stableStringify(toPlainJson(value))
  return (typeof value === "boolean" ? "b:" : "s:") + String(value)
}

function safeJsonParse(s: string): unknown {
  try {
    return parseJsonLossless(s)
  } catch {
    return s
  }
}

/** Stable string for a whole record (used by row hashing and validation). */
export function normalizeRecord(row: Row, columns: { name: string; type?: CanonicalType }[]): string {
  const parts = [...columns]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((c) => `${JSON.stringify(c.name)}=${normalizeForCompare(row[c.name], c.type)}`)
  return parts.join("|")
}
