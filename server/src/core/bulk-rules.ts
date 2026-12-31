// Aturan massal di pipeline (docs/rancangan/aturan-massal.md): rename tables/columns, change types and mask columns by
// name pattern for every table at once. Rules are resolved when a definition is compiled, so they also cover tables
// added later (new tables during CDC) and columns that appear later. A value set for one table by hand (anything other
// than the default the draft would give) always wins over a rule.
import { z } from "zod"
import { CANONICAL_TYPES, type CanonicalType, type ColumnDef, type TableSchema } from "./canonical.js"
import type { DbType } from "../connectors/types.js"
import type { ColumnMapping, PipelineDefinition, ProcessorConfig, TableMapping } from "./definition.js"
import { targetName } from "./draft.js"
import { globMatch } from "./glob.js"
import { compileRegex } from "./regex.js"

const glob = z.string().trim().min(1).max(200).default("*")
// user regex runs on every compile (API and worker thread): RE2 keeps it linear, so no pattern can freeze the process
const validRegex = (s: string) => {
  try {
    compileRegex(s, "g")
    return true
  } catch {
    return false
  }
}
const rename = {
  /** Applied first: text to find in the name (plain text, or a regular expression with regex). */
  find: z.string().max(200).default(""),
  replace: z.string().max(128).default(""),
  regex: z.boolean().default(false),
  prefix: z.string().max(60).default(""),
  suffix: z.string().max(60).default(""),
}

export const bulkRulesSchema = z.object({
  /** Target table names, for source tables matching `tables`. */
  tableNames: z.array(z.object({ tables: glob, ...rename }).refine((r) => !r.regex || validRegex(r.find), "Ekspresi reguler tidak valid")).max(50).default([]),
  /** Target column names, for columns matching `columns` in tables matching `tables`. */
  columnNames: z
    .array(z.object({ tables: glob, columns: glob, ...rename }).refine((r) => !r.regex || validRegex(r.find), "Ekspresi reguler tidak valid"))
    .max(50)
    .default([]),
  /** Target type for matching columns; `sourceType` (glob on the native source type, e.g. "varchar*") narrows it. */
  columnTypes: z
    .array(
      z.object({
        tables: glob,
        columns: glob,
        sourceType: z.string().trim().max(100).optional(),
        type: z.enum(CANONICAL_TYPES),
        nativeType: z.string().trim().max(100).optional(),
      })
    )
    .max(50)
    .default([]),
  /** Masking for matching text columns. */
  masks: z
    .array(
      z.object({
        tables: glob,
        columns: glob,
        mode: z.enum(["full", "partial", "email", "hash", "null"]),
        keepStart: z.number().int().min(0).max(64).default(0),
        keepEnd: z.number().int().min(0).max(64).default(4),
        maskChar: z.string().min(1).max(1).default("*"),
      })
    )
    .max(50)
    .default([]),
})
export type BulkRules = z.infer<typeof bulkRulesSchema>

export interface RuleChange {
  table: string
  kind: "tableName" | "columnName" | "columnType" | "mask"
  column?: string
  before: string
  after: string
  /** Why the rule was not applied (a value set by hand for this table wins, key columns stay intact, …). */
  skipped?: string
}

/** A pattern with a dot matches the whole table key, one without the table name. */
const matchTable = (pattern: string, key: string) => {
  const i = key.indexOf(".")
  return globMatch(pattern, pattern.includes(".") || i < 0 ? key : key.slice(i + 1))
}
const matchName = (pattern: string, name: string) => globMatch(pattern, name)

function renamed(name: string, r: { find: string; replace: string; regex: boolean; prefix: string; suffix: string }): string {
  let out = name
  if (r.find) out = r.regex ? out.replace(compileRegex(r.find, "g"), r.replace) : out.split(r.find).join(r.replace)
  return `${r.prefix}${out}${r.suffix}`
}

/**
 * A renamed name in the case convention of the target (as targetName does for plain names), whatever case the rule's
 * prefix/suffix used: "c_" + NOTE from Oracle becomes c_note in PostgreSQL, "c_" + note becomes C_NOTE in Oracle.
 */
function fold(name: string, sourceType: DbType, targetType: DbType): string {
  if (sourceType === targetType || !/^[A-Za-z_][A-Za-z0-9_$#]*$/.test(name)) return name
  if (targetType === "oracle") return name.toUpperCase()
  if (sourceType === "oracle") return name.toLowerCase()
  return name
}
/** The name draftMapping starts from for a source column (MongoDB → relational flattens paths). */
function columnBase(source: string, sourceType: DbType, targetType: DbType): string {
  return sourceType === "mongodb" && targetType !== "mongodb" ? source.replace(/\./g, "_").replace(/[^A-Za-z0-9_]/g, "_").slice(0, 63) : source
}

function findColumn(schema: TableSchema | undefined, path: string): ColumnDef | undefined {
  let cols = schema?.columns ?? []
  let found: ColumnDef | undefined
  for (const part of path.split(".")) {
    found = cols.find((c) => c.name === part)
    if (!found) return undefined
    cols = found.children ?? []
  }
  return found
}
const sourceName = (key: string) => {
  const i = key.indexOf(".")
  return i < 0 ? key : key.slice(i + 1)
}
const TEXT_TYPES = new Set<CanonicalType>(["string", "text"])

/**
 * The definition with the bulk rules resolved into every mapping (rules themselves are kept), plus what each rule did
 * or why it was skipped. Without rules the definition is returned unchanged.
 */
export function applyBulkRules(
  def: PipelineDefinition,
  opts: { sourceType: DbType; targetType: DbType; schemas?: Map<string, TableSchema> }
): { definition: PipelineDefinition; changes: RuleChange[] } {
  // stored definitions were validated when saved; parsing fills defaults for rules written by older versions
  const rules = def.rules ? bulkRulesSchema.parse(def.rules) : undefined
  const changes: RuleChange[] = []
  if (!rules || (!rules.tableNames.length && !rules.columnNames.length && !rules.columnTypes.length && !rules.masks.length)) return { definition: def, changes }
  const { sourceType, targetType } = opts
  const tables = def.tables.map((mapping): TableMapping => {
    const key = mapping.source
    const schema = opts.schemas?.get(key)
    const m: TableMapping = { ...mapping, target: { ...mapping.target }, columns: mapping.columns.map((c) => ({ ...c })), processors: [...mapping.processors] }

    // table name
    const tableRules = rules.tableNames.filter((r) => matchTable(r.tables, key))
    if (tableRules.length && m.mode !== "embed") {
      const plain = sourceName(key)
      const byRule = fold(tableRules.reduce((n, r) => renamed(n, r), plain), sourceType, targetType)
      if (m.target.name !== targetName(plain, sourceType, targetType))
        changes.push({ table: key, kind: "tableName", before: m.target.name, after: byRule, skipped: "nama target diatur sendiri untuk tabel ini" })
      else if (byRule !== m.target.name) {
        changes.push({ table: key, kind: "tableName", before: m.target.name, after: byRule })
        m.target.name = byRule
      }
    }

    const keyColumns = new Set(m.identity.columns)
    const nestedTarget = (c: ColumnMapping) => targetType === "mongodb" && c.source.includes(".")
    for (const c of m.columns) {
      if (!c.include) continue
      // column name
      const colRules = rules.columnNames.filter((r) => matchTable(r.tables, key) && matchName(r.columns, c.source.split(".").pop()!))
      if (colRules.length && !nestedTarget(c)) {
        const base = columnBase(c.source, sourceType, targetType)
        const plain = targetName(base, sourceType, targetType)
        const byRule = fold(colRules.reduce((n, r) => renamed(n, r), base), sourceType, targetType)
        if (c.target !== plain) changes.push({ table: key, kind: "columnName", column: c.source, before: c.target, after: byRule, skipped: "nama kolom diatur sendiri untuk tabel ini" })
        else if (byRule !== c.target) {
          changes.push({ table: key, kind: "columnName", column: c.source, before: c.target, after: byRule })
          c.target = byRule
        }
      }
      const src = findColumn(schema, c.source)
      // type
      const typeRule = rules.columnTypes.find(
        (r) =>
          matchTable(r.tables, key) &&
          matchName(r.columns, c.source.split(".").pop()!) &&
          (!r.sourceType || (src?.sourceType !== undefined && matchName(r.sourceType, src.sourceType)))
      )
      if (typeRule) {
        const before = c.type ?? src?.type ?? "asal"
        if (c.type || c.nativeType) changes.push({ table: key, kind: "columnType", column: c.source, before, after: typeRule.type, skipped: "tipe diatur sendiri untuk tabel ini" })
        else if (keyColumns.has(c.source)) changes.push({ table: key, kind: "columnType", column: c.source, before, after: typeRule.type, skipped: "kolom kunci tidak diubah tipenya" })
        else {
          changes.push({ table: key, kind: "columnType", column: c.source, before, after: typeRule.type + (typeRule.nativeType ? ` (${typeRule.nativeType})` : "") })
          c.type = typeRule.type
          if (typeRule.nativeType) c.nativeType = typeRule.nativeType
        }
      }
      // masking
      const maskRule = rules.masks.find((r) => matchTable(r.tables, key) && matchName(r.columns, c.source.split(".").pop()!))
      if (maskRule) {
        const type = c.type ?? src?.type
        const skipped = m.processors.some((p) => "field" in p && p.field === c.source)
          ? "kolom ini sudah punya prosesor sendiri di tabel ini"
          : keyColumns.has(c.source)
            ? "kolom kunci tidak dimasking"
            : type && !TEXT_TYPES.has(type) && maskRule.mode !== "null"
              ? `bukan kolom teks (${type})`
              : undefined
        changes.push({ table: key, kind: "mask", column: c.source, before: "–", after: maskRule.mode, skipped })
        if (!skipped) {
          let id = `aturan-mask-${c.source}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64)
          while (m.processors.some((p) => p.id === id)) id = `${id.slice(0, 60)}_${m.processors.length}`
          const p: ProcessorConfig = { id, enabled: true, label: "Aturan massal: masking", kind: "mask", field: c.source, mode: maskRule.mode, keepStart: maskRule.keepStart, keepEnd: maskRule.keepEnd, maskChar: maskRule.maskChar }
          m.processors.push(p)
          // a hash is 64 characters: a shorter text column could not hold it
          if (maskRule.mode === "hash" && !c.type && !c.nativeType) c.type = "text"
        }
      }
    }
    return m
  })
  return { definition: { ...def, tables }, changes }
}
