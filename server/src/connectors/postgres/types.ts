import pg from "pg"
import { parse as parseArray } from "postgres-array"
import type { CanonicalType, ColumnDef } from "../../core/canonical.js"
import { pgDateToIso, toCanonicalTimestamp, toCanonicalTimestamptz } from "../../core/canonical.js"
import { parseJsonColumn } from "../../core/json.js"

export const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`
export const qualified = (namespace: string | undefined, name: string) =>
  namespace ? `${quoteIdent(namespace)}.${quoteIdent(name)}` : quoteIdent(name)

export interface PgTypeInfo {
  oid: number
  typname: string
  typtype: string
  typelem: number
  typbasetype: number
  typcategory: string
}

const byteaParser = pg.types.getTypeParser(17, "text") as (v: string) => Buffer

type Parser = (text: string) => unknown

/** Parsers that keep full precision (no JS Date, exact numeric/int8). */
const BUILTIN: Record<number, Parser> = {
  16: (v) => v === "t" || v === "true",
  20: (v) => BigInt(v),
  21: (v) => parseInt(v, 10),
  23: (v) => parseInt(v, 10),
  26: (v) => Number(v),
  700: (v) => Math.fround(parseFloat(v)),
  701: (v) => parseFloat(v),
  1700: (v) => v,
  17: (v) => byteaParser(v),
  // json/jsonb without losing digits of big or precise numbers (QA Q9)
  114: (v) => parseJsonColumn(v),
  3802: (v) => parseJsonColumn(v),
  1082: (v) => pgDateToIso(v),
  1083: (v) => v,
  1266: (v) => v,
  // QA Q18: a parser that throws fails the whole query (the table's snapshot); a value that cannot be read stays text
  // and fails on its own row instead
  1114: (v) => safely(toCanonicalTimestamp, v),
  1184: (v) => safely(toCanonicalTimestamptz, v),
  2950: (v) => v.toLowerCase(),
}

const identity: Parser = (v) => v

function safely(parse: (v: string) => unknown, v: string): unknown {
  try {
    return parse(v)
  } catch {
    return v
  }
}

/** Type registry of one PostgreSQL server: resolves domains/arrays to precise parsers. */
export class PgTypeRegistry {
  private readonly types = new Map<number, PgTypeInfo>()
  private readonly cache = new Map<number, Parser>()

  constructor(rows: PgTypeInfo[]) {
    for (const r of rows) this.types.set(r.oid, r)
  }

  static async load(client: pg.Client | pg.PoolClient | pg.Pool): Promise<PgTypeRegistry> {
    const { rows } = await client.query<PgTypeInfo>(
      `SELECT oid::int AS oid, typname, typtype, typelem::int AS typelem, typbasetype::int AS typbasetype, typcategory
         FROM pg_type`
    )
    return new PgTypeRegistry(rows)
  }

  info(oid: number): PgTypeInfo | undefined {
    return this.types.get(oid)
  }

  parser(oid: number): Parser {
    let p = this.cache.get(oid)
    if (p) return p
    p = this.build(oid, 0)
    this.cache.set(oid, p)
    return p
  }

  private build(oid: number, depth: number): Parser {
    if (BUILTIN[oid]) return BUILTIN[oid]
    const info = this.types.get(oid)
    if (!info || depth > 5) return identity
    if (info.typtype === "d" && info.typbasetype) return this.build(info.typbasetype, depth + 1)
    if (info.typcategory === "A" && info.typelem) {
      const elem = this.build(info.typelem, depth + 1)
      return (v) => parseArray(v, (s) => elem(s))
    }
    return identity
  }

  /** pg `types` option so query results use the same parsers as CDC. */
  get pgTypes() {
    return {
      getTypeParser: (oid: number, format?: string) => {
        if (format === "binary") return pg.types.getTypeParser(oid, "binary")
        return this.parser(oid)
      },
    }
  }
}

/** Fallback parsers before the registry is loaded (built-ins only). */
export const builtinPgTypes = {
  getTypeParser: (oid: number, format?: string) => {
    if (format === "binary") return pg.types.getTypeParser(oid, "binary")
    return BUILTIN[oid] ?? identity
  },
}

interface ColumnTypeInput {
  typname: string
  typtype: string
  typcategory: string
  formatted: string
  typmod: number
  elemTypname?: string
}

/** Maps a PostgreSQL column type to the canonical type. */
export function pgToCanonical(input: ColumnTypeInput): Pick<ColumnDef, "type" | "length" | "precision" | "scale" | "elementType"> {
  const name = input.typname
  if (input.typcategory === "A") {
    const elem = input.elemTypname
      ? pgToCanonical({ typname: input.elemTypname, typtype: "b", typcategory: "", formatted: input.elemTypname, typmod: -1 }).type
      : "text"
    return { type: "array", elementType: elem }
  }
  if (input.typtype === "e") return { type: "string" }
  switch (name) {
    case "int2":
      return { type: "int16" }
    case "int4":
      return { type: "int32" }
    case "int8":
    case "oid":
      return { type: "int64" }
    case "numeric": {
      if (input.typmod >= 4) {
        const precision = ((input.typmod - 4) >> 16) & 0xffff
        const scale = (input.typmod - 4) & 0xffff
        return { type: "decimal", precision, scale }
      }
      return { type: "decimal" }
    }
    case "float4":
      return { type: "float32" }
    case "float8":
      return { type: "float64" }
    case "bool":
      return { type: "boolean" }
    case "varchar":
    case "bpchar":
      return input.typmod > 4 ? { type: "string", length: input.typmod - 4 } : { type: "text" }
    case "name":
      return { type: "string", length: 63 }
    case "char":
      return { type: "string", length: 1 }
    case "text":
    case "citext":
    case "xml":
    case "tsvector":
    case "tsquery":
      return { type: "text" }
    case "date":
      return { type: "date" }
    case "time":
    case "timetz":
      return { type: "time" }
    case "timestamp":
      return { type: "timestamp" }
    case "timestamptz":
      return { type: "timestamptz" }
    case "bytea":
      return { type: "binary" }
    case "json":
    case "jsonb":
      return { type: "json" }
    case "uuid":
      return { type: "uuid" }
    default:
      return { type: "string" }
  }
}

/** Canonical → PostgreSQL native type (target DDL), with warnings about possible loss. */
export function canonicalToPg(col: {
  type: CanonicalType
  length?: number
  precision?: number
  scale?: number
  elementType?: CanonicalType
}): { nativeType: string; warnings: string[] } {
  const warnings: string[] = []
  if (col.type === "array" && col.elementType && !["json", "document", "array"].includes(col.elementType)) {
    return { nativeType: `${canonicalToPg({ type: col.elementType }).nativeType}[]`, warnings }
  }
  switch (col.type) {
    case "int16":
      return { nativeType: "smallint", warnings }
    case "int32":
      return { nativeType: "integer", warnings }
    case "int64":
      return { nativeType: "bigint", warnings }
    case "decimal":
      if (col.precision !== undefined && col.precision > 0) {
        if (col.precision > 1000) {
          warnings.push(`Presisi ${col.precision} melebihi batas PostgreSQL (1000); dipakai numeric tanpa batas`)
          return { nativeType: "numeric", warnings }
        }
        return { nativeType: `numeric(${col.precision},${col.scale ?? 0})`, warnings }
      }
      return { nativeType: "numeric", warnings }
    case "float32":
      return { nativeType: "real", warnings }
    case "float64":
      return { nativeType: "double precision", warnings }
    case "boolean":
      return { nativeType: "boolean", warnings }
    case "string":
      if (col.length && col.length > 0 && col.length <= 10485760) return { nativeType: `varchar(${col.length})`, warnings }
      return { nativeType: "text", warnings }
    case "text":
      return { nativeType: "text", warnings }
    case "date":
      return { nativeType: "date", warnings }
    case "time":
      return { nativeType: "time(6)", warnings }
    case "timestamp":
      return { nativeType: "timestamp(6)", warnings }
    case "timestamptz":
      return { nativeType: "timestamptz(6)", warnings }
    case "binary":
      return { nativeType: "bytea", warnings }
    case "json":
    case "array":
    case "document":
      return { nativeType: "jsonb", warnings }
    case "uuid":
      return { nativeType: "uuid", warnings }
    case "objectid":
      return { nativeType: "char(24)", warnings }
  }
}
