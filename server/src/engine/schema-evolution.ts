import type { CanonicalType, ColumnDef, Row, TableSchema } from "../core/canonical.js"
import type { TableMapping } from "../core/definition.js"
import type { ChangeEvent } from "../connectors/types.js"

/**
 * Source schema changes seen while CDC runs (ALTER TABLE on PostgreSQL/MySQL sources).
 *
 * Policy (relational sources; MongoDB sources keep unknown fields through `extraColumn`/`keepUnmapped`):
 * - new source column     → mapped to a new target column with the same name (added to the target table)
 * - dropped source column → no longer written; the target column and its existing values are left alone
 * - renamed column        → the two above: the new name becomes a new target column, the old one is left alone
 * - widened type          → target column widened too (int → bigint, longer varchar, larger decimal, …)
 * Narrowing or incompatible type changes are not applied to the target; rows that do not fit end in error records.
 */
export interface SchemaDiff {
  added: ColumnDef[]
  removed: string[]
  widened: { before: ColumnDef; after: ColumnDef }[]
  otherTypeChanges: { before: ColumnDef; after: ColumnDef }[]
}

export function diffColumns(before: TableSchema, after: TableSchema): SchemaDiff {
  const old = new Map(before.columns.map((c) => [c.name, c]))
  const now = new Map(after.columns.map((c) => [c.name, c]))
  const diff: SchemaDiff = { added: [], removed: [], widened: [], otherTypeChanges: [] }
  for (const c of after.columns) {
    const o = old.get(c.name)
    if (!o) diff.added.push(c)
    else if (o.sourceType !== c.sourceType || o.type !== c.type || o.length !== c.length || o.precision !== c.precision || o.scale !== c.scale) {
      if (isWidening(o, c)) diff.widened.push({ before: o, after: c })
      else diff.otherTypeChanges.push({ before: o, after: c })
    }
  }
  for (const c of before.columns) if (!now.has(c.name)) diff.removed.push(c.name)
  return diff
}

export const isEmptyDiff = (d: SchemaDiff) => !d.added.length && !d.removed.length && !d.widened.length && !d.otherTypeChanges.length

const INT_RANK: Partial<Record<CanonicalType, number>> = { int16: 1, int32: 2, int64: 3 }
const FLOAT_RANK: Partial<Record<CanonicalType, number>> = { float32: 1, float64: 2 }

/** True when every value of the old column type fits the new one. */
export function isWidening(a: ColumnDef, b: ColumnDef): boolean {
  if (a.type === b.type) {
    if (a.type === "decimal") {
      const intA = (a.precision ?? 0) - (a.scale ?? 0)
      const intB = (b.precision ?? 0) - (b.scale ?? 0)
      // unbounded numeric (no precision) holds everything
      if (b.precision === undefined) return true
      if (a.precision === undefined) return false
      return intB >= intA && (b.scale ?? 0) >= (a.scale ?? 0)
    }
    if (b.length === undefined) return true
    if (a.length === undefined) return false
    return b.length >= a.length
  }
  if (INT_RANK[a.type] && INT_RANK[b.type]) return INT_RANK[b.type]! > INT_RANK[a.type]!
  if (FLOAT_RANK[a.type] && FLOAT_RANK[b.type]) return FLOAT_RANK[b.type]! > FLOAT_RANK[a.type]!
  if (INT_RANK[a.type] && b.type === "decimal") return b.precision === undefined || (b.precision - (b.scale ?? 0)) >= 19
  if ((a.type === "string" || a.type === "text") && b.type === "text") return true
  return false
}

/** New mapping for one table after a source schema change. Only relational sources are evolved. */
export function evolveMapping(mapping: TableMapping, diff: SchemaDiff): { mapping: TableMapping; added: string[]; removed: string[] } {
  const columns = mapping.columns.map((c) => ({ ...c }))
  const added: string[] = []
  const removed: string[] = []
  const removedSet = new Set(diff.removed)
  for (const c of columns) {
    if (c.include && removedSet.has(c.source)) {
      c.include = false
      removed.push(c.source)
    }
  }
  const targets = new Set(columns.map((c) => c.target))
  for (const col of diff.added) {
    const existing = columns.find((c) => c.source === col.name)
    if (existing) {
      // column came back (e.g. dropped and re-added, or renamed back)
      if (!existing.include) {
        existing.include = true
        added.push(col.name)
      }
      continue
    }
    let name = col.name
    for (let i = 2; targets.has(name); i++) name = `${col.name}_${i}`
    targets.add(name)
    columns.push({ source: col.name, target: name, include: true })
    added.push(col.name)
  }
  return { mapping: { ...mapping, columns }, added, removed }
}

/**
 * Column names in change events that the compiled source schema does not know, or (inserts carry the whole row)
 * known columns an insert no longer has. Either means the source table was altered.
 */
export function observedDrift(known: TableSchema, events: ChangeEvent[]): boolean {
  const names = new Set(known.columns.map((c) => c.name))
  for (const ev of events) {
    for (const row of [ev.after, ev.before] as (Row | null | undefined)[]) {
      if (!row) continue
      for (const k of Object.keys(row)) if (!names.has(k)) return true
    }
    if (ev.op === "insert" && ev.after) {
      for (const n of names) if (!Object.prototype.hasOwnProperty.call(ev.after, n)) return true
    }
  }
  return false
}
