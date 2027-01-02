/**
 * Profil data per kolom dari baris sumber (sampel atau seluruh tabel), dihitung dengan prosesor dan konversi yang
 * sama dengan saat migrasi. Murni: tidak membaca database. Lihat docs/rancangan/profil-data.md.
 */
import type { Row } from "./canonical.js"
import { bsonType, stableStringify } from "./canonical.js"
import type { CompiledTable, ResolvedColumn } from "./compile.js"
import { isJsonNumber } from "./json.js"
import { readPath } from "./paths.js"
import { convertValue } from "./transform.js"

const DISTINCT_CAP = 100_000
const EXAMPLES = 3
const SHOW_MAX = 100

export interface ColumnProfile {
  source: string
  target: string
  targetType: string
  nullable: boolean
  nulls: number
  nullPct: number
  distinct: number
  distinctCapped: boolean
  duplicates: number
  min: string | null
  max: string | null
  maxLength: number | null
  risky: number
  riskExamples: string[]
}

export interface TableProfile {
  table: string
  rowsRead: number
  rowsProfiled: number
  filtered: number
  processorErrors: number
  processorExamples: string[]
  columns: ColumnProfile[]
  valuesHidden?: true
}

type Ord = { kind: "num"; n: number } | { kind: "time"; n: number } | { kind: "text"; s: string }

/** MongoDB (promoteValues: false): Int32/Double/Long/Decimal128 wrappers; their toString() is the exact value.
 * shortcut: compared as a double, so two Long/Decimal128 values above 2^53 that differ only in low digits may order
 * wrongly, and a Decimal128 beyond the double range (1E+400) is left out (min/max shown are still exact values);
 * compare as BigInt/decimal if that ever matters. */
const BSON_NUMBERS = new Set(["Int32", "Double", "Long", "Decimal128"])
function bsonNumber(v: unknown): number | null {
  const t = bsonType(v)
  if (!t || !BSON_NUMBERS.has(t)) return null
  const n = Number(String(v))
  return Number.isFinite(n) ? n : null
}

function ordOf(v: unknown, numericSource: boolean): Ord | null {
  if (typeof v === "number") return Number.isFinite(v) ? { kind: "num", n: v } : null
  const bn = bsonNumber(v)
  if (bn !== null) return { kind: "num", n: bn }
  if (typeof v === "bigint") return { kind: "num", n: Number(v) }
  if (isJsonNumber(v)) return { kind: "num", n: Number(v.text) }
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : { kind: "time", n: v.getTime() }
  if (typeof v === "string") {
    if (numericSource && /^\s*-?\d+(\.\d+)?([eE][+-]?\d+)?\s*$/.test(v)) return { kind: "num", n: Number(v) }
    return { kind: "text", s: v }
  }
  return null
}

const less = (a: Ord, b: Ord) => (a.kind === "text" ? a.s < (b as { s: string }).s : a.n < (b as { n: number }).n)

function show(v: unknown): string {
  let s: string
  if (v instanceof Date) s = v.toISOString()
  else if (typeof v === "string") s = v
  else s = String(v)
  return [...s].length > SHOW_MAX ? [...s].slice(0, SHOW_MAX).join("") + "…" : s
}

const NUMERIC_TYPES = new Set(["int16", "int32", "int64", "decimal", "float32", "float64"])

/**
 * Panjang/presisi dari tipe native eksplisit (mis. "varchar(8)", "number(10,2)"). Konversi aplikasi hanya memakai
 * panjang yang diwarisi dari sumber, jadi tanpa ini nilai baru ditolak database saat ditulis.
 */
export function nativeLimits(native: string | undefined): { length?: number; precision?: number; scale?: number } {
  if (!native) return {}
  const len = /^\s*(?:character varying|varchar2?|nvarchar2?|character|char|nchar)\s*\(\s*(\d+)/i.exec(native)
  if (len) return { length: Number(len[1]) }
  const dec = /^\s*(?:numeric|decimal|number)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/i.exec(native)
  if (dec) return { precision: Number(dec[1]), scale: Number(dec[2] ?? 0) }
  return {}
}

class ColumnAcc {
  nulls = 0
  nonNull = 0
  keys = new Set<string>()
  capped = false
  min: { o: Ord; v: unknown } | null = null
  max: { o: Ord; v: unknown } | null = null
  mixed = false
  maxLength: number | null = null
  risky = 0
  examples: string[] = []

  private readonly check: ResolvedColumn
  private readonly nativeLength?: number

  constructor(
    readonly col: ResolvedColumn,
    readonly numericSource: boolean
  ) {
    const lim = nativeLimits(col.nativeType)
    this.check = col.type === "decimal" && col.precision === undefined && lim.precision ? { ...col, precision: lim.precision, scale: lim.scale } : col
    if (col.length === undefined && lim.length) this.nativeLength = lim.length
  }

  add(table: CompiledTable, v: unknown) {
    if (v === null || v === undefined) {
      this.nulls++
      // null ke kolom target NOT NULL gagal saat ditulis
      if (!this.col.nullable) this.risk("kosong (NULL) ke kolom NOT NULL")
      return
    }
    this.nonNull++
    if (!this.capped) {
      this.keys.add(stableStringify(v))
      if (this.keys.size > DISTINCT_CAP) this.capped = true
    }
    if (typeof v === "string") this.maxLength = Math.max(this.maxLength ?? 0, [...v].length)
    else if (Buffer.isBuffer(v)) this.maxLength = Math.max(this.maxLength ?? 0, v.length)
    const o = this.mixed ? null : ordOf(v, this.numericSource)
    if (o) {
      if (this.min && this.min.o.kind !== o.kind) {
        this.mixed = true
        this.min = this.max = null
      } else {
        if (!this.min || less(o, this.min.o)) this.min = { o, v }
        if (!this.max || less(this.max.o, o)) this.max = { o, v }
      }
    }
    if (table.targetType === "oracle" && v === "" && !this.col.nullable) this.risk("teks kosong menjadi NULL di Oracle, kolom target NOT NULL")
    try {
      const out = convertValue(table, this.check, v)
      if (this.nativeLength !== undefined && typeof out === "string" && [...out].length > this.nativeLength) {
        this.risk(`Teks ${[...out].length} karakter melebihi panjang kolom ${this.nativeLength} (${this.col.nativeType})`)
      }
    } catch (err) {
      this.risk((err as Error).message)
    }
  }

  risk(message: string) {
    this.risky++
    if (this.examples.length < EXAMPLES && !this.examples.includes(message)) this.examples.push(message)
  }

  result(rows: number): ColumnProfile {
    const distinct = this.keys.size
    return {
      source: this.col.source,
      target: this.col.target,
      targetType: this.col.nativeType || this.col.type || "json",
      nullable: this.col.nullable,
      nulls: this.nulls,
      nullPct: rows ? Math.round((this.nulls / rows) * 10000) / 100 : 0,
      distinct,
      distinctCapped: this.capped,
      duplicates: this.capped ? 0 : this.nonNull - distinct,
      min: this.min ? show(this.min.v) : null,
      max: this.max ? show(this.max.v) : null,
      maxLength: this.maxLength,
      risky: this.risky,
      riskExamples: this.examples,
    }
  }
}

/** Akumulator yang diberi baris sumber per batch, lalu menghasilkan profil tabel. */
export class TableProfiler {
  private rowsRead = 0
  private rowsProfiled = 0
  private filtered = 0
  private processorErrors = 0
  private processorExamples: string[] = []
  private cols: ColumnAcc[]

  constructor(private readonly table: CompiledTable) {
    const srcType = new Map(table.source.columns.map((c) => [c.name, c.type]))
    this.cols = table.columns.map((c) => new ColumnAcc(c, NUMERIC_TYPES.has(srcType.get(c.source) ?? "")))
  }

  add(rows: Row[]) {
    for (const raw of rows) {
      this.rowsRead++
      let rec: Row | null = raw
      try {
        for (const p of this.table.processors) {
          rec = p.apply(rec)
          if (rec === null) break
        }
      } catch (err) {
        this.processorErrors++
        const m = (err as Error).message
        if (this.processorExamples.length < EXAMPLES && !this.processorExamples.includes(m)) this.processorExamples.push(m)
        continue
      }
      if (rec === null) {
        this.filtered++
        continue
      }
      this.rowsProfiled++
      for (const c of this.cols) c.add(this.table, readPath(rec, c.col.source))
    }
  }

  result(): TableProfile {
    return {
      table: this.table.key,
      rowsRead: this.rowsRead,
      rowsProfiled: this.rowsProfiled,
      filtered: this.filtered,
      processorErrors: this.processorErrors,
      processorExamples: this.processorExamples,
      columns: this.cols.map((c) => c.result(this.rowsProfiled)),
    }
  }
}

/** Untuk viewer: jumlah dan persentase tetap, nilai (min/maks, pesan yang bisa memuat nilai) dibuang. */
export function redactProfile<T extends TableProfile>(p: T): T {
  return {
    ...p,
    processorExamples: [],
    columns: p.columns.map((c) => ({ ...c, min: null, max: null, riskExamples: [] })),
    valuesHidden: true,
  }
}
