import type { CanonicalType, ColumnDef, TableSchema } from "./canonical.js"
import type { ArrayTableConfig, ColumnMapping, EmbedConfig, IdentityStrategy, PipelineDefinition, TableMapping } from "./definition.js"
import { compileProcessors, type CompiledProcessor } from "./processors.js"
import { compileQualityRules, type CompiledQualityRule } from "./quality.js"
import { beforeImageNote, buildHistoryPlan, type CompiledHistory } from "./history.js"
import { applyBulkRules } from "./bulk-rules.js"
import { splitPath } from "./paths.js"
import { isMysqlBoolean } from "./draft.js"
import type { DbType, TargetColumn, TargetTablePlan } from "../connectors/types.js"

export interface PlanIssue {
  table?: string
  column?: string
  message: string
}

export interface ResolvedColumn {
  source: string
  target: string
  /** Target canonical type; undefined = keep the value as-is (MongoDB → MongoDB). */
  type: CanonicalType | undefined
  /** Arrays: element type (when known). */
  elementType?: CanonicalType
  length?: number
  precision?: number
  scale?: number
  nativeType?: string
  nullable: boolean
  isKey: boolean
}

export interface CompiledArrayTable {
  config: ArrayTableConfig
  plan: TargetTablePlan
  columns: ResolvedColumn[]
  parentKey: ResolvedColumn
}

export interface CompiledTable {
  key: string
  mapping: TableMapping
  source: TableSchema
  strategy: IdentityStrategy
  /** Source columns that identify a row (empty for rowHash/appendOnly). */
  identityColumns: string[]
  hasKey: boolean
  processors: CompiledProcessor[]
  /** Aturan kualitas data (empty = none: no evaluation at all). */
  quality: CompiledQualityRule[]
  /** Riwayat perubahan (null = off: nothing extra per event). */
  history: CompiledHistory | null
  columns: ResolvedColumn[]
  /** Identity columns as target columns, same order as identityColumns. */
  keyTargets: ResolvedColumn[]
  plan: TargetTablePlan | null
  shadowPlan: TargetTablePlan | null
  arrays: CompiledArrayTable[]
  embed: { parent: CompiledTable; config: EmbedConfig; fk: { childColumn: string; parentKey: ResolvedColumn }[] } | null
  sourceType: DbType
  targetType: DbType
  /** Source columns used when hashing a row (rowHash). */
  hashColumns: { name: string; type: CanonicalType }[]
}

export interface CompiledPipeline {
  tables: CompiledTable[]
  byKey: Map<string, CompiledTable>
  plans: TargetTablePlan[]
  errors: PlanIssue[]
  warnings: PlanIssue[]
}

export interface TargetTypeMapper {
  type: DbType
  nativeTypeFor(col: {
    type: CanonicalType
    length?: number
    precision?: number
    scale?: number
    elementType?: CanonicalType
    isKey: boolean
  }): {
    nativeType: string
    warnings: string[]
  }
  /**
   * Adjusts the native types of a whole target table (limits that apply to the row, not to one column), e.g. MySQL's
   * row size. `keep` lists columns whose type must not change (chosen by the user). Returns warnings.
   */
  fitTable?(plan: TargetTablePlan, keep: Set<string>): string[]
}

/**
 * Top-level field names a record has after the enabled processors run, in order: quality rules are evaluated there,
 * so a renamed or removed column is gone (cek terpasang: rename v -> nilai, rule on v rejected the whole table).
 */
export function fieldsAfterProcessors(source: TableSchema, configs: TableMapping["processors"]): { has(f: string): boolean } {
  const names = new Set(source.columns.map((c) => c.name))
  const prefixes: string[] = []
  const top = (f: string) => splitPath(f)[0]
  const isTop = (f: string) => splitPath(f).length === 1
  for (const p of configs) {
    if (p.enabled === false) continue
    switch (p.kind) {
      case "filter":
        break
      case "rename":
        for (const { from, to } of p.renames) {
          if (isTop(from)) names.delete(from)
          names.add(top(to))
        }
        break
      case "remove":
        for (const f of p.fields) if (isTop(f)) names.delete(f)
        break
      case "flatten":
        // children become "<field><separator><key>", names unknown until run time
        prefixes.push(`${p.field}${p.separator}`)
        if (p.removeOriginal && isTop(p.field)) names.delete(p.field)
        break
      case "lookup":
      case "parseJson":
        names.add(top(p.targetField ?? p.field))
        break
      case "set":
      case "default":
      case "mask":
      case "replace":
      case "convert":
        names.add(top(p.field))
        break
      default: {
        // a new processor kind must say here whether it adds, moves or removes fields
        const unhandled: never = p
        throw new Error(`Processor tidak dikenal: ${(unhandled as { kind: string }).kind}`)
      }
    }
  }
  return { has: (f) => names.has(f) || prefixes.some((x) => f.startsWith(x)) }
}

/** Finds a source column by name or (MongoDB) dotted path into nested documents. */
export function findColumn(table: TableSchema, path: string): ColumnDef | undefined {
  const direct = table.columns.find((c) => c.name === path)
  if (direct) return direct
  const parts = splitPath(path)
  let cols: ColumnDef[] | undefined = table.columns
  let found: ColumnDef | undefined
  for (const part of parts) {
    found = cols?.find((c) => c.name === part)
    if (!found) return undefined
    cols = found.children
  }
  return found
}

function findElementColumn(arrayCol: ColumnDef | undefined, path: string): ColumnDef | undefined {
  if (!arrayCol) return undefined
  if (path === "$value") {
    return { name: "$value", sourceType: arrayCol.elementType ?? "", type: arrayCol.elementType ?? "text", nullable: true }
  }
  let cols = arrayCol.elementChildren
  let found: ColumnDef | undefined
  for (const part of splitPath(path)) {
    found = cols?.find((c) => c.name === part)
    if (!found) return undefined
    cols = found.children
  }
  return found
}

const RELATIONAL_NAME_LIMIT: Record<string, number> = { postgresql: 63, mysql: 64, oracle: 128 }

/**
 * MongoDB has no precision/scale per field, so a Decimal128 field becomes a decimal column without a fixed scale:
 * values are copied exactly, but trailing zeros are not kept ("0.10" reads 0.1 in PostgreSQL). The sample tells
 * which type would show them; the user sets it, because a fixed scale makes the database round longer values.
 */
function mongoDecimalAdvice(col: ColumnDef, target: DbType): string {
  const head =
    target === "mysql"
      ? "Desimal MongoDB tidak punya skala per field: di MySQL tampil dengan 30 digit di belakang koma."
      : "Desimal MongoDB tidak punya skala per field: nilainya disalin persis, tetapi nol di belakang koma tidak dipertahankan (0.10 menjadi 0.1)."
  const example = target === "mysql" ? "DECIMAL(18,2)" : target === "oracle" ? "NUMBER(18,2)" : target === "sqlserver" ? "decimal(18,2)" : "numeric(18,2)"
  if (col.sampleScale === undefined || col.sampleIntegerDigits === undefined) {
    return `${head} Untuk skala tetap, isi tipe asli di pemetaan (mis. ${example}).`
  }
  const scale = col.sampleScale
  const precision = Math.max(18, col.sampleIntegerDigits + scale + 4)
  const native =
    target === "mysql"
      ? `DECIMAL(${Math.min(65, precision)},${Math.min(30, scale)})`
      : target === "oracle"
        ? `NUMBER(${Math.min(38, precision)},${Math.min(38, scale)})`
        : target === "sqlserver"
          ? `decimal(${Math.min(38, precision)},${Math.min(38, scale)})`
          : `numeric(${Math.min(1000, precision)},${scale})`
  return `${head} Di sampel paling banyak ${col.sampleIntegerDigits} digit di depan dan ${scale} digit di belakang koma. Untuk skala tetap, isi tipe asli di pemetaan, mis. ${native}; nilai dengan lebih banyak digit di belakang koma akan dibulatkan oleh database.`
}

/**
 * PostgreSQL → PostgreSQL: built-in types the canonical model does not hold exactly keep their own type. PostgreSQL
 * writes and reads them in the same text form, so carried as text into a column of that type they arrive whole.
 * - timetz: canonical "time" has no zone ("10:00:00+07" → "10:00:00", QA Rendah)
 * - json: keeps its text as written (spacing, key order, duplicate keys); jsonb rewrites it (QA B2)
 * - character(n): varchar(n) kept the padding as data and compared differently (QA B2)
 * - inet, cidr, interval, ranges, geometric and others: as text their meaning (and inet's text form) changed (QA B2)
 * Arrays, enums, domains and extension types are not covered: the target database may not have them.
 */
const PG_SAME_TYPE = new RegExp(
  "^(" +
    [
      "inet", "cidr", "macaddr8?", "interval( (year|month|day|hour|minute|second)[a-z ]*)?(\\(\\d\\))?",
      "bit( varying)?(\\(\\d+\\))?", "xml", "tsvector", "tsquery",
      "point", "line", "lseg", "box", "path", "polygon", "circle",
      "int4range", "int8range", "numrange", "daterange", "tsrange", "tstzrange",
      "int4multirange", "int8multirange", "nummultirange", "datemultirange", "tsmultirange", "tstzmultirange",
      "pg_lsn",
    ].join("|") +
    ")$",
  "i"
)

export function pgSameType(col: Pick<ColumnDef, "sourceType" | "type" | "length">): { type: CanonicalType; nativeType: string } | null {
  const st = (col.sourceType ?? "").trim()
  if (/^timetz\b|^time(\(\d\))? with time zone$/i.test(st)) return { type: "text", nativeType: "timetz(6)" }
  if (/^json$/i.test(st)) return { type: "text", nativeType: "json" }
  if (/^character\(\d+\)$/i.test(st)) return { type: col.type, nativeType: st.toLowerCase() }
  if (PG_SAME_TYPE.test(st)) return { type: "text", nativeType: st.toLowerCase() }
  return null
}

export function compilePipeline(
  def: PipelineDefinition,
  schemas: TableSchema[],
  sourceType: DbType,
  target: TargetTypeMapper
): CompiledPipeline {
  const errors: PlanIssue[] = []
  const warnings: PlanIssue[] = []
  const schemaByKey = new Map(schemas.map((s) => [s.key, s]))
  // aturan massal: resolved here so every user of a definition (plan, preview, jobs, new tables) sees the same result
  def = applyBulkRules(def, { sourceType, targetType: target.type, schemas: schemaByKey }).definition
  const targetIsMongo = target.type === "mongodb"
  const sourceIsMongo = sourceType === "mongodb"
  const tables: CompiledTable[] = []
  const byKey = new Map<string, CompiledTable>()
  const seenSources = new Set<string>()

  const resolve = (
    m: ColumnMapping,
    srcCol: ColumnDef | undefined,
    tableKey: string,
    isKey: boolean
  ): ResolvedColumn => {
    let type: CanonicalType | undefined
    if (targetIsMongo && sourceIsMongo) type = m.type
    else type = m.type ?? srcCol?.type ?? "text"
    let nativeType = m.nativeType
    if (!m.type && !nativeType && sourceType === "postgresql" && target.type === "postgresql" && srcCol) {
      const same = pgSameType(srcCol)
      if (same) {
        type = same.type
        nativeType = same.nativeType
      }
    }
    const sameType = srcCol && type === srcCol.type
    if (m.type && srcCol && m.type !== srcCol.type) {
      warnings.push({
        table: tableKey,
        column: m.source,
        message:
          sourceType === "mysql" && m.type === "boolean" && isMysqlBoolean(srcCol.sourceType)
            ? "TINYINT(1) MySQL (BOOLEAN) disalin sebagai boolean. Nilai selain 0 dan 1 masuk ke daftar Baris gagal; pilih tipe int16 di pemetaan bila kolom ini berisi angka."
            : `Tipe diubah ${srcCol.type} → ${m.type}. Nilai yang tidak bisa dikonversi masuk ke daftar Baris gagal.`,
      })
    }
    if (sourceIsMongo && !targetIsMongo && type === "decimal" && srcCol?.type === "decimal" && !m.nativeType) {
      warnings.push({ table: tableKey, column: m.source, message: mongoDecimalAdvice(srcCol, target.type) })
    }
    if (srcCol?.mixedTypes && !targetIsMongo && !m.type) {
      warnings.push({
        table: tableKey,
        column: m.source,
        message: `Field punya beberapa tipe (${srcCol.mixedTypes.join(", ")}); disimpan sebagai ${type}.`,
      })
    }
    return {
      source: m.source,
      target: m.target,
      type,
      length: sameType ? srcCol?.length : undefined,
      precision: sameType ? srcCol?.precision : undefined,
      scale: sameType ? srcCol?.scale : undefined,
      elementType: type === "array" && sameType ? srcCol?.elementType : undefined,
      nativeType,
      // A MongoDB column is inferred from a sample of documents: "present in every sampled document" does not mean
      // later documents (or CDC updates/replaces) have it, so only key columns are NOT NULL in the target.
      nullable: isKey ? false : sourceIsMongo ? true : (srcCol?.nullable ?? true),
      isKey,
    }
  }

  const toTargetColumn = (c: ResolvedColumn, tableKey: string): TargetColumn => {
    const type = c.type ?? "json"
    let nativeType = c.nativeType
    if (!nativeType) {
      const mapped = target.nativeTypeFor({
        type,
        length: c.length,
        precision: c.precision,
        scale: c.scale,
        elementType: c.elementType,
        isKey: c.isKey,
      })
      nativeType = mapped.nativeType
      for (const w of mapped.warnings) warnings.push({ table: tableKey, column: c.target, message: w })
    }
    return {
      name: c.target,
      type,
      nativeType,
      nullable: c.nullable,
      length: c.length,
      precision: c.precision,
      scale: c.scale,
      elementType: c.elementType,
    }
  }

  for (const mapping of def.tables) {
    if (!mapping.enabled) continue
    const tk = mapping.source
    if (seenSources.has(tk)) {
      errors.push({ table: tk, message: "Tabel sumber dipetakan lebih dari sekali" })
      continue
    }
    seenSources.add(tk)
    const source = schemaByKey.get(tk)
    if (!source) {
      errors.push({ table: tk, message: "Tabel sumber tidak ditemukan. Muat ulang skema koneksi sumber." })
      continue
    }

    // mode vs target
    if (!targetIsMongo && mapping.mode !== "table") errors.push({ table: tk, message: "Target relasional hanya mendukung mode 'table'" })
    if (targetIsMongo && mapping.mode === "table") errors.push({ table: tk, message: "Target MongoDB memakai mode 'collection' atau 'embed'" })

    // identity
    let strategy = mapping.identity.strategy
    let identityColumns: string[] = []
    if (sourceIsMongo) {
      if (strategy !== "primaryKey" && strategy !== "fullRefresh") {
        warnings.push({ table: tk, message: "Sumber MongoDB selalu memakai _id sebagai kunci" })
        strategy = "primaryKey"
      }
      identityColumns = ["_id"]
    } else if (strategy === "primaryKey") {
      if (!source.primaryKey.length) errors.push({ table: tk, message: "Tabel tidak punya primary key; pilih strategi Row Identity lain" })
      identityColumns = source.primaryKey
    } else if (strategy === "uniqueKey") {
      const uk = source.uniqueKeys.find(
        (u) => u.columns.length === mapping.identity.columns.length && u.columns.every((c, i) => c === mapping.identity.columns[i])
      )
      if (!uk) errors.push({ table: tk, message: "Kolom yang dipilih bukan unique index di tabel sumber" })
      else if (uk.nullable) errors.push({ table: tk, message: `Unique index ${uk.name} punya kolom yang boleh NULL, tidak bisa jadi penanda baris` })
      identityColumns = mapping.identity.columns
    } else if (strategy === "customKey") {
      if (!mapping.identity.columns.length) errors.push({ table: tk, message: "Pilih kolom untuk kunci kustom" })
      for (const c of mapping.identity.columns) {
        if (!source.columns.some((x) => x.name === c)) errors.push({ table: tk, column: c, message: "Kolom kunci tidak ada di tabel sumber" })
      }
      identityColumns = mapping.identity.columns
      warnings.push({ table: tk, message: "Kunci kustom: pastikan kombinasi kolom ini benar-benar unik (gunakan tombol Cek keunikan)." })
    } else if (strategy === "fullRefresh") {
      identityColumns = mapping.identity.columns.length ? mapping.identity.columns : source.primaryKey
    }
    const hasKey = identityColumns.length > 0 && strategy !== "rowHash" && strategy !== "appendOnly"
    if (strategy === "appendOnly") {
      warnings.push({
        table: tk,
        message: targetIsMongo
          ? "Append-only ke MongoDB: UPDATE/DELETE di sumber tidak bisa diterapkan dan akan masuk daftar Baris gagal."
          : "Append-only: jika muncul UPDATE/DELETE, tools beralih ke pencocokan seluruh kolom (butuh before image lengkap).",
      })
    }
    if (strategy === "rowHash" && targetIsMongo) {
      warnings.push({ table: tk, message: "Row hash ke MongoDB: _id dibuat dari hash baris + nomor kemunculan dan dicatat di key map." })
    }

    // processors
    let processors: CompiledProcessor[] = []
    try {
      processors = compileProcessors(mapping.processors)
    } catch (err) {
      errors.push({ table: tk, message: `Processor tidak valid: ${(err as Error).message}` })
    }
    let quality: CompiledQualityRule[] = []
    try {
      quality = compileQualityRules(mapping.quality)
    } catch (err) {
      errors.push({ table: tk, message: `Aturan kualitas tidak valid: ${(err as Error).message}` })
    }
    const qids = new Set<string>()
    for (const q of mapping.quality ?? []) {
      if (qids.has(q.id)) errors.push({ table: tk, message: `ID aturan kualitas ganda: ${q.id}` })
      qids.add(q.id)
    }
    // A misspelled column reads as null and silently fails the rule for every row (cek terpasang: a reject rule sent
    // a whole table to Baris gagal). Schemaful sources know their columns; MongoDB documents may lack a field.
    if (!sourceIsMongo && quality.length) {
      const fields = fieldsAfterProcessors(source, mapping.processors)
      for (const q of quality) {
        for (const f of new Set(q.expr.fields.map((p) => p[0]))) {
          if (!fields.has(f))
            errors.push({ table: tk, column: f, message: `Aturan kualitas "${q.name}": kolom ${f} tidak ada di tabel ${tk} sesudah processor` })
        }
      }
    }
    const ids = new Set<string>()
    for (const p of mapping.processors) {
      if (ids.has(p.id)) errors.push({ table: tk, message: `ID processor ganda: ${p.id}` })
      ids.add(p.id)
    }
    for (const p of processors) {
      for (const w of p.writes) {
        const top = splitPath(w)[0]
        if (identityColumns.includes(w) || identityColumns.includes(top)) {
          errors.push({ table: tk, column: w, message: `Processor "${p.label}" mengubah kolom kunci ${w}; kunci harus tetap utuh` })
        }
      }
    }

    // columns
    const targetNames = new Set<string>()
    const columns: ResolvedColumn[] = []
    const nameLimit = RELATIONAL_NAME_LIMIT[target.type]
    for (const m of mapping.columns) {
      if (!m.include) continue
      const srcCol = findColumn(source, m.source)
      const producedByProcessor = processors.some((p) => p.writes.includes(m.source))
      if (!srcCol && !producedByProcessor && !sourceIsMongo) {
        errors.push({ table: tk, column: m.source, message: "Kolom sumber tidak ditemukan" })
      }
      if (targetNames.has(m.target)) errors.push({ table: tk, column: m.target, message: "Nama kolom target dipakai lebih dari sekali" })
      targetNames.add(m.target)
      if (nameLimit && m.target.length > nameLimit) {
        errors.push({ table: tk, column: m.target, message: `Nama kolom lebih dari ${nameLimit} karakter` })
      }
      if (targetIsMongo && (m.target.startsWith("$") || (m.target.includes(".") && m.target !== m.source))) {
        errors.push({ table: tk, column: m.target, message: "Nama field MongoDB tidak boleh diawali $ atau mengandung titik" })
      }
      columns.push(resolve(m, srcCol, tk, identityColumns.includes(m.source)))
    }
    if (!columns.length) errors.push({ table: tk, message: "Tidak ada kolom yang dipilih" })

    const keyTargets: ResolvedColumn[] = []
    for (const k of identityColumns) {
      const col = columns.find((c) => c.source === k)
      if (!col) {
        errors.push({ table: tk, column: k, message: `Kolom kunci ${k} harus ikut dipetakan` })
        continue
      }
      keyTargets.push(col)
    }

    // relational → MongoDB: a column mapped to _id must be the only key column
    if (targetIsMongo && !sourceIsMongo) {
      const idCol = columns.find((c) => c.target === "_id")
      if (idCol && !(hasKey && identityColumns.length === 1 && idCol.source === identityColumns[0])) {
        errors.push({ table: tk, column: idCol.source, message: "Hanya kolom kunci tunggal yang boleh dipetakan ke _id" })
      }
    }
    if (targetIsMongo && sourceIsMongo) {
      const idCol = columns.find((c) => c.source === "_id")
      if (idCol && idCol.target !== "_id") errors.push({ table: tk, column: "_id", message: "Field _id harus tetap bernama _id di MongoDB" })
    }

    // extra column / arrays only for MongoDB → relational
    if (mapping.extraColumn && !(sourceIsMongo && !targetIsMongo)) {
      errors.push({ table: tk, message: "Kolom sisa (extra) hanya untuk sumber MongoDB ke target relasional" })
    }
    if (mapping.arrayTables.length && !(sourceIsMongo && !targetIsMongo)) {
      errors.push({ table: tk, message: "Array ke tabel anak hanya untuk sumber MongoDB ke target relasional" })
    }
    if (mapping.extraColumn && targetNames.has(mapping.extraColumn)) {
      errors.push({ table: tk, column: mapping.extraColumn, message: "Nama kolom sisa bentrok dengan kolom lain" })
    }

    const action = mapping.targetAction
    let plan: TargetTablePlan | null = null
    if (mapping.mode !== "embed") {
      const ns = mapping.target.namespace?.trim() || undefined
      const tcols = columns.map((c) => toTargetColumn(c, tk))
      if (mapping.extraColumn) {
        tcols.push({ name: mapping.extraColumn, type: "json", nativeType: target.nativeTypeFor({ type: "json", isKey: false }).nativeType, nullable: true })
      }
      plan = {
        id: `${ns ?? ""}.${mapping.target.name}`,
        kind: targetIsMongo ? "collection" : "table",
        namespace: ns,
        name: mapping.target.name,
        columns: tcols,
        primaryKey: targetIsMongo ? ["_id"] : hasKey ? keyTargets.map((k) => k.target) : [],
        indexes: [],
        action,
      }
    }
    let history: CompiledHistory | null = null
    if (mapping.history?.enabled) {
      if (!plan) errors.push({ table: tk, message: "Riwayat perubahan tidak tersedia untuk tabel embed; aktifkan di tabel induknya" })
      else if (strategy === "fullRefresh") warnings.push({ table: tk, message: "Riwayat perubahan: tabel full refresh tidak punya CDC, jadi riwayat tetap kosong." })
      else {
        history = buildHistoryPlan(mapping.history, plan, target.type, target.nativeTypeFor)
        if (nameLimit && history.plan.name.length > nameLimit) {
          errors.push({ table: tk, message: `Nama tabel riwayat ${history.plan.name} lebih dari ${nameLimit} karakter` })
        }
        const note = beforeImageNote(sourceType, source.replicaIdentity, `${source.namespace}.${source.name}`)
        if (note) warnings.push({ table: tk, message: note })
      }
    }
    const shadowPlan =
      plan && strategy === "fullRefresh"
        ? { ...plan, id: `${plan.namespace ?? ""}.${plan.name}__rm_shadow`, name: `${plan.name}__rm_shadow`, action: "recreate" as const }
        : null

    // arrays → child tables
    const arrays: CompiledArrayTable[] = []
    if (sourceIsMongo && !targetIsMongo && plan) {
      const parentKey = keyTargets[0]
      for (const a of mapping.arrayTables) {
        const arrCol = findColumn(source, a.field)
        if (!arrCol) warnings.push({ table: tk, column: a.field, message: "Field array tidak terlihat di sampel dokumen" })
        else if (arrCol.type !== "array") errors.push({ table: tk, column: a.field, message: "Field ini bukan array" })
        if (!parentKey) continue
        const pk: ResolvedColumn = { ...parentKey, source: "_id", target: a.parentKeyColumn, isKey: true, nullable: false }
        const idx: ResolvedColumn = { source: "$index", target: a.indexColumn, type: "int32", nullable: false, isKey: true }
        const names = new Set([a.parentKeyColumn, a.indexColumn])
        const elemCols: ResolvedColumn[] = []
        for (const m of a.columns) {
          if (!m.include) continue
          if (names.has(m.target)) errors.push({ table: tk, column: m.target, message: `Nama kolom ganda di tabel anak ${a.table}` })
          names.add(m.target)
          elemCols.push(resolve(m, findElementColumn(arrCol, m.source), tk, false))
        }
        const childPlan: TargetTablePlan = {
          id: `${plan.namespace ?? ""}.${a.table}`,
          kind: "table",
          namespace: plan.namespace,
          name: a.table,
          columns: [toTargetColumn(pk, tk), toTargetColumn(idx, tk), ...elemCols.map((c) => toTargetColumn(c, tk))],
          primaryKey: [a.parentKeyColumn, a.indexColumn],
          indexes: [],
          action,
        }
        arrays.push({ config: a, plan: childPlan, columns: elemCols, parentKey: pk })
      }
    }

    const compiled: CompiledTable = {
      key: tk,
      mapping,
      source,
      strategy,
      identityColumns,
      hasKey: hasKey || sourceIsMongo,
      processors,
      quality,
      history,
      columns,
      keyTargets,
      plan,
      shadowPlan,
      arrays,
      embed: null,
      sourceType,
      targetType: target.type,
      hashColumns: source.columns.map((c) => ({ name: c.name, type: c.type })),
    }
    tables.push(compiled)
    byKey.set(tk, compiled)
  }

  // embeds (need all tables compiled)
  for (const t of tables) {
    const m = t.mapping
    if (m.mode !== "embed") continue
    if (!m.embed) {
      errors.push({ table: t.key, message: "Mode embed butuh konfigurasi tabel induk" })
      continue
    }
    const parent = byKey.get(m.embed.parent)
    if (!parent) {
      errors.push({ table: t.key, message: `Tabel induk ${m.embed.parent} tidak ada atau tidak aktif di pipeline ini` })
      continue
    }
    if (parent.mapping.mode !== "collection") {
      errors.push({ table: t.key, message: "Tabel induk harus dipetakan sebagai collection (embed bertingkat belum didukung)" })
      continue
    }
    if (!t.hasKey) errors.push({ table: t.key, message: "Tabel yang di-embed harus punya kunci (primary/unique/kustom)" })
    if (!parent.hasKey) errors.push({ table: t.key, message: "Tabel induk harus punya kunci" })
    const fk: { childColumn: string; parentKey: ResolvedColumn }[] = []
    const parentCols = m.embed.foreignKey.map((f) => f.parent)
    const sameSet =
      parentCols.length === parent.identityColumns.length && parent.identityColumns.every((c) => parentCols.includes(c))
    if (!sameSet) {
      errors.push({
        table: t.key,
        message: `Foreign key harus merujuk kolom kunci induk (${parent.identityColumns.join(", ")})`,
      })
      continue
    }
    for (const pc of parent.identityColumns) {
      const f = m.embed.foreignKey.find((x) => x.parent === pc)!
      if (!t.source.columns.some((c) => c.name === f.child)) {
        errors.push({ table: t.key, column: f.child, message: "Kolom foreign key tidak ada di tabel anak" })
        continue
      }
      const pk = parent.keyTargets.find((k) => k.source === pc)
      if (pk) fk.push({ childColumn: f.child, parentKey: pk })
    }
    if (parent.mapping.columns.some((c) => c.include && c.target === m.embed!.field)) {
      errors.push({ table: t.key, message: `Field ${m.embed.field} sudah dipakai kolom induk` })
    }
    const clash = tables.find((o) => o !== t && o.mapping.mode === "embed" && o.mapping.embed?.parent === m.embed!.parent && o.mapping.embed?.field === m.embed!.field)
    if (clash) errors.push({ table: t.key, message: `Field ${m.embed.field} di induk dipakai juga oleh ${clash.key}` })
    t.embed = { parent, config: m.embed, fk }
    if (parent.plan && t.keyTargets.length) {
      const name = `rm_${m.embed.field}_${t.keyTargets.map((k) => k.target).join("_")}`.slice(0, 120)
      if (!parent.plan.indexes.some((i) => i.name === name)) {
        parent.plan.indexes.push({ name, fields: t.keyTargets.map((k) => `${m.embed!.field}.${k.target}`), unique: false })
      }
    }
  }

  // collect target plans, detect clashes
  const plans: TargetTablePlan[] = []
  const planIds = new Map<string, string>()
  const addPlan = (p: TargetTablePlan, owner: string) => {
    const existing = planIds.get(p.id)
    if (existing) {
      errors.push({ table: owner, message: `Target ${p.name} juga dipakai oleh ${existing}` })
      return
    }
    planIds.set(p.id, owner)
    plans.push(p)
  }
  for (const t of tables) {
    // types the user chose explicitly are kept as they are
    const keep = new Set(t.columns.filter((c) => c.nativeType).map((c) => c.target))
    for (const p of [t.plan, ...t.arrays.map((a) => a.plan)]) {
      if (!p || !target.fitTable) continue
      for (const message of target.fitTable(p, keep)) warnings.push({ table: t.key, message: p === t.plan ? message : `${p.name}: ${message}` })
    }
    if (t.plan) addPlan(t.plan, t.key)
    for (const a of t.arrays) addPlan(a.plan, t.key)
    if (t.history) addPlan(t.history.plan, t.key)
  }

  return { tables, byKey, plans, errors, warnings }
}
