import type { CanonicalType, ColumnDef, Row } from "../../core/canonical.js"
import { ConversionError, normalizeDecimalString, toCanonicalTimestamp, toCanonicalTimestamptz, toPlainJson } from "../../core/canonical.js"
import { parseJsonLossless } from "../../core/json.js"

/** [name] with ] doubled: every name is quoted exactly as the catalog reports it. */
export const quoteMs = (name: string) => `[${name.replace(/]/g, "]]")}]`
export const qualifiedMs = (schema: string | undefined, name: string) => (schema ? `${quoteMs(schema)}.${quoteMs(name)}` : quoteMs(name))
/** sysname: identifiers up to 128 characters. */
export const SQLSERVER_MAX_IDENTIFIER = 128
/** At most 2,100 parameters per request (a few are kept free for the statement's own parameters). */
export const SQLSERVER_MAX_PARAMS = 2090
/** A table value constructor (VALUES (...), (...)) takes at most 1,000 rows. */
export const SQLSERVER_MAX_VALUES_ROWS = 1000

/** Base type name in lower case: "nvarchar(max)" → "nvarchar". */
export function sqlServerBaseType(type: string): string {
  return type
    .toLowerCase()
    .replace(/\(.*\)/, "")
    .trim()
}

export interface SqlServerColumnInfo {
  /** sys.types name of the column's system type (alias types resolved to their base type). */
  dataType: string
  /** sys.columns.max_length: bytes, -1 for (max). */
  maxLength: number
  precision: number
  scale: number
}

/** sys.columns → canonical type. */
export function sqlServerToCanonical(c: SqlServerColumnInfo): Pick<ColumnDef, "type" | "length" | "precision" | "scale"> {
  const t = c.dataType.toLowerCase()
  switch (t) {
    // tinyint is 0–255 (unsigned): int16 holds it; the target needs at least smallint for it
    case "tinyint":
    case "smallint":
      return { type: "int16" }
    case "int":
      return { type: "int32" }
    case "bigint":
      return { type: "int64" }
    case "decimal":
    case "numeric":
      return { type: "decimal", precision: c.precision, scale: c.scale }
    case "money":
      return { type: "decimal", precision: 19, scale: 4 }
    case "smallmoney":
      return { type: "decimal", precision: 10, scale: 4 }
    case "real":
      return { type: "float32" }
    case "float":
      // float(1-24) is stored as real
      return c.precision <= 24 ? { type: "float32" } : { type: "float64" }
    case "bit":
      return { type: "boolean" }
    case "char":
    case "varchar":
      return c.maxLength === -1 ? { type: "text" } : { type: "string", length: c.maxLength }
    case "nchar":
    case "nvarchar":
      return c.maxLength === -1 ? { type: "text" } : { type: "string", length: Math.floor(c.maxLength / 2) }
    case "text":
    case "ntext":
    case "xml":
      return { type: "text" }
    case "binary":
    case "varbinary":
    case "image":
    case "timestamp": // rowversion
      return { type: "binary" }
    case "date":
      return { type: "date" }
    case "time":
      return { type: "time", precision: c.scale }
    // datetime keeps 1/300 s (values end in .000/.003/.007): 3 digits
    case "datetime":
      return { type: "timestamp", precision: 3 }
    case "smalldatetime":
      return { type: "timestamp", precision: 0 }
    case "datetime2":
      return { type: "timestamp", precision: c.scale }
    case "datetimeoffset":
      return { type: "timestamptz", precision: c.scale }
    case "uniqueidentifier":
      return { type: "uuid" }
    case "json":
      return { type: "json" }
    // read as text: sql_variant (its value as text, the type of each value is lost), geography/geometry (WKT, SRID
    // lost), hierarchyid (/1/2/ path)
    case "sql_variant":
      return { type: "string", length: 8000 }
    case "geography":
    case "geometry":
      return { type: "text" }
    case "hierarchyid":
      return { type: "string", length: 4000 }
    default:
      return { type: "text" }
  }
}

/** "nvarchar(40)", "decimal(12,2)", "datetime2(3)", "varbinary(max)": the type as a DBA writes it. */
export function describeSqlServerType(c: SqlServerColumnInfo): string {
  const t = c.dataType.toLowerCase()
  switch (t) {
    case "char":
    case "varchar":
    case "binary":
    case "varbinary":
      return `${t}(${c.maxLength === -1 ? "max" : c.maxLength})`
    case "nchar":
    case "nvarchar":
      return `${t}(${c.maxLength === -1 ? "max" : Math.floor(c.maxLength / 2)})`
    case "decimal":
    case "numeric":
      return `${t}(${c.precision},${c.scale})`
    case "datetime2":
    case "datetimeoffset":
    case "time":
      return `${t}(${c.scale})`
    case "float":
      return c.precision <= 24 ? "real" : "float"
    case "timestamp":
      return "rowversion"
    default:
      return t
  }
}

/**
 * SELECT expression for a column. Values whose driver type would lose precision are converted to exact text on the
 * server: decimal/money (JS number), date/time types (JS Date has milliseconds and a time zone), uniqueidentifier
 * (upper case), spatial/variant types (no driver type).
 */
export function sqlServerSelectExpr(col: { name: string; sourceType?: string; type?: CanonicalType }, alias = true): string {
  const q = quoteMs(col.name)
  const as = alias ? ` AS ${q}` : ""
  const base = sqlServerBaseType(col.sourceType ?? "")
  switch (base) {
    case "decimal":
    case "numeric":
      return `CONVERT(varchar(50), ${q})${as}`
    // style 2: four decimals (the default style rounds money to two)
    case "money":
    case "smallmoney":
      return `CONVERT(varchar(50), ${q}, 2)${as}`
    case "bigint":
      return `CONVERT(varchar(20), ${q})${as}`
    case "date":
      return `CONVERT(varchar(10), ${q}, 23)${as}`
    case "time":
      return `CONVERT(varchar(16), ${q})${as}`
    case "datetime":
    case "smalldatetime":
    case "datetime2":
      return `CONVERT(varchar(27), ${q}, 126)${as}`
    case "datetimeoffset":
      return `CONVERT(varchar(27), CONVERT(datetime2(7), SWITCHOFFSET(${q}, '+00:00')), 126) + 'Z'${as}`
    case "uniqueidentifier":
      return `LOWER(CONVERT(char(36), ${q}))${as}`
    case "sql_variant":
      return `CONVERT(nvarchar(4000), ${q})${as}`
    case "geography":
    case "geometry":
      return `${q}.STAsText()${as}`
    case "hierarchyid":
      return `${q}.ToString()${as}`
    case "xml":
    case "json":
      return `CONVERT(nvarchar(max), ${q})${as}`
  }
  // target tables written by this app (no source type): by canonical type
  if (!col.sourceType) {
    switch (col.type) {
      case "decimal":
        return `CONVERT(varchar(50), ${q})${as}`
      case "int64":
        return `CONVERT(varchar(20), ${q})${as}`
      case "date":
        return `CONVERT(varchar(10), ${q}, 23)${as}`
      case "time":
        return `CONVERT(varchar(16), ${q})${as}`
      case "timestamp":
        return `CONVERT(varchar(27), ${q}, 126)${as}`
      case "timestamptz":
        return `CONVERT(varchar(27), CONVERT(datetime2(7), SWITCHOFFSET(${q}, '+00:00')), 126) + 'Z'${as}`
      case "uuid":
        return `LOWER(CONVERT(char(36), ${q}))${as}`
    }
  }
  return q
}

export const sqlServerSelectList = (cols: { name: string; sourceType?: string; type?: CanonicalType }[]) => cols.map((c) => sqlServerSelectExpr(c)).join(", ")

/** Converts a value fetched by the mssql driver (with the select expressions above) to the canonical form. */
export function canonicalSqlServerValue(v: unknown, col: { type: CanonicalType; sourceType?: string; name?: string }): unknown {
  if (v === null || v === undefined) return null
  switch (col.type) {
    case "int16":
    case "int32":
      return typeof v === "number" ? v : Number(v)
    case "int64":
      return typeof v === "bigint" ? v : BigInt(String(v).trim())
    case "decimal":
      return normalizeDecimalString(String(v))
    case "float32":
      return Math.fround(Number(v))
    case "float64":
      return Number(v)
    case "boolean":
      if (typeof v === "boolean") return v
      return Number(v) !== 0
    case "binary":
      return Buffer.isBuffer(v) ? v : Buffer.from(String(v), "utf8")
    case "timestamp":
      return toCanonicalTimestamp(v)
    case "timestamptz":
      return toCanonicalTimestamptz(v)
    case "date":
      return v instanceof Date ? toCanonicalTimestamp(v).slice(0, 10) : String(v).slice(0, 10)
    case "time": {
      const s = v instanceof Date ? toCanonicalTimestamp(v).slice(11) : String(v)
      // "HH:MM:SS.fffffff" → canonical: 6 digits at most, trailing zeros dropped
      const m = /^(\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/.exec(s.trim())
      if (!m) return s
      const frac = (m[2] ?? "").slice(0, 6).replace(/0+$/, "")
      return frac ? `${m[1]}.${frac}` : m[1]
    }
    case "uuid":
      return String(v).toLowerCase()
    case "json":
    case "array":
    case "document":
      if (typeof v === "string") {
        try {
          return parseJsonLossless(v)
        } catch {
          return v
        }
      }
      return toPlainJson(v)
    default:
      if (Buffer.isBuffer(v)) return v.toString("utf8")
      return typeof v === "string" ? v : String(v)
  }
}

export function canonicalSqlServerRow(row: Row, table: { columns: { name: string; type: CanonicalType; sourceType?: string }[] }): Row {
  const out: Row = {}
  for (const col of table.columns) {
    if (!(col.name in row)) continue
    out[col.name] = canonicalSqlServerValue(row[col.name], col)
  }
  return out
}

/** Canonical → SQL Server native type for target DDL (SQL Server 2019 and later). */
export function canonicalToSqlServer(col: {
  type: CanonicalType
  length?: number
  precision?: number
  scale?: number
  isKey: boolean
}): { nativeType: string; warnings: string[] } {
  const warnings: string[] = []
  switch (col.type) {
    case "int16":
      return { nativeType: "smallint", warnings }
    case "int32":
      return { nativeType: "int", warnings }
    case "int64":
      return { nativeType: "bigint", warnings }
    case "decimal": {
      if (col.precision === undefined || col.precision <= 0) {
        warnings.push(
          "Desimal tanpa presisi di sumber; SQL Server tidak punya desimal tanpa batas, dipakai decimal(38,10). Nilai dengan lebih dari 28 digit di depan koma gagal (masuk daftar Baris gagal) dan lebih dari 10 digit di belakang koma dibulatkan."
        )
        return { nativeType: "decimal(38,10)", warnings }
      }
      let p = col.precision
      let s = col.scale ?? 0
      if (p > 38) {
        const intDigits = p - s
        s = Math.max(0, Math.min(s, 38 - Math.min(intDigits, 38)))
        p = 38
        warnings.push(`Presisi ${col.precision} melebihi batas SQL Server (38); dipakai decimal(38,${s}). Nilai yang tidak muat masuk daftar Baris gagal.`)
      }
      if (s > p) p = s
      return { nativeType: `decimal(${p},${s})`, warnings }
    }
    case "float32":
      return { nativeType: "real", warnings }
    case "float64":
      warnings.push("float SQL Server tidak menyimpan NaN/Infinity; nilai seperti itu masuk daftar Baris gagal.")
      return { nativeType: "float", warnings }
    case "boolean":
      return { nativeType: "bit", warnings }
    case "string": {
      // nvarchar(n) counts UTF-16 code units, the canonical length counts characters (code points, as PostgreSQL,
      // MySQL and Oracle CHAR semantics do): a character outside the BMP (emoji, many scripts) takes two units, so n
      // characters need nvarchar(2n). Index keys are limited to 900 bytes (clustered PK): nvarchar(450).
      if (col.isKey) {
        if (col.length && col.length <= 225) return { nativeType: `nvarchar(${col.length * 2})`, warnings }
        if (col.length && col.length <= 450) return { nativeType: "nvarchar(450)", warnings }
        warnings.push("Kolom kunci bertipe teks panjang; di SQL Server dipakai nvarchar(450) (batas kunci indeks 900 byte). Nilai lebih panjang akan gagal.")
        return { nativeType: "nvarchar(450)", warnings }
      }
      if (col.length && col.length <= 2000) return { nativeType: `nvarchar(${col.length * 2})`, warnings }
      return { nativeType: "nvarchar(max)", warnings }
    }
    case "text":
      if (col.isKey) {
        warnings.push("Kolom kunci bertipe teks panjang; di SQL Server dipakai nvarchar(450) (batas kunci indeks 900 byte). Nilai lebih panjang akan gagal.")
        return { nativeType: "nvarchar(450)", warnings }
      }
      return { nativeType: "nvarchar(max)", warnings }
    case "date":
      return { nativeType: "date", warnings }
    case "time":
      return { nativeType: `time(${Math.min(7, col.precision ?? 6)})`, warnings }
    case "timestamp":
      return { nativeType: `datetime2(${Math.min(7, col.precision ?? 6)})`, warnings }
    case "timestamptz":
      return { nativeType: `datetimeoffset(${Math.min(7, col.precision ?? 6)})`, warnings }
    case "binary":
      if (col.isKey) {
        warnings.push("Kolom kunci biner; di SQL Server dipakai varbinary(900).")
        return { nativeType: "varbinary(900)", warnings }
      }
      return { nativeType: "varbinary(max)", warnings }
    case "json":
    case "array":
    case "document":
      if (col.isKey) {
        warnings.push("JSON tidak bisa menjadi kunci di SQL Server; dipakai nvarchar(450).")
        return { nativeType: "nvarchar(450)", warnings }
      }
      return { nativeType: "nvarchar(max)", warnings }
    case "uuid":
      return { nativeType: "uniqueidentifier", warnings }
    case "objectid":
      return { nativeType: "varchar(24)", warnings }
  }
}

/**
 * Parameter value and the SQL that converts it to the column type. Every value except numbers, bits and bytes is
 * sent as nvarchar and CAST on the server: decimals stay exact, timestamps keep 6 digits (a JS Date has 3).
 */
export function sqlServerBindExpr(param: string, type: CanonicalType | undefined, nativeType?: string): string {
  const native = (nativeType ?? "").trim()
  const base = sqlServerBaseType(native)
  if (!native) return param
  switch (base) {
    // text in ISO 8601 with 6 digits: datetime/smalldatetime accept at most 3 in a string, datetime2 any
    case "datetime":
    case "smalldatetime":
      return `CAST(CAST(${param} AS datetime2(7)) AS ${native})`
    case "date":
      return type === "timestamp" || type === "timestamptz" ? `CAST(CAST(${param} AS datetime2(7)) AS date)` : `CAST(${param} AS date)`
    case "datetime2":
    case "datetimeoffset":
    case "time":
    case "decimal":
    case "numeric":
    case "money":
    case "smallmoney":
    case "uniqueidentifier":
    case "bigint":
    case "xml":
      return `CAST(${param} AS ${native})`
    default:
      return param
  }
}

/** Converts a canonical value into the value bound for sqlServerBindExpr. */
export function toSqlServerBind(value: unknown, type?: CanonicalType, nativeType?: string): unknown {
  if (value === null || value === undefined) return null
  const base = sqlServerBaseType(nativeType ?? "")
  if (typeof value === "bigint") return value.toString()
  if (typeof value === "boolean") return base === "bit" || !base ? value : value ? 1 : 0
  if (Buffer.isBuffer(value)) return value
  if (type === "json" || type === "array" || type === "document" || (typeof value === "object" && !(value instanceof Date))) {
    return JSON.stringify(toPlainJson(value))
  }
  if (typeof value === "string") {
    // PostgreSQL infinity/-infinity dates and timestamps: SQL Server has no such value (named here instead of
    // SQL Server's "Conversion failed when converting date and/or time from character string")
    if ((type === "timestamp" || type === "timestamptz" || type === "date") && /^[+-]?infinity$/i.test(value.trim())) {
      throw new ConversionError(`SQL Server tidak bisa menyimpan tanggal/waktu ${value.trim()} (tidak ada nilai tak hingga di datetime2/date)`)
    }
    if (type === "timestamp") return toCanonicalTimestamp(value)
    if (type === "timestamptz") return toCanonicalTimestamptz(value).replace(/Z$/, "+00:00")
    if (type === "date") return value.slice(0, 10)
    if (type === "float32" || type === "float64") {
      const n = Number(value.replace(/^([+-]?)inf(inity)?$/i, "$1Infinity"))
      if (Number.isNaN(n) && !/^nan$/i.test(value.trim())) throw new ConversionError(`Bukan angka: "${value}"`)
      return n
    }
    if (type === "int16" || type === "int32") return Number(value)
    if (type === "uuid") return value
  }
  if (typeof value === "number" && (type === "float32" || type === "float64") && !Number.isFinite(value)) {
    throw new ConversionError(`SQL Server tidak bisa menyimpan ${value} di kolom float`)
  }
  if (value instanceof Date) {
    if (type === "timestamptz") return toCanonicalTimestamptz(value).replace(/Z$/, "+00:00")
    if (type === "date") return toCanonicalTimestamp(value).slice(0, 10)
    return toCanonicalTimestamp(value)
  }
  return value
}

/** LOB-like column types whose values may be very long (sent as nvarchar(max)/varbinary(max)). */
export function isMaxType(nativeType: string | undefined): boolean {
  const n = (nativeType ?? "").toLowerCase()
  return /\(max\)/.test(n) || ["text", "ntext", "image", "xml", "json"].includes(sqlServerBaseType(n))
}

/** LSN (binary(10)) as 20 hex characters; comparable as strings. */
export const lsnHex = (b: Buffer | Uint8Array | string | null | undefined): string | null => {
  if (b === null || b === undefined) return null
  if (typeof b === "string") return b.replace(/^0x/i, "").toLowerCase().padStart(20, "0")
  return Buffer.from(b).toString("hex").padStart(20, "0")
}
export const lsnBuf = (hex: string): Buffer => Buffer.from(hex.padStart(20, "0"), "hex")
export const compareLsn = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
/** "0000002B:000005D7:0003": the LSN as SQL Server tools print it. */
export const describeLsn = (hex: string): string => {
  const h = hex.toUpperCase().padStart(20, "0")
  return `${h.slice(0, 8)}:${h.slice(8, 16)}:${h.slice(16)}`
}

/** Bit `ordinal` (1-based column_ordinal of cdc.captured_columns) of __$update_mask. */
export function updateMaskHas(mask: Buffer | null | undefined, ordinal: number): boolean {
  if (!mask || !mask.length) return true
  const byte = mask.length - 1 - Math.floor((ordinal - 1) / 8)
  if (byte < 0) return false
  return (mask[byte] & (1 << ((ordinal - 1) % 8))) !== 0
}
