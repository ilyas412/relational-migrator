import { z } from "zod"
import { CANONICAL_TYPES } from "./canonical.js"
import { bulkRulesSchema } from "./bulk-rules.js"
import { qualityRuleSchema } from "./quality.js"
import { historySchema } from "./history.js"

/** Pipeline definition: how every source table maps to the target. Stored as JSON. */

const fieldName = z.string().trim().min(1, "Nama field wajib diisi").max(128)

export const columnMappingSchema = z.object({
  /** Source column name (MongoDB: dotted path such as "address.city"). */
  source: z.string().min(1),
  target: fieldName,
  include: z.boolean().default(true),
  /** Target canonical type; when omitted the source type is kept. */
  type: z.enum(CANONICAL_TYPES).optional(),
  /** Explicit native target type for DDL, e.g. "varchar(80)" (advanced). */
  nativeType: z.string().trim().max(100).optional(),
})
export type ColumnMapping = z.infer<typeof columnMappingSchema>

const base = { id: z.string().min(1).max(64), enabled: z.boolean().default(true), label: z.string().max(100).optional() }

export const processorSchema = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("filter"), expression: z.string().min(1) }),
  z.object({ ...base, kind: z.literal("set"), field: fieldName, expression: z.string().min(1) }),
  z.object({
    ...base,
    kind: z.literal("rename"),
    renames: z.array(z.object({ from: fieldName, to: fieldName })).min(1),
  }),
  z.object({ ...base, kind: z.literal("remove"), fields: z.array(fieldName).min(1) }),
  z.object({
    ...base,
    kind: z.literal("mask"),
    field: fieldName,
    mode: z.enum(["full", "partial", "email", "hash", "null"]),
    keepStart: z.number().int().min(0).max(64).default(0),
    keepEnd: z.number().int().min(0).max(64).default(4),
    maskChar: z.string().min(1).max(1).default("*"),
  }),
  z.object({
    ...base,
    kind: z.literal("replace"),
    field: fieldName,
    find: z.string().min(1),
    replacement: z.string(),
    regex: z.boolean().default(false),
    ignoreCase: z.boolean().default(false),
  }),
  z.object({ ...base, kind: z.literal("convert"), field: fieldName, to: z.enum(CANONICAL_TYPES) }),
  z.object({ ...base, kind: z.literal("default"), field: fieldName, expression: z.string().min(1) }),
  z.object({
    ...base,
    kind: z.literal("lookup"),
    field: fieldName,
    targetField: fieldName.optional(),
    entries: z.array(z.object({ key: z.string(), value: z.string() })).min(1),
    fallback: z.enum(["keep", "null", "value"]).default("keep"),
    fallbackValue: z.string().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("flatten"),
    field: fieldName,
    separator: z.string().min(1).max(5).default("_"),
    removeOriginal: z.boolean().default(true),
  }),
  z.object({ ...base, kind: z.literal("parseJson"), field: fieldName, targetField: fieldName.optional() }),
])
export type ProcessorConfig = z.infer<typeof processorSchema>
export type ProcessorKind = ProcessorConfig["kind"]

export const IDENTITY_STRATEGIES = ["primaryKey", "uniqueKey", "customKey", "rowHash", "appendOnly", "fullRefresh"] as const
export type IdentityStrategy = (typeof IDENTITY_STRATEGIES)[number]

export const identitySchema = z.object({
  strategy: z.enum(IDENTITY_STRATEGIES),
  /** Source columns that identify a row (primaryKey/uniqueKey/customKey, and the key for fullRefresh). */
  columns: z.array(z.string().min(1)).default([]),
  /** fullRefresh in CDC jobs: copy the table again every N minutes. */
  refreshIntervalMinutes: z.number().int().min(1).max(10080).optional(),
})
export type IdentityConfig = z.infer<typeof identitySchema>

export const embedSchema = z.object({
  /** Source table key of the parent mapping (must be a "collection" mapping in this pipeline). */
  parent: z.string().min(1),
  /** Field in the parent document that holds the child rows. */
  field: fieldName,
  kind: z.enum(["array", "object"]),
  /** Child column → parent key column (parent identity columns, source names). */
  foreignKey: z.array(z.object({ child: z.string().min(1), parent: z.string().min(1) })).min(1),
})
export type EmbedConfig = z.infer<typeof embedSchema>

export const arrayTableSchema = z.object({
  /** Source path of the array field (MongoDB source). */
  field: z.string().min(1),
  /** Target child table. */
  table: fieldName,
  /** Column in the child table holding the parent document key. */
  parentKeyColumn: fieldName,
  /** Column holding the element position (0-based). */
  indexColumn: fieldName.default("idx"),
  /** Element field mappings; source "$value" maps a scalar element. */
  columns: z.array(columnMappingSchema).min(1),
})
export type ArrayTableConfig = z.infer<typeof arrayTableSchema>

export const tableMappingSchema = z.object({
  /** Source table key "<namespace>.<name>". */
  source: z.string().min(1),
  enabled: z.boolean().default(true),
  target: z.object({ name: fieldName, namespace: z.string().trim().max(128).optional() }),
  /** table: relational target · collection: MongoDB target · embed: into a parent document (MongoDB target). */
  mode: z.enum(["table", "collection", "embed"]),
  embed: embedSchema.optional(),
  identity: identitySchema,
  columns: z.array(columnMappingSchema),
  processors: z.array(processorSchema).default([]),
  /** MongoDB source → relational: unmapped fields go into this JSON column (empty = dropped). */
  extraColumn: fieldName.optional(),
  /** MongoDB source → relational: arrays exploded into child tables. */
  arrayTables: z.array(arrayTableSchema).default([]),
  /** MongoDB → MongoDB: also copy fields that are not in the column list. */
  keepUnmapped: z.boolean().default(false),
  /** What to do with an existing target table at the first snapshot. */
  targetAction: z.enum(["create", "truncate", "recreate"]).default("create"),
  /** Aturan kualitas data (docs/rancangan/aturan-kualitas.md); optional so stored definitions stay unchanged. */
  quality: z.array(qualityRuleSchema).max(50).optional(),
  /** Riwayat perubahan (docs/rancangan/riwayat-perubahan.md); optional so stored definitions stay unchanged. */
  history: historySchema.optional(),
})
export type TableMapping = z.infer<typeof tableMappingSchema>

export const pipelineDefinitionSchema = z.object({
  tables: z.array(tableMappingSchema).min(1, "Pilih minimal satu tabel"),
  /** Aturan massal (docs/rancangan/aturan-massal.md); a value set per table wins. */
  rules: bulkRulesSchema.optional(),
})
export type PipelineDefinition = z.infer<typeof pipelineDefinitionSchema>

export const jobSettingsSchema = z.object({
  batchSize: z.number().int().min(1).max(20000).default(1000),
  /** How many tables are copied at the same time inside one job. */
  tableParallelism: z.number().int().min(1).max(32).default(2),
  /** Readers per table; capped by the source connection's max_parallel_readers. */
  readersPerTable: z.number().int().min(1).max(64).default(4),
  /** CDC: flush at least every N milliseconds. */
  cdcFlushMs: z.number().int().min(50).max(60000).default(500),
  /** Retries for transient failures before the job fails. */
  maxRetries: z.number().int().min(0).max(100).default(5),
  /** PostgreSQL: use an existing publication instead of creating one. */
  pgPublication: z.string().trim().max(63).optional(),
  /** Validation run automatically after the snapshot finishes. */
  autoValidate: z.enum(["none", "count", "sample"]).default("count"),
  /** Tables created in the source while CDC runs (docs/rancangan/tabel-baru-cdc.md). */
  newTables: z
    .object({
      mode: z.enum(["ignore", "notify", "auto"]).default("ignore"),
      /** "*" / "?" name patterns; with a dot "schema.name", without one a name in the job's schemas; empty = all of those. */
      patterns: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
    })
    .default({ mode: "ignore", patterns: [] }),
})
export type JobSettings = z.infer<typeof jobSettingsSchema>

/**
 * PATCH body for settings: only the keys sent. Not jobSettingsSchema.partial(): in zod 4 that still fills every default,
 * so a partial PATCH reset all other settings. The merged result is validated in full (jobs/settings-patch.ts).
 */
export const jobSettingsPatchSchema = z.record(z.string(), z.unknown())


/** Kombinasi tabel baru yang tidak bisa dijalankan: job CDC saja tidak pernah menyalin isi tabel, jadi "auto" ditolak. */
export function newTablesProblem(jobMode: string, newTables: { mode?: string } | undefined): string | null {
  if (jobMode === "cdc" && newTables?.mode === "auto")
    return "Tambahkan otomatis butuh mode Snapshot + CDC: job CDC saja tidak menyalin isi tabel baru. Pilih Beri tahu atau Abaikan."
  return null
}
