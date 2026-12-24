import type { CanonicalType, ColumnDef, Row, TableSchema } from "../../core/canonical.js"
import { ConversionError, normalizeDecimalString, toCanonicalTimestamp, toCanonicalTimestamptz, toPlainJson } from "../../core/canonical.js"
import { parseJsonLossless } from "../../core/json.js"

/**
 * Oracle identifiers are stored in upper case unless created quoted. Every name is quoted exactly as the data
 * dictionary reports it (case kept), so mixed-case names written by other databases work too.
 */
export const quoteOra = (name: string) => {
  if (name.includes('"')) throw new Error(`Nama Oracle tidak boleh berisi tanda kutip ganda: ${name}`)
  return `"${name}"`
}
export const qualifiedOra = (schema: string | undefined, name: string) => (schema ? `${quoteOra(schema)}.${quoteOra(name)}` : quoteOra(name))
/** Oracle 12.2+: identifiers up to 128 bytes. */
export const ORACLE_MAX_IDENTIFIER = 128
/** Oracle allows at most 1,000 expressions in an IN list (ORA-01795). */
export const ORACLE_IN_LIMIT = 1000

/** Session settings every connection runs with: exact text formats, UTC, byte-order comparisons. */
export const ORACLE_SESSION_SQL = [
  `ALTER SESSION SET TIME_ZONE = '+00:00'`,
  `ALTER SESSION SET NLS_NUMERIC_CHARACTERS = '.,'`,
  `ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS'`,
  `ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.FF6'`,
  `ALTER SESSION SET NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.FF6TZH:TZM'`,
  // keyset paging compares keys with > and orders with ORDER BY: both must use the same (binary) collation
  `ALTER SESSION SET NLS_SORT = BINARY`,
  `ALTER SESSION SET NLS_COMP = BINARY`,
]

const TS_FMT = `'YYYY-MM-DD"T"HH24:MI:SS.FF6'`
const DATE_FMT = `'YYYY-MM-DD"T"HH24:MI:SS'`

/** Base type name without length/precision: "TIMESTAMP(6) WITH TIME ZONE" → "TIMESTAMP WITH TIME ZONE". */
export function oracleBaseType(dataType: string): string {
  return dataType
    .toUpperCase()
    .replace(/\(\d+\)/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

export interface OracleColumnInfo {
  dataType: string
  precision: number | null
  scale: number | null
  /** CHAR_LENGTH: length in characters for character columns. */
  charLength: number | null
  /** CHAR_USED: 'B' byte or 'C' char semantics. */
  charUsed?: string | null
  dataLength?: number | null
}

/** ALL_TAB_COLUMNS → canonical type. */
export function oracleToCanonical(c: OracleColumnInfo): Pick<ColumnDef, "type" | "length" | "precision" | "scale"> {
  const base = oracleBaseType(c.dataType)
  switch (base) {
    case "NUMBER": {
      // NUMBER without precision holds up to 38 significant digits with any scale: exact decimal
      if (c.precision === null && (c.scale === null || c.scale === undefined)) return { type: "decimal" }
      // NUMBER(*,0) / INTEGER: precision null, scale 0
      if (c.precision === null) return { type: "decimal", precision: 38, scale: 0 }
      const scale = c.scale ?? 0
      if (scale < 0) return { type: "decimal", precision: c.precision - scale, scale: 0 }
      if (scale === 0) {
        if (c.precision <= 4) return { type: "int16" }
        if (c.precision <= 9) return { type: "int32" }
        if (c.precision <= 18) return { type: "int64" }
        return { type: "decimal", precision: c.precision, scale: 0 }
      }
      return { type: "decimal", precision: c.precision, scale }
    }
    // FLOAT(b) is a NUMBER with binary precision (up to 126 bits = 38 decimal digits): kept exact as decimal
    case "FLOAT":
      return { type: "decimal" }
    case "BINARY_FLOAT":
      return { type: "float32" }
    case "BINARY_DOUBLE":
      return { type: "float64" }
    case "VARCHAR2":
    case "NVARCHAR2":
    case "CHAR":
    case "NCHAR":
    case "VARCHAR":
      return { type: "string", length: c.charLength ?? undefined }
    case "CLOB":
    case "NCLOB":
    case "LONG":
    case "XMLTYPE":
      return { type: "text" }
    case "BLOB":
    case "RAW":
    case "LONG RAW":
    case "BFILE":
      return { type: "binary" }
    // DATE holds a time of day too (seconds): a timestamp with precision 0
    case "DATE":
      return { type: "timestamp", precision: 0 }
    case "TIMESTAMP":
      return { type: "timestamp", precision: c.scale ?? 6 }
    case "TIMESTAMP WITH TIME ZONE":
    case "TIMESTAMP WITH LOCAL TIME ZONE":
      return { type: "timestamptz", precision: c.scale ?? 6 }
    case "INTERVAL YEAR TO MONTH":
    case "INTERVAL DAY TO SECOND":
      return { type: "string", length: 40 }
    case "ROWID":
    case "UROWID":
      return { type: "string", length: 4000 }
    case "JSON":
      return { type: "json" }
    case "SDO_GEOMETRY":
      return { type: "text" }
    case "BOOLEAN":
      return { type: "boolean" }
    default:
      return { type: "string" }
  }
}

/** SELECT expression for a column: date/time and special types are converted to exact text on the server. */
export function oracleSelectExpr(col: { name: string; sourceType?: string; type?: CanonicalType }, alias = true): string {
  const q = quoteOra(col.name)
  const as = alias ? ` AS ${q}` : ""
  const base = oracleBaseType(col.sourceType ?? "")
  switch (base) {
    case "DATE":
      return `TO_CHAR(${q}, ${DATE_FMT})${as}`
    case "TIMESTAMP":
      return `TO_CHAR(${q}, ${TS_FMT})${as}`
    case "TIMESTAMP WITH TIME ZONE":
      return `TO_CHAR(${q}, 'YYYY-MM-DD"T"HH24:MI:SS.FF6TZH:TZM')${as}`
    case "TIMESTAMP WITH LOCAL TIME ZONE":
      // shown in the session time zone, which is UTC
      return `TO_CHAR(${q}, ${TS_FMT})${as}`
    case "INTERVAL YEAR TO MONTH":
    case "INTERVAL DAY TO SECOND":
      return `TO_CHAR(${q})${as}`
    case "ROWID":
    case "UROWID":
      return `ROWIDTOCHAR(${q})${as}`
    case "XMLTYPE":
      return `XMLSERIALIZE(DOCUMENT ${q} AS CLOB)${as}`
    case "JSON":
      return `JSON_SERIALIZE(${q} RETURNING CLOB)${as}`
    // spatial: WKT text instead of a driver object (QA Q8; the SRID is not kept)
    case "SDO_GEOMETRY":
      return `SDO_UTIL.TO_WKTGEOMETRY(${q})${as}`
  }
  // target tables written by this app (no source type): by canonical type
  if (!col.sourceType) {
    if (col.type === "timestamp") return `TO_CHAR(${q}, ${TS_FMT})${as}`
    if (col.type === "timestamptz") return `TO_CHAR(${q}, 'YYYY-MM-DD"T"HH24:MI:SS.FF6TZH:TZM')${as}`
    if (col.type === "date") return `TO_CHAR(${q}, 'YYYY-MM-DD')${as}`
  }
  return alias ? q : q
}

export const oracleSelectList = (cols: { name: string; sourceType?: string; type?: CanonicalType }[]) => cols.map((c) => oracleSelectExpr(c)).join(", ")

/** Converts a value fetched by node-oracledb (with the select expressions above) to the canonical form. */
export function canonicalOracleValue(v: unknown, col: { type: CanonicalType; sourceType?: string; name?: string }): unknown {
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
      if (typeof v === "string") return toCanonicalTimestamp(v)
      return toCanonicalTimestamp(v)
    case "timestamptz":
      if (typeof v === "string") {
        // TIMESTAMP WITH LOCAL TIME ZONE is shown without an offset in the session zone (UTC)
        return toCanonicalTimestamptz(/[+-]\d{2}:\d{2}$|Z$/i.test(v) ? v : v + "Z")
      }
      return toCanonicalTimestamptz(v)
    case "date":
      return String(v).slice(0, 10)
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

export function canonicalOracleRow(row: Row, table: { columns: { name: string; type: CanonicalType; sourceType?: string }[] }): Row {
  const out: Row = {}
  for (const col of table.columns) {
    if (!(col.name in row)) continue
    out[col.name] = canonicalOracleValue(row[col.name], col)
  }
  return out
}

/** Canonical → Oracle native type for target DDL. Works on 19c and later (no 23ai-only types). */
export function canonicalToOracle(col: {
  type: CanonicalType
  length?: number
  precision?: number
  scale?: number
  isKey: boolean
}): { nativeType: string; warnings: string[] } {
  const warnings: string[] = []
  switch (col.type) {
    case "int16":
      return { nativeType: "NUMBER(5)", warnings }
    case "int32":
      return { nativeType: "NUMBER(10)", warnings }
    case "int64":
      return { nativeType: "NUMBER(19)", warnings }
    case "decimal": {
      if (col.precision === undefined || col.precision <= 0) {
        warnings.push(
          "Desimal tanpa presisi di sumber; di Oracle dipakai NUMBER (maksimal 38 digit bermakna). Nilai dengan lebih dari 38 digit bermakna dibulatkan oleh Oracle."
        )
        return { nativeType: "NUMBER", warnings }
      }
      let p = col.precision
      let s = col.scale ?? 0
      if (p > 38) {
        warnings.push(`Presisi ${p} melebihi batas Oracle (38); dipakai NUMBER tanpa presisi (38 digit bermakna, nilai lebih panjang dibulatkan).`)
        return { nativeType: "NUMBER", warnings }
      }
      if (s > 127) s = 127
      if (s > p) p = s
      return { nativeType: `NUMBER(${p},${s})`, warnings }
    }
    case "float32":
      return { nativeType: "BINARY_FLOAT", warnings }
    case "float64":
      return { nativeType: "BINARY_DOUBLE", warnings }
    case "boolean":
      // BOOLEAN exists only from 23ai: NUMBER(1) with CHECK works on 19c too (the CHECK is added in CREATE TABLE)
      return { nativeType: "NUMBER(1)", warnings }
    case "string": {
      if (col.length && col.length <= 1000) return { nativeType: `VARCHAR2(${col.length} CHAR)`, warnings }
      if (col.length && col.length <= 4000) {
        warnings.push(
          `VARCHAR2(${col.length} CHAR) dibatasi 4000 byte (MAX_STRING_SIZE=STANDARD): teks dengan banyak karakter multi-byte bisa tidak muat dan masuk daftar Baris gagal.`
        )
        return { nativeType: `VARCHAR2(${col.length} CHAR)`, warnings }
      }
      if (col.isKey) {
        warnings.push("Kolom kunci bertipe teks panjang; di Oracle dipakai VARCHAR2(1000 CHAR). Nilai lebih panjang akan gagal.")
        return { nativeType: "VARCHAR2(1000 CHAR)", warnings }
      }
      return { nativeType: "CLOB", warnings }
    }
    case "text":
      if (col.isKey) {
        warnings.push("Kolom kunci bertipe teks panjang; di Oracle dipakai VARCHAR2(1000 CHAR). Nilai lebih panjang akan gagal.")
        return { nativeType: "VARCHAR2(1000 CHAR)", warnings }
      }
      return { nativeType: "CLOB", warnings }
    case "date":
      warnings.push("DATE Oracle selalu menyimpan jam; tanggal disimpan dengan jam 00:00:00.")
      return { nativeType: "DATE", warnings }
    case "time":
      warnings.push("Oracle tidak punya tipe TIME; jam disimpan sebagai teks VARCHAR2(15) (HH:MM:SS.ffffff).")
      return { nativeType: "VARCHAR2(15 CHAR)", warnings }
    case "timestamp":
      if (col.precision === 0) return { nativeType: "DATE", warnings }
      return { nativeType: `TIMESTAMP(${Math.min(9, col.precision ?? 6)})`, warnings }
    case "timestamptz":
      return { nativeType: `TIMESTAMP(${Math.min(9, col.precision ?? 6)}) WITH TIME ZONE`, warnings }
    case "binary":
      if (col.isKey) {
        warnings.push("Kolom kunci biner; di Oracle dipakai RAW(2000).")
        return { nativeType: "RAW(2000)", warnings }
      }
      return { nativeType: "BLOB", warnings }
    case "json":
    case "array":
    case "document":
      if (col.isKey) {
        warnings.push("JSON tidak bisa menjadi kunci di Oracle; dipakai VARCHAR2(1000 CHAR).")
        return { nativeType: "VARCHAR2(1000 CHAR)", warnings }
      }
      // JSON type exists only from 21c: CLOB with an IS JSON check works on 19c too
      return { nativeType: "CLOB", warnings }
    case "uuid":
      return { nativeType: "VARCHAR2(36 CHAR)", warnings }
    case "objectid":
      return { nativeType: "VARCHAR2(24 CHAR)", warnings }
  }
}

/** SQL placeholder for a bind, with the conversion the column needs (":3" → "TO_TIMESTAMP(:3, ...)"). */
export function oracleBindExpr(placeholder: string, type: CanonicalType | undefined, nativeType?: string): string {
  const native = (nativeType ?? "").toUpperCase()
  switch (type) {
    case "date":
      return `TO_DATE(${placeholder}, 'YYYY-MM-DD')`
    case "timestamp":
      return native === "DATE" ? `CAST(TO_TIMESTAMP(${placeholder}, ${TS_FMT}) AS DATE)` : `TO_TIMESTAMP(${placeholder}, ${TS_FMT})`
    case "timestamptz":
      return `TO_TIMESTAMP_TZ(${placeholder}, 'YYYY-MM-DD"T"HH24:MI:SS.FF6TZH:TZM')`
    default:
      return placeholder
  }
}

/** Converts a canonical value into a node-oracledb bind value. */
export function toOracleBind(value: unknown, type?: CanonicalType): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === "bigint") return value.toString()
  if (typeof value === "boolean") return value ? 1 : 0
  if (Buffer.isBuffer(value)) return value
  if (type === "json" || type === "array" || type === "document" || (typeof value === "object" && !(value instanceof Date))) {
    return JSON.stringify(toPlainJson(value))
  }
  if (typeof value === "string") {
    if (type === "timestamp") return toCanonicalTimestamp(value)
    if (type === "timestamptz") return toCanonicalTimestamptz(value).replace(/Z$/, "+00:00")
    if (type === "date") return value.slice(0, 10)
    if (type === "float32" || type === "float64") {
      const n = Number(value.replace(/^([+-]?)inf(inity)?$/i, "$1Infinity"))
      if (Number.isNaN(n) && !/^nan$/i.test(value.trim())) throw new ConversionError(`Bukan angka: "${value}"`)
      return n
    }
    if (type === "int16" || type === "int32") return Number(value)
  }
  if (value instanceof Date) {
    if (type === "timestamptz") return toCanonicalTimestamptz(value).replace(/Z$/, "+00:00")
    if (type === "date") return toCanonicalTimestamp(value).slice(0, 10)
    return toCanonicalTimestamp(value)
  }
  return value
}

/** Column types whose values may be longer than a VARCHAR2 bind (sent as CLOB/BLOB binds). */
export function oracleLobKind(nativeType: string | undefined): "clob" | "blob" | null {
  const n = (nativeType ?? "").toUpperCase()
  if (n === "CLOB" || n === "NCLOB") return "clob"
  if (n === "BLOB") return "blob"
  return null
}

/** Converts canonical rows of a TableSchema read from SQL_REDO literals (strings) to canonical values. */
export function canonicalFromRedo(text: string | null, col: ColumnDef): unknown {
  if (text === null) return null
  switch (col.type) {
    case "binary":
      return Buffer.from(text, "hex")
    case "timestamp":
    case "timestamptz":
    case "date":
      return canonicalOracleValue(text, col)
    default:
      return canonicalOracleValue(text, col)
  }
}

export function tableFromPlan(plan: { id: string; namespace?: string; name: string; columns: { name: string; type: CanonicalType; nativeType: string; nullable: boolean }[]; primaryKey: string[] }): TableSchema {
  return {
    key: plan.id,
    namespace: plan.namespace ?? "",
    name: plan.name,
    kind: "table",
    columns: plan.columns.map((c) => ({ name: c.name, type: c.type, sourceType: c.nativeType, nullable: c.nullable })),
    primaryKey: plan.primaryKey,
    uniqueKeys: [],
    estimatedRows: 0,
  }
}
