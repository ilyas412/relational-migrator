import sql from "mssql"
import { ConnectorClosedError } from "../closed.js"
import type { Socket } from "node:net"
import { WriteWatchdog } from "../write-watchdog.js"
import type { CanonicalType, ColumnDef, Row, TableSchema } from "../../core/canonical.js"
import { normalizeForCompare } from "../../core/canonical.js"
import { RowBudget } from "../batching.js"
import type {
  SourceObjects,
  CdcBacklog,
  CdcPosition,
  CdcResources,
  CdcStream,
  CdcTransaction,
  ChunkState,
  ConnectionConfig,
  Prerequisite,
  SnapshotPoint,
  SourceConnector,
  TableReader,
  TargetColumn,
  TargetConnector,
  TargetTablePlan,
  WriteOp,
  SqlObject,
} from "../types.js"
import { SnapshotSchemaChangedError } from "../types.js"
import {
  SQLSERVER_MAX_PARAMS,
  SQLSERVER_MAX_VALUES_ROWS,
  canonicalSqlServerRow,
  canonicalToSqlServer,
  describeSqlServerType,
  isMaxType,
  qualifiedMs,
  quoteMs,
  sqlServerBaseType,
  sqlServerBindExpr,
  sqlServerSelectList,
  sqlServerToCanonical,
  toSqlServerBind,
} from "./types.js"
import { compareSqlServerPoints, describeSqlServerPosition, sqlServerCdcBacklog, startSqlServerStream } from "./cdc.js"
import { referencingTables, type FkRow } from "../fk.js"

type Pool = sql.ConnectionPool

/** SQL Server table schema with what the connector needs besides the canonical columns. */
export type SqlServerTable = TableSchema & {
  /** Computed columns: not read (CDC captures them as NULL) and not written. */
  computed?: string[]
  objectId?: number
}

export function sqlServerConfig(cfg: ConnectionConfig, poolMax = 4, database = cfg.database): sql.config {
  // named instance: "host\INSTANCE" (the port comes from the SQL Server Browser service, UDP 1434)
  const [server, instanceName] = cfg.host.split("\\")
  const ssl = cfg.options.ssl
  return {
    server,
    ...(instanceName ? {} : { port: cfg.port }),
    user: cfg.username ?? undefined,
    password: cfg.password ?? undefined,
    database,
    connectionTimeout: 15_000,
    // long snapshot reads and large CDC windows: no client-side statement timeout
    requestTimeout: 0,
    pool: { max: poolMax, min: 0, idleTimeoutMillis: 30_000 },
    options: {
      // "disable": no TLS; "require" (and unset): TLS without checking the certificate; "verify": TLS with CA and name check
      encrypt: ssl !== "disable",
      trustServerCertificate: ssl !== "verify",
      ...(instanceName ? { instanceName } : {}),
      useUTC: true,
      enableArithAbort: true,
      appName: "relational-migrator",
    },
  }
}

/** Parameter type for a value bound against a column of SQL Server type `native` (canonical `type` as fallback). */
export function paramType(native: string | undefined, type: CanonicalType | undefined, maxText = true): sql.ISqlType | sql.ISqlTypeFactoryWithNoParams {
  const base = sqlServerBaseType(native ?? "")
  switch (base) {
    case "bit":
      return sql.Bit
    case "tinyint":
    case "smallint":
    case "int":
      return sql.Int
    case "real":
    case "float":
      return sql.Float
    case "binary":
    case "varbinary":
    case "image":
    case "timestamp":
    case "rowversion":
      return sql.VarBinary(sql.MAX)
  }
  if (!base) {
    if (type === "boolean") return sql.Bit
    if (type === "int16" || type === "int32") return sql.Int
    if (type === "float32" || type === "float64") return sql.Float
    if (type === "binary") return sql.VarBinary(sql.MAX)
  }
  return sql.NVarChar(maxText ? sql.MAX : 4000)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Error numbers of a failed request (tedious puts the server error number on `number`, nested in precedingErrors). */
export function sqlErrorNumbers(err: unknown): number[] {
  const e = err as { number?: number; originalError?: { number?: number; info?: { number?: number } }; precedingErrors?: { number?: number }[] }
  const out = [e?.number, e?.originalError?.number, e?.originalError?.info?.number, ...(e?.precedingErrors ?? []).map((p) => p.number)]
  return out.filter((n): n is number => typeof n === "number")
}

/** Express has neither SQL Server Agent (capture and cleanup jobs) nor Change Data Capture itself. */
export function expressCdcMessage(edition: string): string {
  return `CDC butuh SQL Server Agent (Standard/Enterprise): ${edition || "edisi Express"} tidak punya SQL Server Agent maupun Change Data Capture. Mode Snapshot saja tetap bisa dipakai.`
}

/**
 * Binds one parameter. SQL Server turns a float parameter -0 into 0 (tedious sends the sign; the server drops it), but
 * keeps the sign when it converts the text '-0' (QA B2: float8 -0 arrived as 0).
 */
function inputParam(req: sql.Request, name: string, type: unknown, value: unknown): void {
  if (Object.is(value, -0)) req.input(name, sql.VarChar(2), "-0")
  else req.input(name, type as sql.ISqlType, value)
}

export class SqlServerConnector implements SourceConnector, TargetConnector {
  readonly type = "sqlserver" as const
  private poolPromise: Promise<Pool> | null = null
  /** Pools of the open snapshot table readers (one each, see openTableReader). */
  private readerPools = new Set<Pool>()
  private readonly targetPlans = new Map<string, TargetTablePlan>()
  private readonly targetMeta = new Map<string, Promise<{ identity: Set<string>; skip: Set<string> }>>()
  private offsetMinutes: number | null = null

  constructor(private readonly cfg: ConnectionConfig) {}

  get poolLimit(): number {
    return Math.max(4, (this.cfg.maxParallelReaders ?? 4) + 2)
  }

  get config(): ConnectionConfig {
    return this.cfg
  }

  private connectPool(max: number): Promise<Pool> {
    const pool = new sql.ConnectionPool(sqlServerConfig(this.cfg, max))
    // pool errors (idle connection dropped) must not crash the process; the next request reconnects
    pool.on("error", () => {})
    return pool.connect()
  }

  /** Set by close(): pools are not opened again (see closed.ts). */
  private closed = false

  async getPool(): Promise<Pool> {
    if (this.closed) throw new ConnectorClosedError()
    this.poolPromise ??= this.connectPool(this.poolLimit)
    try {
      return await this.poolPromise
    } catch (err) {
      this.poolPromise = null
      throw err
    }
  }

  async query<T = Row>(text: string, params: { type: unknown; value: unknown }[] = []): Promise<T[]> {
    const req = (await this.getPool()).request()
    params.forEach((p, i) => inputParam(req, `p${i}`, p.type, p.value))
    const r = await req.query(text)
    return (r.recordset ?? []) as T[]
  }

  async close(): Promise<void> {
    this.closed = true
    await this.closePools()
  }

  private async closePools(): Promise<void> {
    const main = this.poolPromise
    this.poolPromise = null
    const readers = [...this.readerPools]
    this.readerPools.clear()
    await Promise.all([(async () => (await main?.catch(() => null))?.close().catch(() => {}))(), ...readers.map((p) => p.close().catch(() => {}))])
  }

  async cancelRunning(): Promise<void> {
    // closing the pools ends their connections: running statements fail with an error (the connector stays usable)
    await this.closePools()
  }

  // ------------------------------------------------------------------ source

  async test() {
    const started = Date.now()
    const pool = new sql.ConnectionPool(sqlServerConfig(this.cfg, 1))
    pool.on("error", () => {})
    await pool.connect()
    try {
      const r = await pool.request().query<{ V: string; E: string }>(
        `SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(40)) AS V, CAST(SERVERPROPERTY('Edition') AS nvarchar(100)) AS E`
      )
      const v = r.recordset[0]
      return { version: `SQL Server ${v.V} ${v.E}`, latencyMs: Date.now() - started }
    } finally {
      await pool.close().catch(() => {})
    }
  }

  async serverClockMs(): Promise<number> {
    const [r] = await this.query<{ MS: string }>(`SELECT CONVERT(varchar(20), DATEDIFF_BIG(millisecond, '19700101', SYSUTCDATETIME())) AS MS`)
    return Number(r.MS)
  }

  /** Minutes the server's local clock (GETDATE, used in cdc.lsn_time_mapping) is ahead of UTC. */
  async serverOffsetMinutes(): Promise<number> {
    if (this.offsetMinutes !== null) return this.offsetMinutes
    const [r] = await this.query<{ M: number }>(`SELECT DATEDIFF(minute, SYSUTCDATETIME(), SYSDATETIME()) AS M`)
    this.offsetMinutes = Number(r.M)
    return this.offsetMinutes
  }

  async introspect(opts: { tables?: string[] } = {}): Promise<TableSchema[]> {
    const wanted = opts.tables ? new Set(opts.tables) : null
    const schemas = wanted ? [...new Set([...wanted].map((k) => k.slice(0, k.indexOf("."))))] : (this.cfg.options.schemas ?? []).map((s) => s.trim()).filter(Boolean)
    const tables = await this.introspectSchemas(schemas)
    return wanted ? tables.filter((t) => wanted.has(t.key)) : tables
  }

  /** One query per catalog view group for all schemas at once (not per table: B9). */
  private async introspectSchemas(schemas: string[]): Promise<SqlServerTable[]> {
    const params = schemas.map((s) => ({ type: sql.NVarChar(128), value: s }))
    const schemaFilter = schemas.length ? ` AND s.name IN (${schemas.map((_, i) => `@p${i}`).join(", ")})` : ""
    const base = `FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id
      WHERE t.is_ms_shipped = 0 AND s.name NOT IN (N'cdc', N'sys', N'INFORMATION_SCHEMA') AND t.name <> N'systranschemas'${schemaFilter}`
    const tableRows = await this.query<{ S: string; T: string; OID: number; N: string | null }>(
      `SELECT s.name AS S, t.name AS T, t.object_id AS OID,
              (SELECT CONVERT(varchar(20), SUM(p.rows)) FROM sys.partitions p WHERE p.object_id = t.object_id AND p.index_id IN (0, 1)) AS N
         ${base}`,
      params
    )
    const tables = new Map<string, SqlServerTable>()
    for (const r of tableRows) {
      tables.set(`${r.S}.${r.T}`, {
        key: `${r.S}.${r.T}`,
        namespace: r.S,
        name: r.T,
        kind: "table",
        columns: [],
        primaryKey: [],
        uniqueKeys: [],
        estimatedRows: r.N === null ? 0 : Number(r.N),
        objectId: r.OID,
      })
    }
    if (!tables.size) return []
    const cols = await this.query<{
      S: string
      T: string
      C: string
      TY: string
      ML: number
      P: number
      SC: number
      NUL: boolean
      IDN: boolean
      CMP: boolean
    }>(
      `SELECT s.name AS S, t.name AS T, c.name AS C,
              CASE WHEN ty.is_user_defined = 0 OR ty.is_assembly_type = 1 THEN ty.name ELSE bt.name END AS TY,
              c.max_length AS ML, c.precision AS P, c.scale AS SC, c.is_nullable AS NUL, c.is_identity AS IDN, c.is_computed AS CMP
         FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id
         JOIN sys.columns c ON c.object_id = t.object_id
         JOIN sys.types ty ON ty.user_type_id = c.user_type_id
         LEFT JOIN sys.types bt ON bt.user_type_id = c.system_type_id
        WHERE t.is_ms_shipped = 0 AND s.name NOT IN (N'cdc', N'sys', N'INFORMATION_SCHEMA') AND t.name <> N'systranschemas'${schemaFilter}
        ORDER BY s.name, t.name, c.column_id`,
      params
    )
    for (const r of cols) {
      const t = tables.get(`${r.S}.${r.T}`)
      if (!t) continue
      if (r.CMP) {
        ;(t.computed ??= []).push(r.C)
        continue
      }
      const info = { dataType: r.TY, maxLength: r.ML, precision: r.P, scale: r.SC }
      t.columns.push({
        name: r.C,
        sourceType: describeSqlServerType(info),
        nullable: !!r.NUL,
        ...(r.IDN ? { autoIncrement: true } : {}),
        ...sqlServerToCanonical(info),
      })
    }
    const idx = await this.query<{ S: string; T: string; I: string; PK: boolean; COL: string; NUL: boolean }>(
      `SELECT s.name AS S, t.name AS T, i.name AS I, i.is_primary_key AS PK, c.name AS COL, c.is_nullable AS NUL
         FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id
         JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0 AND ic.key_ordinal > 0
         JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
        WHERE (i.is_primary_key = 1 OR i.is_unique = 1) AND i.has_filter = 0 AND i.is_disabled = 0 AND i.is_hypothetical = 0
          AND t.is_ms_shipped = 0${schemaFilter}
        ORDER BY s.name, t.name, i.name, ic.key_ordinal`,
      params
    )
    const groups = new Map<string, { t: string; pk: boolean; cols: string[]; nullable: boolean; name: string }>()
    for (const r of idx) {
      const k = `${r.S}.${r.T}\u0000${r.I}`
      let g = groups.get(k)
      if (!g) {
        g = { t: `${r.S}.${r.T}`, pk: !!r.PK, cols: [], nullable: false, name: r.I }
        groups.set(k, g)
      }
      g.cols.push(r.COL)
      if (r.NUL) g.nullable = true
    }
    for (const g of groups.values()) {
      const t = tables.get(g.t)
      if (!t) continue
      // a key over a computed column cannot identify rows here (the column is not read)
      if (g.cols.some((c) => !t.columns.some((x) => x.name === c))) continue
      if (g.pk) t.primaryKey = g.cols
      else if (!t.uniqueKeys.some((u) => u.columns.join(",") === g.cols.join(","))) t.uniqueKeys.push({ name: g.name, columns: g.cols, nullable: g.nullable })
    }
    for (const t of tables.values()) t.uniqueKeys = t.uniqueKeys.filter((u) => u.columns.join(",") !== t.primaryKey.join(","))
    const fks = await this.query<{ S: string; T: string; FK: string; COL: string; RS: string; RT: string; RC: string }>(
      `SELECT s.name AS S, t.name AS T, fk.name AS FK, pc.name AS COL, rs.name AS RS, rt.name AS RT, rc.name AS RC
         FROM sys.foreign_keys fk
         JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
         JOIN sys.tables t ON t.object_id = fk.parent_object_id JOIN sys.schemas s ON s.schema_id = t.schema_id
         JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
         JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
         JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
        WHERE t.is_ms_shipped = 0${schemaFilter}
        ORDER BY s.name, t.name, fk.name, fkc.constraint_column_id`,
      params
    )
    const fkGroups = new Map<string, { t: string; name: string; cols: string[]; ref: string; refCols: string[] }>()
    for (const r of fks) {
      const k = `${r.S}.${r.T}\u0000${r.FK}`
      let g = fkGroups.get(k)
      if (!g) {
        g = { t: `${r.S}.${r.T}`, name: r.FK, cols: [], ref: `${r.RS}.${r.RT}`, refCols: [] }
        fkGroups.set(k, g)
      }
      g.cols.push(r.COL)
      g.refCols.push(r.RC)
    }
    for (const g of fkGroups.values()) {
      const t = tables.get(g.t)
      if (t) (t.foreignKeys ??= []).push({ name: g.name, columns: g.cols, refTable: g.ref, refColumns: g.refCols })
    }
    return [...tables.values()]
  }

  async sampleRandom(table: TableSchema, limit: number, total: number): Promise<Row[]> {
    const n = Math.max(1, Math.min(limit, 1000))
    // oversample 1.5× then shuffle, so the LIMIT does not cut the end of the table
    const pct = total > n ? Math.min(100, (150 * n) / total) : 100
    // CHECKSUM(NEWID()) alone can be evaluated once per query (every row in, or none); a column makes it per row
    const where =
      pct < 100 && table.primaryKey.length
        ? ` WHERE (CHECKSUM(NEWID(), t.${quoteMs(table.primaryKey[0])}) & 2147483647) % 1000000 < ${Math.ceil(pct * 10000)}`
        : ""
    const rows = await this.query(`SELECT TOP (${n}) ${sqlServerSelectList(table.columns)} FROM ${qualifiedMs(table.namespace, table.name)} AS t${where} ORDER BY NEWID()`)
    return rows.map((r) => canonicalSqlServerRow(r, table))
  }

  async sampleRows(table: TableSchema, limit: number): Promise<Row[]> {
    // t.[col]: ORDER BY resolves a bare name to the select list's alias first, and bigint/decimal/date columns are
    // selected as text under their own name (sqlServerSelectList), which would sort them as text
    const order = table.primaryKey.length ? ` ORDER BY ${table.primaryKey.map((k) => `t.${quoteMs(k)}`).join(", ")}` : ""
    const rows = await this.query(`SELECT TOP (${Math.max(1, Math.min(limit, 1000))}) ${sqlServerSelectList(table.columns)} FROM ${qualifiedMs(table.namespace, table.name)} AS t${order}`)
    return rows.map((r) => canonicalSqlServerRow(r, table))
  }

  /** Source tables: estimate from the partition row counts (no scan). Target plans with a filter: exact COUNT. */
  async countRows(table: TableSchema | TargetTablePlan, filter?: Row): Promise<number> {
    const isPlan = !("estimatedRows" in table)
    const schema = (table as TableSchema).namespace || (await this.schemaOf(table as TargetTablePlan))
    const ref = qualifiedMs(schema, table.name)
    if (!isPlan && !filter) {
      const [r] = await this.query<{ N: string | null }>(
        `SELECT CONVERT(varchar(20), SUM(p.rows)) AS N FROM sys.partitions p WHERE p.object_id = OBJECT_ID(@p0) AND p.index_id IN (0, 1)`,
        [{ type: sql.NVarChar(400), value: ref }]
      )
      return r?.N === null || r?.N === undefined ? 0 : Number(r.N)
    }
    const params: { type: unknown; value: unknown }[] = []
    let where = ""
    const colDefs = table.columns as { name: string; type?: CanonicalType; nativeType?: string; sourceType?: string }[]
    if (filter && Object.keys(filter).length) {
      where =
        " WHERE " +
        Object.entries(filter)
          .map(([k, v]) => {
            const col = colDefs.find((c) => c.name === k)
            const native = col?.nativeType ?? col?.sourceType
            if (v === null || v === undefined) return `${quoteMs(k)} IS NULL`
            params.push({ type: paramType(native, col?.type), value: toSqlServerBind(v, col?.type, native) })
            return `${quoteMs(k)} = ${sqlServerBindExpr(`@p${params.length - 1}`, col?.type, native)}`
          })
          .join(" AND ")
    }
    const [r] = await this.query<{ N: string }>(`SELECT CONVERT(varchar(20), COUNT_BIG(*)) AS N FROM ${ref}${where}`, params)
    return Number(r.N)
  }

  async cdcUnavailable(): Promise<string | null> {
    const [r] = await this.query<{ EE: number; ED: string }>(
      `SELECT CAST(SERVERPROPERTY('EngineEdition') AS int) AS EE, CAST(SERVERPROPERTY('Edition') AS nvarchar(100)) AS ED`
    )
    return r && (r.EE === 4 || /express/i.test(r.ED)) ? expressCdcMessage(r.ED) : null
  }

  async describeObjects(tables: TableSchema[]): Promise<SourceObjects[]> {
    const out: SourceObjects[] = []
    for (const t of tables) {
      const p = [{ type: sql.NVarChar(400), value: qualifiedMs(t.namespace ?? "dbo", t.name) }]
      const o: SourceObjects = { table: t.key, indexes: [], foreignKeys: [], defaults: [], checks: [], identity: null }
      const idx = await this.query<{ N: string; U: boolean; C: string | null; F: string | null }>(
        `SELECT i.name AS N, i.is_unique AS U, c.name AS C, i.filter_definition AS F
           FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
           JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
          WHERE i.object_id = OBJECT_ID(@p0, 'U') AND i.is_primary_key = 0 AND i.type > 0 ORDER BY i.name, ic.key_ordinal`,
        p
      )
      const byName = new Map<string, SourceObjects["indexes"][number]>()
      for (const r of idx) {
        let ix = byName.get(r.N)
        if (!ix) {
          ix = { name: r.N, unique: !!r.U, columns: [], ...(r.F ? { expression: `filter ${r.F}` } : {}) }
          byName.set(r.N, ix)
          o.indexes.push(ix)
        }
        if (r.C) ix.columns.push(r.C)
      }
      const fks = await this.query<{ N: string; D: string; U: string; RS: string; RT: string; C: string; RC: string }>(
        `SELECT fk.name AS N, fk.delete_referential_action_desc AS D, fk.update_referential_action_desc AS U,
                SCHEMA_NAME(rt.schema_id) AS RS, rt.name AS RT, pc.name AS C, rc.name AS RC
           FROM sys.foreign_keys fk JOIN sys.foreign_key_columns k ON k.constraint_object_id = fk.object_id
           JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id
           JOIN sys.columns pc ON pc.object_id = k.parent_object_id AND pc.column_id = k.parent_column_id
           JOIN sys.columns rc ON rc.object_id = k.referenced_object_id AND rc.column_id = k.referenced_column_id
          WHERE fk.parent_object_id = OBJECT_ID(@p0, 'U') ORDER BY fk.name, k.constraint_column_id`,
        p
      )
      const fkBy = new Map<string, SourceObjects["foreignKeys"][number]>()
      const act = (a: string) => a.replace(/_/g, " ")
      for (const r of fks) {
        let fk = fkBy.get(r.N)
        if (!fk) {
          fk = { name: r.N, columns: [], refTable: `${r.RS}.${r.RT}`, refColumns: [], onDelete: act(r.D), onUpdate: act(r.U) }
          fkBy.set(r.N, fk)
          o.foreignKeys.push(fk)
        }
        fk.columns.push(r.C)
        fk.refColumns.push(r.RC)
      }
      for (const r of await this.query<{ N: string; D: string }>(
        "SELECT name AS N, definition AS D FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID(@p0, 'U') ORDER BY name",
        p
      ))
        o.checks.push({ name: r.N, expression: r.D.replace(/^\((.*)\)$/s, "$1") })
      for (const r of await this.query<{ C: string; I: boolean; D: string | null }>(
        `SELECT c.name AS C, c.is_identity AS I, d.definition AS D FROM sys.columns c
           LEFT JOIN sys.default_constraints d ON d.object_id = c.default_object_id
          WHERE c.object_id = OBJECT_ID(@p0, 'U') ORDER BY c.column_id`,
        p
      )) {
        if (r.I) {
          o.identity ??= r.C
          continue
        }
        if (!r.D) continue
        o.defaults.push({ column: r.C, expression: r.D, ...classifyMsDefault(r.D) })
      }
      out.push(o)
    }
    return out
  }

  async checkPrerequisites(tables: TableSchema[], forCdc: boolean): Promise<Prerequisite[]> {
    const out: Prerequisite[] = []
    const [info] = await this.query<{ V: string; ED: string; EE: number; DB: string; CDC: boolean; SI: string; RCSI: boolean; U: string }>(
      `SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(40)) AS V, CAST(SERVERPROPERTY('Edition') AS nvarchar(100)) AS ED,
              CAST(SERVERPROPERTY('EngineEdition') AS int) AS EE, DB_NAME() AS DB, d.is_cdc_enabled AS CDC,
              d.snapshot_isolation_state_desc AS SI, d.is_read_committed_snapshot_on AS RCSI, USER_NAME() AS U
         FROM sys.databases d WHERE d.name = DB_NAME()`
    )
    const major = Number(String(info.V).split(".")[0]) || 0
    // EngineEdition 4 = Express; 5 = Azure SQL Database; 8 = Azure SQL Managed Instance
    const express = info.EE === 4 || /express/i.test(info.ED)
    out.push({
      key: "version",
      label: "Versi dan edisi SQL Server",
      ok: major >= 15 && !(forCdc && express),
      severity: "error",
      detail: `${info.ED} versi ${info.V}${major && major < 15 ? " (butuh SQL Server 2019 atau lebih baru)" : ""}${forCdc && express ? `; ${expressCdcMessage(info.ED)}` : ""}`,
      // Express: no command fixes it (the detail says to use Standard/Enterprise or snapshot only); the fix box is for
      // commands to copy
      fix: major && major < 15 ? "Butuh SQL Server 2019 (15.x) atau lebih baru" : undefined,
    })
    const computed = (tables as SqlServerTable[]).filter((t) => t.computed?.length)
    if (computed.length) {
      out.push({
        key: "computed_columns",
        label: "Kolom computed",
        ok: true,
        severity: "info",
        detail: `Kolom computed tidak disalin (CDC SQL Server tidak mencatat nilainya): ${computed.map((t) => `${t.key} (${t.computed!.join(", ")})`).join("; ")}`,
      })
    }
    out.push({
      key: "snapshot_isolation",
      label: "Snapshot isolation",
      ok: info.SI === "ON",
      severity: forCdc ? "error" : "warning",
      detail:
        info.SI === "ON"
          ? "ALLOW_SNAPSHOT_ISOLATION aktif: snapshot dibaca dalam satu transaksi SNAPSHOT yang konsisten"
          : `ALLOW_SNAPSHOT_ISOLATION = ${info.SI}. Snapshot konsisten (dan sambungannya dengan CDC tanpa celah) butuh transaksi SNAPSHOT.${forCdc ? "" : " Tanpa itu, snapshot saja dibaca dengan READ COMMITTED (tidak konsisten antarbatch bila sumber ditulis)."}`,
      fix: info.SI === "ON" ? undefined : `ALTER DATABASE ${quoteMs(info.DB)} SET ALLOW_SNAPSHOT_ISOLATION ON;  -- version store di tempdb; tidak memblokir pembaca/penulis`,
    })
    // Express: the edition row already says CDC is impossible; rows telling a DBA to enable CDC or start the
    // capture job would only send them after something the edition cannot do
    if (!forCdc || express) return out

    out.push({
      key: "cdc_database",
      label: "CDC aktif di database",
      ok: !!info.CDC,
      severity: "error",
      detail: info.CDC ? `CDC aktif di ${info.DB}` : `CDC belum aktif di database ${info.DB}`,
      fix: info.CDC ? undefined : `USE ${quoteMs(info.DB)};\nEXEC sys.sp_cdc_enable_db;  -- sebagai sysadmin`,
    })
    if (!info.CDC) return out

    // QA A2: the server limit on LOB values in CDC-enabled tables makes the SOURCE application's own writes fail
    const lob = await this.query<{ V: number }>(
      `SELECT CAST(value_in_use AS int) AS V FROM sys.configurations WHERE name LIKE 'max text repl size%'`
    ).catch(() => [])
    if (lob.length && lob[0].V !== -1 && lob[0].V < 2147483647) {
      out.push({
        key: "max_text_repl_size",
        label: "Batas nilai besar di tabel ber-CDC",
        ok: false,
        severity: "warning",
        detail: `max text repl size = ${lob[0].V} byte: aplikasi sumber akan gagal menulis nilai (n)varchar(max), varbinary(max), xml, atau teks besar lain yang melebihi batas ini ke tabel yang CDC-nya aktif.`,
        fix: "EXEC sp_configure 'max text repl size', -1;  -- sebagai sysadmin; berlaku untuk seluruh instance\nRECONFIGURE;",
      })
    }

    // capture instances of the job's tables
    const instances = await this.query<{ S: string; T: string; CI: string; NET: boolean }>(
      `SELECT s.name AS S, t.name AS T, ct.capture_instance AS CI, ct.supports_net_changes AS NET
         FROM cdc.change_tables ct JOIN sys.tables t ON t.object_id = ct.source_object_id JOIN sys.schemas s ON s.schema_id = t.schema_id`
    ).catch(() => null)
    if (instances === null) {
      out.push({
        key: "cdc_access",
        label: "Hak baca skema cdc",
        ok: false,
        severity: "error",
        detail: `User ${info.U} tidak bisa membaca cdc.change_tables`,
        fix: `GRANT SELECT ON SCHEMA::cdc TO ${quoteMs(info.U)};`,
      })
    } else if (tables.length) {
      const have = new Set(instances.map((i) => `${i.S}.${i.T}`))
      const missing = tables.filter((t) => !have.has(t.key))
      out.push({
        key: "cdc_tables",
        label: "CDC aktif per tabel",
        ok: missing.length === 0,
        severity: "error",
        detail: missing.length ? `${missing.length} tabel belum punya capture instance CDC: ${missing.map((t) => t.key).join(", ")}` : "Semua tabel punya capture instance CDC",
        fix: missing.length
          ? missing
              .map(
                (t) =>
                  `EXEC sys.sp_cdc_enable_table @source_schema = N'${t.namespace.replace(/'/g, "''")}', @source_name = N'${t.name.replace(/'/g, "''")}', @role_name = NULL${t.primaryKey.length ? ", @supports_net_changes = 1" : ""};`
              )
              .join("\n")
          : undefined,
      })
      // a capture instance created before a column was added does not capture the new column
      const notCaptured = await this.uncapturedColumns(tables)
      if (notCaptured.length) {
        out.push({
          key: "cdc_columns",
          label: "Kolom yang tidak ditangkap CDC",
          ok: false,
          severity: "warning",
          detail: `Kolom ini ditambahkan setelah capture instance dibuat, jadi perubahannya tidak tercatat: ${notCaptured.map((n) => `${n.table} (${n.columns.join(", ")})`).join("; ")}`,
          fix: notCaptured.map((n) => n.fix).join("\n"),
        })
      }
    }
    const scan = await this.captureState().catch(() => null)
    out.push({
      key: "capture_job",
      label: "Job capture CDC (SQL Server Agent)",
      ok: scan !== null && scan.running === true,
      severity: "error",
      detail:
        scan === null
          ? "Status job capture tidak bisa dibaca (butuh VIEW DATABASE STATE)"
          : scan.running === null
            ? `Belum ada sesi scan log CDC di database ini: CDC baru diaktifkan (periksa lagi beberapa detik lagi) atau SQL Server Agent / job cdc.${info.DB}_capture tidak berjalan.`
            : scan.running === false
            ? `Job capture tidak berjalan: sesi scan log terakhir ${scan.lastEnd ?? "tidak ada"}. SQL Server Agent harus berjalan dan job cdc.${info.DB}_capture aktif.`
            : `Job capture berjalan (sesi scan terakhir ${scan.lastEnd})`,
      fix:
        scan === null
          ? `GRANT VIEW DATABASE STATE TO ${quoteMs(info.U)};`
          : scan.running !== true
            ? `-- jalankan SQL Server Agent (Linux: MSSQL_AGENT_ENABLED=true atau mssql-conf set sqlagent.enabled true), lalu:\nEXEC sys.sp_cdc_start_job @job_type = N'capture';`
            : undefined,
    })
    out.push({
      key: "cdc_retention",
      label: "Retensi cleanup CDC",
      ok: true,
      severity: "info",
      detail:
        "Job cleanup CDC menghapus perubahan lebih tua dari retensinya (bawaan 3 hari = 4320 menit). Retensi harus lebih panjang dari jeda terpanjang job; bila posisi job sudah terhapus, CDC berhenti dengan pesan dan job perlu snapshot ulang.",
      fix: "EXEC sys.sp_cdc_help_jobs;  -- lihat retention (menit)\nEXEC sys.sp_cdc_change_job @job_type = N'cleanup', @retention = 10080;  -- contoh: 7 hari",
    })
    const perms = new Set(
      (await this.query<{ P: string }>(`SELECT permission_name AS P FROM fn_my_permissions(NULL, 'DATABASE')`).catch(() => [])).map((r) => r.P)
    )
    if (!perms.has("VIEW DATABASE STATE") && scan === null) {
      out.push({
        key: "view_state",
        label: "VIEW DATABASE STATE",
        ok: false,
        severity: "warning",
        detail: "Tanpa VIEW DATABASE STATE, keterlambatan job capture tidak bisa diukur",
        fix: `GRANT VIEW DATABASE STATE TO ${quoteMs(info.U)};`,
      })
    }
    return out
  }

  /** Columns of the source table that no capture instance of it captures (added after the instance was created). */
  async uncapturedColumns(tables: TableSchema[]): Promise<{ table: string; columns: string[]; fix: string }[]> {
    if (!tables.length) return []
    const rows = await this.query<{ S: string; T: string; C: string; CI: string | null }>(
      `SELECT s.name AS S, t.name AS T, c.name AS C,
              (SELECT TOP (1) ct.capture_instance FROM cdc.change_tables ct WHERE ct.source_object_id = t.object_id ORDER BY ct.create_date DESC) AS CI
         FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.columns c ON c.object_id = t.object_id
        WHERE c.is_computed = 0
          AND EXISTS (SELECT 1 FROM cdc.change_tables ct WHERE ct.source_object_id = t.object_id)
          AND NOT EXISTS (SELECT 1 FROM cdc.change_tables ct JOIN cdc.captured_columns cc ON cc.object_id = ct.object_id
                           WHERE ct.source_object_id = t.object_id AND cc.column_name = c.name
                             AND ct.create_date = (SELECT MAX(x.create_date) FROM cdc.change_tables x WHERE x.source_object_id = t.object_id))`
    ).catch(() => [])
    const wanted = new Set(tables.map((t) => t.key))
    const by = new Map<string, { cols: string[]; ci: string | null; s: string; t: string }>()
    for (const r of rows) {
      const k = `${r.S}.${r.T}`
      if (!wanted.has(k)) continue
      const g = by.get(k) ?? { cols: [], ci: r.CI, s: r.S, t: r.T }
      g.cols.push(r.C)
      by.set(k, g)
    }
    return [...by.entries()].map(([table, g]) => ({
      table,
      columns: g.cols,
      fix:
        `-- capture instance kedua dengan kolom baru (maks. 2 per tabel); setelah job membaca darinya, hapus yang lama:\n` +
        `EXEC sys.sp_cdc_enable_table @source_schema = N'${g.s.replace(/'/g, "''")}', @source_name = N'${g.t.replace(/'/g, "''")}', @role_name = NULL, @capture_instance = N'${`${g.s}_${g.t}_v2`.replace(/'/g, "''")}';\n` +
        `-- EXEC sys.sp_cdc_disable_table @source_schema = N'${g.s.replace(/'/g, "''")}', @source_name = N'${g.t.replace(/'/g, "''")}', @capture_instance = N'${(g.ci ?? "").replace(/'/g, "''")}';`,
    }))
  }

  /**
   * State of the capture job from its log scan sessions (VIEW DATABASE STATE). While the database is quiet the job
   * keeps polling and the latest session's end time moves every few seconds (empty scans); a session older than a
   * minute means the job (or SQL Server Agent) is not running.
   */
  async captureState(): Promise<{ running: boolean | null; caughtUp: boolean; lastEnd: string | null; latencySec: number | null }> {
    const [r] = await this.query<{ ET: string | null; EMPTY: number | null; AGE: number | null; LAT: number | null; TC: string | null }>(
      `SELECT TOP (1) CONVERT(varchar(23), end_time, 121) AS ET, empty_scan_count AS EMPTY, DATEDIFF(second, end_time, GETDATE()) AS AGE,
              latency AS LAT, CONVERT(varchar(20), tran_count) AS TC
         FROM sys.dm_cdc_log_scan_sessions WHERE session_id > 0 ORDER BY session_id DESC`
    )
    if (!r) return { running: null, caughtUp: false, lastEnd: null, latencySec: null }
    // an idle capture job refreshes its latest (empty) scan session every polling interval (5 s by default); a session
    // older than 60 s means the job is not running. Caught up (and so "idle") needs a scan in the last 15 s: right
    // after the job stops, its last session still says "empty", but changes may be waiting in the log (B2)
    const running = r.AGE === null ? true : r.AGE <= 60
    const fresh = r.AGE === null || r.AGE <= 15
    return { running, caughtUp: running && fresh && (r.EMPTY ?? 0) > 0, lastEnd: r.ET, latencySec: r.LAT }
  }

  async planChunks(table: TableSchema, keyColumns: string[], parallelism: number): Promise<ChunkState[]> {
    const whole: ChunkState = { id: "c0", lower: null, upper: null, lastKey: null, done: false, rowsRead: 0 }
    if (parallelism <= 1 || keyColumns.length === 0) return [whole]
    const first = table.columns.find((c) => c.name === keyColumns[0])
    if (!first || !["int16", "int32", "int64"].includes(first.type)) return [whole]
    const col = quoteMs(first.name)
    const [r] = await this.query<{ LO: string | null; HI: string | null }>(
      `SELECT CONVERT(varchar(20), MIN(${col})) AS LO, CONVERT(varchar(20), MAX(${col})) AS HI FROM ${qualifiedMs(table.namespace, table.name)}`
    )
    if (r.LO === null || r.HI === null) return [whole]
    const lo = BigInt(r.LO)
    const hi = BigInt(r.HI)
    const span = hi - lo + 1n
    const n = BigInt(Math.min(parallelism, 64))
    if (span < n * 1000n) return [whole]
    const step = span / n
    const chunks: ChunkState[] = []
    for (let i = 0n; i < n; i++) {
      chunks.push({
        id: `c${i}`,
        lower: i === 0n ? null : (lo + step * i).toString(),
        upper: i === n - 1n ? null : (lo + step * (i + 1n)).toString(),
        lastKey: null,
        done: false,
        rowsRead: 0,
      })
    }
    return chunks
  }

  /**
   * Consistent snapshot. Every reader runs in its own SNAPSHOT transaction, all started while a control transaction
   * holds a shared table lock (TABLOCK, HOLDLOCK): the lock waits for transactions that already wrote to the table
   * (they commit first and are in the snapshot) and keeps new writers out until every reader has its snapshot.
   *
   * The point where CDC takes over is a commit time, not an LSN: the reader user cannot see the log end LSN
   * (sys.dm_db_log_stats needs VIEW SERVER STATE), but cdc.lsn_time_mapping has the commit time of every captured
   * transaction. Commits of this table before the lock are at most t0 (+2 ms: datetime rounding); commits after the
   * lock is released are at least t1. The lock is held ≥ 40 ms and the point is the middle of [t0, t1].
   *
   * When the lock cannot be taken within a few attempts (a long open transaction), a table with a key falls back to
   * a point one second before its snapshot: the changes of that second are applied again, which converges for
   * upserts by key. A table without a key cannot repeat changes (rows would be duplicated): the snapshot fails.
   */
  async openTableReader(table: TableSchema, keyColumns: string[], opts: { consistent: boolean; readers: number }): Promise<TableReader> {
    const ref = qualifiedMs(table.namespace, table.name)
    const count = Math.max(1, Math.min(opts.readers, this.poolLimit))
    // every table reader has its own pool: its readers hold a transaction each for the whole read, plus the control
    // transaction of the snapshot point. A pool shared by the tables read in parallel deadlocks (each table holds
    // some connections and waits for more; seen in the sql-pg matrix). maxParallelReaders stays a per-table limit.
    const pool = await this.connectPool(count + 1)
    this.readerPools.add(pool)
    const txs: sql.Transaction[] = []
    let point: SnapshotPoint | null = null
    const closeAll = async () => {
      for (const tx of txs.splice(0)) await tx.rollback().catch(() => {})
      this.readerPools.delete(pool)
      await pool.close().catch(() => {})
    }
    if (opts.consistent) {
      try {
        point = await this.snapshotWithLock(pool, ref, count, txs, keyColumns.length > 0)
      } catch (err) {
        await closeAll()
        throw explainSnapshotError(err, this.cfg.database)
      }
    }
    const free: (sql.Transaction | null)[] = opts.consistent ? [...txs] : Array.from({ length: count }, () => null)
    const waiters: ((t: sql.Transaction | null) => void)[] = []
    const acquire = () =>
      new Promise<sql.Transaction | null>((resolve) => {
        if (free.length) resolve(free.pop()!)
        else waiters.push(resolve)
      })
    const release = (t: sql.Transaction | null) => {
      const w = waiters.shift()
      if (w) w(t)
      else free.push(t)
    }
    const cols = sqlServerSelectList(table.columns)
    const keyCols = keyColumns.map((k) => table.columns.find((c) => c.name === k))
    // the table's columns, not the select list's aliases: bigint/decimal/date keys are selected as text under their own
    // name, and a bare ORDER BY [id] would sort those texts ('10' < '9'), so the keyset (`id > last`, numeric) skipped
    // rows (bigint keys, more than one batch)
    const order = keyColumns.map((k) => `t.${quoteMs(k)}`).join(", ")

    return {
      point,
      readChunk: async (chunk, batchSize, onBatch, signal) => {
        const tx = await acquire()
        const request = () => (tx ? new sql.Request(tx) : pool.request())
        let running: sql.Request | null = null
        const abort = () => running?.cancel()
        signal.addEventListener("abort", abort)
        try {
          if (keyColumns.length === 0) {
            running = request()
            await streamRows(running, `SELECT ${cols} FROM ${ref}`, batchSize, signal, (rows) => onBatch(rows.map((r) => canonicalSqlServerRow(r, table)), null))
            return
          }
          let last = chunk.lastKey
          const first = quoteMs(keyColumns[0])
          const budget = new RowBudget(batchSize)
          const firstCol = keyCols[0]
          for (;;) {
            if (signal.aborted) throw new Error("dibatalkan")
            const limit = budget.next
            running = request()
            const params: { type: unknown; value: unknown }[] = []
            const conds: string[] = []
            const bind = (v: unknown, col: ColumnDef | undefined) => {
              params.push({ type: paramType(col?.sourceType, col?.type, false), value: toSqlServerBind(v, col?.type, col?.sourceType) })
              return sqlServerBindExpr(`@p${params.length - 1}`, col?.type, col?.sourceType)
            }
            if (chunk.lower !== null) conds.push(`${first} >= ${bind(String(chunk.lower), firstCol)}`)
            if (chunk.upper !== null) conds.push(`${first} < ${bind(String(chunk.upper), firstCol)}`)
            if (last) conds.push(keysetCondition(keyColumns, keyCols, last, bind))
            const where = conds.length ? ` WHERE ${conds.join(" AND ")}` : ""
            params.forEach((p, i) => inputParam(running!, `p${i}`, p.type, p.value))
            const res = await running.query<Row>(`SELECT TOP (${limit}) ${cols} FROM ${ref} AS t${where} ORDER BY ${order}`)
            const rows = res.recordset ?? []
            if (!rows.length) break
            budget.observe(rows)
            const canon = rows.map((r) => canonicalSqlServerRow(r, table))
            const lastRow = canon[canon.length - 1]
            last = keyColumns.map((k) => lastRow[k])
            await onBatch(canon, last)
            if (rows.length < limit) break
          }
        } catch (err) {
          throw explainSnapshotError(err, this.cfg.database)
        } finally {
          signal.removeEventListener("abort", abort)
          release(tx)
        }
      },
      close: async () => {
        // SNAPSHOT readers only read: ending them by rollback frees the version store
        await closeAll()
      },
    }
  }

  private async snapshotWithLock(pool: Pool, ref: string, count: number, txs: sql.Transaction[], keyed: boolean): Promise<SnapshotPoint> {
    const LOCK_WAIT_MS = Number(process.env.RM_SQLSERVER_LOCK_WAIT_MS ?? 5000)
    const ATTEMPTS = 3
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const control = new sql.Transaction(pool)
      await control.begin(sql.ISOLATION_LEVEL.READ_COMMITTED)
      let locked = false
      try {
        let t0: string
        try {
          const r = await new sql.Request(control).query<{ T: string }>(
            `SET LOCK_TIMEOUT ${LOCK_WAIT_MS}; SELECT TOP (0) 1 AS x FROM ${ref} WITH (TABLOCK, HOLDLOCK); SELECT CONVERT(varchar(27), SYSDATETIME(), 121) AS T`
          )
          t0 = (r.recordsets as unknown as { T: string }[][])[1][0].T
          locked = true
        } catch (err) {
          // 1222: lock request time out period exceeded
          if (!sqlErrorNumbers(err).includes(1222)) throw err
          await control.rollback().catch(() => {})
          if (attempt < ATTEMPTS) {
            await sleep(1000)
            continue
          }
          break
        }
        for (let i = 0; i < count; i++) {
          const tx = new sql.Transaction(pool)
          await tx.begin(sql.ISOLATION_LEVEL.SNAPSHOT)
          txs.push(tx)
          // the first read fixes the transaction's snapshot
          await new sql.Request(tx).query(`SELECT TOP (1) 1 AS x FROM ${ref}`)
        }
        await sleep(40)
        const r = await new sql.Request(control).query<{ T: string }>(`SELECT CONVERT(varchar(27), SYSDATETIME(), 121) AS T`)
        const t1 = r.recordset[0].T
        return { t: middleTime(t0, t1), snapshot: 1, lock: 1 }
      } finally {
        if (locked) await control.commit().catch(() => control.rollback().catch(() => {}))
      }
    }
    if (!keyed) {
      throw new Error(
        `Snapshot tabel tanpa kunci ${ref} butuh kunci tabel sesaat (TABLOCK) agar sambungan ke CDC tepat, tetapi kunci tidak didapat dalam ${ATTEMPTS} percobaan: ada transaksi terbuka yang menulis ke tabel ini. Selesaikan transaksi itu lalu jalankan ulang job.`
      )
    }
    // no lock: a point one second before the snapshot; that second is applied again (idempotent upserts by key)
    const [b] = await this.query<{ T: string }>(`SELECT CONVERT(varchar(27), DATEADD(second, -1, SYSDATETIME()), 121) AS T`)
    for (let i = 0; i < count; i++) {
      const tx = new sql.Transaction(pool)
      await tx.begin(sql.ISOLATION_LEVEL.SNAPSHOT)
      txs.push(tx)
      await new sql.Request(tx).query(`SELECT TOP (1) 1 AS x FROM ${ref}`)
    }
    return { t: b.T, snapshot: 1, lock: 0 }
  }

  async readByKeys(table: TableSchema | TargetTablePlan, keyColumns: string[], keys: unknown[][]): Promise<Row[]> {
    if (!keys.length) return []
    const isPlan = !("estimatedRows" in table)
    const schema = isPlan ? await this.schemaOf(table as TargetTablePlan) : (table as TableSchema).namespace
    const cols = isPlan
      ? (table as TargetTablePlan).columns.map((c) => ({ name: c.name, type: c.type, sourceType: c.nativeType }))
      : (table as TableSchema).columns
    const t = { columns: cols }
    const keyCols = keyColumns.map((k) => cols.find((c) => c.name === k))
    const out: Row[] = []
    const perStmt = Math.max(1, Math.min(500, Math.floor(SQLSERVER_MAX_PARAMS / Math.max(1, keyColumns.length))))
    for (let i = 0; i < keys.length; i += perStmt) {
      const part = keys.slice(i, i + perStmt)
      const params: { type: unknown; value: unknown }[] = []
      const conds = part.map(
        (k) =>
          `(${keyColumns
            .map((c, j) => {
              const col = keyCols[j]
              const v = toSqlServerBind(k[j], col?.type, col?.sourceType)
              if (v === null) return `${quoteMs(c)} IS NULL`
              params.push({ type: paramType(col?.sourceType, col?.type, false), value: v })
              return `${quoteMs(c)} = ${sqlServerBindExpr(`@p${params.length - 1}`, col?.type, col?.sourceType)}`
            })
            .join(" AND ")})`
      )
      const rows = await this.query(`SELECT ${sqlServerSelectList(cols)} FROM ${qualifiedMs(schema, table.name)} WHERE ${conds.join(" OR ")}`, params)
      out.push(...rows)
    }
    return out.map((r) => canonicalSqlServerRow(r, t))
  }

  async prepareCdc(ctx: { jobSeq: number; jobKey: string; tables: TableSchema[]; resources: CdcResources }) {
    const unavailable = await this.cdcUnavailable()
    if (unavailable) throw new Error(unavailable)
    const [db] = await this.query<{ CDC: boolean; DB: string }>(`SELECT is_cdc_enabled AS CDC, DB_NAME() AS DB FROM sys.databases WHERE name = DB_NAME()`)
    if (!db?.CDC) throw new Error(`CDC belum aktif di database ${db?.DB ?? this.cfg.database}: jalankan EXEC sys.sp_cdc_enable_db (sebagai sysadmin)`)
    const instances = await this.query<{ S: string; T: string }>(
      `SELECT s.name AS S, t.name AS T FROM cdc.change_tables ct JOIN sys.tables t ON t.object_id = ct.source_object_id JOIN sys.schemas s ON s.schema_id = t.schema_id`
    )
    const have = new Set(instances.map((i) => `${i.S}.${i.T}`))
    const missing = ctx.tables.filter((t) => !have.has(t.key))
    if (missing.length) {
      throw new Error(
        `Tabel tanpa capture instance CDC: ${missing.map((t) => t.key).join(", ")}. DBA perlu menjalankan sys.sp_cdc_enable_table untuk tabel ini (lihat pemeriksaan prasyarat).`
      )
    }
    // CDC reads commits after the capture job's current position; commits before the snapshot points are skipped
    const [r] = await this.query<{ M: Buffer | null; T: string }>(`SELECT sys.fn_cdc_get_max_lsn() AS M, CONVERT(varchar(23), GETDATE(), 121) AS T`)
    const lsn = r?.M ? Buffer.from(r.M).toString("hex") : "00000000000000000000"
    return { start: { lsn } as CdcPosition, resources: { ...ctx.resources, tables: ctx.tables.map((t) => t.key), startLsn: lsn, preparedAt: r.T } }
  }

  async streamChanges(ctx: {
    from: CdcPosition
    tables: TableSchema[]
    resources: CdcResources
    onTransaction: (tx: CdcTransaction) => Promise<void>
    onIdle?: (info: { position?: CdcPosition }) => void
  }): Promise<CdcStream> {
    return startSqlServerStream({
      connector: this,
      from: ctx.from,
      tables: ctx.tables,
      preparedAt: typeof ctx.resources.preparedAt === "string" ? ctx.resources.preparedAt : null,
      addedAt: (ctx.resources.addedAt as Record<string, string> | undefined) ?? {},
      onTransaction: ctx.onTransaction,
      onIdle: ctx.onIdle,
    })
  }

  /**
   * Tabel baru saat CDC: remembers when each added table started being followed. Its capture instance (made by the DBA,
   * checked by checkPrerequisites) was created before that, so it is not taken for the replacement of a dropped instance.
   */
  async addCdcTables(tables: TableSchema[], ctx: { resources: CdcResources }): Promise<CdcResources> {
    const known = new Set((ctx.resources.tables as string[] | undefined) ?? [])
    const added = { ...((ctx.resources.addedAt as Record<string, string> | undefined) ?? {}) }
    const fresh = tables.filter((t) => !known.has(t.key) && !added[t.key])
    if (!fresh.length) return ctx.resources
    const [r] = await this.query<{ T: string }>(`SELECT CONVERT(varchar(23), GETDATE(), 121) AS T`)
    for (const t of fresh) added[t.key] = r.T
    return { ...ctx.resources, addedAt: added }
  }

  async cdcBacklog(ctx: { resources: CdcResources; read: CdcPosition | null; applied: CdcPosition | null }): Promise<CdcBacklog> {
    return sqlServerCdcBacklog(this, ctx)
  }

  describePosition(p: CdcPosition | SnapshotPoint | null | undefined): string {
    return describeSqlServerPosition(p)
  }

  async cleanupCdc(): Promise<void> {
    // nothing is created on the server for a job: the capture instances belong to the DBA
  }

  comparePoints(a: SnapshotPoint, b: SnapshotPoint): number {
    return compareSqlServerPoints(a, b)
  }

  // ------------------------------------------------------------------ target

  /**
   * TableIdentity (see connectors/types.ts): the database's service_broker_guid and creation time (a restored copy
   * keeps the guid but gets a new creation time), then OBJECT_ID of the table.
   */
  async tableIdentity(ref: { namespace?: string; name: string }): Promise<string | null> {
    const schema = ref.namespace || (await this.schemaOf(ref))
    const [r] = await this.query<{ G: string; C: string; O: number | null }>(
      `SELECT CONVERT(varchar(36), d.service_broker_guid) AS G, CONVERT(varchar(30), d.create_date, 126) AS C, OBJECT_ID(@p0, 'U') AS O
         FROM sys.databases d WHERE d.database_id = DB_ID()`,
      [{ type: sql.NVarChar(400), value: qualifiedMs(schema, ref.name) }]
    )
    return r?.O ? `mssql:${r.G}:${r.C}:${r.O}` : null
  }

  nativeTypeFor(col: { type: CanonicalType; length?: number; precision?: number; scale?: number; isKey: boolean }) {
    return canonicalToSqlServer(col)
  }

  private async schemaOf(plan: { namespace?: string }): Promise<string> {
    return plan.namespace || "dbo"
  }

  /** Key and unique columns compare case- and accent-sensitively, like the source keys (the default collation does not). */
  private columnDdl(c: TargetColumn, binary: boolean): string {
    const textual = /^n?(var)?char\(\d+\)$/i.test(c.nativeType)
    return `${quoteMs(c.name)} ${c.nativeType}${textual && binary ? " COLLATE Latin1_General_100_BIN2" : ""}${c.nullable ? " NULL" : " NOT NULL"}`
  }

  private createSql(plan: TargetTablePlan, schema: string): string[] {
    const ref = qualifiedMs(schema, plan.name)
    const keyed = new Set([...plan.primaryKey, ...plan.indexes.filter((i) => i.unique).flatMap((i) => i.fields)])
    const defs = plan.columns.map((c) => this.columnDdl(c, keyed.has(c.name)))
    // unnamed constraint: a name is unique per schema and would clash after swapShadow renames the shadow table
    if (plan.primaryKey.length) defs.push(`PRIMARY KEY (${plan.primaryKey.map(quoteMs).join(", ")})`)
    const out = [`CREATE TABLE ${ref} (\n  ${defs.join(",\n  ")}\n)`]
    for (const idx of plan.indexes) {
      const cols = idx.fields.map((f) => plan.columns.find((c) => c.name === f))
      // (max) columns cannot be index keys
      if (cols.some((c) => !c || isMaxType(c.nativeType))) continue
      // a unique index allows only one NULL in SQL Server: NULLs are left out, like the other databases
      const nullable = cols.filter((c) => c!.nullable)
      const filter = idx.unique && nullable.length ? ` WHERE ${nullable.map((c) => `${quoteMs(c!.name)} IS NOT NULL`).join(" AND ")}` : ""
      out.push(`CREATE ${idx.unique ? "UNIQUE " : ""}INDEX ${quoteMs(idx.name.slice(0, 128))} ON ${ref} (${idx.fields.map(quoteMs).join(", ")})${filter}`)
    }
    return out
  }

  async keyCollationIssues(plans: TargetTablePlan[]): Promise<string[]> {
    const out: string[] = []
    for (const plan of plans) {
      const keyed = [...new Set([...plan.primaryKey, ...plan.indexes.filter((i) => i.unique).flatMap((i) => i.fields)])]
      if (!keyed.length) continue
      const schema = await this.schemaOf(plan)
      const rows = await this.query<{ C: string; K: string; CI: number; AI: number }>(
        `SELECT c.name AS C, c.collation_name AS K,
                CASE WHEN c.collation_name LIKE '%[_]CI[_]%' OR c.collation_name LIKE '%[_]CI' THEN 1 ELSE 0 END AS CI,
                CASE WHEN c.collation_name LIKE '%[_]AI[_]%' OR c.collation_name LIKE '%[_]AI' THEN 1 ELSE 0 END AS AI
           FROM sys.columns c WHERE c.object_id = OBJECT_ID(@p0, 'U') AND c.collation_name IS NOT NULL`,
        [{ type: sql.NVarChar(400), value: qualifiedMs(schema, plan.name) }]
      )
      for (const r of rows.filter((x) => keyed.includes(x.C) && (x.CI || x.AI)))
        out.push(
          `Tabel target ${plan.name} sudah ada dan kolom kunci ${r.C} memakai kolasi ${r.K} (huruf besar/kecil atau aksen dianggap sama): kunci sumber yang hanya berbeda di situ akan saling menimpa. Ubah kolasinya ke Latin1_General_100_BIN2, atau biarkan aplikasi membuat tabelnya.`
        )
    }
    return out
  }

  async describeEnsure(plans: TargetTablePlan[]): Promise<string[]> {
    const out: string[] = []
    for (const plan of plans) {
      const schema = await this.schemaOf(plan)
      const ref = qualifiedMs(schema, plan.name)
      if (plan.action === "recreate") out.push(`DROP TABLE IF EXISTS ${ref}`)
      out.push(...this.createSql(plan, schema).map((s) => (s.startsWith("CREATE TABLE") ? `${s}  -- bila belum ada` : s)))
      if (plan.action === "truncate") out.push(`TRUNCATE TABLE ${ref}`)
    }
    return out
  }

  private async tableExists(schema: string, name: string): Promise<boolean> {
    const [r] = await this.query<{ X: number | null }>(`SELECT OBJECT_ID(@p0, 'U') AS X`, [{ type: sql.NVarChar(400), value: qualifiedMs(schema, name) }])
    return r?.X !== null && r?.X !== undefined
  }

  async ensureTables(plans: TargetTablePlan[]): Promise<void> {
    for (const plan of plans) {
      this.targetPlans.set(plan.id, plan)
      this.targetMeta.delete(plan.id)
      const schema = await this.schemaOf(plan)
      await this.query(`IF SCHEMA_ID(@p0) IS NULL EXEC(N'CREATE SCHEMA ' + @p1)`, [
        { type: sql.NVarChar(128), value: schema },
        { type: sql.NVarChar(300), value: quoteMs(schema) },
      ])
      if (!(await this.tableExists(schema, plan.name))) {
        const [create, ...indexes] = this.createSql(plan, schema)
        try {
          await this.query(create)
        } catch (err) {
          // 2714: created meanwhile by another worker
          if (!sqlErrorNumbers(err).includes(2714)) throw err
        }
        for (const s of indexes) {
          await this.query(s).catch((err) => {
            // 1913: index exists
            if (!sqlErrorNumbers(err).includes(1913)) throw err
          })
        }
        continue
      }
      const existing = new Set(
        (await this.query<{ C: string }>(`SELECT name AS C FROM sys.columns WHERE object_id = OBJECT_ID(@p0, 'U')`, [{ type: sql.NVarChar(400), value: qualifiedMs(schema, plan.name) }])).map(
          (r) => r.C
        )
      )
      for (const c of plan.columns) {
        if (!existing.has(c.name)) await this.query(`ALTER TABLE ${qualifiedMs(schema, plan.name)} ADD ${quoteMs(c.name)} ${c.nativeType} NULL`)
      }
    }
  }

  async targetIds(plans: TargetTablePlan[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {}
    for (const p of plans) out[p.id] = (await this.tableExists(await this.schemaOf(p), p.name)) ? "ada" : null
    return out
  }

  async alterColumnTypes(plan: TargetTablePlan, columns: TargetColumn[]): Promise<void> {
    const schema = await this.schemaOf(plan)
    for (const c of columns) await this.query(`ALTER TABLE ${qualifiedMs(schema, plan.name)} ALTER COLUMN ${quoteMs(c.name)} ${c.nativeType}${c.nullable ? " NULL" : " NOT NULL"}`)
    this.targetMeta.delete(plan.id)
  }

  registerPlans(plans: TargetTablePlan[]) {
    for (const p of plans) this.targetPlans.set(p.id, p)
  }

  /** Every foreign key in the target database pointing at the given tables (plan ids), including from tables outside the job. */
  async targetReferencingTables(plans: TargetTablePlan[]): Promise<{ parent: string; child: string }[]> {
    const rows = await this.query<FkRow>(
      `SELECT SCHEMA_NAME(c.schema_id) AS cs, c.name AS ct, SCHEMA_NAME(p.schema_id) AS ps, p.name AS pt
         FROM sys.foreign_keys f JOIN sys.tables c ON c.object_id = f.parent_object_id JOIN sys.tables p ON p.object_id = f.referenced_object_id`
    )
    return referencingTables(rows, plans, "dbo")
  }

  async targetForeignKeys(plans: TargetTablePlan[]): Promise<{ child: string; parent: string }[]> {
    const DEFAULT = "dbo"
    const rows = await this.query<{ cs: string; ct: string; ps: string; pt: string }>(
      `SELECT SCHEMA_NAME(c.schema_id) AS cs, c.name AS ct, SCHEMA_NAME(p.schema_id) AS ps, p.name AS pt
         FROM sys.foreign_keys f JOIN sys.tables c ON c.object_id = f.parent_object_id JOIN sys.tables p ON p.object_id = f.referenced_object_id`
    )
    const byName = new Map(plans.map((p) => [`${(p.namespace ?? DEFAULT).toLowerCase()}.${p.name.toLowerCase()}`, p.id]))
    const out: { child: string; parent: string }[] = []
    for (const r of rows) {
      const child = byName.get(`${String(r.cs).toLowerCase()}.${String(r.ct).toLowerCase()}`)
      const parent = byName.get(`${String(r.ps).toLowerCase()}.${String(r.pt).toLowerCase()}`)
      if (child && parent && child !== parent) out.push({ child, parent })
    }
    return out
  }

  async clearTable(plan: TargetTablePlan): Promise<void> {
    const schema = await this.schemaOf(plan)
    const ref = qualifiedMs(schema, plan.name)
    this.targetMeta.delete(plan.id)
    if (plan.action === "recreate") {
      await this.query(`DROP TABLE IF EXISTS ${ref}`)
      for (const s of this.createSql(plan, schema)) await this.query(s)
      return
    }
    try {
      await this.query(`TRUNCATE TABLE ${ref}`)
    } catch (err) {
      // 4712: referenced by a foreign key; 4711: published for replication / CDC
      if (!sqlErrorNumbers(err).some((n) => n === 4712 || n === 4711)) throw err
      await this.query(`DELETE FROM ${ref}`)
    }
  }

  async deleteOlderThan(plan: TargetTablePlan, column: string, cutoff: Date): Promise<number> {
    const ref = qualifiedMs(await this.schemaOf(plan), plan.name)
    const [r] = await this.query<{ N: number }>(`DELETE FROM ${ref} WHERE ${quoteMs(column)} < @p0; SELECT @@ROWCOUNT AS N`, [
      { type: sql.DateTimeOffset(7), value: cutoff },
    ])
    return Number(r?.N ?? 0)
  }

  async listSqlObjects(): Promise<SqlObject[]> {
    const schemas = (this.cfg.options.schemas ?? []).map((s) => s.trim()).filter(Boolean)
    const params = schemas.map((s) => ({ type: sql.NVarChar(128), value: s }))
    const filter = schemas.length ? ` AND s.name IN (${schemas.map((_, i) => `@p${i}`).join(", ")})` : ""
    const rows = await this.query<{ ID: number; T: string; S: string; N: string }>(
      `SELECT o.object_id AS ID, RTRIM(o.type) AS T, s.name AS S, o.name AS N
         FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id JOIN sys.sql_modules m ON m.object_id = o.object_id
        WHERE o.type IN ('V', 'P', 'FN', 'IF', 'TF') AND o.is_ms_shipped = 0 AND s.name NOT IN (N'cdc', N'sys', N'INFORMATION_SCHEMA')${filter}
        ORDER BY s.name, o.name`,
      params
    )
    return rows.map((r) => ({ id: String(r.ID), kind: r.T === "V" ? "view" : r.T === "P" ? "procedure" : "function", namespace: r.S, name: r.N }))
  }

  async sqlObjectDefinition(obj: SqlObject): Promise<string | null> {
    if (!/^-?\d+$/.test(obj.id)) return null
    const [r] = await this.query<{ D: string | null }>(
      "SELECT m.definition AS D FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id WHERE m.object_id = @p0 AND o.is_ms_shipped = 0",
      [{ type: sql.Int, value: Number(obj.id) }]
    )
    return r?.D ?? null
  }

  async swapShadow(plan: TargetTablePlan, shadow: TargetTablePlan): Promise<void> {
    const schema = await this.schemaOf(plan)
    const old = `${plan.name}__rm_old`.slice(0, 128)
    const pool = await this.getPool()
    const tx = new sql.Transaction(pool)
    await tx.begin()
    try {
      const r = () => new sql.Request(tx)
      await r().query(`SET XACT_ABORT ON; DROP TABLE IF EXISTS ${qualifiedMs(schema, old)}`)
      // sp_rename inside one transaction: readers see either the old or the new table, never none
      await r()
        .input("a", sql.NVarChar(400), `${qualifiedMs(schema, plan.name)}`)
        .input("b", sql.NVarChar(128), old)
        .query(`EXEC sp_rename @a, @b`)
      await r()
        .input("a", sql.NVarChar(400), `${qualifiedMs(shadow.namespace || schema, shadow.name)}`)
        .input("b", sql.NVarChar(128), plan.name)
        .query(`EXEC sp_rename @a, @b`)
      await r().query(`DROP TABLE ${qualifiedMs(schema, old)}`)
      await tx.commit()
    } catch (err) {
      await tx.rollback().catch(() => {})
      throw err
    }
    this.targetMeta.delete(plan.id)
  }

  private planFor(tableId: string): TargetTablePlan {
    const plan = this.targetPlans.get(tableId)
    if (!plan) throw new Error(`Tabel target ${tableId} belum disiapkan`)
    return plan
  }

  /** Identity columns (IDENTITY_INSERT needed) and columns that cannot be written (computed, rowversion) of a target table. */
  private meta(plan: TargetTablePlan): Promise<{ identity: Set<string>; skip: Set<string> }> {
    let m = this.targetMeta.get(plan.id)
    if (!m) {
      m = (async () => {
        const schema = await this.schemaOf(plan)
        const rows = await this.query<{ C: string; IDN: boolean; CMP: boolean; TY: string }>(
          `SELECT c.name AS C, c.is_identity AS IDN, c.is_computed AS CMP, TYPE_NAME(c.system_type_id) AS TY FROM sys.columns c WHERE c.object_id = OBJECT_ID(@p0, 'U')`,
          [{ type: sql.NVarChar(400), value: qualifiedMs(schema, plan.name) }]
        )
        return {
          identity: new Set(rows.filter((r) => r.IDN).map((r) => r.C)),
          skip: new Set(rows.filter((r) => r.CMP || r.TY === "timestamp").map((r) => r.C)),
        }
      })()
      m.catch(() => this.targetMeta.delete(plan.id))
      this.targetMeta.set(plan.id, m)
    }
    return m
  }

  /** QA Q12: writes on a connection that died silently are cut off (see write-watchdog.ts). */
  private watchdog = new WriteWatchdog(async (spids) => {
    // its own connection: the pool may be held by the very writes being checked
    const probe = new sql.ConnectionPool(sqlServerConfig(this.cfg, 1))
    probe.on("error", () => {})
    try {
      await probe.connect()
      const r = await probe
        .request()
        .query<{ S: number; R: number }>(
          `SELECT s.session_id AS S, CASE WHEN r.session_id IS NULL THEN 0 ELSE 1 END AS R FROM sys.dm_exec_sessions s
            LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id WHERE s.session_id IN (${spids.map((n) => Number(n)).join(",")})`
        )
      return new Map(r.recordset.map((x) => [x.S, x.R ? "busy" : "waiting"] as const))
    } finally {
      await probe.close().catch(() => {})
    }
  })

  async write(ops: WriteOp[]): Promise<void> {
    if (!ops.length) return
    // Column metadata (identity, computed) is read through the pool, so it has to be read before this write holds a
    // pooled connection for its transaction: parallel first writes, as many as the pool has connections, each held
    // one and waited for a second until the pool timed out (30 s; laporan/sqlserver-2019, temuan 17)
    const tables = new Set<string>()
    for (const op of ops) if (op.kind === "upsert" || op.kind === "insert" || op.kind === "replaceChildren") tables.add(op.table)
    await Promise.all([...tables].map((t) => this.meta(this.planFor(t))))
    const pool = await this.getPool()
    const tx = new sql.Transaction(pool)
    await tx.begin()
    let done = () => {}
    try {
      // XACT_ABORT: any error rolls the whole transaction back (no half-applied batch); the session id is for the
      // write watchdog (same round trip)
      const spid = (await new sql.Request(tx).query<{ spid: number }>("SET XACT_ABORT ON; SELECT @@SPID AS spid")).recordset?.[0]?.spid
      const socket = (tx as unknown as { _acquiredConnection?: { socket?: Socket } })._acquiredConnection?.socket
      done = this.watchdog.begin(spid, socket)
      let i = 0
      while (i < ops.length) {
        const op = ops[i]
        if (op.kind === "upsert" || op.kind === "insert") {
          const signature = (o: WriteOp) =>
            o.kind === op.kind && o.table === op.table
              ? Object.keys((o as { row: Row }).row)
                  .filter((k) => (o as { row: Row }).row[k] !== undefined)
                  .join("\u0000")
              : null
          const sig = signature(op)
          const group: Row[] = []
          let j = i
          while (j < ops.length && signature(ops[j]) === sig) {
            group.push((ops[j] as { row: Row }).row)
            j++
          }
          if (op.kind === "upsert") await this.execUpsert(tx, op.table, group, op.keyColumns)
          else await this.execInsert(tx, op.table, group)
          i = j
          continue
        }
        if (op.kind === "delete") {
          const keys: Row[] = []
          let j = i
          while (j < ops.length && ops[j].kind === "delete" && (ops[j] as { table: string }).table === op.table) {
            keys.push((ops[j] as { key: Row }).key)
            j++
          }
          await this.execDelete(tx, op.table, keys)
          i = j
          continue
        }
        if (op.kind === "deleteMatch") await this.execDeleteMatch(tx, op.table, op.row)
        else if (op.kind === "replaceChildren") {
          await this.execDelete(tx, op.table, [op.parentKey])
          if (op.rows.length) await this.execInsert(tx, op.table, op.rows)
        } else if (op.kind === "deleteChildren") await this.execDelete(tx, op.table, [op.parentKey])
        else throw new Error(`Operasi ${op.kind} tidak didukung untuk target SQL Server`)
        i++
      }
      await tx.commit()
    } catch (err) {
      await tx.rollback().catch(() => {})
      throw err
    } finally {
      done()
    }
  }

  private column(plan: TargetTablePlan, name: string): TargetColumn | undefined {
    return plan.columns.find((c) => c.name === name)
  }

  /**
   * Rows per statement: 2,100 parameters per request and 1,000 rows per VALUES; texts up to 4,000 characters are
   * sent as nvarchar(4000) (faster than nvarchar(max) parameters).
   */
  private valuesStatements(
    plan: TargetTablePlan,
    cols: string[],
    rows: Row[],
    build: (values: string, columns: string) => string
  ): { text: string; params: { type: unknown; value: unknown }[] }[] {
    const per = Math.max(1, Math.min(SQLSERVER_MAX_VALUES_ROWS, Math.floor(SQLSERVER_MAX_PARAMS / Math.max(1, cols.length))))
    const out: { text: string; params: { type: unknown; value: unknown }[] }[] = []
    const defs = cols.map((c) => this.column(plan, c))
    for (let i = 0; i < rows.length; i += per) {
      const part = rows.slice(i, i + per)
      const params: { type: unknown; value: unknown }[] = []
      const binds = part.map((r) => cols.map((c, j) => toSqlServerBind(r[c], defs[j]?.type, defs[j]?.nativeType)))
      const long = cols.map((_, j) => binds.some((b) => typeof b[j] === "string" && (b[j] as string).length > 4000))
      const tuples = binds.map(
        (b) =>
          `(${b
            .map((v, j) => {
              params.push({ type: paramType(defs[j]?.nativeType, defs[j]?.type, long[j]), value: v })
              return sqlServerBindExpr(`@p${params.length - 1}`, defs[j]?.type, defs[j]?.nativeType)
            })
            .join(", ")})`
      )
      out.push({ text: build(tuples.join(", "), cols.map(quoteMs).join(", ")), params })
    }
    return out
  }

  private async run(tx: sql.Transaction, text: string, params: { type: unknown; value: unknown }[]) {
    const req = new sql.Request(tx)
    params.forEach((p, i) => inputParam(req, `p${i}`, p.type, p.value))
    await req.query(text)
  }

  private identityWrap(ref: string, cols: string[], identity: Set<string>, text: string): string {
    return cols.some((c) => identity.has(c)) ? `SET IDENTITY_INSERT ${ref} ON; ${text}; SET IDENTITY_INSERT ${ref} OFF;` : text
  }

  private async execInsert(tx: sql.Transaction, tableId: string, rows: Row[]) {
    if (!rows.length) return
    const plan = this.planFor(tableId)
    const schema = await this.schemaOf(plan)
    const ref = qualifiedMs(schema, plan.name)
    const meta = await this.meta(plan)
    const cols = Object.keys(rows[0]).filter((k) => rows[0][k] !== undefined && !meta.skip.has(k))
    for (const st of this.valuesStatements(plan, cols, rows, (values, columns) => this.identityWrap(ref, cols, meta.identity, `INSERT INTO ${ref} (${columns}) VALUES ${values}`))) {
      await this.run(tx, st.text, st.params)
    }
  }

  private async execUpsert(tx: sql.Transaction, tableId: string, rows: Row[], keyColumns: string[]) {
    if (!rows.length) return
    const plan = this.planFor(tableId)
    const schema = await this.schemaOf(plan)
    const ref = qualifiedMs(schema, plan.name)
    const meta = await this.meta(plan)
    // one row per key (MERGE fails when two source rows match the same target row): the last one wins
    const byKey = new Map<string, Row>()
    for (const r of rows) byKey.set(keyColumns.map((k) => normalizeForCompare(r[k])).join("\u0001"), r)
    const unique = [...byKey.values()]
    const cols = Object.keys(unique[0]).filter((k) => unique[0][k] !== undefined && !meta.skip.has(k))
    const updateCols = cols.filter((c) => !keyColumns.includes(c) && !meta.identity.has(c))
    // MERGE … WITH (HOLDLOCK): the key range stays locked between the match and the insert, so two writers cannot
    // both insert the same key (MERGE without it is not safe under concurrency). It matches on the key only: a
    // conflict on another unique index fails (→ error record) instead of overwriting a different row.
    const build = (values: string, columns: string) =>
      this.identityWrap(
        ref,
        cols,
        meta.identity,
        `MERGE INTO ${ref} WITH (HOLDLOCK) AS d USING (VALUES ${values}) AS s (${columns}) ON ${keyColumns.map((k) => `d.${quoteMs(k)} = s.${quoteMs(k)}`).join(" AND ")}` +
          (updateCols.length ? ` WHEN MATCHED THEN UPDATE SET ${updateCols.map((c) => `${quoteMs(c)} = s.${quoteMs(c)}`).join(", ")}` : "") +
          ` WHEN NOT MATCHED THEN INSERT (${columns}) VALUES (${cols.map((c) => `s.${quoteMs(c)}`).join(", ")});`
      )
    for (const st of this.valuesStatements(plan, cols, unique, build)) await this.run(tx, st.text, st.params)
  }

  private async execDelete(tx: sql.Transaction, tableId: string, keys: Row[]) {
    if (!keys.length) return
    const plan = this.planFor(tableId)
    const schema = await this.schemaOf(plan)
    const ref = qualifiedMs(schema, plan.name)
    const cols = Object.keys(keys[0])
    // NULL-safe join: a key read back as NULL still matches
    const build = (values: string, columns: string) =>
      `DELETE d FROM ${ref} AS d JOIN (VALUES ${values}) AS s (${columns}) ON ${cols.map((c) => `(d.${quoteMs(c)} = s.${quoteMs(c)} OR (d.${quoteMs(c)} IS NULL AND s.${quoteMs(c)} IS NULL))`).join(" AND ")}`
    for (const st of this.valuesStatements(plan, cols, keys, build)) await this.run(tx, st.text, st.params)
  }

  private async execDeleteMatch(tx: sql.Transaction, tableId: string, row: Row) {
    const plan = this.planFor(tableId)
    const schema = await this.schemaOf(plan)
    const params: { type: unknown; value: unknown }[] = []
    const conds: string[] = []
    for (const c of Object.keys(row)) {
      if (row[c] === undefined) continue
      const col = this.column(plan, c)
      const v = toSqlServerBind(row[c], col?.type, col?.nativeType)
      if (v === null) {
        conds.push(`${quoteMs(c)} IS NULL`)
        continue
      }
      const long = typeof v === "string" && v.length > 4000
      params.push({ type: paramType(col?.nativeType, col?.type, long || isMaxType(col?.nativeType)), value: v })
      const base = sqlServerBaseType(col?.nativeType ?? "")
      // text/ntext/image/xml cannot be compared with =
      const left = ["text", "ntext", "xml"].includes(base) ? `CAST(${quoteMs(c)} AS nvarchar(max))` : base === "image" ? `CAST(${quoteMs(c)} AS varbinary(max))` : quoteMs(c)
      conds.push(`${left} = ${base === "xml" ? `@p${params.length - 1}` : sqlServerBindExpr(`@p${params.length - 1}`, col?.type, col?.nativeType)}`)
    }
    await this.run(tx, `DELETE TOP (1) FROM ${qualifiedMs(schema, plan.name)} WHERE ${conds.length ? conds.join(" AND ") : "1 = 1"}`, params)
  }

  async scanAll(plan: TargetTablePlan, batchSize: number, onBatch: (rows: Row[]) => Promise<void>): Promise<void> {
    const schema = await this.schemaOf(plan)
    const cols = plan.columns.map((c) => ({ name: c.name, type: c.type, sourceType: c.nativeType }))
    const t = { columns: cols }
    const req = (await this.getPool()).request()
    await streamRows(req, `SELECT ${sqlServerSelectList(cols)} FROM ${qualifiedMs(schema, plan.name)}`, batchSize, new AbortController().signal, (rows) =>
      onBatch(rows.map((r) => canonicalSqlServerRow(r, t)))
    )
  }

  async readTargetByKeys(plan: TargetTablePlan, keyColumns: string[], keys: Row[]): Promise<Row[]> {
    return this.readByKeys(
      plan,
      keyColumns,
      keys.map((k) => keyColumns.map((c) => k[c]))
    )
  }
}

/** Middle of two SYSDATETIME texts ("YYYY-MM-DD HH:MM:SS.fffffff"), same format. */
export function middleTime(a: string, b: string): string {
  // exact in 100 ns units (a double holds epoch milliseconds only to ±0.24 µs)
  const ticks = (s: string) => BigInt(Date.parse(s.replace(" ", "T").slice(0, 19) + "Z")) * 10_000_000n / 1000n + BigInt((s.slice(20) + "0000000").slice(0, 7))
  const m = (ticks(a) + ticks(b)) / 2n
  const ms = Number(m / 10_000n)
  const sub = Number(m % 10_000_000n)
  return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)}.${String(sub).padStart(7, "0")}`
}

/** (k1, k2) > (v1, v2) as OR/AND conditions (SQL Server has no row value comparison). */
function keysetCondition(keyCols: string[], defs: (ColumnDef | undefined)[], last: unknown[], bind: (v: unknown, col: ColumnDef | undefined) => string): string {
  const ors: string[] = []
  for (let i = 0; i < keyCols.length; i++) {
    const ands: string[] = []
    for (let j = 0; j < i; j++) ands.push(`${quoteMs(keyCols[j])} = ${bind(last[j], defs[j])}`)
    ands.push(`${quoteMs(keyCols[i])} > ${bind(last[i], defs[i])}`)
    ors.push(`(${ands.join(" AND ")})`)
  }
  return `(${ors.join(" OR ")})`
}

/** Streams a query's rows in batches of at most `batchSize` rows / the byte budget, pausing the request while onBatch runs. */
export function streamRows(req: sql.Request, text: string, batchSize: number, signal: AbortSignal, onBatch: (rows: Row[]) => Promise<void>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    req.stream = true
    const budget = new RowBudget(batchSize)
    let buf: Row[] = []
    let failed = false
    let chain = Promise.resolve()
    const flush = () => {
      const rows = buf
      buf = []
      budget.observe(rows)
      req.pause()
      chain = chain
        .then(() => onBatch(rows))
        .then(() => {
          // never after an error: tedious clears the request on a socket error but keeps the parser's resume
          // listener, so resuming drains the buffer into onEndOfMessage with no request and throws uncaught
          // (TypeError "reading 'callback'"), killing the process (QA profil-data-ulang)
          if (!failed) req.resume()
        })
        .catch((err) => {
          failed = true
          req.cancel()
          reject(err)
        })
    }
    req.on("row", (row: Row) => {
      if (failed) return
      if (signal.aborted) {
        failed = true
        req.cancel()
        reject(new Error("dibatalkan"))
        return
      }
      buf.push(row)
      if (buf.length >= budget.next) flush()
    })
    req.on("error", (err) => {
      if (failed) return
      failed = true
      reject(err)
    })
    req.on("done", () => {
      if (failed) return
      if (buf.length) flush()
      chain.then(() => (failed ? undefined : resolve())).catch(() => {})
    })
    req.query(text)
  })
}

function explainSnapshotError(err: unknown, database: string): unknown {
  const nums = sqlErrorNumbers(err)
  // 3952: snapshot isolation not allowed in this database
  if (nums.includes(3952)) {
    return new Error(
      `Snapshot konsisten butuh snapshot isolation di database ${database}: ALTER DATABASE ${quoteMs(database)} SET ALLOW_SNAPSHOT_ISOLATION ON; (${(err as Error).message})`
    )
  }
  // 3961: the table was altered (DDL) after the snapshot transaction started
  if (nums.includes(3961)) return new SnapshotSchemaChangedError((err as Error).message)
  return err
}

/** A SQL Server default definition ("('aktif')", "((0))", "(getdate())") as a portable literal, now, uuid, or other. */
export function classifyMsDefault(def: string): { kind: "literal" | "now" | "uuid" | "other"; literal?: string | number | boolean } {
  let e = def.trim()
  while (/^\(.*\)$/s.test(e) && balanced(e.slice(1, -1))) e = e.slice(1, -1).trim()
  if (/^(getdate|getutcdate|sysdatetime|sysutcdatetime|sysdatetimeoffset|current_timestamp)(\(\))?$/i.test(e)) return { kind: "now" }
  if (/^(newid|newsequentialid)\(\)$/i.test(e)) return { kind: "uuid" }
  const str = /^N?'((?:[^']|'')*)'$/s.exec(e)
  if (str) return { kind: "literal", literal: str[1].replace(/''/g, "'") }
  if (/^-?\d+(\.\d+)?$/.test(e)) return { kind: "literal", literal: Number(e) }
  return { kind: "other" }
}

function balanced(s: string): boolean {
  let depth = 0
  for (const ch of s) {
    if (ch === "(") depth++
    else if (ch === ")" && --depth < 0) return false
  }
  return depth === 0
}
