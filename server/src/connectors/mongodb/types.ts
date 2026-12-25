import { Binary, Decimal128, Double, Int32, Long, ObjectId, UUID } from "bson"
import type { CanonicalType, ColumnDef } from "../../core/canonical.js"
import { isJsonNull, isJsonNumber, normalizeNumeral } from "../../core/json.js"
import { ConversionError, bsonType, coerce, decimalDigits, normalizeDecimalString, timestampToDate, type CoerceOptions } from "../../core/canonical.js"

/** BSON type name of a value as the driver returns it (promoteValues: false). */
export function bsonTypeName(v: unknown): string {
  if (v === null || v === undefined) return "null"
  const t = bsonType(v)
  if (t) {
    if (t === "Binary") {
      const sub = (v as { sub_type: number }).sub_type
      return sub === 4 ? "uuid" : "binData"
    }
    return t === "ObjectID" ? "ObjectId" : t
  }
  if (v instanceof Date) return "date"
  if (Array.isArray(v)) return "array"
  if (Buffer.isBuffer(v)) return "binData"
  switch (typeof v) {
    case "string":
      return "string"
    case "boolean":
      return "bool"
    case "number":
      return Number.isInteger(v) ? "Int32" : "Double"
    case "bigint":
      return "Long"
    case "object":
      return "object"
    default:
      return typeof v
  }
}

const SCALAR: Record<string, CanonicalType> = {
  ObjectId: "objectid",
  string: "text",
  Int32: "int32",
  Long: "int64",
  Double: "float64",
  Decimal128: "decimal",
  bool: "boolean",
  date: "timestamptz",
  uuid: "uuid",
  binData: "binary",
  Timestamp: "int64",
  BSONRegExp: "text",
  Code: "text",
  BSONSymbol: "text",
  MinKey: "text",
  MaxKey: "text",
  object: "document",
  array: "array",
}

/** Combines several BSON types seen for one field into one canonical type. */
export function mergeTypes(types: Set<string>): CanonicalType {
  const t = [...types].filter((x) => x !== "null")
  if (!t.length) return "text"
  if (t.length === 1) return SCALAR[t[0]] ?? "text"
  const numeric = ["Int32", "Long", "Double", "Decimal128"]
  if (t.every((x) => numeric.includes(x))) {
    if (t.includes("Decimal128")) return "decimal"
    if (t.includes("Double")) return "float64"
    return "int64"
  }
  if (t.every((x) => x === "string" || x === "ObjectId" || x === "uuid")) return "text"
  return "json"
}

interface FieldStats {
  count: number
  types: Set<string>
  /** Decimal128 values: most digits before / after the decimal point seen */
  decInt?: number
  decScale?: number
  children?: Map<string, FieldStats>
  elementTypes?: Set<string>
  elementChildren?: Map<string, FieldStats>
  elementDocs?: number
}

function observe(stats: Map<string, FieldStats>, doc: Record<string, unknown>, depth: number) {
  for (const [k, v] of Object.entries(doc)) {
    let s = stats.get(k)
    if (!s) {
      s = { count: 0, types: new Set() }
      stats.set(k, s)
    }
    s.count++
    const tn = bsonTypeName(v)
    s.types.add(tn)
    if (tn === "Decimal128") {
      const d = decimal128Digits(String(v))
      if (d) {
        s.decInt = Math.max(s.decInt ?? 0, d.integer)
        s.decScale = Math.max(s.decScale ?? 0, d.scale)
      }
    }
    if (tn === "object" && depth < 6) {
      s.children ??= new Map()
      observe(s.children, v as Record<string, unknown>, depth + 1)
    } else if (tn === "array") {
      s.elementTypes ??= new Set()
      for (const el of v as unknown[]) {
        const et = bsonTypeName(el)
        s.elementTypes.add(et)
        if (et === "object" && depth < 6) {
          s.elementChildren ??= new Map()
          s.elementDocs = (s.elementDocs ?? 0) + 1
          observe(s.elementChildren, el as Record<string, unknown>, depth + 1)
        }
      }
    }
  }
}

/** Digits of a Decimal128 text as MongoDB keeps it ("-4208.10" → 4 and 2, "1.5E+3" → 4 and 0). */
function decimal128Digits(text: string): { integer: number; scale: number } | null {
  const m = /^[+-]?(\d+)(?:\.(\d*))?(?:E([+-]?\d+))?$/i.exec(text.trim())
  if (!m) return null
  const intDigits = m[1].replace(/^0+(?=\d)/, "")
  const frac = m[2] ?? ""
  const exp = m[3] ? parseInt(m[3], 10) : 0
  const scale = Math.max(0, frac.length - exp)
  const all = intDigits + frac
  const integer = Math.max(1, all.replace(/^0+/, "").length - scale)
  return { integer, scale }
}

function toColumns(stats: Map<string, FieldStats>, total: number): ColumnDef[] {
  const cols: ColumnDef[] = []
  for (const [name, s] of stats) {
    const types = [...s.types]
    let type = mergeTypes(s.types)
    // a field that is sometimes a document and sometimes null stays a document
    if (s.types.has("object") && types.filter((x) => x !== "null").length === 1) type = "document"
    const col: ColumnDef = {
      name,
      sourceType: types.filter((x) => x !== "null").join("|") || "null",
      type,
      nullable: s.count < total || s.types.has("null"),
      presence: total ? s.count / total : 0,
    }
    if (types.filter((x) => x !== "null").length > 1) col.mixedTypes = types.filter((x) => x !== "null")
    if (type === "decimal" && s.decScale !== undefined) {
      col.sampleIntegerDigits = s.decInt
      col.sampleScale = s.decScale
    }
    if (type === "document" && s.children) col.children = toColumns(s.children, s.count)
    if (type === "array") {
      col.elementType = s.elementTypes ? mergeTypes(s.elementTypes) : "text"
      if (s.elementChildren) col.elementChildren = toColumns(s.elementChildren, s.elementDocs ?? 0)
    }
    cols.push(col)
  }
  // _id first, then alphabetical
  return cols.sort((a, b) => (a.name === "_id" ? -1 : b.name === "_id" ? 1 : a.name.localeCompare(b.name)))
}

export function inferColumns(docs: Record<string, unknown>[]): ColumnDef[] {
  const stats = new Map<string, FieldStats>()
  for (const d of docs) observe(stats, d, 0)
  const cols = toColumns(stats, docs.length)
  if (!cols.some((c) => c.name === "_id")) {
    cols.unshift({ name: "_id", sourceType: "ObjectId", type: "objectid", nullable: false, presence: 1 })
  }
  return cols
}

/** Canonical value → BSON value for a MongoDB target field of canonical type `type`. */
export function toBson(value: unknown, type: CanonicalType | undefined, opts: CoerceOptions = {}): unknown {
  if (value === null || value === undefined) return null
  if (type === undefined) return value
  // values that are already BSON stay as they are when the type matches
  const bt = bsonType(value)
  switch (type) {
    case "int16":
    case "int32":
      return bt === "Int32" ? value : new Int32(coerce(value, "int32") as number)
    case "int64":
      return bt === "Long" ? value : Long.fromBigInt(coerce(value, "int64") as bigint)
    case "decimal": {
      if (bt === "Decimal128") return value
      let d = coerce(value, "decimal", { precision: opts.precision, scale: opts.scale }) as string
      // keep the source scale (numeric(12,2): 1.50 stays 1.50 in Decimal128)
      if (opts.scale !== undefined && opts.scale > 0) {
        const [i, f = ""] = d.split(".")
        d = `${i}.${f.padEnd(opts.scale, "0")}`
      }
      const digits = decimalDigits(normalizeDecimalString(d))
      if (digits.integer + Math.max(digits.fraction, opts.scale ?? 0) > 34) return Decimal128.fromStringWithRounding(d)
      return Decimal128.fromString(d)
    }
    case "float32":
    case "float64":
      return bt === "Double" ? value : new Double(coerce(value, "float64") as number)
    case "boolean":
      return coerce(value, "boolean")
    case "string":
    case "text":
      return typeof value === "string" ? value : coerce(value, "text")
    case "date": {
      if (value instanceof Date) return value
      const d = coerce(value, "date") as string
      const date = new Date(`${d}T00:00:00.000Z`)
      if (Number.isNaN(date.getTime())) throw new ConversionError(`Tanggal ${d} tidak bisa disimpan di MongoDB`)
      return date
    }
    case "time":
      return coerce(value, "time")
    case "timestamp":
    case "timestamptz": {
      if (value instanceof Date) return value
      const s = coerce(value, type) as string
      const date = timestampToDate(s)
      if (Number.isNaN(date.getTime())) throw new ConversionError(`Waktu ${s} tidak bisa disimpan di MongoDB`)
      return date
    }
    case "binary":
      if (bt === "Binary") return value
      return new Binary(coerce(value, "binary") as Buffer)
    case "uuid":
      if (bt === "Binary") return value
      return new UUID(coerce(value, "uuid") as string)
    case "objectid":
      if (bt === "ObjectId" || bt === "ObjectID") return value
      return new ObjectId(coerce(value, "objectid") as string)
    case "json":
      // keep BSON from MongoDB sources; plain JSON from relational sources
      return jsonNumbersToBson(typeof value === "string" ? coerce(value, "json") : value)
    case "array":
      return jsonNumbersToBson(Array.isArray(value) ? value : coerce(value, "array"))
    case "document":
      return jsonNumbersToBson(value && typeof value === "object" && !Array.isArray(value) ? value : coerce(value, "document"))
  }
}

/**
 * JSON numbers a double cannot hold exactly (JsonNumber, QA Q9) as Long (integers within int64) or Decimal128.
 * Other values (BSON from MongoDB sources included) are kept.
 */
export function jsonNumbersToBson(v: unknown): unknown {
  if (isJsonNull(v)) return null
  if (isJsonNumber(v)) {
    if (/^-?\d+$/.test(v.text)) {
      const n = BigInt(v.text)
      if (n >= -(2n ** 63n) && n < 2n ** 63n) return Long.fromBigInt(n)
    }
    const d = normalizeNumeral(v.text)
    return d.replace(/[-.]/g, "").replace(/^0+/, "").length > 34 ? Decimal128.fromStringWithRounding(d) : Decimal128.fromString(d)
  }
  if (Array.isArray(v)) return v.map(jsonNumbersToBson)
  if (v && typeof v === "object" && !bsonType(v) && !Buffer.isBuffer(v) && !(v instanceof Date) && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) out[k] = jsonNumbersToBson(x)
    return out
  }
  return v
}

/** MongoDB field type (display) for a canonical type, with warnings. */
export function canonicalToMongo(col: { type: CanonicalType; precision?: number; scale?: number }): {
  nativeType: string
  warnings: string[]
} {
  const warnings: string[] = []
  switch (col.type) {
    case "int16":
    case "int32":
      return { nativeType: "int", warnings }
    case "int64":
      return { nativeType: "long", warnings }
    case "decimal":
      if ((col.precision ?? 0) > 34) warnings.push(`Presisi ${col.precision} melebihi Decimal128 (34 digit); nilai dibulatkan.`)
      return { nativeType: "decimal", warnings }
    case "float32":
    case "float64":
      return { nativeType: "double", warnings }
    case "boolean":
      return { nativeType: "bool", warnings }
    case "string":
    case "text":
      return { nativeType: "string", warnings }
    case "date":
      warnings.push("Tanggal disimpan sebagai Date pukul 00:00 UTC.")
      return { nativeType: "date", warnings }
    case "time":
      warnings.push("MongoDB tidak punya tipe jam; disimpan sebagai teks HH:MM:SS.")
      return { nativeType: "string", warnings }
    case "timestamp":
      warnings.push("Waktu tanpa zona dianggap UTC; presisi menjadi milidetik.")
      return { nativeType: "date", warnings }
    case "timestamptz":
      warnings.push("Presisi waktu menjadi milidetik (mikrodetik dipotong).")
      return { nativeType: "date", warnings }
    case "binary":
      return { nativeType: "binData", warnings }
    case "json":
    case "document":
      return { nativeType: "object", warnings }
    case "array":
      return { nativeType: "array", warnings }
    case "uuid":
      return { nativeType: "binData (UUID)", warnings }
    case "objectid":
      return { nativeType: "objectId", warnings }
  }
}
