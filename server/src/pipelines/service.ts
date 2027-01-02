import type { TableSchema } from "../core/canonical.js"
import { compilePipeline, type CompiledPipeline, type PlanIssue } from "../core/compile.js"
import type { PipelineDefinition } from "../core/definition.js"
import { createConnector, isTransientError } from "../connectors/registry.js"
import type { DbType, Prerequisite } from "../connectors/types.js"
import { getConnection, getConnectionConfig, getSchemaFor, toConfig } from "../connections/repo.js"
import { mapRecord, rowHash } from "../core/transform.js"
import { TableProfiler } from "../core/profile.js"
import { isSourceReadError } from "../connections/source-error.js"
import { badRequest, type HttpError } from "../http/errors.js"
import { throttle } from "../engine/support.js"
import { toDisplay } from "../core/serde.js"
import { canonicalToPg } from "../connectors/postgres/types.js"
import { canonicalToMysql } from "../connectors/mysql/types.js"
import { canonicalToSqlServer } from "../connectors/sqlserver/types.js"
import { fitMysqlRow } from "../connectors/mysql/rowsize.js"
import { canonicalToMongo } from "../connectors/mongodb/types.js"
import { canonicalToOracle } from "../connectors/oracle/types.js"
import { conflictsForConnections, sameTableMessage } from "../engine/same-table.js"

export function typeMapperFor(type: DbType) {
  return {
    type,
    nativeTypeFor: (col: Parameters<typeof canonicalToMysql>[0]) =>
      type === "postgresql"
        ? canonicalToPg(col)
        : type === "mysql"
          ? canonicalToMysql(col)
          : type === "oracle"
            ? canonicalToOracle(col)
            : type === "sqlserver"
              ? canonicalToSqlServer(col)
              : canonicalToMongo(col),
    fitTable: type === "mysql" ? fitMysqlRow : undefined,
  }
}

export async function compileFor(
  def: PipelineDefinition,
  sourceConnectionId: string,
  targetConnectionId: string,
  opts: { refreshSchema?: boolean; schema?: TableSchema[] } = {}
): Promise<{ compiled: CompiledPipeline; sourceType: DbType; targetType: DbType; schema: TableSchema[] }> {
  const source = await getConnection(sourceConnectionId)
  const target = await getConnection(targetConnectionId)
  // only the pipeline's tables are (re)read from the source when needed; tables created after the last refresh
  // are picked up the same way
  const schema =
    opts.schema ?? (await getSchemaFor(sourceConnectionId, def.tables.filter((t) => t.enabled).map((t) => t.source), opts.refreshSchema)).tables
  const compiled = compilePipeline(def, schema, source.type, typeMapperFor(target.type))
  return { compiled, sourceType: source.type, targetType: target.type, schema }
}

export interface PlanResult {
  errors: { table?: string; column?: string; message: string }[]
  warnings: { table?: string; column?: string; message: string }[]
  statements: string[]
  tables: {
    source: string
    target: string
    mode: string
    strategy: string
    estimatedRows: number
    columns: { name: string; type: string; nativeType: string; nullable: boolean }[]
  }[]
  prerequisites: Prerequisite[]
  prerequisitesError?: string
}

export async function buildPlan(
  def: PipelineDefinition,
  sourceConnectionId: string,
  targetConnectionId: string,
  forCdc: boolean
): Promise<PlanResult> {
  const { compiled, schema } = await compileFor(def, sourceConnectionId, targetConnectionId)
  const targetRow = await getConnection(targetConnectionId)
  const target = createConnector(toConfig(targetRow))
  let statements: string[] = []
  let collation: string[] = []
  try {
    statements = await target.describeEnsure(compiled.plans)
    if (target.keyCollationIssues) collation = await target.keyCollationIssues(compiled.plans).catch(() => [])
  } finally {
    await target.close().catch(() => {})
  }
  const same = await conflictsForConnections(sourceConnectionId, targetConnectionId, compiled).catch(() => [])
  if (same.length) compiled.errors.push({ message: sameTableMessage(same) })
  let prerequisites: Prerequisite[] = []
  let prerequisitesError: string | undefined
  const tables = compiled.tables.map((t) => t.source)
  const source = createConnector(await getConnectionConfig(sourceConnectionId))
  try {
    prerequisites = await source.checkPrerequisites(tables, forCdc)
  } catch (err) {
    prerequisitesError = (err as Error).message
  } finally {
    await source.close().catch(() => {})
  }
  const warnings: PlanIssue[] = [...compiled.warnings, ...collation.map((message) => ({ message }))]
  for (const t of compiled.tables) {
    if (!t.hasKey) {
      warnings.push({
        table: t.key,
        message: "Tabel tanpa kunci: tabel target dikosongkan setiap kali snapshot dimulai supaya baris tidak dobel.",
      })
    }
  }
  return {
    errors: compiled.errors,
    warnings,
    statements,
    tables: compiled.tables.map((t) => ({
      source: t.key,
      target: t.embed ? `${t.embed.parent.mapping.target.name}.${t.embed.config.field}[]` : (t.plan?.name ?? ""),
      mode: t.mapping.mode,
      strategy: t.strategy,
      estimatedRows: schema.find((s) => s.key === t.key)?.estimatedRows ?? 0,
      columns: (t.plan?.columns ?? t.columns.map((c) => ({ name: c.target, type: c.type ?? "json", nativeType: c.type ?? "", nullable: c.nullable }))).map(
        (c) => ({ name: c.name, type: c.type, nativeType: c.nativeType, nullable: c.nullable })
      ),
    })),
    prerequisites,
    prerequisitesError,
  }
}

/** Runs sample rows of one table through every stage and returns the data after each stage. */
export async function previewTable(
  def: PipelineDefinition,
  sourceConnectionId: string,
  targetConnectionId: string,
  tableKey: string,
  limit: number
) {
  const { compiled } = await compileFor(def, sourceConnectionId, targetConnectionId)
  const t = compiled.byKey.get(tableKey)
  if (!t) {
    return {
      stages: [],
      errors: compiled.errors.filter((e) => e.table === tableKey).map((e) => e.message).concat(["Tabel tidak aktif di pipeline"]),
    }
  }
  const source = createConnector(await getConnectionConfig(sourceConnectionId))
  let rows: Record<string, unknown>[]
  try {
    rows = await source.sampleRows(t.source, limit)
  } finally {
    await source.close().catch(() => {})
  }
  const stages: { id: string; label: string; rows: unknown[] }[] = [{ id: "source", label: "Sumber", rows: rows.map((r) => toDisplay(r)) }]
  const perRowErrors: { row: number; stage: string; message: string }[] = []
  let current: (Record<string, unknown> | null)[] = rows.map((r) => ({ ...r }))
  for (const p of t.processors) {
    current = current.map((r, i) => {
      if (!r) return null
      try {
        return p.apply(r)
      } catch (err) {
        perRowErrors.push({ row: i, stage: p.label, message: (err as Error).message })
        return null
      }
    })
    stages.push({ id: p.id, label: p.label, rows: current.map((r) => (r ? toDisplay(r) : null)) })
  }
  const mapped = current.map((r, i) => {
    if (!r) return null
    try {
      const out = mapRecord(t, r)
      if (t.targetType === "mongodb" && !t.embed) {
        if (t.hasKey) {
          // show the _id the document will get
          const keyTarget = t.keyTargets.map((k) => k.target)
          const idValue = keyTarget.length === 1 ? out[keyTarget[0]] : Object.fromEntries(keyTarget.map((k) => [k, out[k]]))
          return { _id: idValue, ...out }
        }
        if (t.strategy === "rowHash") return { _id: `${rowHash(t, rows[i])}#1`, ...out }
      }
      return out
    } catch (err) {
      perRowErrors.push({ row: i, stage: "Pemetaan", message: (err as Error).message })
      return null
    }
  })
  stages.push({ id: "target", label: t.embed ? `Elemen ${t.embed.config.field}` : "Target", rows: mapped.map((r) => (r ? toDisplay(r) : null)) })
  return { stages, errors: perRowErrors }
}

const PROFILE_DEADLINE_MS = 240_000 // di bawah proxy_read_timeout nginx 300 dtk
class ProfileStop extends Error {}

/** Pesan galat baca sumber untuk pengguna; galat yang mungkin sementara diterangkan, detail driver tetap disertakan. */
export function sourceErrorMessage(action: string, err: unknown): string {
  let msg: string
  if (err instanceof Error) msg = err.message || String((err as { code?: unknown }).code ?? err.name)
  else if (typeof err === "string") msg = err
  else {
    try { msg = err == null ? "galat tidak dikenal" : (JSON.stringify(err) ?? "galat tidak dikenal") } catch { msg = "galat tidak dikenal" }
  }
  // ELOGIN (mis. password salah di SQL Server) juga dianggap sementara oleh runner, jadi kalimatnya sengaja netral.
  return isTransientError(err)
    ? `Gagal ${action}: kemungkinan gangguan sementara pada koneksi atau database. Coba lagi sebentar lagi. (${msg})`
    : `Gagal ${action}: ${msg}`
}

export const profileErrorMessage = (err: unknown) => sourceErrorMessage("membuat profil", err)

/** 400 for an error of the source connector while reading a schema; null = not the source's fault, rethrow as is. */
export function schemaReadHttpError(err: unknown): HttpError | null {
  return isSourceReadError(err) ? badRequest(sourceErrorMessage("membaca skema sumber", err)) : null
}

/**
 * Profil data satu tabel dari sumber: sampel acak (bawaan) atau seluruh tabel sampai maxRows/240 dtk. Hanya membaca
 * sumber dan ikut batas baris per detik koneksi (ember yang sama dengan job di proses ini).
 */
export async function profileTable(
  def: PipelineDefinition,
  sourceConnectionId: string,
  targetConnectionId: string,
  tableKey: string,
  opts: { mode: "sample" | "full"; sampleSize: number; maxRows: number }
) {
  const { compiled } = await compileFor(def, sourceConnectionId, targetConnectionId)
  const t = compiled.byKey.get(tableKey)
  if (!t || t.embed) throw new Error(t ? "Tabel embed belum bisa diprofil; profil tabel asalnya sendiri" : "Tabel tidak aktif di pipeline")
  const cfg = await getConnectionConfig(sourceConnectionId)
  const rps = cfg.rowsPerSecond ?? 0
  const source = createConnector(cfg)
  const profiler = new TableProfiler(t)
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), PROFILE_DEADLINE_MS)
  const started = Date.now()
  let truncated: "rows" | "time" | null = null
  try {
    if (opts.mode === "sample") {
      await throttle(sourceConnectionId, rps, opts.sampleSize, deadline.signal)
      if (deadline.signal.aborted) throw new Error("Batas baris per detik koneksi terlalu rendah untuk sampel ini dalam 240 dtk")
      const rows = source.sampleRandom
        ? await source.sampleRandom(t.source, opts.sampleSize, t.source.estimatedRows)
        : await source.sampleRows(t.source, opts.sampleSize)
      profiler.add(rows)
    } else {
      // by key, like a job snapshot: SQL Server reads keyed tables in TOP (n) batches; without keys it streams a paused
      // tedious request, which crashed the whole process when the source connection dropped (QA profil-data temuan 2)
      const reader = await source.openTableReader(t.source, t.hasKey ? t.identityColumns : [], { consistent: false, readers: 1 })
      let read = 0
      try {
        await reader.readChunk(
          { id: "profil", lower: null, upper: null, lastKey: null, done: false, rowsRead: 0 },
          1000,
          async (rows) => {
            const take = rows.slice(0, opts.maxRows - read)
            await throttle(sourceConnectionId, rps, take.length, deadline.signal)
            if (deadline.signal.aborted) {
              truncated = "time"
              throw new ProfileStop()
            }
            profiler.add(take)
            read += take.length
            if (read >= opts.maxRows) {
              truncated = "rows"
              throw new ProfileStop()
            }
          },
          deadline.signal
        )
      } catch (err) {
        if (!(err instanceof ProfileStop)) {
          if (!deadline.signal.aborted) throw err
          truncated = "time"
        }
      } finally {
        await reader.close().catch(() => {})
      }
    }
  } finally {
    clearTimeout(timer)
    await source.close().catch(() => {})
  }
  return {
    ...profiler.result(),
    mode: opts.mode,
    sampled: opts.mode === "sample" ? (source.sampleRandom ? "random" : "first") : null,
    truncated,
    rowsPerSecond: rps,
    estimatedRows: t.source.estimatedRows,
    ms: Date.now() - started,
  }
}
