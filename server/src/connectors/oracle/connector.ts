import oracledb from "oracledb"
import { ConnectorClosedError } from "../closed.js"
import type { CanonicalType, ColumnDef, Row, TableSchema } from "../../core/canonical.js"
import { normalizeForCompare } from "../../core/canonical.js"
import { RowAccumulator, RowBudget } from "../batching.js"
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
  ORACLE_IN_LIMIT,
  ORACLE_SESSION_SQL,
  canonicalOracleRow,
  canonicalToOracle,
  oracleBaseType,
  oracleBindExpr,
  oracleLobKind,
  oracleSelectList,
  oracleToCanonical,
  qualifiedOra,
  quoteOra,
  tableFromPlan,
  toOracleBind,
} from "./types.js"
import { describeScn, oracleCdcBacklog, startOracleStream } from "./cdc.js"
import { referencingTables, type FkRow } from "../fk.js"

type Conn = oracledb.Connection
type Pool = oracledb.Pool

/** NUMBER as text (exact), LOBs fetched inline as string/Buffer. */
export const fetchTypeHandler = (meta: oracledb.Metadata<unknown>) => {
  const t = meta.dbType
  if (t === oracledb.DB_TYPE_NUMBER) return { type: oracledb.STRING }
  if (t === oracledb.DB_TYPE_CLOB || t === oracledb.DB_TYPE_NCLOB) return { type: oracledb.STRING }
  if (t === oracledb.DB_TYPE_BLOB) return { type: oracledb.BUFFER }
  return undefined
}

export const QUERY_OPTS = { outFormat: oracledb.OUT_FORMAT_OBJECT, fetchTypeHandler } as oracledb.ExecuteOptions

export function connectString(host: string, port: number, service: string, ssl?: string): string {
  return ssl === "require" || ssl === "verify" ? `tcps://${host}:${port}/${service}` : `${host}:${port}/${service}`
}

export function oracleConnectOptions(cfg: ConnectionConfig, service = cfg.database): oracledb.ConnectionAttributes {
  return {
    user: cfg.username ?? undefined,
    password: cfg.password ?? undefined,
    connectString: connectString(cfg.host, cfg.port, service, cfg.options.ssl),
    // "require": TLS without checking that the certificate name matches the host
    ...(cfg.options.ssl === "require" ? { sslServerDNMatch: false } : {}),
    connectTimeout: 15,
    // QA Q12: TCP keepalive after 1 minute idle (the smallest unit node-oracledb accepts)
    expireTime: 1,
  } as oracledb.ConnectionAttributes
}

export async function initSession(conn: Conn): Promise<void> {
  for (const sql of ORACLE_SESSION_SQL) await conn.execute(sql)
}

/** Opens a single connection with the session settings applied. */
/**
 * TLS failures explained. node-oracledb (thin) always verifies the server certificate chain against the CAs Node
 * trusts; "require" only skips matching the certificate name to the host. A certificate from a private CA (or
 * self-signed) therefore fails in both modes unless that CA is trusted on the worker host.
 */
export function explainTlsError(err: unknown, cfg: ConnectionConfig): unknown {
  const msg = (err as Error)?.message ?? ""
  if (!(cfg.options.ssl === "require" || cfg.options.ssl === "verify") || !/NJS-50[56]/.test(msg)) return err
  const e = new Error(
    `${msg.split("\n")[0]} — handshake TLS ke Oracle gagal. Driver Oracle selalu memeriksa sertifikat server terhadap CA tepercaya, ` +
      `juga pada mode "Wajib TLS" (yang dilewati hanya kecocokan nama host)${cfg.options.ssl === "verify" ? "; mode verifikasi juga mewajibkan nama host sama dengan nama di sertifikat" : ""}. ` +
      `Bila sertifikat dari CA internal atau self-signed: pasang CA itu di server aplikasi (NODE_EXTRA_CA_CERTS=/path/ca.pem pada layanan rm-api) lalu restart; ` +
      `atau pakai sertifikat dari CA publik. Periksa juga bahwa port yang diisi adalah port TCPS listener (umumnya 2484).`
  )
  ;(e as { code?: string }).code = (err as { code?: string }).code
  return e
}

export async function openOracle(cfg: ConnectionConfig, service?: string): Promise<Conn> {
  let conn: Conn
  try {
    conn = await oracledb.getConnection(oracleConnectOptions(cfg, service))
  } catch (err) {
    throw explainTlsError(err, cfg)
  }
  try {
    await initSession(conn)
  } catch (err) {
    await conn.close().catch(() => {})
    throw err
  }
  return conn
}

/** SCN values are NUMBER: compared as BigInt. */
export function compareScn(a: unknown, b: unknown): number {
  const x = BigInt(String(a ?? "0"))
  const y = BigInt(String(b ?? "0"))
  return x < y ? -1 : x > y ? 1 : 0
}

/**
 * Snapshot points and commits are compared on one scale: a snapshot read AS OF SCN S contains every transaction
 * committed at SCN ≤ S, so commit C sorts before snapshot S when C ≤ S (2C < 2S+1) and after when C > S.
 */
export function compareOraclePoints(a: SnapshotPoint, b: SnapshotPoint): number {
  const v = (p: SnapshotPoint) => BigInt(String(p.scn ?? "0")) * 2n + (p.snapshot ? 1n : 0n)
  const x = v(a)
  const y = v(b)
  return x < y ? -1 : x > y ? 1 : 0
}

export class OracleConnector implements SourceConnector, TargetConnector {
  readonly type = "oracle" as const
  private pool: Pool | null = null
  private poolPromise: Promise<Pool> | null = null
  /** Snapshot readers have their own pool (see the MySQL connector: readers waiting for each other's connections). */
  private readerPool: Promise<Pool> | null = null
  private readonly targetPlans = new Map<string, TargetTablePlan>()
  private schemaCache: string | null = null

  constructor(private readonly cfg: ConnectionConfig) {}

  private get poolLimit(): number {
    return Math.max(4, (this.cfg.maxParallelReaders ?? 4) + 2)
  }

  private createPool(): Promise<Pool> {
    return oracledb.createPool({
      ...oracleConnectOptions(this.cfg),
      poolMin: 0,
      poolMax: this.poolLimit,
      poolIncrement: 1,
      poolTimeout: 60,
      queueTimeout: 0,
      sessionCallback: (conn: Conn, _tag: string, cb: (err?: Error) => void) => {
        initSession(conn).then(() => cb(), cb)
      },
    } as oracledb.PoolAttributes)
  }

  /** Set by close(): pools are not opened again (see closed.ts). */
  private closed = false

  async getPool(): Promise<Pool> {
    if (this.closed) throw new ConnectorClosedError()
    if (this.pool) return this.pool
    this.poolPromise ??= this.createPool().then((p) => (this.pool = p))
    try {
      return await this.poolPromise
    } catch (err) {
      this.poolPromise = null
      throw err
    }
  }

  private async getReaderPool(): Promise<Pool> {
    if (this.closed) throw new ConnectorClosedError()
    this.readerPool ??= this.createPool()
    try {
      return await this.readerPool
    } catch (err) {
      this.readerPool = null
      throw err
    }
  }

  /** Runs fn on a pooled connection. */
  async withConn<T>(fn: (c: Conn) => Promise<T>): Promise<T> {
    let conn: Conn
    try {
      conn = await (await this.getPool()).getConnection()
    } catch (err) {
      throw explainTlsError(err, this.cfg)
    }
    try {
      return await fn(conn)
    } finally {
      await conn.close().catch(() => {})
    }
  }

  async query<T = Row>(sql: string, binds: oracledb.BindParameters = []): Promise<T[]> {
    return this.withConn(async (c) => ((await c.execute(sql, binds, QUERY_OPTS)).rows ?? []) as T[])
  }

  async close(): Promise<void> {
    this.closed = true
    const pools = [this.poolPromise, this.readerPool]
    this.pool = null
    this.poolPromise = null
    this.readerPool = null
    await Promise.all(
      pools.map(async (p) => {
        if (!p) return
        const pool = await p.catch(() => null)
        await pool?.close(5).catch(() => {})
      })
    )
  }

  async cancelRunning(): Promise<void> {
    // closing the pools with a drain time of 0 breaks the running statements' connections
    const pools = [this.poolPromise, this.readerPool]
    this.pool = null
    this.poolPromise = null
    this.readerPool = null
    await Promise.all(pools.map(async (p) => (await p?.catch(() => null))?.close(0).catch(() => {})))
  }

  /** Schema written to when a target plan has no namespace: the session's current schema. */
  private async currentSchema(): Promise<string> {
    if (this.schemaCache) return this.schemaCache
    const [r] = await this.query<{ S: string }>(`SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS S FROM dual`)
    this.schemaCache = r.S
    return r.S
  }

  // ------------------------------------------------------------------ source

  async test() {
    const started = Date.now()
    const conn = await openOracle(this.cfg)
    try {
      const r = await conn.execute<{ V: string }>(
        `SELECT version_full AS V FROM product_component_version WHERE product LIKE 'Oracle%' AND ROWNUM = 1`,
        [],
        QUERY_OPTS
      ).catch(() => conn.execute<{ V: string }>(`SELECT version AS V FROM product_component_version WHERE ROWNUM = 1`, [], QUERY_OPTS))
      return { version: `Oracle ${r.rows?.[0]?.V ?? conn.oracleServerVersionString}`, latencyMs: Date.now() - started }
    } finally {
      await conn.close()
    }
  }

  async serverClockMs(): Promise<number> {
    const [r] = await this.query<{ MS: string }>(
      `SELECT TO_CHAR(ROUND((CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS DATE) - DATE '1970-01-01') * 86400000 + TO_NUMBER(TO_CHAR(SYSTIMESTAMP, 'FF3')))) AS MS FROM dual`
    )
    return Number(r.MS)
  }

  /** Schemas to read: the connection option, else every schema not maintained by Oracle that has tables. */
  private async schemas(): Promise<string[]> {
    const configured = (this.cfg.options.schemas ?? []).map((s) => s.trim()).filter(Boolean)
    if (configured.length) return configured
    const rows = await this.query<{ OWNER: string }>(
      `SELECT DISTINCT t.owner AS OWNER FROM all_tables t JOIN all_users u ON u.username = t.owner
        WHERE u.oracle_maintained = 'N' AND u.username NOT LIKE 'C##%' ORDER BY 1`
    )
    return rows.map((r) => r.OWNER)
  }

  async introspect(opts: { tables?: string[] } = {}): Promise<TableSchema[]> {
    const wanted = opts.tables ? new Set(opts.tables) : null
    const schemas = wanted ? [...new Set([...wanted].map((k) => k.slice(0, k.indexOf("."))))] : await this.schemas()
    const out: TableSchema[] = []
    for (const schema of schemas) {
      const tables = await this.introspectSchema(schema)
      out.push(...(wanted ? tables.filter((t) => wanted.has(t.key)) : tables))
    }
    return out
  }

  /** One query per dictionary view and schema (not per table: B9). */
  private async introspectSchema(owner: string): Promise<TableSchema[]> {
    const tablesRows = await this.query<{ T: string; NUM_ROWS: string | null; IOT: string | null }>(
      `SELECT table_name AS T, num_rows AS NUM_ROWS, iot_type AS IOT FROM all_tables
        WHERE owner = :o AND dropped = 'NO' AND nested = 'NO' AND secondary = 'N' AND (iot_type IS NULL OR iot_type = 'IOT')
          AND temporary = 'N' AND external = 'NO'`,
      { o: owner }
    ).catch(() =>
      // 19c without the EXTERNAL column in older patch levels
      this.query<{ T: string; NUM_ROWS: string | null; IOT: string | null }>(
        `SELECT table_name AS T, num_rows AS NUM_ROWS, iot_type AS IOT FROM all_tables
          WHERE owner = :o AND dropped = 'NO' AND nested = 'NO' AND secondary = 'N' AND (iot_type IS NULL OR iot_type = 'IOT') AND temporary = 'N'`,
        { o: owner }
      )
    )
    const tables = new Map<string, TableSchema & { iot?: boolean }>()
    for (const r of tablesRows) {
      tables.set(r.T, {
        key: `${owner}.${r.T}`,
        namespace: owner,
        name: r.T,
        kind: "table",
        columns: [],
        primaryKey: [],
        uniqueKeys: [],
        estimatedRows: r.NUM_ROWS === null ? 0 : Number(r.NUM_ROWS),
        ...(r.IOT ? { iot: true } : {}),
      })
    }
    if (!tables.size) return []
    const cols = await this.query<{
      T: string
      C: string
      DT: string
      P: string | null
      S: string | null
      CL: string | null
      CU: string | null
      DL: string | null
      N: string
      IDN: string | null
    }>(
      `SELECT table_name AS T, column_name AS C, data_type AS DT, data_precision AS P, data_scale AS S, char_length AS CL,
              char_used AS CU, data_length AS DL, nullable AS N, identity_column AS IDN
         FROM all_tab_columns WHERE owner = :o ORDER BY table_name, column_id`,
      { o: owner }
    )
    for (const r of cols) {
      const t = tables.get(r.T)
      if (!t) continue
      const info = {
        dataType: r.DT,
        precision: r.P === null ? null : Number(r.P),
        scale: r.S === null ? null : Number(r.S),
        charLength: r.CL === null || Number(r.CL) === 0 ? null : Number(r.CL),
        charUsed: r.CU,
        dataLength: r.DL === null ? null : Number(r.DL),
      }
      const mapped = oracleToCanonical(info)
      t.columns.push({
        name: r.C,
        sourceType: describeOracleType(info),
        nullable: r.N === "Y",
        ...(r.IDN === "YES" ? { autoIncrement: true } : {}),
        ...mapped,
      })
    }
    const cons = await this.query<{ T: string; NAME: string; CT: string; COL: string; POS: string; RO: string | null; RC: string | null }>(
      `SELECT c.table_name AS T, c.constraint_name AS NAME, c.constraint_type AS CT, cc.column_name AS COL, cc.position AS POS,
              c.r_owner AS RO, c.r_constraint_name AS RC
         FROM all_constraints c JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
        WHERE c.owner = :o AND c.constraint_type IN ('P', 'U', 'R') AND c.status = 'ENABLED'
        ORDER BY c.table_name, c.constraint_name, cc.position`,
      { o: owner }
    )
    const consCols = new Map<string, { t: string; type: string; cols: string[]; ro: string | null; rc: string | null }>()
    for (const r of cons) {
      let g = consCols.get(r.NAME)
      if (!g) {
        g = { t: r.T, type: r.CT, cols: [], ro: r.RO, rc: r.RC }
        consCols.set(r.NAME, g)
      }
      g.cols.push(r.COL)
    }
    const seenUnique = new Set<string>()
    for (const [name, g] of consCols) {
      const t = tables.get(g.t)
      if (!t) continue
      if (g.type === "P") t.primaryKey = g.cols
      else if (g.type === "U") {
        const nullable = g.cols.some((c) => t.columns.find((x) => x.name === c)?.nullable ?? true)
        t.uniqueKeys.push({ name, columns: g.cols, nullable })
        seenUnique.add(`${g.t}\u0000${g.cols.join(",")}`)
      }
    }
    // foreign keys: the referenced constraint's columns (same schema in the common case; other schemas looked up)
    for (const [name, g] of consCols) {
      if (g.type !== "R" || !g.rc) continue
      const t = tables.get(g.t)
      if (!t) continue
      let ref = g.ro === owner ? consCols.get(g.rc) : undefined
      if (!ref) {
        const rr = await this.query<{ T: string; COL: string }>(
          `SELECT cc.table_name AS T, cc.column_name AS COL FROM all_cons_columns cc WHERE cc.owner = :o AND cc.constraint_name = :n ORDER BY cc.position`,
          { o: g.ro ?? owner, n: g.rc }
        )
        if (!rr.length) continue
        ref = { t: rr[0].T, type: "P", cols: rr.map((x) => x.COL), ro: null, rc: null }
      }
      ;(t.foreignKeys ??= []).push({ name, columns: g.cols, refTable: `${g.ro ?? owner}.${ref.t}`, refColumns: ref.cols })
    }
    // unique indexes without a constraint
    const idx = await this.query<{ T: string; NAME: string; COL: string }>(
      `SELECT ic.table_name AS T, ic.index_name AS NAME, ic.column_name AS COL
         FROM all_ind_columns ic JOIN all_indexes i ON i.owner = ic.index_owner AND i.index_name = ic.index_name
        WHERE ic.table_owner = :o AND i.uniqueness = 'UNIQUE' AND i.index_type IN ('NORMAL', 'IOT - TOP')
        ORDER BY ic.table_name, ic.index_name, ic.column_position`,
      { o: owner }
    )
    const idxCols = new Map<string, { t: string; cols: string[] }>()
    for (const r of idx) {
      let g = idxCols.get(r.NAME)
      if (!g) {
        g = { t: r.T, cols: [] }
        idxCols.set(r.NAME, g)
      }
      g.cols.push(r.COL)
    }
    for (const [name, g] of idxCols) {
      const t = tables.get(g.t)
      if (!t) continue
      const sig = `${g.t}\u0000${g.cols.join(",")}`
      if (seenUnique.has(sig) || g.cols.join(",") === t.primaryKey.join(",")) continue
      if (g.cols.some((c) => !t.columns.some((x) => x.name === c))) continue // function-based
      const nullable = g.cols.some((c) => t.columns.find((x) => x.name === c)?.nullable ?? true)
      t.uniqueKeys.push({ name, columns: g.cols, nullable })
      seenUnique.add(sig)
    }
    return [...tables.values()]
  }

  async sampleRandom(table: TableSchema, limit: number, total: number): Promise<Row[]> {
    const n = Math.max(1, Math.min(limit, 1000))
    // oversample 1.5× then shuffle, so the LIMIT does not cut the end of the table
    const pct = total > n ? Math.min(100, (150 * n) / total) : 100
    const sample = pct < 100 ? ` SAMPLE (${Math.max(0.000001, pct).toFixed(6)})` : ""
    const rows = await this.query(
      `SELECT ${oracleSelectList(table.columns)} FROM ${qualifiedOra(table.namespace, table.name)}${sample} t ORDER BY DBMS_RANDOM.VALUE FETCH FIRST ${n} ROWS ONLY`
    )
    return rows.map((r) => canonicalOracleRow(r, table))
  }

  async sampleRows(table: TableSchema, limit: number): Promise<Row[]> {
    // t.col: ORDER BY resolves a bare name to the select list's alias first (date/time columns are selected as text)
    const order = table.primaryKey.length ? ` ORDER BY ${table.primaryKey.map((k) => `t.${quoteOra(k)}`).join(", ")}` : ""
    const rows = await this.query(
      `SELECT ${oracleSelectList(table.columns)} FROM ${qualifiedOra(table.namespace, table.name)} t${order} FETCH FIRST ${Math.max(1, Math.min(limit, 1000))} ROWS ONLY`
    )
    return rows.map((r) => canonicalOracleRow(r, table))
  }

  async countRows(table: TableSchema | TargetTablePlan, filter?: Row): Promise<number> {
    const binds: unknown[] = []
    let where = ""
    const colDefs = table.columns as { name: string; type?: CanonicalType; nativeType?: string }[]
    if (filter && Object.keys(filter).length) {
      where =
        " WHERE " +
        Object.entries(filter)
          .map(([k, v]) => {
            const col = colDefs.find((c) => c.name === k)
            if (v === null || v === undefined || v === "") return `${quoteOra(k)} IS NULL`
            binds.push(toOracleBind(v, col?.type))
            return `${quoteOra(k)} = ${oracleBindExpr(`:${binds.length}`, col?.type, col?.nativeType)}`
          })
          .join(" AND ")
    }
    const ns = table.namespace ?? (await this.currentSchema())
    const [r] = await this.query<{ N: string }>(`SELECT COUNT(*) AS N FROM ${qualifiedOra(ns, table.name)}${where}`, binds as oracledb.BindParameters)
    return Number(r.N)
  }

  async describeObjects(tables: TableSchema[]): Promise<SourceObjects[]> {
    const out: SourceObjects[] = []
    for (const t of tables) {
      const owner = t.namespace ?? (await this.currentSchema())
      const o: SourceObjects = { table: t.key, indexes: [], foreignKeys: [], defaults: [], checks: [], identity: null }
      const idx = await this.query<{ N: string; U: string; C: string; E: string | null }>(
        `SELECT i.index_name AS N, i.uniqueness AS U, c.column_name AS C, e.column_expression AS E
           FROM all_indexes i JOIN all_ind_columns c ON c.index_owner = i.owner AND c.index_name = i.index_name
           LEFT JOIN all_ind_expressions e ON e.index_owner = c.index_owner AND e.index_name = c.index_name AND e.column_position = c.column_position
          WHERE i.table_owner = :o AND i.table_name = :t AND i.index_type NOT IN ('LOB')
            AND NOT EXISTS (SELECT 1 FROM all_constraints k WHERE k.owner = i.table_owner AND k.table_name = i.table_name AND k.constraint_type = 'P' AND k.index_name = i.index_name)
          ORDER BY i.index_name, c.column_position`,
        { o: owner, t: t.name }
      )
      const byName = new Map<string, SourceObjects["indexes"][number]>()
      for (const r of idx) {
        let ix = byName.get(r.N)
        if (!ix) {
          ix = { name: r.N, unique: r.U === "UNIQUE", columns: [] }
          byName.set(r.N, ix)
          o.indexes.push(ix)
        }
        if (r.E) ix.expression = r.E
        else ix.columns.push(r.C)
      }
      const fks = await this.query<{ N: string; D: string; RO: string; RT: string; C: string; RC: string }>(
        `SELECT c.constraint_name AS N, c.delete_rule AS D, r.owner AS RO, r.table_name AS RT, cc.column_name AS C, rc.column_name AS RC
           FROM all_constraints c JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
           JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
           JOIN all_cons_columns rc ON rc.owner = r.owner AND rc.constraint_name = r.constraint_name AND rc.position = cc.position
          WHERE c.owner = :o AND c.table_name = :t AND c.constraint_type = 'R' ORDER BY c.constraint_name, cc.position`,
        { o: owner, t: t.name }
      )
      const fkBy = new Map<string, SourceObjects["foreignKeys"][number]>()
      for (const r of fks) {
        let fk = fkBy.get(r.N)
        if (!fk) {
          fk = { name: r.N, columns: [], refTable: `${r.RO}.${r.RT}`, refColumns: [], onDelete: r.D, onUpdate: "NO ACTION" }
          fkBy.set(r.N, fk)
          o.foreignKeys.push(fk)
        }
        fk.columns.push(r.C)
        fk.refColumns.push(r.RC)
      }
      // search_condition_vc (12.2+): the LONG column cannot be read in SQL; NOT NULL checks are left out
      for (const r of await this.query<{ N: string; E: string | null; G: string }>(
        `SELECT constraint_name AS N, search_condition_vc AS E, generated AS G FROM all_constraints
          WHERE owner = :o AND table_name = :t AND constraint_type = 'C' ORDER BY constraint_name`,
        { o: owner, t: t.name }
      ).catch(() => [])) {
        if (!r.E || (r.G === "GENERATED NAME" && /^\s*"?[^"]+"? IS NOT NULL\s*$/i.test(r.E))) continue
        o.checks.push({ name: r.N, expression: r.E })
      }
      for (const r of await this.query<{ C: string; I: string; D: string | null }>(
        `SELECT column_name AS C, identity_column AS I, data_default_vc AS D FROM all_tab_cols
          WHERE owner = :o AND table_name = :t AND hidden_column = 'NO' AND virtual_column = 'NO' ORDER BY column_id`,
        { o: owner, t: t.name }
      ).catch(() => [])) {
        if (r.I === "YES" || /\.nextval\b/i.test(r.D ?? "")) {
          o.identity ??= r.C
          continue
        }
        if (!r.D || /^\s*NULL\s*$/i.test(r.D)) continue
        o.defaults.push({ column: r.C, expression: r.D.trim(), ...classifyOraDefault(r.D) })
      }
      out.push(o)
    }
    return out
  }

  async checkPrerequisites(tables: TableSchema[], forCdc: boolean): Promise<Prerequisite[]> {
    const out: Prerequisite[] = []
    const [ver] = await this.query<{ V: string }>(`SELECT version AS V FROM product_component_version WHERE product LIKE 'Oracle%' AND ROWNUM = 1`).catch(
      () => [{ V: "" }]
    )
    const major = Number(String(ver?.V ?? "").split(".")[0]) || 0
    out.push({
      key: "version",
      label: "Versi Oracle",
      ok: major === 0 || major >= 12,
      severity: "error",
      detail: `Versi ${ver?.V || "tidak terbaca"}${forCdc && major && major < 19 ? " (CDC LogMiner butuh 19c atau lebih baru)" : ""}`,
      fix: major && major < 12 ? "Butuh Oracle 12.2 atau lebih baru (19c untuk CDC)" : undefined,
    })
    const [me] = await this.query<{ U: string }>(`SELECT USER AS U FROM dual`)
    const user = me.U
    const iot = (tables as (TableSchema & { iot?: boolean })[]).filter((t) => t.iot)
    if (!forCdc) return out
    if (major && major < 19) out[0].ok = false

    type DbInfo = { LOG_MODE: string; MIN: string; PK: string; ALLC: string; CDB: string }
    let db: DbInfo
    try {
      ;[db] = await this.query<DbInfo>(
        `SELECT log_mode AS LOG_MODE, supplemental_log_data_min AS MIN, supplemental_log_data_pk AS PK, supplemental_log_data_all AS ALLC, cdb AS CDB FROM v$database`
      )
    } catch {
      out.push({
        key: "v_database",
        label: "Akses ke V$DATABASE",
        ok: false,
        severity: "error",
        detail: `User ${user} tidak bisa membaca V$DATABASE (dibutuhkan untuk memeriksa ARCHIVELOG dan posisi SCN)`,
        fix: `GRANT SELECT_CATALOG_ROLE TO ${user};  -- atau GRANT SELECT ON V_$DATABASE TO ${user};`,
      })
      return out
    }
    out.push({
      key: "archivelog",
      label: "Mode ARCHIVELOG",
      ok: db.LOG_MODE === "ARCHIVELOG",
      severity: "error",
      detail: `log_mode = ${db.LOG_MODE}. LogMiner membaca redo log; tanpa ARCHIVELOG redo ditimpa sebelum sempat dibaca.`,
      fix:
        db.LOG_MODE === "ARCHIVELOG"
          ? undefined
          : "Sebagai SYSDBA (database berhenti sebentar):\nSHUTDOWN IMMEDIATE;\nSTARTUP MOUNT;\nALTER DATABASE ARCHIVELOG;\nALTER DATABASE OPEN;",
    })
    out.push({
      key: "supplemental_min",
      label: "Supplemental logging minimal",
      ok: db.MIN === "YES" || db.MIN === "IMPLICIT",
      severity: "error",
      detail: `supplemental_log_data_min = ${db.MIN}`,
      fix: db.MIN === "YES" || db.MIN === "IMPLICIT" ? undefined : "ALTER DATABASE ADD SUPPLEMENTAL LOG DATA;  -- di CDB$ROOT, sebagai SYSDBA",
    })
    if (tables.length) {
      const logGroups = new Map<string, Set<string>>()
      const owners = [...new Set(tables.map((t) => t.namespace))]
      for (const o of owners) {
        const rows = await this.query<{ T: string; LT: string }>(
          `SELECT table_name AS T, log_group_type AS LT FROM all_log_groups WHERE owner = :o AND always = 'ALWAYS'`,
          { o }
        ).catch(() => [])
        for (const r of rows) {
          const k = `${o}.${r.T}`
          if (!logGroups.has(k)) logGroups.set(k, new Set())
          logGroups.get(k)!.add(r.LT)
        }
      }
      const missing: string[] = []
      for (const t of tables) {
        const g = logGroups.get(t.key) ?? new Set()
        const all = db.ALLC === "YES" || g.has("ALL COLUMN LOGGING")
        const pk = db.PK === "YES" || g.has("PRIMARY KEY LOGGING")
        if (t.primaryKey.length ? !(pk || all) : !all) {
          missing.push(`ALTER TABLE ${qualifiedOra(t.namespace, t.name)} ADD SUPPLEMENTAL LOG DATA (${t.primaryKey.length ? "PRIMARY KEY" : "ALL"}) COLUMNS;`)
        }
      }
      out.push({
        key: "supplemental_tables",
        label: "Supplemental logging per tabel",
        ok: missing.length === 0,
        severity: "error",
        detail: missing.length
          ? `${missing.length} tabel belum mencatat kolom kunci di redo (tabel tanpa primary key butuh ALL COLUMNS)`
          : "Semua tabel mencatat kolom kunci (atau semua kolom) di redo",
        fix: missing.length ? missing.join("\n") : undefined,
      })
    }
    const privs = new Set(
      (await this.query<{ P: string }>(`SELECT privilege AS P FROM session_privs`).catch(() => [])).map((r) => r.P)
    )
    const roles = new Set((await this.query<{ R: string }>(`SELECT role AS R FROM session_roles`).catch(() => [])).map((r) => r.R))
    const lacking: string[] = []
    if (major >= 12 && !privs.has("LOGMINING")) lacking.push("LOGMINING")
    if (!privs.has("SELECT ANY TRANSACTION")) lacking.push("SELECT ANY TRANSACTION")
    if (!roles.has("SELECT_CATALOG_ROLE") && !privs.has("SELECT ANY DICTIONARY")) lacking.push("SELECT_CATALOG_ROLE")
    const logmnr = await this.query(`SELECT 1 AS X FROM all_procedures WHERE owner = 'SYS' AND object_name = 'DBMS_LOGMNR' AND ROWNUM = 1`).catch(() => [])
    if (!logmnr.length) lacking.push("EXECUTE ON SYS.DBMS_LOGMNR")
    const commonUser = user.startsWith("C##")
    out.push({
      key: "logminer_grants",
      label: "Hak user untuk LogMiner",
      ok: lacking.length === 0,
      severity: "error",
      detail: lacking.length ? `User ${user} belum punya: ${lacking.join(", ")}` : `User ${user} boleh menjalankan LogMiner`,
      fix: lacking.length
        ? lacking.map((p) => `GRANT ${p.startsWith("EXECUTE") ? p : p} TO ${user}${commonUser ? " CONTAINER=ALL" : ""};`).join("\n")
        : undefined,
    })
    // flashback query: snapshot AS OF SCN and re-reading changed rows
    if (tables.length && !privs.has("FLASHBACK ANY TABLE")) {
      const others = tables.filter((t) => t.namespace !== user)
      const granted = new Set(
        (
          await this.query<{ O: string; T: string }>(`SELECT table_schema AS O, table_name AS T FROM all_tab_privs WHERE grantee = :u AND privilege = 'FLASHBACK'`, {
            u: user,
          }).catch(() => [])
        ).map((r) => `${r.O}.${r.T}`)
      )
      const need = others.filter((t) => !granted.has(t.key))
      out.push({
        key: "flashback",
        label: "Hak FLASHBACK pada tabel sumber",
        ok: need.length === 0,
        severity: "error",
        detail: need.length
          ? `Snapshot konsisten (AS OF SCN) dan pembacaan ulang baris saat CDC butuh hak FLASHBACK pada ${need.length} tabel`
          : "User boleh membaca tabel sumber AS OF SCN",
        fix: need.length ? need.map((t) => `GRANT SELECT, FLASHBACK ON ${qualifiedOra(t.namespace, t.name)} TO ${user};`).join("\n") : undefined,
      })
    }
    if (iot.length) {
      out.push({
        key: "iot",
        label: "Tabel index-organized (IOT)",
        ok: false,
        severity: "error",
        detail: `CDC membaca ulang baris per ROWID; tabel IOT tidak punya ROWID fisik: ${iot.map((t) => t.key).join(", ")}. Pakai mode Snapshot sekali untuk tabel ini.`,
      })
    }
    if (db.CDB === "YES") {
      const cdbService = String(this.cfg.options.cdbService ?? "").trim()
      let detail = cdbService ? `LogMiner dijalankan di CDB$ROOT lewat service ${cdbService}` : "Database ini multitenant (CDB): isi CDB service di opsi koneksi"
      let ok = !!cdbService
      if (cdbService) {
        try {
          const conn = await openOracle(this.cfg, cdbService)
          try {
            const r = await conn.execute<{ C: string }>(`SELECT SYS_CONTEXT('USERENV', 'CON_NAME') AS C FROM dual`, [], QUERY_OPTS)
            const con = r.rows?.[0]?.C
            ok = con === "CDB$ROOT"
            detail = ok ? `LogMiner dijalankan di CDB$ROOT lewat service ${cdbService}` : `Service ${cdbService} membuka ${con}, bukan CDB$ROOT`
          } finally {
            await conn.close()
          }
        } catch (err) {
          ok = false
          detail = `Tidak bisa masuk ke CDB service ${cdbService}: ${(err as Error).message}`
        }
      }
      out.push({
        key: "cdb",
        label: "Koneksi ke CDB$ROOT untuk LogMiner",
        ok,
        severity: "error",
        detail,
        fix: ok
          ? undefined
          : `User CDC harus user umum (C##...) yang boleh masuk ke CDB$ROOT, misalnya:\nCREATE USER C##RM_CDC IDENTIFIED BY "<password>" CONTAINER=ALL;\nGRANT CREATE SESSION, SET CONTAINER, LOGMINING, SELECT ANY TRANSACTION, SELECT_CATALOG_ROLE TO C##RM_CDC CONTAINER=ALL;\nGRANT EXECUTE ON SYS.DBMS_LOGMNR TO C##RM_CDC CONTAINER=ALL;`,
      })
    }
    const redo = await this.query<{ MB: string; N: string }>(`SELECT TO_CHAR(MIN(bytes) / 1048576) AS MB, TO_CHAR(COUNT(*)) AS N FROM v$log`).catch(() => [])
    if (redo.length) {
      const mb = Number(redo[0].MB)
      out.push({
        key: "redo_size",
        label: "Ukuran redo log",
        ok: mb >= 100,
        severity: "warning",
        detail: `${redo[0].N} grup redo, terkecil ${Math.round(mb)} MB. Redo kecil membuat log sering berganti; LogMiner tetap bisa membaca arsipnya, tetapi lebih lambat.`,
      })
    }
    out.push({
      key: "archive_retention",
      label: "Retensi archived log",
      ok: true,
      severity: "info",
      detail:
        "CDC membaca archived log sejak checkpoint job. Archived log dihapus oleh kebijakan RMAN/DBA, bukan oleh aplikasi ini: job yang berhenti lebih lama dari retensi arsip harus snapshot ulang.",
    })
    out.push({
      key: "flush_table",
      label: "Tabel flush redo (disarankan)",
      ok: true,
      severity: "info",
      detail:
        "Sebelum tiap putaran LogMiner, CDC menulis satu baris ke <user CDC>.RM_FLUSH di CDB$ROOT agar redo terbaru sudah tertulis ke disk. Tanpa tabel itu CDC menunggu ±3 detik lebih lama.",
      fix: `CREATE TABLE ${commonUser ? user : "<user CDC>"}.RM_FLUSH (ID NUMBER PRIMARY KEY, SCN NUMBER);\nINSERT INTO ${commonUser ? user : "<user CDC>"}.RM_FLUSH VALUES (1, 0);\nCOMMIT;`,
    })
    return out
  }

  async planChunks(table: TableSchema, keyColumns: string[], parallelism: number): Promise<ChunkState[]> {
    const whole: ChunkState = { id: "c0", lower: null, upper: null, lastKey: null, done: false, rowsRead: 0 }
    if (parallelism <= 1 || keyColumns.length === 0) return [whole]
    const first = table.columns.find((c) => c.name === keyColumns[0])
    if (!first || !["int16", "int32", "int64"].includes(first.type)) return [whole]
    const col = quoteOra(first.name)
    const [r] = await this.query<{ LO: string | null; HI: string | null }>(
      `SELECT TO_CHAR(MIN(${col})) AS LO, TO_CHAR(MAX(${col})) AS HI FROM ${qualifiedOra(table.namespace, table.name)}`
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

  /** Current SCN: V$DATABASE (SELECT_CATALOG_ROLE), else DBMS_FLASHBACK; null when neither is allowed. */
  async currentScn(conn?: Conn): Promise<string | null> {
    const run = async (c: Conn) => {
      try {
        const r = await c.execute<{ S: string }>(`SELECT TO_CHAR(current_scn) AS S FROM v$database`, [], QUERY_OPTS)
        return r.rows?.[0]?.S ?? null
      } catch {
        try {
          const r = await c.execute<{ S: string }>(`SELECT TO_CHAR(DBMS_FLASHBACK.GET_SYSTEM_CHANGE_NUMBER) AS S FROM dual`, [], QUERY_OPTS)
          return r.rows?.[0]?.S ?? null
        } catch {
          return null
        }
      }
    }
    return conn ? run(conn) : this.withConn(run)
  }

  /**
   * AS OF SCN is refused (ORA-01466) for an SCN that maps to the same few seconds as the table's last DDL (SCN-to-time
   * granularity ~3 s). A table created/altered (also ADD SUPPLEMENTAL LOG) just before the job starts would fail its
   * snapshot: wait until the DDL is 6 s old before taking the snapshot SCN.
   */
  private async waitAfterDdl(table: TableSchema) {
    try {
      const [r] = await this.query<{ AGE: string | null }>(
        `SELECT TO_CHAR(ROUND((SYSDATE - last_ddl_time) * 86400)) AS AGE FROM all_objects WHERE owner = :o AND object_name = :t AND object_type = 'TABLE'`,
        { o: table.namespace, t: table.name }
      )
      const age = r?.AGE === null || r?.AGE === undefined ? null : Number(r.AGE)
      if (age !== null && age >= 0 && age < 6) await new Promise((res) => setTimeout(res, (6 - age) * 1000))
    } catch {
      // no access to ALL_OBJECTS: the snapshot reports ORA-01466 itself
    }
  }

  async openTableReader(table: TableSchema, keyColumns: string[], opts: { consistent: boolean; readers: number }): Promise<TableReader> {
    const pool = await this.getReaderPool()
    const ref = qualifiedOra(table.namespace, table.name)
    let scn: string | null = null
    if (opts.consistent) {
      await this.waitAfterDdl(table)
      scn = await this.currentScn()
      if (scn === null) {
        throw new Error(
          "Snapshot konsisten butuh SCN saat ini: beri user hak membaca V$DATABASE (GRANT SELECT_CATALOG_ROLE) atau EXECUTE ON DBMS_FLASHBACK"
        )
      }
    }
    const asOf = scn ? ` AS OF SCN TO_NUMBER('${scn}')` : ""
    // the number of readers is enforced by a semaphore: each chunk reads on its own pooled connection
    const count = Math.max(1, Math.min(opts.readers, this.poolLimit))
    let active = 0
    const waiters: (() => void)[] = []
    const acquire = async () => {
      if (active < count) {
        active++
        return
      }
      await new Promise<void>((r) => waiters.push(r))
    }
    const release = () => {
      const w = waiters.shift()
      if (w) w()
      else active--
    }
    const cols = oracleSelectList(table.columns)
    const keyCols = keyColumns.map((k) => table.columns.find((c) => c.name === k))
    // the table's columns, not the select list's aliases: DATE/TIMESTAMP keys are selected as text (TO_CHAR) under their
    // own name, and text order is not time order for TIMESTAMP WITH TIME ZONE (offsets), so the keyset could skip rows
    const order = keyColumns.map((k) => `t.${quoteOra(k)}`).join(", ")

    return {
      point: scn ? { scn, snapshot: 1 } : null,
      readChunk: async (chunk, batchSize, onBatch, signal) => {
        await acquire()
        const conn = await pool.getConnection()
        const abort = () => void conn.break().catch(() => {})
        signal.addEventListener("abort", abort)
        try {
          if (keyColumns.length === 0) {
            await streamQuery(conn, `SELECT ${cols} FROM ${ref}${asOf}`, [], batchSize, signal, async (rows) => {
              await onBatch(
                rows.map((r) => canonicalOracleRow(r, table)),
                null
              )
            })
            return
          }
          let last = chunk.lastKey
          const first = quoteOra(keyColumns[0])
          const budget = new RowBudget(batchSize)
          for (;;) {
            if (signal.aborted) throw new Error("dibatalkan")
            const limit = budget.next
            const binds: unknown[] = []
            const conds: string[] = []
            if (chunk.lower !== null) {
              binds.push(String(chunk.lower))
              conds.push(`${first} >= TO_NUMBER(:${binds.length})`)
            }
            if (chunk.upper !== null) {
              binds.push(String(chunk.upper))
              conds.push(`${first} < TO_NUMBER(:${binds.length})`)
            }
            if (last) conds.push(keysetCondition(keyColumns, keyCols, last, binds))
            const where = conds.length ? ` WHERE ${conds.join(" AND ")}` : ""
            const res = await conn.execute<Row>(
              `SELECT ${cols} FROM ${ref}${asOf} t${where} ORDER BY ${order} FETCH FIRST ${limit} ROWS ONLY`,
              binds as oracledb.BindParameters,
              QUERY_OPTS
            )
            const rows = res.rows ?? []
            if (!rows.length) break
            budget.observe(rows)
            const canon = rows.map((r) => canonicalOracleRow(r, table))
            const lastRow = canon[canon.length - 1]
            last = keyColumns.map((k) => lastRow[k])
            await onBatch(canon, last)
            if (rows.length < limit) break
          }
        } catch (err) {
          throw explainSnapshotError(err)
        } finally {
          signal.removeEventListener("abort", abort)
          await conn.close().catch(() => {})
          release()
        }
      },
      close: async () => {},
    }
  }

  async readByKeys(table: TableSchema | TargetTablePlan, keyColumns: string[], keys: unknown[][]): Promise<Row[]> {
    if (!keys.length) return []
    const schema = (table as TableSchema).namespace || (table as TargetTablePlan).namespace || (await this.currentSchema())
    const isPlan = !("estimatedRows" in table)
    const t: TableSchema = isPlan ? { ...tableFromPlan(table as TargetTablePlan), namespace: schema } : (table as TableSchema)
    const keyCols = keyColumns.map((k) => t.columns.find((c) => c.name === k))
    const out: Row[] = []
    const perStmt = Math.max(1, Math.floor(ORACLE_IN_LIMIT / Math.max(1, keyColumns.length)))
    for (let i = 0; i < keys.length; i += perStmt) {
      const part = keys.slice(i, i + perStmt)
      const binds: unknown[] = []
      // keys holding NULL ('' in Oracle) cannot match with =; they are looked up one by one with IS NULL
      const conds = part.map(
        (k) =>
          `(${keyColumns
            .map((c, j) => {
              const v = toOracleBind(k[j], keyCols[j]?.type)
              if (v === null || v === "") return `${quoteOra(c)} IS NULL`
              binds.push(v)
              return `${quoteOra(c)} = ${oracleBindExpr(`:${binds.length}`, keyCols[j]?.type, keyCols[j]?.sourceType)}`
            })
            .join(" AND ")})`
      )
      const rows = await this.query(
        `SELECT ${oracleSelectList(t.columns)} FROM ${qualifiedOra(schema, t.name)} WHERE ${conds.join(" OR ")}`,
        binds as oracledb.BindParameters
      )
      out.push(...rows)
    }
    return out.map((r) => canonicalOracleRow(r, t))
  }

  async prepareCdc(ctx: { jobSeq: number; jobKey: string; tables: TableSchema[]; resources: CdcResources }) {
    // Mining starts at the start of the oldest transaction still open (its earlier changes are in redo before the
    // current SCN and would otherwise be missed when it commits); only commits after the current SCN are applied
    // (commitScn), the earlier ones are in the snapshot.
    const { scn, from } = await this.withConn(async (c) => {
      const r = await c.execute<{ S: string; T: string | null }>(
        `SELECT TO_CHAR(current_scn) AS S, (SELECT TO_CHAR(MIN(start_scn)) FROM v$transaction) AS T FROM v$database`,
        [],
        QUERY_OPTS
      )
      const now = r.rows![0].S
      const open = r.rows![0].T
      return { scn: now, from: open !== null && BigInt(open) < BigInt(now) ? open : now }
    })
    const [pdb] = await this.query<{ C: string; CDB: string }>(
      `SELECT SYS_CONTEXT('USERENV', 'CON_NAME') AS C, (SELECT cdb FROM v$database) AS CDB FROM dual`
    )
    const resources: CdcResources = { ...ctx.resources, pdb: pdb.CDB === "YES" ? pdb.C : null }
    return { start: { scn: from, commitScn: scn, xids: [] } as CdcPosition, resources }
  }

  async streamChanges(ctx: {
    from: CdcPosition
    tables: TableSchema[]
    resources: CdcResources
    onTransaction: (tx: CdcTransaction) => Promise<void>
    onIdle?: (info: { position?: CdcPosition }) => void
    exactTables?: string[]
  }): Promise<CdcStream> {
    return startOracleStream({
      exactTables: ctx.exactTables,
      cfg: this.cfg,
      connector: this,
      from: ctx.from,
      tables: ctx.tables,
      pdb: (ctx.resources.pdb as string | null | undefined) ?? null,
      onTransaction: ctx.onTransaction,
      onIdle: ctx.onIdle,
    })
  }

  async cdcBacklog(ctx: { resources: CdcResources; read: CdcPosition | null; applied: CdcPosition | null }): Promise<CdcBacklog> {
    return oracleCdcBacklog(this, ctx)
  }

  describePosition(p: CdcPosition | SnapshotPoint | null | undefined): string {
    return describeScn(p)
  }

  async cleanupCdc(): Promise<void> {
    // Nothing is created on the server for a job: LogMiner sessions end with their connection.
  }

  comparePoints(a: SnapshotPoint, b: SnapshotPoint): number {
    return compareOraclePoints(a, b)
  }

  // ------------------------------------------------------------------ target

  /**
   * TableIdentity (see connectors/types.ts): the container database id (a cloned PDB gets a new one) and the unique
   * database name, then the table's object_id.
   */
  async tableIdentity(ref: { namespace?: string; name: string }): Promise<string | null> {
    const owner = ref.namespace || (await this.currentSchema())
    const [r] = await this.query<{ DBID: string; UNQ: string; OID: number | null }>(
      `SELECT SYS_CONTEXT('USERENV', 'CON_DBID') AS DBID, SYS_CONTEXT('USERENV', 'DB_UNIQUE_NAME') AS UNQ,
              (SELECT MIN(object_id) FROM all_objects WHERE owner = :o AND object_name = :n AND object_type = 'TABLE') AS OID
         FROM dual`,
      { o: owner, n: ref.name }
    )
    return r?.OID ? `ora:${r.DBID}:${r.UNQ}:${r.OID}` : null
  }

  nativeTypeFor(col: { type: CanonicalType; length?: number; precision?: number; scale?: number; isKey: boolean }) {
    return canonicalToOracle(col)
  }

  private async schemaOf(plan: TargetTablePlan): Promise<string> {
    return plan.namespace || (await this.currentSchema())
  }

  private columnDdl(c: TargetColumn, isKey: boolean): string {
    // Oracle stores '' as NULL: text columns outside the key accept NULL so empty strings from other databases fit
    const textual = ["string", "text", "json", "array", "document", "uuid", "objectid", "time"].includes(c.type)
    const nullable = c.nullable || (textual && !isKey)
    let check = ""
    if (c.type === "boolean" && /^NUMBER\(1\)$/i.test(c.nativeType)) check = ` CHECK (${quoteOra(c.name)} IN (0, 1))`
    if (["json", "array", "document"].includes(c.type) && /^CLOB$/i.test(c.nativeType)) check = ` CHECK (${quoteOra(c.name)} IS JSON)`
    return `${quoteOra(c.name)} ${c.nativeType}${nullable ? "" : " NOT NULL"}${check}`
  }

  private createSql(plan: TargetTablePlan, schema: string): string[] {
    const ref = qualifiedOra(schema, plan.name)
    const key = new Set(plan.primaryKey)
    const defs = plan.columns.map((c) => this.columnDdl(c, key.has(c.name)))
    if (plan.primaryKey.length) defs.push(`PRIMARY KEY (${plan.primaryKey.map(quoteOra).join(", ")})`)
    const out = [`CREATE TABLE ${ref} (\n  ${defs.join(",\n  ")}\n)`]
    for (const idx of plan.indexes) {
      const name = indexName(plan.name, idx.name)
      out.push(`CREATE ${idx.unique ? "UNIQUE " : ""}INDEX ${qualifiedOra(schema, name)} ON ${ref} (${idx.fields.map(quoteOra).join(", ")})`)
    }
    return out
  }

  async describeEnsure(plans: TargetTablePlan[]): Promise<string[]> {
    const out: string[] = []
    for (const plan of plans) {
      const schema = await this.schemaOf(plan)
      const ref = qualifiedOra(schema, plan.name)
      if (plan.action === "recreate") out.push(`DROP TABLE ${ref} PURGE`)
      out.push(...this.createSql(plan, schema).map((s) => (s.startsWith("CREATE TABLE") ? `${s}  -- bila belum ada` : s)))
      if (plan.action === "truncate") out.push(`TRUNCATE TABLE ${ref}`)
    }
    return out
  }

  private async tableExists(conn: Conn, schema: string, name: string): Promise<boolean> {
    const r = await conn.execute(`SELECT 1 FROM all_tables WHERE owner = :o AND table_name = :t`, { o: schema, t: name }, QUERY_OPTS)
    return (r.rows?.length ?? 0) > 0
  }

  async ensureTables(plans: TargetTablePlan[]): Promise<void> {
    await this.withConn(async (conn) => {
      for (const plan of plans) {
        this.targetPlans.set(plan.id, plan)
        const schema = await this.schemaOf(plan)
        if (!(await this.tableExists(conn, schema, plan.name))) {
          const [create, ...indexes] = this.createSql(plan, schema)
          try {
            await conn.execute(create)
          } catch (err) {
            // created meanwhile by another worker
            if (!/ORA-00955/.test((err as Error).message)) throw err
          }
          for (const sql of indexes) await conn.execute(sql).catch((err: Error) => {
            if (!/ORA-00955|ORA-01408/.test(err.message)) throw err
          })
          continue
        }
        const r = await conn.execute<{ C: string }>(`SELECT column_name AS C FROM all_tab_columns WHERE owner = :o AND table_name = :t`, { o: schema, t: plan.name }, QUERY_OPTS)
        const existing = new Set((r.rows ?? []).map((x) => x.C))
        for (const c of plan.columns) {
          if (!existing.has(c.name)) await conn.execute(`ALTER TABLE ${qualifiedOra(schema, plan.name)} ADD (${quoteOra(c.name)} ${c.nativeType})`)
        }
      }
    })
  }

  async targetIds(plans: TargetTablePlan[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {}
    await this.withConn(async (conn) => {
      for (const p of plans) out[p.id] = (await this.tableExists(conn, await this.schemaOf(p), p.name)) ? "ada" : null
    })
    return out
  }

  async alterColumnTypes(plan: TargetTablePlan, columns: TargetColumn[]): Promise<void> {
    const schema = await this.schemaOf(plan)
    await this.withConn(async (conn) => {
      for (const c of columns) await conn.execute(`ALTER TABLE ${qualifiedOra(schema, plan.name)} MODIFY (${quoteOra(c.name)} ${c.nativeType})`)
    })
  }

  registerPlans(plans: TargetTablePlan[]) {
    for (const p of plans) this.targetPlans.set(p.id, p)
  }

  async advanceSequences(plan: TargetTablePlan): Promise<string[]> {
    const schema = await this.schemaOf(plan)
    const ref = qualifiedOra(schema, plan.name)
    const cols = await this.query<{ C: string; S: string; N: string; ON_NULL: string }>(
      `SELECT i.column_name AS C, i.sequence_name AS S, TO_CHAR(q.last_number) AS N, c.default_on_null AS ON_NULL
         FROM all_tab_identity_cols i
         JOIN all_sequences q ON q.sequence_owner = i.owner AND q.sequence_name = i.sequence_name
         JOIN all_tab_columns c ON c.owner = i.owner AND c.table_name = i.table_name AND c.column_name = i.column_name
        WHERE i.owner = :1 AND i.table_name = :2 AND i.generation_type = 'BY DEFAULT'`,
      [schema, plan.name]
    ).catch(() => [])
    const out: string[] = []
    for (const c of cols) {
      const [m] = await this.query<{ M: string | null }>(`SELECT TO_CHAR(MAX(${quoteOra(c.C)})) AS M FROM ${ref}`)
      // last_number is the next value the sequence hands out (or beyond it, with its cache): only behind is moved
      if (m?.M == null || BigInt(m.M) < BigInt(c.N)) continue
      await this.query(`ALTER TABLE ${ref} MODIFY (${quoteOra(c.C)} GENERATED BY DEFAULT${c.ON_NULL === "YES" ? " ON NULL" : ""} AS IDENTITY (START WITH LIMIT VALUE))`)
      out.push(`Identity ${plan.name}.${c.C} dimajukan melewati ${m.M}`)
    }
    return out
  }

  /** Every foreign key in the target database pointing at the given tables (plan ids), including from tables outside the job. */
  async targetReferencingTables(plans: TargetTablePlan[]): Promise<{ parent: string; child: string }[]> {
    const rows = await this.query<FkRow>(
      `SELECT c.owner AS "cs", c.table_name AS "ct", r.owner AS "ps", r.table_name AS "pt"
         FROM all_constraints c JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
        WHERE c.constraint_type = 'R' AND r.table_name IN (${plans.map((_, i) => `:${i + 1}`).join(", ")})`,
      plans.map((p) => p.name)
    )
    return referencingTables(rows, plans, await this.currentSchema())
  }

  async targetForeignKeys(plans: TargetTablePlan[]): Promise<{ child: string; parent: string }[]> {
    const DEFAULT = await this.currentSchema()
    const rows = await this.query<{ cs: string; ct: string; ps: string; pt: string }>(
      `SELECT c.owner AS "cs", c.table_name AS "ct", r.owner AS "ps", r.table_name AS "pt"
         FROM all_constraints c JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
        WHERE c.constraint_type = 'R' AND c.table_name IN (${plans.map((_, i) => `:${i + 1}`).join(", ")})`,
      plans.map((p) => p.name)
    )
    .catch(() => [] as { cs: string; ct: string; ps: string; pt: string }[])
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
    const ref = qualifiedOra(schema, plan.name)
    await this.withConn(async (conn) => {
      if (plan.action === "recreate") {
        await conn.execute(`DROP TABLE ${ref} PURGE`).catch((err: Error) => {
          if (!/ORA-00942/.test(err.message)) throw err
        })
        for (const sql of this.createSql(plan, schema)) await conn.execute(sql)
        return
      }
      await conn.execute(`TRUNCATE TABLE ${ref}`)
    })
  }

  async deleteOlderThan(plan: TargetTablePlan, column: string, cutoff: Date): Promise<number> {
    const ref = qualifiedOra(await this.schemaOf(plan), plan.name)
    return this.withConn(async (conn) => {
      const r = await conn.execute(`DELETE FROM ${ref} WHERE ${quoteOra(column)} < :c`, { c: cutoff }, { autoCommit: true })
      return r.rowsAffected ?? 0
    })
  }

  async listSqlObjects(): Promise<SqlObject[]> {
    const out: SqlObject[] = []
    const kinds: Record<string, SqlObject["kind"]> = { VIEW: "view", "MATERIALIZED VIEW": "materialized_view", PROCEDURE: "procedure", FUNCTION: "function", PACKAGE: "package" }
    for (const schema of await this.schemas()) {
      const rows = await this.query<{ T: string; N: string }>(
        `SELECT object_type AS T, object_name AS N FROM all_objects
          WHERE owner = :o AND object_type IN ('VIEW', 'MATERIALIZED VIEW', 'PROCEDURE', 'FUNCTION', 'PACKAGE') ORDER BY object_name`,
        { o: schema }
      )
      for (const r of rows) out.push({ id: JSON.stringify([schema, r.T, r.N]), kind: kinds[r.T], namespace: schema, name: r.N })
    }
    return out
  }

  async sqlObjectDefinition(obj: SqlObject): Promise<string | null> {
    let parts: unknown
    try {
      parts = JSON.parse(obj.id)
    } catch {
      return null
    }
    if (!Array.isArray(parts) || parts.length !== 3 || !parts.every((x) => typeof x === "string")) return null
    const [owner, type, name] = parts as string[]
    if (!name || !["VIEW", "MATERIALIZED VIEW", "PROCEDURE", "FUNCTION", "PACKAGE"].includes(type)) return null
    try {
      const rows = await this.query<{ D: string }>(`SELECT DBMS_METADATA.GET_DDL(:t, :n, :o) AS D FROM dual`, {
        t: type.replace(" ", "_"),
        n: name,
        o: owner,
      })
      return rows[0]?.D?.trim() ?? null
    } catch (err) {
      if (/ORA-31603/.test((err as Error).message)) return null
      throw err
    }
  }

  async swapShadow(plan: TargetTablePlan, shadow: TargetTablePlan): Promise<void> {
    const schema = await this.schemaOf(plan)
    const old = `${plan.name}__rm_old`.slice(0, 128)
    await this.withConn(async (conn) => {
      await conn.execute(`DROP TABLE ${qualifiedOra(schema, old)} PURGE`).catch(() => {})
      // Oracle has no multi-table atomic rename: the table is missing for the instant between the two renames
      await conn.execute(`ALTER TABLE ${qualifiedOra(schema, plan.name)} RENAME TO ${quoteOra(old)}`)
      await conn.execute(`ALTER TABLE ${qualifiedOra(shadow.namespace || schema, shadow.name)} RENAME TO ${quoteOra(plan.name)}`)
      await conn.execute(`DROP TABLE ${qualifiedOra(schema, old)} PURGE`)
    })
  }

  private planFor(tableId: string): TargetTablePlan {
    const plan = this.targetPlans.get(tableId)
    if (!plan) throw new Error(`Tabel target ${tableId} belum disiapkan`)
    return plan
  }

  async write(ops: WriteOp[]): Promise<void> {
    if (!ops.length) return
    const conn = await (await this.getPool()).getConnection()
    try {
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
          if (op.kind === "upsert") await this.execUpsert(conn, op.table, group, op.keyColumns)
          else await this.execInsert(conn, op.table, group)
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
          await this.execDelete(conn, op.table, keys)
          i = j
          continue
        }
        if (op.kind === "deleteMatch") await this.execDeleteMatch(conn, op.table, op.row)
        else if (op.kind === "replaceChildren") {
          await this.execDelete(conn, op.table, [op.parentKey])
          if (op.rows.length) await this.execInsert(conn, op.table, op.rows)
        } else if (op.kind === "deleteChildren") await this.execDelete(conn, op.table, [op.parentKey])
        else throw new Error(`Operasi ${op.kind} tidak didukung untuk target Oracle`)
        i++
      }
      await conn.commit()
    } catch (err) {
      await conn.rollback().catch(() => {})
      throw err
    } finally {
      await conn.close().catch(() => {})
    }
  }

  private column(plan: TargetTablePlan, name: string): TargetColumn | undefined {
    return plan.columns.find((c) => c.name === name)
  }

  /** bindDefs for executeMany: explicit types so NULL-only columns and long texts bind correctly. */
  private bindDefs(plan: TargetTablePlan, cols: string[], rows: unknown[][], smallLobs = false): oracledb.BindDefinition[] {
    return cols.map((name, j) => {
      const col = this.column(plan, name)
      const lob = oracleLobKind(col?.nativeType)
      if (lob && smallLobs) {
        // fits VARCHAR2/RAW in SQL: Oracle converts to the LOB itself, without one temporary LOB (round trip) per value
        const max = rows.reduce<number>((m, r) => Math.max(m, r[j] === null || r[j] === undefined ? 0 : Buffer.isBuffer(r[j]) ? (r[j] as Buffer).length : Buffer.byteLength(String(r[j]))), 1)
        return lob === "clob" ? { type: oracledb.STRING, maxSize: max } : { type: oracledb.BUFFER, maxSize: max }
      }
      if (lob === "clob") return { type: oracledb.DB_TYPE_CLOB }
      if (lob === "blob") return { type: oracledb.DB_TYPE_BLOB }
      const t = col?.type
      if (t === "float32" || t === "float64") return { type: oracledb.DB_TYPE_BINARY_DOUBLE }
      if (t === "int16" || t === "int32" || t === "boolean") return { type: oracledb.NUMBER }
      if (t === "binary") {
        const max = rows.reduce<number>((m, r) => Math.max(m, Buffer.isBuffer(r[j]) ? (r[j] as Buffer).length : 0), 1)
        return { type: oracledb.BUFFER, maxSize: max }
      }
      const max = rows.reduce<number>((m, r) => Math.max(m, r[j] === null || r[j] === undefined ? 0 : Buffer.byteLength(String(r[j]))), 1)
      return { type: oracledb.STRING, maxSize: max }
    })
  }

  /** executeMany, binding small LOB values as text/bytes and only rows with large LOB values as real LOBs (slow). */
  private async runMany(conn: Conn, sql: string, plan: TargetTablePlan, cols: string[], binds: unknown[][]) {
    const lobs = cols.map((c, j) => [j, oracleLobKind(this.column(plan, c)?.nativeType)] as const).filter(([, k]) => k)
    if (!lobs.length) return executeManyChunked(conn, sql, binds, this.bindDefs(plan, cols, binds))
    const fits = (r: unknown[]) =>
      lobs.every(([j, k]) => r[j] === null || r[j] === undefined || (k === "clob" ? Buffer.byteLength(String(r[j])) <= 4000 : Buffer.isBuffer(r[j]) && (r[j] as Buffer).length <= 2000))
    const small = binds.filter(fits)
    const large = binds.filter((r) => !fits(r))
    if (small.length) await executeManyChunked(conn, sql, small, this.bindDefs(plan, cols, small, true))
    if (large.length) await executeManyChunked(conn, sql, large, this.bindDefs(plan, cols, large))
  }

  private async execInsert(conn: Conn, tableId: string, rows: Row[]) {
    if (!rows.length) return
    const plan = this.planFor(tableId)
    const schema = await this.schemaOf(plan)
    const cols = Object.keys(rows[0]).filter((k) => rows[0][k] !== undefined)
    const binds = rows.map((r) => cols.map((c) => toOracleBind(r[c], this.column(plan, c)?.type)))
    const values = cols.map((c, j) => oracleBindExpr(`:${j + 1}`, this.column(plan, c)?.type, this.column(plan, c)?.nativeType))
    const sql = `INSERT INTO ${qualifiedOra(schema, plan.name)} (${cols.map(quoteOra).join(", ")}) VALUES (${values.join(", ")})`
    await this.runMany(conn, sql, plan, cols, binds)
  }

  private async execUpsert(conn: Conn, tableId: string, rows: Row[], keyColumns: string[]) {
    if (!rows.length) return
    const plan = this.planFor(tableId)
    const schema = await this.schemaOf(plan)
    const byKey = new Map<string, Row>()
    for (const r of rows) byKey.set(keyColumns.map((k) => normalizeForCompare(r[k])).join("\u0001"), r)
    const unique = [...byKey.values()]
    const cols = Object.keys(unique[0]).filter((k) => unique[0][k] !== undefined)
    const updateCols = cols.filter((c) => !keyColumns.includes(c))
    const binds = unique.map((r) => cols.map((c) => toOracleBind(r[c], this.column(plan, c)?.type)))
    const src = cols.map((c, j) => `${oracleBindExpr(`:${j + 1}`, this.column(plan, c)?.type, this.column(plan, c)?.nativeType)} AS ${quoteOra(c)}`).join(", ")
    // MERGE matches on the key only: a conflict on another unique index fails (→ error record) instead of
    // overwriting a different row
    const sql =
      `MERGE INTO ${qualifiedOra(schema, plan.name)} d USING (SELECT ${src} FROM dual) s ON (${keyColumns.map((k) => `d.${quoteOra(k)} = s.${quoteOra(k)}`).join(" AND ")})` +
      (updateCols.length ? ` WHEN MATCHED THEN UPDATE SET ${updateCols.map((c) => `d.${quoteOra(c)} = s.${quoteOra(c)}`).join(", ")}` : "") +
      ` WHEN NOT MATCHED THEN INSERT (${cols.map(quoteOra).join(", ")}) VALUES (${cols.map((c) => `s.${quoteOra(c)}`).join(", ")})`
    await this.runMany(conn, sql, plan, cols, binds)
  }

  private async execDelete(conn: Conn, tableId: string, keys: Row[]) {
    if (!keys.length) return
    const plan = this.planFor(tableId)
    const schema = await this.schemaOf(plan)
    const cols = Object.keys(keys[0])
    const binds = keys.map((k) => cols.map((c) => toOracleBind(k[c], this.column(plan, c)?.type)))
    // NULL-safe: a key read back as NULL ('' in Oracle) still matches. Named binds: each one is used twice.
    const conds = cols.map((c, j) => {
      const e = oracleBindExpr(`:k${j}`, this.column(plan, c)?.type, this.column(plan, c)?.nativeType)
      return `(${quoteOra(c)} = ${e} OR (${quoteOra(c)} IS NULL AND :k${j} IS NULL))`
    })
    const sql = `DELETE FROM ${qualifiedOra(schema, plan.name)} WHERE ${conds.join(" AND ")}`
    const defs = this.bindDefs(plan, cols, binds)
    const named = binds.map((r) => Object.fromEntries(r.map((v, j) => [`k${j}`, v])))
    const namedDefs = Object.fromEntries(defs.map((d, j) => [`k${j}`, d]))
    for (let i = 0; i < named.length; i += 2000) {
      await conn.executeMany(sql, named.slice(i, i + 2000) as oracledb.BindParameters[], { autoCommit: false, bindDefs: namedDefs })
    }
  }

  private async execDeleteMatch(conn: Conn, tableId: string, row: Row) {
    const plan = this.planFor(tableId)
    const schema = await this.schemaOf(plan)
    const binds: Record<string, unknown> = {}
    const conds: string[] = []
    let n = 0
    for (const c of Object.keys(row)) {
      if (row[c] === undefined) continue
      const col = this.column(plan, c)
      const v = toOracleBind(row[c], col?.type)
      if (v === null || v === "") {
        conds.push(`${quoteOra(c)} IS NULL`)
        continue
      }
      const name = `b${n++}`
      const lob = oracleLobKind(col?.nativeType)
      if (lob) {
        binds[name] = { val: v, type: lob === "clob" ? oracledb.DB_TYPE_CLOB : oracledb.DB_TYPE_BLOB }
        conds.push(`DBMS_LOB.COMPARE(${quoteOra(c)}, :${name}) = 0`)
      } else {
        binds[name] = v
        conds.push(`${quoteOra(c)} = ${oracleBindExpr(`:${name}`, col?.type, col?.nativeType)}`)
      }
    }
    await conn.execute(`DELETE FROM ${qualifiedOra(schema, plan.name)} WHERE ${conds.length ? conds.join(" AND ") : "1 = 1"} AND ROWNUM = 1`, binds as oracledb.BindParameters)
  }

  async scanAll(plan: TargetTablePlan, batchSize: number, onBatch: (rows: Row[]) => Promise<void>): Promise<void> {
    const schema = await this.schemaOf(plan)
    const t = { ...tableFromPlan(plan), namespace: schema }
    await this.withConn((conn) =>
      streamQuery(conn, `SELECT ${oracleSelectList(t.columns)} FROM ${qualifiedOra(schema, plan.name)}`, [], batchSize, new AbortController().signal, (rows) =>
        onBatch(rows.map((r) => canonicalOracleRow(r, t)))
      )
    )
  }

  async readTargetByKeys(plan: TargetTablePlan, keyColumns: string[], keys: Row[]): Promise<Row[]> {
    return this.readByKeys(plan, keyColumns, keys.map((k) => keyColumns.map((c) => k[c])))
  }
}

/** "VARCHAR2(40 CHAR)", "NUMBER(12,2)", "TIMESTAMP(6) WITH TIME ZONE": the type as a DBA writes it. */
export function describeOracleType(c: { dataType: string; precision: number | null; scale: number | null; charLength: number | null; charUsed?: string | null; dataLength?: number | null }): string {
  const base = oracleBaseType(c.dataType)
  switch (base) {
    case "NUMBER":
      if (c.precision === null) return c.scale === 0 ? "NUMBER(*,0)" : "NUMBER"
      return c.scale ? `NUMBER(${c.precision},${c.scale})` : `NUMBER(${c.precision})`
    case "FLOAT":
      return c.precision ? `FLOAT(${c.precision})` : "FLOAT"
    case "VARCHAR2":
    case "CHAR":
      return `${base}(${c.charLength ?? c.dataLength}${c.charUsed === "C" ? " CHAR" : " BYTE"})`
    case "NVARCHAR2":
    case "NCHAR":
      return `${base}(${c.charLength ?? c.dataLength})`
    case "RAW":
      return `RAW(${c.dataLength})`
    default:
      return c.dataType
  }
}

function indexName(table: string, idx: string): string {
  const name = `${table}_${idx}`.replace(/[^A-Za-z0-9_$#]/g, "_")
  return name.length <= 128 ? name : name.slice(0, 119) + "_" + Math.abs(hashCode(name)).toString(36).slice(0, 8)
}

function hashCode(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0
  return h
}

function keysetCondition(keyCols: string[], defs: (ColumnDef | undefined)[], last: unknown[], binds: unknown[]): string {
  const ors: string[] = []
  for (let i = 0; i < keyCols.length; i++) {
    const ands: string[] = []
    for (let j = 0; j < i; j++) {
      binds.push(toOracleBind(last[j], defs[j]?.type))
      ands.push(`${quoteOra(keyCols[j])} = ${oracleBindExpr(`:${binds.length}`, defs[j]?.type, defs[j]?.sourceType)}`)
    }
    binds.push(toOracleBind(last[i], defs[i]?.type))
    ands.push(`${quoteOra(keyCols[i])} > ${oracleBindExpr(`:${binds.length}`, defs[i]?.type, defs[i]?.sourceType)}`)
    ors.push(`(${ands.join(" AND ")})`)
  }
  return `(${ors.join(" OR ")})`
}

/** executeMany in slices: a bind array of tens of thousands of LOB rows is held in memory at once otherwise. */
async function executeManyChunked(conn: Conn, sql: string, rows: unknown[][], bindDefs: oracledb.BindDefinition[]) {
  const size = bindDefs.some((d) => d.type === oracledb.DB_TYPE_CLOB || d.type === oracledb.DB_TYPE_BLOB) ? 200 : 2000
  for (let i = 0; i < rows.length; i += size) {
    const part = rows.slice(i, i + size)
    // maxSize of each slice: computed over the whole group already (monotonic upper bound)
    await conn.executeMany(sql, part as oracledb.BindParameters[], { autoCommit: false, bindDefs })
  }
}

/** Streams a query through a result set in batches (tables without a key, target scans). */
async function streamQuery(
  conn: Conn,
  sql: string,
  binds: oracledb.BindParameters,
  batchSize: number,
  signal: AbortSignal,
  onBatch: (rows: Row[]) => Promise<void>
): Promise<void> {
  const res = await conn.execute<Row>(sql, binds, { ...QUERY_OPTS, resultSet: true, fetchArraySize: Math.min(batchSize, 500) })
  const rs = res.resultSet!
  const acc = new RowAccumulator(batchSize)
  try {
    for (;;) {
      if (signal.aborted) throw new Error("dibatalkan")
      const rows = await rs.getRows(Math.min(batchSize, 500))
      if (!rows.length) break
      for (const r of rows) if (acc.push(r)) await onBatch(acc.take())
    }
    if (acc.rows.length) await onBatch(acc.take())
  } finally {
    await rs.close().catch(() => {})
  }
}

/** Snapshot errors with a clear cause for the operator. */
function explainSnapshotError(err: unknown): unknown {
  const msg = (err as Error)?.message ?? ""
  if (/ORA-01555|ORA-08181/.test(msg)) {
    return new Error(
      `${msg.split("\n")[0]} — data undo untuk SCN awal snapshot sudah tidak ada (snapshot terlalu lama untuk UNDO_RETENTION). Naikkan UNDO_RETENTION / ukuran undo tablespace, atau pakai lebih banyak pembaca agar snapshot lebih cepat, lalu ulangi snapshot.`
    )
  }
  if (/ORA-01031/.test(msg)) return new Error(`${msg.split("\n")[0]} — user butuh hak SELECT dan FLASHBACK pada tabel sumber (snapshot AS OF SCN).`)
  // DDL on the table after the snapshot SCN: the old structure can't be read AS OF that SCN (ORA-01466), or a
  // dropped/renamed column no longer exists for the query (ORA-00904). The runner restarts this table's snapshot.
  if (/ORA-01466|ORA-00904/.test(msg)) {
    return new SnapshotSchemaChangedError(
      `${msg.split("\n")[0]} — struktur tabel sumber diubah (DDL) saat snapshot berjalan, sehingga tabel tidak bisa dibaca lagi AS OF SCN awal snapshot.`
    )
  }
  return err
}

/** An Oracle column default as a portable literal, the current time, a random UUID, or other. */
export function classifyOraDefault(def: string): { kind: "literal" | "now" | "uuid" | "other"; literal?: string | number | boolean } {
  const e = def.trim()
  if (/^(SYSDATE|SYSTIMESTAMP|CURRENT_DATE|CURRENT_TIMESTAMP|LOCALTIMESTAMP)(\(\d\))?$/i.test(e)) return { kind: "now" }
  if (/^SYS_GUID\(\)$/i.test(e)) return { kind: "uuid" }
  const str = /^'((?:[^']|'')*)'$/s.exec(e)
  if (str) return { kind: "literal", literal: str[1].replace(/''/g, "'") }
  if (/^-?\d+(\.\d+)?$/.test(e)) return { kind: "literal", literal: Number(e) }
  return { kind: "other" }
}
