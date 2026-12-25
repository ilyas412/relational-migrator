import type { CanonicalType, ColumnDef, Row, TableSchema } from "../../core/canonical.js"
import { toCanonicalTimestamp, toCanonicalTimestamptz, toPlainJson } from "../../core/canonical.js"
import { SPATIAL_TYPES } from "./spatial.js"
import { parseJsonColumn } from "../../core/json.js"

export const quoteId = (name: string) => "`" + name.replace(/`/g, "``") + "`"
export const qualifiedMy = (db: string | undefined, name: string) => (db ? `${quoteId(db)}.${quoteId(name)}` : quoteId(name))

/** Maps information_schema.columns (DATA_TYPE, COLUMN_TYPE) to the canonical type. */
export function mysqlToCanonical(dataType: string, columnType: string, charLen: number | null, precision: number | null, scale: number | null): Pick<ColumnDef, "type" | "length" | "precision" | "scale"> {
  const unsigned = /unsigned/i.test(columnType)
  switch (dataType.toLowerCase()) {
    case "tinyint":
      return { type: "int16" }
    case "smallint":
      return { type: unsigned ? "int32" : "int16" }
    case "mediumint":
      return { type: "int32" }
    case "int":
    case "integer":
      return { type: unsigned ? "int64" : "int32" }
    case "bigint":
      return unsigned ? { type: "decimal", precision: 20, scale: 0 } : { type: "int64" }
    case "decimal":
    case "numeric":
      return { type: "decimal", precision: precision ?? undefined, scale: scale ?? 0 }
    case "float":
      return { type: "float32" }
    case "double":
    case "real":
      return { type: "float64" }
    case "bit":
      return /^bit\(1\)$/i.test(columnType) ? { type: "boolean" } : { type: "binary" }
    case "char":
    case "varchar":
      return { type: "string", length: charLen ?? undefined }
    case "tinytext":
    case "text":
    case "mediumtext":
    case "longtext":
      return { type: "text" }
    case "binary":
    case "varbinary":
    case "tinyblob":
    case "blob":
    case "mediumblob":
    case "longblob":
      return { type: "binary" }
    case "date":
      return { type: "date" }
    case "time":
      return { type: "time" }
    case "datetime":
      return { type: "timestamp" }
    case "timestamp":
      return { type: "timestamptz" }
    case "year":
      return { type: "int16" }
    case "json":
      return { type: "json" }
    // spatial: EWKT text (see spatial.ts)
    case "geometry":
    case "point":
    case "linestring":
    case "polygon":
    case "multipoint":
    case "multilinestring":
    case "multipolygon":
    case "geometrycollection":
    case "geomcollection":
      return { type: "text" }
    case "enum":
    case "set":
      return { type: "string", length: charLen ?? undefined }
    default:
      return { type: "string" }
  }
}

/** Canonical → MySQL native type for target DDL. */
export function canonicalToMysql(col: {
  type: CanonicalType
  length?: number
  precision?: number
  scale?: number
  isKey: boolean
}): { nativeType: string; warnings: string[] } {
  const warnings: string[] = []
  switch (col.type) {
    case "int16":
      return { nativeType: "SMALLINT", warnings }
    case "int32":
      return { nativeType: "INT", warnings }
    case "int64":
      return { nativeType: "BIGINT", warnings }
    case "decimal": {
      if (col.precision === undefined || col.precision <= 0) {
        warnings.push(
          "Desimal tanpa presisi di sumber; di MySQL dipakai DECIMAL(65,30). Nilai dengan lebih dari 30 digit di belakang koma akan dibulatkan, dan bagian bulat paling banyak 35 digit (nilai yang lebih besar masuk ke daftar Baris gagal)."
        )
        return { nativeType: "DECIMAL(65,30)", warnings }
      }
      let p = col.precision
      let s = col.scale ?? 0
      if (p > 65) {
        warnings.push(`Presisi ${p} melebihi batas MySQL (65); dipakai 65.`)
        p = 65
      }
      if (s > 30) {
        warnings.push(`Skala ${s} melebihi batas MySQL (30); nilai dibulatkan ke 30 digit.`)
        s = 30
      }
      if (s > p) s = p
      return { nativeType: `DECIMAL(${p},${s})`, warnings }
    }
    case "float32":
      return { nativeType: "FLOAT", warnings }
    case "float64":
      return { nativeType: "DOUBLE", warnings }
    case "boolean":
      return { nativeType: "TINYINT(1)", warnings }
    case "string": {
      if (col.length && col.length <= 16383) {
        if (col.isKey && col.length > 768) {
          warnings.push(`Kolom kunci VARCHAR(${col.length}) melebihi batas indeks InnoDB (3072 byte); dipakai VARCHAR(768).`)
          return { nativeType: "VARCHAR(768)", warnings }
        }
        return { nativeType: `VARCHAR(${col.length})`, warnings }
      }
      if (col.isKey) {
        warnings.push("Kolom kunci bertipe teks panjang; di MySQL dipakai VARCHAR(255). Nilai lebih panjang akan gagal.")
        return { nativeType: "VARCHAR(255)", warnings }
      }
      return { nativeType: "LONGTEXT", warnings }
    }
    case "text":
      if (col.isKey) {
        warnings.push("Kolom kunci bertipe TEXT; di MySQL dipakai VARCHAR(255). Nilai lebih panjang akan gagal.")
        return { nativeType: "VARCHAR(255)", warnings }
      }
      return { nativeType: "LONGTEXT", warnings }
    case "date":
      return { nativeType: "DATE", warnings }
    case "time":
      return { nativeType: "TIME(6)", warnings }
    case "timestamp":
      return { nativeType: "DATETIME(6)", warnings }
    case "timestamptz":
      warnings.push("MySQL tidak menyimpan zona waktu: nilai disimpan sebagai DATETIME(6) dalam UTC.")
      return { nativeType: "DATETIME(6)", warnings }
    case "binary":
      if (col.isKey) {
        warnings.push("Kolom kunci biner; di MySQL dipakai VARBINARY(255).")
        return { nativeType: "VARBINARY(255)", warnings }
      }
      return { nativeType: "LONGBLOB", warnings }
    case "json":
    case "array":
    case "document":
      if (col.isKey) {
        warnings.push("JSON tidak bisa menjadi kunci di MySQL; dipakai VARCHAR(255).")
        return { nativeType: "VARCHAR(255)", warnings }
      }
      return { nativeType: "JSON", warnings }
    case "uuid":
      return { nativeType: "CHAR(36)", warnings }
    case "objectid":
      return { nativeType: "CHAR(24)", warnings }
  }
}

/**
 * SELECT list for a table. FLOAT columns are read as DOUBLE because MySQL's text protocol
 * prints FLOAT with only 6 significant digits (that would silently lose precision).
 */
export function mysqlSelectList(columns: { name: string; type?: CanonicalType }[]): string {
  return columns.map((c) => (c.type === "float32" ? `(${quoteId(c.name)} + 0E0) AS ${quoteId(c.name)}` : quoteId(c.name))).join(", ")
}

/** Column definition from a binlog table map (COLUMN_TYPE only, e.g. "varchar(400)", "decimal(12,2) unsigned"). */
export function mysqlColumnFromType(name: string, columnType: string): ColumnDef {
  const m = /^([a-z]+)(?:\((\d+)(?:,(\d+))?\))?/i.exec(columnType.trim())
  const dataType = (m?.[1] ?? columnType).toLowerCase()
  const a = m?.[2] !== undefined ? Number(m[2]) : null
  const b = m?.[3] !== undefined ? Number(m[3]) : null
  const numeric = dataType === "decimal" || dataType === "numeric"
  const charLen = dataType === "char" || dataType === "varchar" ? a : null
  return {
    name,
    sourceType: columnType,
    nullable: true,
    ...(SPATIAL_TYPES.has(dataType) ? { spatial: true } : {}),
    ...mysqlToCanonical(dataType, columnType, charLen, numeric ? a : null, numeric ? b : null),
  }
}

/** Normalizes a row from mysql2 or zongji into canonical values using the table's column types. */
export function canonicalMysqlRow(row: Row, table: TableSchema): Row {
  const out: Row = {}
  for (const col of table.columns) {
    if (!(col.name in row)) continue
    const v = row[col.name]
    out[col.name] = canonicalMysqlValue(v, col)
    // QA Rendah: zero dates become NULL; counted so the job log says so instead of hiding it
    if (out[col.name] === null && typeof v === "string" && isZeroDate(v)) {
      const seen = zeroDates.get(table) ?? new Map<string, number>()
      seen.set(col.name, (seen.get(col.name) ?? 0) + 1)
      zeroDates.set(table, seen)
    }
  }
  return out
}

/**
 * A binlog row: like canonicalMysqlRow, but spatial columns are left out (undefined): the binlog decoder parses them
 * into objects without SRID, so CDC reads them back from the source by key (engine/unchanged.ts; QA Q8).
 */
export function canonicalBinlogRow(row: Row, table: TableSchema): Row {
  const out = canonicalMysqlRow(row, table)
  for (const col of table.columns) if (col.spatial && col.name in out) out[col.name] = undefined
  return out
}

export function canonicalMysqlValue(v: unknown, col: ColumnDef): unknown {
  if (v === null || v === undefined) return null
  switch (col.type) {
    case "int64":
      return typeof v === "bigint" ? v : BigInt(String(v))
    case "int16":
    case "int32":
      return typeof v === "number" ? v : Number(v)
    case "decimal":
      return String(v)
    case "float32":
      return Math.fround(Number(v))
    case "float64":
      return Number(v)
    case "boolean":
      if (Buffer.isBuffer(v)) return v.length > 0 && v[v.length - 1] !== 0
      return Boolean(Number(v))
    case "binary":
      if (Buffer.isBuffer(v)) return v
      if (typeof v === "number" || typeof v === "bigint") {
        // zongji decodes BIT(n) as a number; turn it into big-endian bytes
        const n = BigInt(v)
        const bytes = Math.max(1, Math.ceil((col.sourceType.match(/bit\((\d+)\)/i)?.[1] ? Number(col.sourceType.match(/bit\((\d+)\)/i)![1]) : 8) / 8))
        const buf = Buffer.alloc(bytes)
        let x = n
        for (let i = bytes - 1; i >= 0; i--) {
          buf[i] = Number(x & 0xffn)
          x >>= 8n
        }
        return buf
      }
      return Buffer.from(String(v), "binary")
    case "date":
      if (typeof v === "string" && isZeroDate(v)) return null
      return v instanceof Date ? toCanonicalTimestamp(v).slice(0, 10) : String(v)
    case "time":
      return String(v)
    case "timestamp":
      if (typeof v === "string" && isZeroDate(v)) return null
      // invalid calendar dates allowed by a lax sql_mode ("2021-02-00"): passed on as text so the row lands in
      // error records at the mapping stage instead of being shifted to another day or failing the whole read
      if (typeof v === "string") return tryOr(() => toCanonicalTimestamp(v), v)
      return toCanonicalTimestamp(v)
    case "timestamptz":
      // Sessions run with time_zone '+00:00': text without zone is UTC.
      if (typeof v === "string" && isZeroDate(v)) return null
      if (typeof v === "string") return tryOr(() => toCanonicalTimestamptz(v), v)
      return toCanonicalTimestamptz(v)
    case "json":
    case "array":
    case "document":
      if (typeof v === "string") {
        try {
          return parseJsonColumn(v)
        } catch {
          return v
        }
      }
      return toPlainJson(v)
    default:
      if (Buffer.isBuffer(v)) return v.toString("utf8")
      if (Array.isArray(v)) return v.join(",")
      return typeof v === "string" ? v : String(v)
  }
}

/** Converts a canonical value into a mysql2 query parameter. */
export function toMysqlParam(value: unknown, type?: CanonicalType): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === "bigint") return value.toString()
  if (typeof value === "boolean") return value ? 1 : 0
  if (typeof value === "number" && !Number.isFinite(value)) throw nonFiniteError(value)
  // mysql2 writes the number -0 as "0"; MySQL DOUBLE keeps the sign of the text '-0' (QA B2)
  if (Object.is(value, -0)) return "-0"
  if (typeof value === "string" && (type === "float32" || type === "float64") && /^[+-]?(nan|inf(inity)?)$/i.test(value)) {
    throw nonFiniteError(Number(value.replace(/inf$/i, "Infinity")))
  }
  if (Buffer.isBuffer(value)) return value
  if (type === "json" || type === "array" || type === "document" || (typeof value === "object" && !Buffer.isBuffer(value))) {
    return JSON.stringify(toPlainJson(value))
  }
  if (typeof value === "string" && (type === "timestamp" || type === "timestamptz")) {
    // canonical "YYYY-MM-DDTHH:MM:SS.ffffff[Z]" → MySQL literal "YYYY-MM-DD HH:MM:SS.ffffff"
    return value.replace("T", " ").replace(/Z$/, "")
  }
  return value
}

/** MySQL has no NaN or Infinity; without this check the driver would emit them as bare SQL identifiers. */
function nonFiniteError(n: number): Error {
  return new Error(`MySQL tidak bisa menyimpan ${Number.isNaN(n) ? "NaN" : n > 0 ? "Infinity" : "-Infinity"}; ganti nilainya dengan NULL lewat processor (mis. kolom turunan atau nilai default)`)
}

const zeroDates = new WeakMap<TableSchema, Map<string, number>>()

/** Zero dates read as NULL since the last call, per column of `table` (then reset). */
export function takeZeroDates(table: TableSchema): Map<string, number> | null {
  const seen = zeroDates.get(table)
  zeroDates.delete(table)
  return seen ?? null
}

/** MySQL "zero" date/datetime ("0000-00-00", "0000-00-00 00:00:00[.000]"): no date, read as NULL (like Connector/J). */
export function isZeroDate(v: string): boolean {
  return /^0000-00-00(?:[ T]00:00:00(?:\.0+)?)?$/.test(v.trim())
}

function tryOr<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}
