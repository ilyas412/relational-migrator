import type { ColumnDef, TableSchema } from "./canonical.js"
import type { ColumnMapping, IdentityConfig, TableMapping } from "./definition.js"
import type { DbType } from "../connectors/types.js"

/** Picks the best identity for a source table: primary key → unique key → row hash. */
export function suggestIdentity(t: TableSchema, sourceType: DbType): IdentityConfig {
  if (sourceType === "mongodb") return { strategy: "primaryKey", columns: ["_id"] }
  if (t.primaryKey.length) return { strategy: "primaryKey", columns: [...t.primaryKey] }
  const uk = t.uniqueKeys.find((u) => !u.nullable)
  if (uk) return { strategy: "uniqueKey", columns: [...uk.columns] }
  return { strategy: "rowHash", columns: [] }
}

function flattenColumns(cols: ColumnDef[], prefix: string, depth: number, out: ColumnMapping[]) {
  for (const c of cols) {
    const path = prefix ? `${prefix}.${c.name}` : c.name
    if (c.type === "document" && c.children?.length && depth < 2) {
      flattenColumns(c.children, path, depth + 1, out)
      continue
    }
    out.push({ source: path, target: path.replace(/\./g, "_").replace(/[^A-Za-z0-9_]/g, "_").slice(0, 63), include: true })
  }
}

/** MySQL reports BOOLEAN columns as tinyint(1). */
export const isMysqlBoolean = (sourceType: string | undefined) => /^tinyint\(1\)(?!\s*unsigned)/i.test(sourceType ?? "")

/**
 * Target name in the convention of the target database: Oracle stores unquoted names in upper case (a lower-case
 * name would have to be quoted in every query there), the other databases usually use lower case. Names from an
 * Oracle source are written in lower case elsewhere; between databases of the same kind names are kept.
 */
export function targetName(name: string, sourceType: DbType, targetType: DbType): string {
  if (sourceType === targetType) return name
  if (targetType === "oracle") return /^[a-z_][a-z0-9_$#]*$/.test(name) ? name.toUpperCase() : name
  if (sourceType === "oracle") return /^[A-Z_][A-Z0-9_$#]*$/.test(name) ? name.toLowerCase() : name
  return name
}

/** Default mapping for one table, depending on source and target database types. */
export function draftMapping(t: TableSchema, sourceType: DbType, targetType: DbType, targetNamespace?: string): TableMapping {
  const identity = suggestIdentity(t, sourceType)
  const toMongo = targetType === "mongodb"
  let columns: ColumnMapping[]
  if (sourceType === "mongodb" && !toMongo) {
    columns = []
    flattenColumns(t.columns, "", 0, columns)
    if (targetType === "oracle") columns = columns.map((c) => ({ ...c, target: targetName(c.target, sourceType, targetType) }))
  } else {
    columns = t.columns.map((c) => ({
      source: c.name,
      target: targetName(c.name, sourceType, targetType),
      include: true,
      // MySQL BOOLEAN is TINYINT(1): read as a number it would become smallint / Int32 0-1 in the target. New
      // pipelines map it to boolean (the usual convention); values other than 0 and 1 go to the error records.
      ...(sourceType === "mysql" && isMysqlBoolean(c.sourceType) ? { type: "boolean" as const } : {}),
    }))
  }
  return {
    source: t.key,
    enabled: true,
    target: { name: targetName(t.name, sourceType, targetType), namespace: targetNamespace },
    mode: toMongo ? "collection" : "table",
    identity,
    columns,
    processors: [],
    arrayTables: [],
    extraColumn: sourceType === "mongodb" && !toMongo ? "_extra" : undefined,
    keepUnmapped: sourceType === "mongodb" && toMongo,
    targetAction: "create",
  }
}

/**
 * Suggested embeddings for relational → MongoDB: a table with exactly one foreign key to
 * another selected table whose key it references (1:N → array).
 */
export function suggestEmbeds(tables: TableSchema[]): { child: string; parent: string; foreignKey: { child: string; parent: string }[]; field: string }[] {
  const keys = new Set(tables.map((t) => t.key))
  const out: { child: string; parent: string; foreignKey: { child: string; parent: string }[]; field: string }[] = []
  for (const t of tables) {
    const fks = (t.foreignKeys ?? []).filter((f) => keys.has(f.refTable) && f.refTable !== t.key)
    if (fks.length !== 1) continue
    const fk = fks[0]
    const parent = tables.find((p) => p.key === fk.refTable)!
    const parentKey = parent.primaryKey
    if (!parentKey.length || parentKey.length !== fk.refColumns.length || !parentKey.every((c) => fk.refColumns.includes(c))) continue
    out.push({
      child: t.key,
      parent: parent.key,
      foreignKey: fk.columns.map((c, i) => ({ child: c, parent: fk.refColumns[i] })),
      field: t.name,
    })
  }
  return out
}
