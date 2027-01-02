import { KEEPALIVE_MS } from "../keepalive.js"
import { ConnectorClosedError } from "../closed.js"
import type { Socket } from "node:net"
import { WriteWatchdog } from "../write-watchdog.js"
import mysql from "mysql2/promise"
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise"
import type { CanonicalType, ColumnDef, Row, TableSchema } from "../../core/canonical.js"
import { PROBE_ROWS, RowAccumulator, RowBudget } from "../batching.js"
import { PacketTooLargeError, inlinedParamBytes, splitByPacket, statementBudget } from "./packet.js"
import { fitMysqlRow } from "./rowsize.js"
import { SPATIAL_TYPES, mysqlGeometryToText } from "./spatial.js"
import { normalizeForCompare } from "../../core/canonical.js"
import type {
  CascadeRule,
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
import { canonicalMysqlRow, canonicalToMysql, takeZeroDates, mysqlSelectList, mysqlToCanonical, qualifiedMy, quoteId, toMysqlParam } from "./types.js"
import { startMysqlStream } from "./cdc.js"
import { referencingTables, type FkRow } from "../fk.js"

export function mysqlOptions(cfg: ConnectionConfig): mysql.PoolOptions {
  const ssl =
    cfg.options.ssl === "require"
      ? { rejectUnauthorized: false }
      : cfg.options.ssl === "verify"
        ? { rejectUnauthorized: true }
        : undefined
  return {
    host: cfg.host,
    port: cfg.port,
    user: cfg.username ?? undefined,
    password: cfg.password ?? undefined,
    database: cfg.database,
    ssl,
    // MySQL 8 caching_sha2_password needs the server's RSA key for a full login (e.g. right after the server
    // restarts) when the connection has no TLS. mysql2 >= 3.26 refuses to fetch it unless allowed; without this,
    // connections without TLS fail with PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED after every MySQL restart. Keeps the
    // behaviour of mysql2 < 3.26. With TLS the key travels inside the encrypted channel and is not needed.
    allowPublicKeyRetrieval: ssl === undefined,
    dateStrings: true,
    supportBigNumbers: true,
    // JSON columns as text (mysql2 and the binlog decoder), parsed without losing digits (QA Q9)
    jsonStrings: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    timezone: "Z",
    charset: "utf8mb4",
    connectTimeout: 15_000,
    // QA Q12: mysql2 otherwise uses the OS default (often 2 hours) before the first probe
    enableKeepAlive: true,
    keepAliveInitialDelay: KEEPALIVE_MS,
    multipleStatements: false,
    // mysql2's own float parser can be off in the last digit; parse the exact text instead
    typeCast: (field, next) => {
      if (field.type === "DOUBLE" || field.type === "FLOAT") {
        const s = field.string()
        return s === null ? null : Number(s)
      }
      // spatial values as EWKT text, not mysql2's JS objects (QA Q8)
      if (field.type === "GEOMETRY") return mysqlGeometryToText(field.buffer())
      return next()
    },
  }
}

/**
 * A MySQL column default (information_schema.COLUMNS.COLUMN_DEFAULT: the bare value for literals, the expression
 * when EXTRA says DEFAULT_GENERATED) as a portable literal, the current time, a random UUID, or other.
 */
export function classifyMysqlDefault(def: string, expression: boolean, dataType: string): { kind: "literal" | "now" | "uuid" | "other"; literal?: string | number | boolean } {
  const e = def.trim()
  if (/^(CURRENT_TIMESTAMP|now|LOCALTIMESTAMP)(\(\d?\))?$/i.test(e) || /^curdate\(\)$/i.test(e)) return { kind: "now" }
  if (/^uuid\(\)$/i.test(e)) return { kind: "uuid" }
  if (expression) return { kind: "other" }
  if (/^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|bit|year)$/i.test(dataType) && /^-?\d+(\.\d+)?$/.test(e)) return { kind: "literal", literal: Number(e) }
  return { kind: "literal", literal: def }
}

/** Binlog position {file, pos}; files compare by their numeric suffix. */
export function compareBinlog(a: SnapshotPoint, b: SnapshotPoint): number {
  const seq = (f: unknown) => Number(String(f).split(".").pop())
  const fa = seq(a.file)
  const fb = seq(b.file)
  if (fa !== fb) return fa < fb ? -1 : 1
  const pa = Number(a.pos)
  const pb = Number(b.pos)
  return pa < pb ? -1 : pa > pb ? 1 : 0
}

export async function currentBinlogPosition(conn: Pool | PoolConnection): Promise<{ file: string; pos: number }> {
  let rows: RowDataPacket[]
  try {
    ;[rows] = await conn.query<RowDataPacket[]>("SHOW BINARY LOG STATUS")
  } catch {
    ;[rows] = await conn.query<RowDataPacket[]>("SHOW MASTER STATUS")
  }
  if (!rows.length || !rows[0].File) throw new Error("Binary log tidak aktif di server MySQL (log_bin=OFF)")
  return { file: String(rows[0].File), pos: Number(rows[0].Position) }
}

function keysetCondition(keyCols: string[], last: unknown[], values: unknown[], types: (CanonicalType | undefined)[]): string {
  // (a > ?) OR (a = ? AND b > ?) OR ...  — index friendly in MySQL
  const ors: string[] = []
  for (let i = 0; i < keyCols.length; i++) {
    const ands: string[] = []
    for (let j = 0; j < i; j++) {
      values.push(toMysqlParam(last[j], types[j]))
      ands.push(`${quoteId(keyCols[j])} = ?`)
    }
    values.push(toMysqlParam(last[i], types[i]))
    ands.push(`${quoteId(keyCols[i])} > ?`)
    ors.push(`(${ands.join(" AND ")})`)
  }
  return `(${ors.join(" OR ")})`
}

export class MysqlConnector implements SourceConnector, TargetConnector {
  readonly type = "mysql" as const
  private pool: Pool | null = null
  /**
   * Snapshot table readers have a pool of their own. Readers of tables copied in parallel wait for each other's
   * connections (see readerAcquisition); with one shared pool, a table whose readers were open could not get a
   * connection for anything else (counting its rows when the statistics say 0) while the next table held the
   * last free one waiting for more: both waited forever, and the job stayed "running" without copying a row.
   */
  private readerPool: Pool | null = null
  /** Server thread ids of the pool's connections, for cancelRunning. */
  private readonly threads = new Set<number>()
  private readonly targetPlans = new Map<string, TargetTablePlan>()
  /**
   * Table readers take several pool connections each and hold them until closed. Taken one by one by readers
   * of tables copied in parallel, they could each end up with part of the pool and wait for the rest forever
   * (2 tables × (4 readers + 1 control) > 6 connections). Readers therefore take their connections one reader
   * at a time: a reader waiting for connections only waits for readers that already have all of theirs.
   */
  private readerAcquisition: Promise<unknown> = Promise.resolve()

  constructor(private readonly cfg: ConnectionConfig) {}

  private get poolLimit(): number {
    return Math.max(4, (this.cfg.maxParallelReaders ?? 4) + 2)
  }

  private lostListener: ((err: Error) => void) | null = null

  /** Fatal errors of pooled connections (the server closed them); the pool replaces them by itself. */
  onConnectionLost(listener: ((err: Error) => void) | null): void {
    this.lostListener = listener
  }

  private createPool(): Pool {
    const pool = mysql.createPool({
      ...mysqlOptions(this.cfg),
      connectionLimit: this.poolLimit,
      waitForConnections: true,
    })
    // Every session works in UTC so TIMESTAMP values are unambiguous.
    ;(pool as unknown as { pool: { on(ev: string, fn: (c: { query(sql: string): void; threadId: number | null; once(ev: string, fn: () => void): void; on(ev: string, fn: (e: Error) => void): void }) => void): void } }).pool.on(
      "connection",
      (conn) => {
        // a fatal error on a checked-out connection without a listener would be an unhandled 'error' event and
        // kill the process (QA Q4; the PostgreSQL target did): the query in progress still fails and is retried
        conn.on("error", (err) => this.lostListener?.(err))
        conn.query("SET time_zone = '+00:00'")
        const id = conn.threadId
        if (id) {
          this.threads.add(id)
          conn.once("end", () => this.threads.delete(id))
        }
      }
    )
    return pool
  }

  /** Set by close(): pools are not opened again (see closed.ts). */
  private closed = false

  getPool(): Pool {
    if (this.closed) throw new ConnectorClosedError()
    this.pool ??= this.createPool()
    return this.pool
  }

  private getReaderPool(): Pool {
    if (this.closed) throw new ConnectorClosedError()
    this.readerPool ??= this.createPool()
    return this.readerPool
  }

  async close(): Promise<void> {
    this.closed = true
    const pools = [this.pool, this.readerPool]
    this.pool = null
    this.readerPool = null
    this.threads.clear()
    await Promise.all(pools.map((p) => p?.end()))
  }

  async cancelRunning(): Promise<void> {
    if (!this.threads.size) return
    // a separate connection: the pool may be full of the very statements being cancelled
    const conn = await mysql.createConnection({ ...mysqlOptions(this.cfg), connectTimeout: 10_000 })
    conn.on("error", () => {})
    try {
      const [rows] = await conn.query<RowDataPacket[]>(
        `SELECT ID AS id FROM information_schema.PROCESSLIST WHERE ID IN (?) AND COMMAND = 'Query'`,
        [[...this.threads]]
      )
      for (const r of rows) await conn.query(`KILL QUERY ${Number(r.id)}`).catch(() => {})
    } finally {
      await conn.end().catch(() => {})
    }
  }

  get database(): string {
    return this.cfg.database
  }

  // ------------------------------------------------------------------ source

  async test() {
    const started = Date.now()
    const conn = await mysql.createConnection(mysqlOptions(this.cfg))
    conn.on("error", () => {})
    try {
      const [rows] = await conn.query<RowDataPacket[]>("SELECT VERSION() AS v")
      return { version: `MySQL ${rows[0].v}`, latencyMs: Date.now() - started }
    } finally {
      await conn.end()
    }
  }

  async serverClockMs(): Promise<number> {
    // UNIX_TIMESTAMP is independent of the session time zone
    const [rows] = await this.getPool().query<RowDataPacket[]>("SELECT CAST(UNIX_TIMESTAMP(NOW(6)) * 1000 AS CHAR) AS ms")
    return Number(rows[0].ms)
  }

  async introspect(opts: { tables?: string[] } = {}): Promise<TableSchema[]> {
    const all = await this.introspectAll()
    if (!opts.tables) return all
    const wanted = new Set(opts.tables)
    return all.filter((t) => wanted.has(t.key))
  }

  /**
   * Estimated rows per table (B9). information_schema.TABLES.TABLE_ROWS computes the statistics of every table whose
   * cached statistics are missing or older than information_schema_stats_expiry (24 h by default): ±64 ms per table
   * on the test VM, 129 s for 2,000 new tables. InnoDB's persistent statistics (mysql.innodb_table_stats) hold the
   * same estimate and are read in milliseconds. TABLE_ROWS stays the fallback for other engines and for users
   * without access to the mysql schema, then with a time limit: an estimate is not worth minutes (0 = counted when
   * the snapshot starts).
   */
  private async rowEstimates(db: string): Promise<Map<string, number>> {
    const pool = this.getPool()
    const out = new Map<string, number>()
    let innodb = true
    try {
      const [rows] = await pool.query<RowDataPacket[]>(`SELECT table_name AS tbl, n_rows AS n FROM mysql.innodb_table_stats WHERE database_name = ?`, [db])
      // partitions are listed as "t#p#p0" (and "t#p#p0#sp#s0"): their estimates add up to the table's
      for (const r of rows) {
        const tbl = String(r.tbl).split(/#p#/i)[0]
        out.set(tbl, (out.get(tbl) ?? 0) + Number(r.n ?? 0))
      }
    } catch {
      innodb = false
    }
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT /*+ MAX_EXECUTION_TIME(5000) */ TABLE_NAME AS tbl, TABLE_ROWS AS n FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'${innodb ? " AND ENGINE <> 'InnoDB'" : ""}`,
        [db]
      )
      for (const r of rows) if (!out.has(String(r.tbl))) out.set(String(r.tbl), Number(r.n ?? 0))
    } catch {
      // statistics took too long: the snapshot counts the rows itself
    }
    return out
  }

  private async introspectAll(): Promise<TableSchema[]> {
    const pool = this.getPool()
    const db = this.cfg.database
    const [cols] = await pool.query<RowDataPacket[]>(
      `SELECT c.TABLE_NAME AS tbl, c.COLUMN_NAME AS col, c.DATA_TYPE AS dataType, c.COLUMN_TYPE AS columnType,
              c.IS_NULLABLE AS nullable, c.CHARACTER_MAXIMUM_LENGTH AS charLen, c.NUMERIC_PRECISION AS prec,
              c.NUMERIC_SCALE AS scale, c.EXTRA AS extra
         FROM information_schema.COLUMNS c
         JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
        WHERE c.TABLE_SCHEMA = ? AND t.TABLE_TYPE = 'BASE TABLE'
        ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
      [db]
    )
    const [idx] = await pool.query<RowDataPacket[]>(
      `SELECT TABLE_NAME AS tbl, INDEX_NAME AS name, COLUMN_NAME AS col, SEQ_IN_INDEX AS seq, SUB_PART AS subPart, EXPRESSION AS expr
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = ? AND NON_UNIQUE = 0
        ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
      [db]
    ).catch(async () =>
      // MySQL 5.7 has no EXPRESSION column
      pool.query<RowDataPacket[]>(
        `SELECT TABLE_NAME AS tbl, INDEX_NAME AS name, COLUMN_NAME AS col, SEQ_IN_INDEX AS seq, SUB_PART AS subPart, NULL AS expr
           FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND NON_UNIQUE = 0
          ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
        [db]
      )
    )
    const estimates = await this.rowEstimates(db)
    const tables = new Map<string, TableSchema>()
    for (const r of cols) {
      const key = `${db}.${r.tbl}`
      let t = tables.get(key)
      if (!t) {
        t = { key, namespace: db, name: r.tbl, kind: "table", columns: [], primaryKey: [], uniqueKeys: [], estimatedRows: estimates.get(String(r.tbl)) ?? 0 }
        tables.set(key, t)
      }
      const mapped = mysqlToCanonical(
        String(r.dataType),
        String(r.columnType),
        r.charLen === null ? null : Number(r.charLen),
        r.prec === null ? null : Number(r.prec),
        r.scale === null ? null : Number(r.scale)
      )
      const col: ColumnDef = {
        name: r.col,
        sourceType: String(r.columnType),
        nullable: r.nullable === "YES",
        autoIncrement: /auto_increment/i.test(String(r.extra ?? "")),
        ...(/GENERATED/i.test(String(r.extra ?? "")) ? { generated: true } : {}),
        ...(SPATIAL_TYPES.has(String(r.dataType).toLowerCase()) ? { spatial: true } : {}),
        ...mapped,
      }
      t.columns.push(col)
    }
    const groups = new Map<string, { tbl: string; name: string; cols: string[]; usable: boolean }>()
    for (const r of idx) {
      const k = `${r.tbl}\u0000${r.name}`
      let g = groups.get(k)
      if (!g) {
        g = { tbl: r.tbl, name: r.name, cols: [], usable: true }
        groups.set(k, g)
      }
      if (!r.col || r.expr || r.subPart !== null) g.usable = false
      else g.cols.push(r.col)
    }
    const [fkRows] = await pool.query<RowDataPacket[]>(
      `SELECT TABLE_NAME AS tbl, CONSTRAINT_NAME AS name, COLUMN_NAME AS col,
              REFERENCED_TABLE_SCHEMA AS refDb, REFERENCED_TABLE_NAME AS refTbl, REFERENCED_COLUMN_NAME AS refCol
         FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
      [db]
    )
    const fkGroups = new Map<string, { tbl: string; name: string; cols: string[]; refTable: string; refCols: string[] }>()
    for (const r of fkRows) {
      const k = `${r.tbl}\u0000${r.name}`
      let g = fkGroups.get(k)
      if (!g) {
        g = { tbl: r.tbl, name: r.name, cols: [], refTable: `${r.refDb}.${r.refTbl}`, refCols: [] }
        fkGroups.set(k, g)
      }
      g.cols.push(r.col)
      g.refCols.push(r.refCol)
    }
    for (const g of fkGroups.values()) {
      const t = tables.get(`${db}.${g.tbl}`)
      if (t) (t.foreignKeys ??= []).push({ name: g.name, columns: g.cols, refTable: g.refTable, refColumns: g.refCols })
    }
    for (const g of groups.values()) {
      const t = tables.get(`${db}.${g.tbl}`)
      if (!t || !g.usable || !g.cols.length) continue
      if (g.name === "PRIMARY") t.primaryKey = g.cols
      else {
        const nullable = g.cols.some((c) => t.columns.find((x) => x.name === c)?.nullable ?? true)
        t.uniqueKeys.push({ name: g.name, columns: g.cols, nullable })
      }
    }
    return [...tables.values()]
  }

  takeNotices(tables: TableSchema[]): string[] {
    const out: string[] = []
    for (const t of tables) {
      const seen = takeZeroDates(t)
      if (!seen) continue
      const cols = [...seen].map(([c, n]) => `${c} (${n.toLocaleString("id-ID")})`).join(", ")
      out.push(`Tabel ${t.key}: tanggal nol MySQL ("0000-00-00") dibaca sebagai NULL di kolom ${cols}. MySQL memakainya sebagai pengganti "tidak ada tanggal"; target tidak punya nilai seperti itu.`)
    }
    return out
  }

  async sampleRandom(table: TableSchema, limit: number, total: number): Promise<Row[]> {
    const n = Math.max(1, Math.min(limit, 1000))
    // oversample 1.5× then shuffle, so the LIMIT does not cut the end of the table
    const pct = total > n ? Math.min(100, (150 * n) / total) : 100
    const where = pct < 100 ? ` WHERE RAND() < ${(pct / 100).toFixed(8)}` : ""
    const [rows] = await this.getPool().query<RowDataPacket[]>(
      `SELECT ${mysqlSelectList(table.columns)} FROM ${qualifiedMy(table.namespace, table.name)}${where} ORDER BY RAND() LIMIT ${n}`
    )
    return rows.map((r) => canonicalMysqlRow(r as Row, table))
  }

  async sampleRows(table: TableSchema, limit: number): Promise<Row[]> {
    const order = table.primaryKey.length ? ` ORDER BY ${table.primaryKey.map(quoteId).join(", ")}` : ""
    const [rows] = await this.getPool().query<RowDataPacket[]>(
      `SELECT ${mysqlSelectList(table.columns)} FROM ${qualifiedMy(table.namespace, table.name)}${order} LIMIT ${Math.max(1, Math.min(limit, 1000))}`
    )
    return rows.map((r) => canonicalMysqlRow(r as Row, table))
  }

  async countRows(table: TableSchema | TargetTablePlan, filter?: Row): Promise<number> {
    const values: unknown[] = []
    let where = ""
    if (filter && Object.keys(filter).length) {
      where =
        " WHERE " +
        Object.entries(filter)
          .map(([k, v]) => (values.push(toMysqlParam(v)), `${quoteId(k)} = ?`))
          .join(" AND ")
    }
    const [rows] = await this.getPool().query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM ${qualifiedMy(table.namespace ?? this.cfg.database, table.name)}${where}`,
      values
    )
    return Number(rows[0].n)
  }

  async describeObjects(tables: TableSchema[]): Promise<SourceObjects[]> {
    const pool = this.getPool()
    const out: SourceObjects[] = []
    for (const t of tables) {
      const db = t.namespace ?? this.cfg.database
      const o: SourceObjects = { table: t.key, indexes: [], foreignKeys: [], defaults: [], checks: [], identity: null }
      const [idx] = await pool.query<RowDataPacket[]>(
        `SELECT INDEX_NAME AS name, NON_UNIQUE AS nu, COLUMN_NAME AS col, SEQ_IN_INDEX AS seq, SUB_PART AS sub
           FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME <> 'PRIMARY'
          ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
        [db, t.name]
      )
      const byName = new Map<string, SourceObjects["indexes"][number]>()
      for (const r of idx) {
        let ix = byName.get(String(r.name))
        if (!ix) {
          ix = { name: String(r.name), unique: Number(r.nu) === 0, columns: [] }
          byName.set(ix.name, ix)
          o.indexes.push(ix)
        }
        // functional index (no column) or prefix index: not a plain column list
        if (r.col === null) ix.expression = "indeks fungsional"
        else ix.columns.push(String(r.col))
        if (r.sub !== null) ix.expression = `prefiks ${r.col}(${r.sub})`
      }
      const [fks] = await pool.query<RowDataPacket[]>(
        `SELECT rc.CONSTRAINT_NAME AS name, rc.DELETE_RULE AS del, rc.UPDATE_RULE AS upd, k.REFERENCED_TABLE_SCHEMA AS rs, k.REFERENCED_TABLE_NAME AS rt,
                k.COLUMN_NAME AS col, k.REFERENCED_COLUMN_NAME AS rcol
           FROM information_schema.REFERENTIAL_CONSTRAINTS rc
           JOIN information_schema.KEY_COLUMN_USAGE k ON k.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = rc.CONSTRAINT_NAME AND k.TABLE_NAME = rc.TABLE_NAME
          WHERE rc.CONSTRAINT_SCHEMA = ? AND rc.TABLE_NAME = ? ORDER BY rc.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
        [db, t.name]
      )
      const fkBy = new Map<string, SourceObjects["foreignKeys"][number]>()
      for (const r of fks) {
        let fk = fkBy.get(String(r.name))
        if (!fk) {
          fk = { name: String(r.name), columns: [], refTable: `${r.rs}.${r.rt}`, refColumns: [], onDelete: String(r.del), onUpdate: String(r.upd) }
          fkBy.set(fk.name, fk)
          o.foreignKeys.push(fk)
        }
        fk.columns.push(String(r.col))
        fk.refColumns.push(String(r.rcol))
      }
      const [cks] = await pool
        .query<RowDataPacket[]>(
          `SELECT cc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS expr FROM information_schema.CHECK_CONSTRAINTS cc
             JOIN information_schema.TABLE_CONSTRAINTS tc ON tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA AND tc.CONSTRAINT_NAME = cc.CONSTRAINT_NAME
            WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK' ORDER BY cc.CONSTRAINT_NAME`,
          [db, t.name]
        )
        .catch(() => [[] as RowDataPacket[]]) // MySQL 5.7: no CHECK_CONSTRAINTS
      for (const r of cks) o.checks.push({ name: String(r.name), expression: String(r.expr) })
      const [cols] = await pool.query<RowDataPacket[]>(
        `SELECT COLUMN_NAME AS col, COLUMN_DEFAULT AS def, EXTRA AS extra, DATA_TYPE AS dt FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
        [db, t.name]
      )
      for (const r of cols) {
        const extra = String(r.extra ?? "")
        if (/auto_increment/i.test(extra)) {
          o.identity ??= String(r.col)
          continue
        }
        if (r.def === null || /GENERATED/i.test(extra.replace(/DEFAULT_GENERATED/i, ""))) continue
        o.defaults.push({ column: String(r.col), expression: String(r.def), ...classifyMysqlDefault(String(r.def), /DEFAULT_GENERATED/i.test(extra), String(r.dt)) })
      }
      out.push(o)
    }
    return out
  }

  async cascadeRules(tables: TableSchema[]): Promise<CascadeRule[]> {
    if (!tables.length) return []
    const names = tables.map((t) => [t.namespace ?? this.cfg.database, t.name])
    const [rows] = await this.getPool().query<RowDataPacket[]>(
      `SELECT rc.CONSTRAINT_SCHEMA AS cs, rc.CONSTRAINT_NAME AS name, rc.TABLE_NAME AS child, rc.REFERENCED_TABLE_NAME AS parent,
              k.REFERENCED_TABLE_SCHEMA AS ps, rc.DELETE_RULE AS del, rc.UPDATE_RULE AS upd,
              k.COLUMN_NAME AS col, k.REFERENCED_COLUMN_NAME AS pcol, k.ORDINAL_POSITION AS pos
         FROM information_schema.REFERENTIAL_CONSTRAINTS rc
         JOIN information_schema.KEY_COLUMN_USAGE k
           ON k.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = rc.CONSTRAINT_NAME AND k.TABLE_NAME = rc.TABLE_NAME
        WHERE (rc.DELETE_RULE IN ('CASCADE', 'SET NULL', 'SET DEFAULT') OR rc.UPDATE_RULE IN ('CASCADE', 'SET NULL', 'SET DEFAULT'))
          AND ((rc.CONSTRAINT_SCHEMA, rc.TABLE_NAME) IN (?) OR (k.REFERENCED_TABLE_SCHEMA, rc.REFERENCED_TABLE_NAME) IN (?))
        ORDER BY rc.CONSTRAINT_SCHEMA, rc.TABLE_NAME, rc.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [names, names]
    )
    const out = new Map<string, CascadeRule>()
    for (const r of rows) {
      const id = `${r.cs}.${r.child}.${r.name}`
      let rule = out.get(id)
      if (!rule) {
        rule = {
          name: String(r.name),
          child: `${r.cs}.${r.child}`,
          parent: `${r.ps}.${r.parent}`,
          childColumns: [],
          parentColumns: [],
          onDelete: String(r.del) as CascadeRule["onDelete"],
          onUpdate: String(r.upd) as CascadeRule["onUpdate"],
        }
        out.set(id, rule)
      }
      rule.childColumns.push(String(r.col))
      rule.parentColumns.push(String(r.pcol))
    }
    return [...out.values()]
  }

  async checkPrerequisites(tables: TableSchema[], forCdc: boolean): Promise<Prerequisite[]> {
    const pool = this.getPool()
    const out: Prerequisite[] = []
    const [vrows] = await pool.query<RowDataPacket[]>(
      `SHOW GLOBAL VARIABLES WHERE Variable_name IN ('version', 'log_bin', 'binlog_format', 'binlog_row_image',
        'binlog_row_metadata', 'binlog_transaction_compression', 'binlog_row_value_options', 'gtid_mode',
        'binlog_expire_logs_seconds', 'server_id')`
    )
    const v = Object.fromEntries(vrows.map((r) => [String(r.Variable_name), String(r.Value)]))
    const [grantRows] = await pool.query<RowDataPacket[]>("SHOW GRANTS")
    const grants = grantRows.map((r) => String(Object.values(r)[0])).join("\n").toUpperCase()
    const hasGlobal = (priv: string) => grants.includes("ALL PRIVILEGES ON *.*") || new RegExp(`GRANT [^\\n]*\\b${priv}\\b[^\\n]* ON \\*\\.\\*`).test(grants)
    const [[me]] = await pool.query<RowDataPacket[]>("SELECT CURRENT_USER() AS u")
    const user = String(me.u)
    const userSql = user.replace(/^([^@]+)@(.+)$/, "'$1'@'$2'")

    out.push({
      key: "version",
      label: "Versi MySQL",
      ok: !/^5\.[0-6]\./.test(v.version ?? ""),
      severity: "error",
      detail: `Versi ${v.version}`,
      fix: /^5\.[0-6]\./.test(v.version ?? "") ? "Butuh MySQL 5.7 atau lebih baru" : undefined,
    })
    if (!forCdc) return out

    out.push({
      key: "log_bin",
      label: "Binary log aktif",
      ok: v.log_bin === "ON",
      severity: "error",
      detail: `log_bin = ${v.log_bin ?? "?"}`,
      fix: v.log_bin === "ON" ? undefined : "Tambahkan di my.cnf: log_bin=mysql-bin dan server_id=1, lalu restart MySQL",
    })
    out.push({
      key: "binlog_format",
      label: "binlog_format = ROW",
      ok: v.binlog_format === "ROW",
      severity: "error",
      detail: `binlog_format = ${v.binlog_format ?? "?"}`,
      fix: v.binlog_format === "ROW" ? undefined : "SET GLOBAL binlog_format = 'ROW';  -- dan simpan di my.cnf",
    })
    out.push({
      key: "binlog_row_image",
      label: "binlog_row_image = FULL",
      ok: (v.binlog_row_image ?? "FULL") === "FULL",
      severity: "error",
      detail: `binlog_row_image = ${v.binlog_row_image ?? "FULL"} (dibutuhkan untuk tabel tanpa primary key dan validasi)`,
      fix: (v.binlog_row_image ?? "FULL") === "FULL" ? undefined : "SET GLOBAL binlog_row_image = 'FULL';",
    })
    const compressed = v.binlog_transaction_compression === "ON"
    out.push({
      key: "binlog_compression",
      label: "Kompresi transaksi binlog nonaktif",
      ok: !compressed,
      severity: "error",
      detail: compressed ? "binlog_transaction_compression=ON tidak bisa dibaca" : "OK",
      fix: compressed ? "SET GLOBAL binlog_transaction_compression = OFF;" : undefined,
    })
    const partialJson = /PARTIAL_JSON/i.test(v.binlog_row_value_options ?? "")
    out.push({
      key: "partial_json",
      label: "binlog_row_value_options tanpa PARTIAL_JSON",
      ok: !partialJson,
      severity: "error",
      detail: partialJson ? "Update JSON parsial tidak bisa dibaca" : "OK",
      fix: partialJson ? "SET GLOBAL binlog_row_value_options = '';" : undefined,
    })
    out.push({
      key: "binlog_row_metadata",
      label: "binlog_row_metadata = FULL (disarankan)",
      ok: v.binlog_row_metadata === "FULL" || v.binlog_row_metadata === undefined,
      severity: "warning",
      detail: `binlog_row_metadata = ${v.binlog_row_metadata ?? "-"}. Dengan FULL, perubahan skema (ALTER TABLE) saat CDC berjalan terbaca lebih aman.`,
      fix: v.binlog_row_metadata === "FULL" || v.binlog_row_metadata === undefined ? undefined : "SET GLOBAL binlog_row_metadata = 'FULL';",
    })
    const replOk = hasGlobal("REPLICATION SLAVE") || hasGlobal("REPLICATION REPLICA")
    const clientOk = hasGlobal("REPLICATION CLIENT")
    out.push({
      key: "replication_grants",
      label: "Hak REPLICATION SLAVE dan REPLICATION CLIENT",
      ok: replOk && clientOk,
      severity: "error",
      detail: replOk && clientOk ? `User ${user} boleh membaca binlog` : `User ${user} belum punya hak replikasi`,
      fix: replOk && clientOk ? undefined : `GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO ${userSql};`,
    })
    const lockOk = hasGlobal("LOCK TABLES") || hasGlobal("RELOAD") || grants.includes("ALL PRIVILEGES")
    out.push({
      key: "lock_tables",
      label: "Hak LOCK TABLES (snapshot konsisten)",
      ok: lockOk,
      severity: "warning",
      detail: lockOk
        ? "Snapshot tiap tabel bisa dikunci sesaat untuk mendapat titik binlog yang tepat"
        : "Tanpa LOCK TABLES/RELOAD, tabel tanpa primary key tidak bisa ikut CDC (hanya snapshot)",
      fix: lockOk ? undefined : `GRANT LOCK TABLES ON ${quoteId(this.cfg.database)}.* TO ${userSql};`,
    })
    const expire = Number(v.binlog_expire_logs_seconds ?? 0)
    out.push({
      key: "binlog_retention",
      label: "Retensi binlog cukup",
      ok: expire === 0 || expire >= 86400,
      severity: "warning",
      detail: expire ? `Binlog dihapus setelah ${Math.round(expire / 3600)} jam. Job yang berhenti lebih lama dari itu harus snapshot ulang.` : "Binlog tidak dihapus otomatis",
    })
    if (tables.length) {
      // InnoDB applies ON DELETE/UPDATE CASCADE and SET NULL inside the engine: the binlog has the parent change only
      const rules = await this.cascadeRules(tables)
      if (rules.length) {
        const selected = new Set(tables.map((t) => t.key))
        const lines = rules.map((r) => {
          const acts = [r.onDelete !== "RESTRICT" && r.onDelete !== "NO ACTION" ? `ON DELETE ${r.onDelete}` : "", r.onUpdate !== "RESTRICT" && r.onUpdate !== "NO ACTION" ? `ON UPDATE ${r.onUpdate}` : ""].filter(Boolean).join(" ")
          const both = selected.has(r.child) && selected.has(r.parent)
          return `${r.child}(${r.childColumns.join(", ")}) → ${r.parent} ${acts}${both ? "" : ` — ${selected.has(r.child) ? "tabel induk" : "tabel anak"} TIDAK ikut dipilih: perubahan berantai ini tidak bisa diterapkan di target`}`
        })
        out.push({
          key: "fk_cascade",
          label: "Foreign key CASCADE / SET NULL",
          ok: false,
          severity: "warning",
          detail: `MySQL tidak mencatat perubahan akibat foreign key CASCADE/SET NULL di binlog. Job menerapkannya sendiri di target bila tabel induk dan anak sama-sama ikut dan kolom kunci/FK dipetakan apa adanya; selain itu baris anak di target tidak ikut berubah. ${lines.join("; ")}`,
          fix: "Pilih tabel induk dan anak bersama-sama, jangan ubah/filter kolom kunci dan kolom FK tabel anak.",
        })
      }
      out.push({
        key: "server_id",
        label: "server_id unik",
        ok: Number(v.server_id ?? 0) > 0,
        severity: "info",
        detail: `server_id sumber = ${v.server_id}. Setiap job memakai server id 1000000 + nomor job.`,
      })
    }
    return out
  }

  async planChunks(table: TableSchema, keyColumns: string[], parallelism: number): Promise<ChunkState[]> {
    const whole: ChunkState = { id: "c0", lower: null, upper: null, lastKey: null, done: false, rowsRead: 0 }
    if (parallelism <= 1 || keyColumns.length === 0) return [whole]
    const first = table.columns.find((c) => c.name === keyColumns[0])
    if (!first || !["int16", "int32", "int64"].includes(first.type)) return [whole]
    const col = quoteId(first.name)
    const [rows] = await this.getPool().query<RowDataPacket[]>(
      `SELECT CAST(MIN(${col}) AS CHAR) AS lo, CAST(MAX(${col}) AS CHAR) AS hi FROM ${qualifiedMy(table.namespace, table.name)}`
    )
    if (rows[0].lo === null) return [whole]
    const lo = BigInt(rows[0].lo)
    const hi = BigInt(rows[0].hi)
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

  async openTableReader(
    table: TableSchema,
    keyColumns: string[],
    opts: { consistent: boolean; readers: number }
  ): Promise<TableReader> {
    const pool = this.getReaderPool()
    const readers: PoolConnection[] = []
    let point: SnapshotPoint | null = null
    let control: PoolConnection | null = null
    const ref = qualifiedMy(table.namespace, table.name)
    try {
      // one reader must fit in the pool next to its control connection, or it could never get all of them
      const count = Math.max(1, Math.min(opts.readers, this.poolLimit - (opts.consistent ? 1 : 0)))
      const take = async () => {
        for (let i = 0; i < count; i++) readers.push(await pool.getConnection())
        return opts.consistent ? await pool.getConnection() : null
      }
      const turn = this.readerAcquisition.then(take)
      this.readerAcquisition = turn.catch(() => {})
      control = await turn
      if (control) {
        let locked = false
        try {
          await control.query(`LOCK TABLES ${ref} READ`)
          locked = true
        } catch {
          try {
            await control.query("FLUSH TABLES WITH READ LOCK")
            locked = true
          } catch {
            locked = false
          }
        }
        if (locked) {
          try {
            point = await currentBinlogPosition(control)
            for (const r of readers) {
              await r.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ")
              await r.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
            }
          } finally {
            await control.query("UNLOCK TABLES")
          }
        }
      }
    } catch (err) {
      for (const r of readers) r.release()
      control?.release()
      throw err
    }
    control?.release()
    const inSnapshot = point !== null

    const free = [...readers]
    const waiters: ((c: PoolConnection) => void)[] = []
    const acquire = () =>
      new Promise<PoolConnection>((resolve) => {
        const c = free.pop()
        if (c) resolve(c)
        else waiters.push(resolve)
      })
    const release = (c: PoolConnection) => {
      const w = waiters.shift()
      if (w) w(c)
      else free.push(c)
    }
    const cols = mysqlSelectList(table.columns)
    const keyTypes = keyColumns.map((k) => table.columns.find((c) => c.name === k)?.type)

    return {
      point: inSnapshot ? point : null,
      readChunk: async (chunk, batchSize, onBatch, signal) => {
        const conn = await acquire()
        try {
          if (keyColumns.length === 0) {
            await this.streamWholeTable(conn, `SELECT ${cols} FROM ${ref}`, table, batchSize, onBatch, signal)
            return
          }
          let last = chunk.lastKey
          const first = quoteId(keyColumns[0])
          const budget = new RowBudget(batchSize)
          for (;;) {
            if (signal.aborted) throw new Error("dibatalkan")
            const limit = budget.next
            const values: unknown[] = []
            const conds: string[] = []
            if (chunk.lower !== null) {
              values.push(String(chunk.lower))
              conds.push(`${first} >= ?`)
            }
            if (chunk.upper !== null) {
              values.push(String(chunk.upper))
              conds.push(`${first} < ?`)
            }
            if (last) conds.push(keysetCondition(keyColumns, last, values, keyTypes))
            const where = conds.length ? ` WHERE ${conds.join(" AND ")}` : ""
            const [rows] = await conn.query<RowDataPacket[]>(
              `SELECT ${cols} FROM ${ref}${where} ORDER BY ${keyColumns.map(quoteId).join(", ")} LIMIT ${limit}`,
              values
            )
            if (!rows.length) break
            budget.observe(rows as Row[])
            const canon = rows.map((r) => canonicalMysqlRow(r as Row, table))
            const lastRow = canon[canon.length - 1]
            last = keyColumns.map((k) => lastRow[k])
            await onBatch(canon, last)
            if (rows.length < limit) break
          }
        } finally {
          release(conn)
        }
      },
      close: async () => {
        for (const r of readers) {
          if (inSnapshot) await r.query("COMMIT").catch(() => {})
          r.release()
        }
      },
    }
  }

  /** Streams a query without a key (tables without primary key) with backpressure. */
  private streamWholeTable(
    conn: PoolConnection,
    sql: string,
    table: TableSchema,
    batchSize: number,
    onBatch: (rows: Row[], lastKey: unknown[] | null) => Promise<void>,
    signal: AbortSignal
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const raw = (conn as unknown as {
        connection: NodeJS.EventEmitter & {
          query(sql: string): { stream(o: object): NodeJS.ReadableStream }
          destroy(): void
          stream?: { destroy(): void }
        }
      }).connection
      if (signal.aborted) return reject(new Error("dibatalkan"))
      type RowStream = NodeJS.ReadableStream & { pause(): void; resume(): void; destroy(err?: Error): void }
      let stream: RowStream | null = null
      const buffer = new RowAccumulator(batchSize)
      let inflight: Promise<void> | null = null
      let ended = false
      let failed = false
      let settled = false
      // a query without callback gets no error when the connection is lost: mysql2 emits it on the connection only
      // (base/connection.js _notifyError). Without these listeners the promise never settled (profile without answer,
      // snapshot job stuck and not cancellable). Attached before query(): a closed connection emits synchronously.
      const onConnError = (err: Error) => {
        if (!ended) fail(err) // all rows already read: only the final flush is left, it does not need the source
      }
      const onConnEnd = () => {
        // same code mysql2 gives a lost connection, so the job retries it (isTransientError) like a keyed table does
        if (!ended) fail(Object.assign(new Error("koneksi MySQL tertutup saat membaca tabel"), { code: "PROTOCOL_CONNECTION_LOST" }))
      }
      const onAbort = () => fail(new Error("dibatalkan"))
      const done = (err?: Error) => {
        if (settled) return
        settled = true
        raw.removeListener("error", onConnError)
        raw.removeListener("end", onConnEnd)
        signal.removeEventListener("abort", onAbort)
        if (err) reject(err)
        else resolve()
      }
      const fail = (err: Error) => {
        if (failed || settled) return
        failed = true
        stream?.destroy()
        if (!ended) {
          // the SELECT is still running on the server: cut the socket so mysqld aborts it and nobody reuses the
          // connection mid-result (destroy() alone is a polite half-close; a pooled connection leaves the pool)
          raw.destroy()
          raw.stream?.destroy()
        }
        // settle only after a batch in progress is done, so no late write reaches the target after a retry began
        const wait = inflight ?? Promise.resolve()
        wait.then(
          () => done(err),
          (batchErr: unknown) => {
            // keep the target-side error visible next to the connection error that ended the read
            if (err.cause === undefined) err.cause = batchErr
            done(err)
          }
        )
      }
      raw.on("error", onConnError)
      raw.on("end", onConnEnd)
      signal.addEventListener("abort", onAbort, { once: true })
      const flush = () => {
        if (!buffer.rows.length) return Promise.resolve()
        const p = onBatch(buffer.take(), null)
        inflight = p
        return p
      }
      const finish = () => flush().then(() => done(), (err: Error) => done(err))
      // few rows buffered by the driver while paused: with large rows a high water mark of batchSize is itself ~GBs
      const s = raw.query(sql).stream({ highWaterMark: Math.min(batchSize, PROBE_ROWS) }) as RowStream
      stream = s
      if (failed) {
        s.destroy()
        return
      }
      let busy = false
      s.on("data", (r: unknown) => {
        if (failed) return
        if (buffer.push(canonicalMysqlRow(r as Row, table)) && !busy) {
          busy = true
          s.pause()
          flush()
            .then(() => {
              busy = false
              inflight = null
              if (failed) return
              if (signal.aborted) throw new Error("dibatalkan")
              if (ended) finish()
              else s.resume()
            })
            .catch((err: Error) => {
              inflight = null
              fail(err)
            })
        }
      })
      s.on("end", () => {
        if (failed) return
        ended = true
        if (!busy) finish()
      })
      s.on("error", (err: Error) => fail(err))
    })
  }

  async readByKeys(table: TableSchema | TargetTablePlan, keyColumns: string[], keys: unknown[][]): Promise<Row[]> {
    if (!keys.length) return []
    const ref = qualifiedMy(table.namespace ?? this.cfg.database, table.name)
    const out: Row[] = []
    const colDefs = table.columns as { name: string; type?: CanonicalType }[]
    const types = keyColumns.map((k) => colDefs.find((c) => c.name === k)?.type)
    for (let i = 0; i < keys.length; i += 1000) {
      const part = keys.slice(i, i + 1000)
      const values: unknown[] = []
      const tuples = part.map((k) => `(${k.map((v, j) => (values.push(toMysqlParam(v, types[j])), "?")).join(", ")})`)
      const [rows] = await this.getPool().query<RowDataPacket[]>(
        `SELECT ${mysqlSelectList(colDefs)} FROM ${ref} WHERE (${keyColumns.map(quoteId).join(", ")}) IN (${tuples.join(", ")})`,
        values
      )
      out.push(...(rows as Row[]))
    }
    if ("kind" in table && "primaryKey" in table && "estimatedRows" in table) {
      return out.map((r) => canonicalMysqlRow(r, table as TableSchema))
    }
    return out
  }

  async prepareCdc(ctx: { jobSeq: number; jobKey: string; tables: TableSchema[]; resources: CdcResources }) {
    // server_id must be unique among all replicas of the source: derive it from the job's UUID
    // (1,000,000 … ~269,000,000) instead of the per-installation job number.
    const derived = 1_000_000 + (parseInt(ctx.jobKey.slice(0, 7), 16) || ctx.jobSeq)
    const resources: CdcResources = { ...ctx.resources, serverId: (ctx.resources.serverId as number) ?? derived }
    const start = await currentBinlogPosition(this.getPool())
    return { start: start as CdcPosition, resources }
  }

  async streamChanges(ctx: {
    from: CdcPosition
    tables: TableSchema[]
    resources: CdcResources
    onTransaction: (tx: CdcTransaction) => Promise<void>
  }): Promise<CdcStream> {
    return startMysqlStream({
      options: mysqlOptions(this.cfg),
      serverId: Number(ctx.resources.serverId),
      from: { file: String(ctx.from.file), pos: Number(ctx.from.pos) },
      tables: ctx.tables,
      onTransaction: ctx.onTransaction,
    })
  }

  async cdcBacklog(ctx: { resources: CdcResources; read: CdcPosition | null; applied: CdcPosition | null }): Promise<CdcBacklog> {
    const pool = this.getPool()
    const head = await currentBinlogPosition(pool)
    const [logs] = await pool.query<RowDataPacket[]>("SHOW BINARY LOGS")
    const sizes = new Map(logs.map((l) => [String(l.Log_name), Number(l.File_size)]))
    const order = logs.map((l) => String(l.Log_name))
    /** Bytes from `p` to the head, or null when p's file is no longer on the server. */
    const distance = (p: CdcPosition | null): number | null => {
      if (!p?.file) return null
      const file = String(p.file)
      const pos = Number(p.pos)
      if (file === head.file) return Math.max(0, head.pos - pos)
      const i = order.indexOf(file)
      const h = order.indexOf(head.file)
      if (i < 0 || h < 0 || i > h) return null
      let total = Math.max(0, (sizes.get(file) ?? pos) - pos)
      for (let k = i + 1; k < h; k++) total += sizes.get(order[k]) ?? 0
      return total + head.pos
    }
    const applied = distance(ctx.applied)
    const read = ctx.read ?? ctx.applied
    let caughtUp: boolean | null = null
    if (read?.file) {
      if (String(read.file) === head.file) caughtUp = head.pos <= Number(read.pos)
      else {
        // right after a rotation the new file holds only its headers
        const i = order.indexOf(String(read.file))
        caughtUp = i >= 0 && order[i + 1] === head.file && sizes.get(String(read.file)) === Number(read.pos) && head.pos <= 4096
      }
    }
    const purged = ctx.applied?.file && !sizes.has(String(ctx.applied.file))
    return {
      head: `${head.file}:${head.pos}`,
      bytes: applied,
      caughtUp,
      headPoint: { file: head.file, pos: head.pos },
      readPoint: read?.file ? { file: String(read.file), pos: Number(read.pos) } : null,
      warning: purged
        ? `Binlog ${String(ctx.applied!.file)} sudah dihapus server (retensi binlog); CDC tidak bisa lanjut, pilih "Ulangi snapshot"`
        : null,
    }
  }

  describePosition(p: CdcPosition | SnapshotPoint | null | undefined): string {
    return p?.file ? `${String(p.file)}:${String(p.pos)}` : "–"
  }

  async cleanupCdc(): Promise<void> {
    // Nothing is created on the server for MySQL CDC.
  }

  comparePoints(a: SnapshotPoint, b: SnapshotPoint): number {
    return compareBinlog(a, b)
  }

  // ------------------------------------------------------------------ target

  /**
   * TableIdentity (see connectors/types.ts): @@server_uuid, then the schema and table name as the server itself
   * resolves them (information_schema applies lower_case_table_names), so `Toko.T` and `toko.t` match when the server
   * treats them as one table.
   */
  async tableIdentity(ref: { namespace?: string; name: string }): Promise<string | null> {
    const pool = this.getPool()
    const [rows] = (await pool.query(
      `SELECT @@server_uuid AS u, TABLE_SCHEMA AS s, TABLE_NAME AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [ref.namespace ?? this.cfg.database, ref.name]
    )) as unknown as [{ u: string; s: string; n: string }[]]
    const r = rows[0]
    return r ? `my:${r.u}:${r.s}.${r.n}` : null
  }

  nativeTypeFor(col: { type: CanonicalType; length?: number; precision?: number; scale?: number; isKey: boolean }) {
    return canonicalToMysql(col)
  }

  fitTable(plan: TargetTablePlan, keep: Set<string>): string[] {
    return fitMysqlRow(plan, keep)
  }

  /**
   * Text key columns compare byte for byte (QA Q10): the default utf8mb4_0900_ai_ci made 'abc', 'ABC' and 'ábc' one
   * key, so rows overwrote each other. utf8mb4_0900_bin (MySQL 8) also keeps 'x' and 'x ' apart; MySQL 5.7 only has
   * the PAD SPACE utf8mb4_bin.
   */
  private keyCollation = "utf8mb4_0900_bin"
  private keyCollationChecked = false
  private async detectKeyCollation(): Promise<void> {
    if (this.keyCollationChecked) return
    const [[r]] = await this.getPool().query<RowDataPacket[]>("SELECT VERSION() AS v")
    if (/^5\./.test(String(r.v))) this.keyCollation = "utf8mb4_bin"
    this.keyCollationChecked = true
  }

  private columnDdl(c: TargetColumn, key = false): string {
    const textual = /^(var)?char\(\d+\)$/i.test(c.nativeType)
    return `${quoteId(c.name)} ${c.nativeType}${textual && key ? ` CHARACTER SET utf8mb4 COLLATE ${this.keyCollation}` : ""}${c.nullable ? " NULL" : " NOT NULL"}`
  }

  private createSql(plan: TargetTablePlan): string[] {
    const ref = qualifiedMy(plan.namespace ?? this.cfg.database, plan.name)
    const keyed = new Set([...plan.primaryKey, ...plan.indexes.filter((i) => i.unique).flatMap((i) => i.fields)])
    const defs = plan.columns.map((c) => this.columnDdl(c, keyed.has(c.name)))
    if (plan.primaryKey.length) defs.push(`PRIMARY KEY (${plan.primaryKey.map(quoteId).join(", ")})`)
    for (const idx of plan.indexes) {
      defs.push(`${idx.unique ? "UNIQUE " : ""}KEY ${quoteId(idx.name)} (${idx.fields.map(quoteId).join(", ")})`)
    }
    return [`CREATE TABLE IF NOT EXISTS ${ref} (\n  ${defs.join(",\n  ")}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`]
  }

  async keyCollationIssues(plans: TargetTablePlan[]): Promise<string[]> {
    const out: string[] = []
    for (const plan of plans) {
      const keyed = [...new Set([...plan.primaryKey, ...plan.indexes.filter((i) => i.unique).flatMap((i) => i.fields)])]
      if (!keyed.length) continue
      const [rows] = await this.getPool().query<RowDataPacket[]>(
        `SELECT c.COLUMN_NAME AS col, c.COLLATION_NAME AS coll, co.PAD_ATTRIBUTE AS pad
           FROM information_schema.COLUMNS c LEFT JOIN information_schema.COLLATIONS co ON co.COLLATION_NAME = c.COLLATION_NAME
          WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ? AND c.COLUMN_NAME IN (?) AND c.COLLATION_NAME IS NOT NULL`,
        [plan.namespace ?? this.cfg.database, plan.name, keyed]
      ).catch(async () =>
        // MySQL 5.7 has no PAD_ATTRIBUTE: every collation there pads
        this.getPool().query<RowDataPacket[]>(
          `SELECT COLUMN_NAME AS col, COLLATION_NAME AS coll, 'PAD SPACE' AS pad FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME IN (?) AND COLLATION_NAME IS NOT NULL`,
          [plan.namespace ?? this.cfg.database, plan.name, keyed]
        )
      )
      for (const r of rows) {
        const coll = String(r.coll)
        const problems = [/_ci$|_ai_|_ai$/.test(coll) ? "huruf besar/kecil atau aksen dianggap sama" : "", String(r.pad) === "PAD SPACE" ? "spasi di akhir diabaikan" : ""].filter(Boolean)
        if (problems.length)
          out.push(
            `Tabel target ${plan.name} sudah ada dan kolom kunci ${r.col} memakai kolasi ${coll} (${problems.join(", ")}): kunci sumber yang hanya berbeda di situ akan saling menimpa. Ubah dengan ALTER TABLE ${qualifiedMy(plan.namespace ?? this.cfg.database, plan.name)} MODIFY ${quoteId(String(r.col))} … COLLATE ${this.keyCollation}, atau biarkan aplikasi membuat tabelnya.`
          )
      }
    }
    return out
  }

  async describeEnsure(plans: TargetTablePlan[]): Promise<string[]> {
    await this.detectKeyCollation()
    const out: string[] = []
    for (const plan of plans) {
      const ref = qualifiedMy(plan.namespace ?? this.cfg.database, plan.name)
      if (plan.action === "recreate") out.push(`DROP TABLE IF EXISTS ${ref}`)
      out.push(...this.createSql(plan))
      if (plan.action === "truncate") out.push(`TRUNCATE TABLE ${ref}`)
    }
    return out
  }

  async ensureTables(plans: TargetTablePlan[]): Promise<void> {
    const pool = this.getPool()
    await this.detectKeyCollation()
    for (const plan of plans) {
      this.targetPlans.set(plan.id, plan)
      for (const sql of this.createSql(plan)) await pool.query(sql)
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
        [plan.namespace ?? this.cfg.database, plan.name]
      )
      const existing = new Set(rows.map((r) => String(r.c)))
      for (const c of plan.columns) {
        if (!existing.has(c.name)) {
          await pool.query(`ALTER TABLE ${qualifiedMy(plan.namespace ?? this.cfg.database, plan.name)} ADD COLUMN ${quoteId(c.name)} ${c.nativeType} NULL`)
        }
      }
    }
  }

  async targetIds(plans: TargetTablePlan[]): Promise<Record<string, string | null>> {
    const pool = this.getPool()
    const out: Record<string, string | null> = {}
    for (const p of plans) {
      const [rows] = await pool.query<RowDataPacket[]>(`SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, [
        p.namespace ?? this.cfg.database,
        p.name,
      ])
      out[p.id] = rows.length ? "ada" : null
    }
    return out
  }

  async alterColumnTypes(plan: TargetTablePlan, columns: TargetColumn[]): Promise<void> {
    const pool = this.getPool()
    for (const c of columns) {
      await pool.query(
        `ALTER TABLE ${qualifiedMy(plan.namespace ?? this.cfg.database, plan.name)} MODIFY COLUMN ${quoteId(c.name)} ${c.nativeType} ${c.nullable ? "NULL" : "NOT NULL"}`
      )
    }
  }

  registerPlans(plans: TargetTablePlan[]) {
    for (const p of plans) this.targetPlans.set(p.id, p)
  }

  /** Every foreign key in the target database pointing at the given tables (plan ids), including from tables outside the job. */
  async targetReferencingTables(plans: TargetTablePlan[]): Promise<{ parent: string; child: string }[]> {
    const [rows] = await this.getPool().query<RowDataPacket[]>(
      `SELECT CONSTRAINT_SCHEMA AS cs, TABLE_NAME AS ct, UNIQUE_CONSTRAINT_SCHEMA AS ps, REFERENCED_TABLE_NAME AS pt
         FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE REFERENCED_TABLE_NAME IN (?)`,
      [plans.map((p) => p.name)]
    )
    return referencingTables(rows as FkRow[], plans, this.cfg.database)
  }

  async targetForeignKeys(plans: TargetTablePlan[]): Promise<{ child: string; parent: string }[]> {
    const DEFAULT = this.cfg.database
    const [rows] = await this.getPool().query<RowDataPacket[]>(
      `SELECT CONSTRAINT_SCHEMA AS cs, TABLE_NAME AS ct, UNIQUE_CONSTRAINT_SCHEMA AS ps, REFERENCED_TABLE_NAME AS pt
         FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE TABLE_NAME IN (?)`,
      [plans.map((p) => p.name)]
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
    const pool = this.getPool()
    const ref = qualifiedMy(plan.namespace ?? this.cfg.database, plan.name)
    if (plan.action === "recreate") {
      await this.detectKeyCollation()
      await pool.query(`DROP TABLE IF EXISTS ${ref}`)
      for (const sql of this.createSql(plan)) await pool.query(sql)
      return
    }
    await pool.query(`TRUNCATE TABLE ${ref}`)
  }

  async deleteOlderThan(plan: TargetTablePlan, column: string, cutoff: Date): Promise<number> {
    const ref = qualifiedMy(plan.namespace ?? this.cfg.database, plan.name)
    // session time zone is UTC; canonical timestamps are stored as UTC DATETIME(6)
    const [r] = await this.getPool().query(`DELETE FROM ${ref} WHERE ${quoteId(column)} < ?`, [cutoff.toISOString().replace("T", " ").replace("Z", "")])
    return (r as { affectedRows?: number }).affectedRows ?? 0
  }

  async listSqlObjects(): Promise<SqlObject[]> {
    const db = this.cfg.database
    const [rows] = await this.getPool().query<RowDataPacket[]>(
      `SELECT 'view' AS kind, TABLE_NAME AS name FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ?
       UNION ALL
       SELECT LOWER(ROUTINE_TYPE), ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?
       ORDER BY 2`,
      [db, db]
    )
    return rows.map((r) => ({ id: `${r.kind}:${r.name}`, kind: r.kind as SqlObject["kind"], namespace: db, name: String(r.name) }))
  }

  async sqlObjectDefinition(obj: SqlObject): Promise<string | null> {
    const i = obj.id.indexOf(":")
    const kind = obj.id.slice(0, i)
    const what = kind === "view" ? "VIEW" : kind === "procedure" ? "PROCEDURE" : kind === "function" ? "FUNCTION" : null
    if (!what) return null
    try {
      const [rows] = await this.getPool().query<RowDataPacket[]>(`SHOW CREATE ${what} ${qualifiedMy(this.cfg.database, obj.id.slice(i + 1))}`)
      const r = rows[0]
      const def = r?.[`Create ${what[0]}${what.slice(1).toLowerCase()}`]
      // the definer (user@host) is not needed for a conversion and is not sent
      return typeof def === "string" ? def.replace(/\s*DEFINER\s*=\s*`[^`]*`@`[^`]*`/i, "") : null
    } catch (err) {
      if (/ER_SP_DOES_NOT_EXIST|ER_NO_SUCH_TABLE|doesn't exist/i.test((err as Error).message)) return null
      throw err
    }
  }

  async swapShadow(plan: TargetTablePlan, shadow: TargetTablePlan): Promise<void> {
    const pool = this.getPool()
    const db = plan.namespace ?? this.cfg.database
    const old = `${plan.name}__rm_old`
    await pool.query(`DROP TABLE IF EXISTS ${qualifiedMy(db, old)}`)
    // RENAME TABLE with several pairs is atomic in MySQL
    await pool.query(
      `RENAME TABLE ${qualifiedMy(db, plan.name)} TO ${qualifiedMy(db, old)}, ${qualifiedMy(shadow.namespace ?? db, shadow.name)} TO ${qualifiedMy(db, plan.name)}`
    )
    await pool.query(`DROP TABLE IF EXISTS ${qualifiedMy(db, old)}`)
  }

  private planFor(tableId: string): TargetTablePlan {
    const plan = this.targetPlans.get(tableId)
    if (!plan) throw new Error(`Tabel target ${tableId} belum disiapkan`)
    return plan
  }

  private colType(plan: TargetTablePlan, name: string): CanonicalType | undefined {
    return plan.columns.find((c) => c.name === name)?.type
  }

  /** QA Q12: writes on a connection that died silently are cut off (see write-watchdog.ts). */
  private watchdog = new WriteWatchdog(async (ids) => {
    const conn = await mysql.createConnection({ ...mysqlOptions(this.cfg), connectTimeout: 10_000 })
    conn.on("error", () => {})
    try {
      const [rows] = await conn.query<RowDataPacket[]>("SELECT ID AS id, COMMAND AS cmd FROM information_schema.PROCESSLIST WHERE ID IN (?)", [ids])
      return new Map(rows.map((r) => [Number(r.id), r.cmd === "Sleep" ? "waiting" : "busy"] as const))
    } finally {
      await conn.end().catch(() => {})
    }
  })

  async write(ops: WriteOp[]): Promise<void> {
    if (!ops.length) return
    const conn = await this.getPool().getConnection()
    const inner = (conn as unknown as { connection?: { threadId?: number; stream?: Socket } }).connection
    const done = this.watchdog.begin(inner?.threadId, inner?.stream)
    let dead = false
    try {
      await conn.beginTransaction()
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
        else throw new Error(`Operasi ${op.kind} tidak didukung untuk target MySQL`)
        i++
      }
      await conn.commit()
    } catch (err) {
      dead = !(await conn.rollback().then(() => true, () => false))
      throw err
    } finally {
      done()
      // a connection whose rollback failed is broken: never hand it back to the pool
      if (dead) conn.destroy()
      else conn.release()
    }
  }

  private async execInsert(conn: PoolConnection, tableId: string, rows: Row[], suffix = "") {
    if (!rows.length) return
    const plan = this.planFor(tableId)
    const cols = Object.keys(rows[0]).filter((k) => rows[0][k] !== undefined)
    const perStmt = Math.max(1, Math.floor(20000 / Math.max(1, cols.length)))
    const head = `INSERT INTO ${qualifiedMy(plan.namespace ?? this.cfg.database, plan.name)} (${cols.map(quoteId).join(", ")}) VALUES `
    const params = rows.map((r) => cols.map((c) => toMysqlParam(r[c], this.colType(plan, c))))
    // each tuple costs its values plus "(", ", " separators and ")"
    const tupleBytes = (p: unknown[]) => p.reduce<number>((n, v) => n + inlinedParamBytes(v), 0) + 2 * p.length + 2
    const packet = await this.maxAllowedPacket(conn)
    const budget = statementBudget(packet, Buffer.byteLength(head + suffix))
    for (const part of splitByPacket(params, tupleBytes, budget, perStmt, packet)) {
      const values: unknown[] = []
      const tuples = part.map((p) => `(${p.map((v) => (values.push(v), "?")).join(", ")})`)
      await conn.query(`${head}${tuples.join(", ")}${suffix}`, values)
    }
  }

  private packetCache: { value: number; at: number } | null = null
  /**
   * The server's max_allowed_packet (bytes), re-read every 5 minutes so that raising it on the server
   * (SET GLOBAL ...) takes effect without restarting the job.
   */
  private async maxAllowedPacket(conn: PoolConnection): Promise<number> {
    if (this.packetCache && Date.now() - this.packetCache.at < 300_000) return this.packetCache.value
    const [rows] = await conn.query<RowDataPacket[]>("SELECT @@global.max_allowed_packet AS g, @@session.max_allowed_packet AS s")
    // a session opened before SET GLOBAL keeps the old limit: the smaller of the two is the safe one
    const value = Math.min(Number(rows[0]?.g) || 4 * 1024 * 1024, Number(rows[0]?.s) || 4 * 1024 * 1024)
    this.packetCache = { value, at: Date.now() }
    return value
  }

  /** Refuses a single-row statement that the server would answer by dropping the connection. */
  private async checkSingleRow(conn: PoolConnection, sql: string, values: unknown[]) {
    const bytes = Buffer.byteLength(sql) + values.reduce<number>((n, v) => n + inlinedParamBytes(v), 0)
    const packet = await this.maxAllowedPacket(conn)
    if (bytes > statementBudget(packet, 0)) throw new PacketTooLargeError(bytes, packet)
  }

  private async execUpsert(conn: PoolConnection, tableId: string, rows: Row[], keyColumns: string[]) {
    if (!rows.length) return
    const byKey = new Map<string, Row>()
    for (const r of rows) byKey.set(keyColumns.map((k) => normalizeForCompare(r[k])).join("\u0001"), r)
    const unique = [...byKey.values()]
    const cols = Object.keys(unique[0]).filter((k) => unique[0][k] !== undefined)
    const updateCols = cols.filter((c) => !keyColumns.includes(c))
    const plan = this.planFor(tableId)
    if (await this.hasOtherUniqueKey(conn, plan)) {
      // ON DUPLICATE KEY UPDATE also fires on any other unique index and would then overwrite a DIFFERENT row
      // (the one holding the duplicate value). Update existing keys explicitly; insert the rest plainly so a
      // conflict on another unique index fails (→ error record) instead of silently changing another row.
      const ref = qualifiedMy(plan.namespace ?? this.cfg.database, plan.name)
      const keyParams = (r: Row) => keyColumns.map((k) => toMysqlParam(r[k], this.colType(plan, k)))
      const existing = new Set<string>()
      for (let s = 0; s < unique.length; s += 1000) {
        const part = unique.slice(s, s + 1000)
        const values: unknown[] = []
        const tuples = part.map((r) => `(${keyParams(r).map((v) => (values.push(v), "?")).join(", ")})`)
        const [found] = await conn.query<RowDataPacket[]>(
          `SELECT ${keyColumns.map(quoteId).join(", ")} FROM ${ref} WHERE (${keyColumns.map(quoteId).join(", ")}) IN (${tuples.join(", ")}) FOR UPDATE`,
          values
        )
        for (const f of found) existing.add(keyColumns.map((k) => normalizeForCompare(f[k], this.colType(plan, k))).join("\u0001"))
      }
      const fresh: Row[] = []
      for (const r of unique) {
        const k = keyColumns.map((c) => normalizeForCompare(r[c], this.colType(plan, c))).join("\u0001")
        if (!existing.has(k)) {
          fresh.push(r)
          continue
        }
        if (!updateCols.length) continue
        const sql = `UPDATE ${ref} SET ${updateCols.map((c) => `${quoteId(c)} = ?`).join(", ")} WHERE ${keyColumns.map((c) => `${quoteId(c)} = ?`).join(" AND ")}`
        const params = [...updateCols.map((c) => toMysqlParam(r[c], this.colType(plan, c))), ...keyParams(r)]
        await this.checkSingleRow(conn, sql, params)
        await conn.query(sql, params)
      }
      await this.execInsert(conn, tableId, fresh)
      return
    }
    const suffix = updateCols.length
      ? ` ON DUPLICATE KEY UPDATE ${updateCols.map((c) => `${quoteId(c)} = VALUES(${quoteId(c)})`).join(", ")}`
      : ` ON DUPLICATE KEY UPDATE ${quoteId(keyColumns[0])} = ${quoteId(keyColumns[0])}`
    await this.execInsert(conn, tableId, unique, suffix)
  }

  private uniqueKeyCache = new Map<string, number>()
  /**
   * True when the target table has a unique index besides its primary key. Only a positive answer is cached:
   * an index someone adds while the job runs must be seen by the very next batch, otherwise ON DUPLICATE KEY
   * UPDATE could overwrite another row in the meantime. (The check is one data-dictionary lookup per batch.)
   */
  private async hasOtherUniqueKey(conn: PoolConnection, plan: TargetTablePlan): Promise<boolean> {
    const hit = this.uniqueKeyCache.get(plan.id)
    if (hit && Date.now() - hit < 60_000) return true
    const [rows] = await conn.query<RowDataPacket[]>(
      `SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND NON_UNIQUE = 0 AND INDEX_NAME <> 'PRIMARY' LIMIT 1`,
      [plan.namespace ?? this.cfg.database, plan.name]
    )
    const other = rows.length > 0
    if (other) this.uniqueKeyCache.set(plan.id, Date.now())
    else this.uniqueKeyCache.delete(plan.id)
    return other
  }

  private async execDelete(conn: PoolConnection, tableId: string, keys: Row[]) {
    if (!keys.length) return
    const plan = this.planFor(tableId)
    const cols = Object.keys(keys[0])
    for (let s = 0; s < keys.length; s += 1000) {
      const part = keys.slice(s, s + 1000)
      const values: unknown[] = []
      const tuples = part.map((k) => `(${cols.map((c) => (values.push(toMysqlParam(k[c], this.colType(plan, c))), "?")).join(", ")})`)
      await conn.query(
        `DELETE FROM ${qualifiedMy(plan.namespace ?? this.cfg.database, plan.name)} WHERE (${cols.map(quoteId).join(", ")}) IN (${tuples.join(", ")})`,
        values
      )
    }
  }

  private async execDeleteMatch(conn: PoolConnection, tableId: string, row: Row) {
    const plan = this.planFor(tableId)
    const values: unknown[] = []
    const conds = Object.keys(row)
      .filter((c) => row[c] !== undefined)
      .map((c) => {
        const t = this.colType(plan, c)
        values.push(toMysqlParam(row[c], t))
        // JSON columns compare as JSON values
        return t === "json" || t === "array" || t === "document" ? `${quoteId(c)} <=> CAST(? AS JSON)` : `${quoteId(c)} <=> ?`
      })
    const sql = `DELETE FROM ${qualifiedMy(plan.namespace ?? this.cfg.database, plan.name)} WHERE ${conds.join(" AND ")} LIMIT 1`
    await this.checkSingleRow(conn, sql, values)
    await conn.query(sql, values)
  }

  async scanAll(plan: TargetTablePlan, batchSize: number, onBatch: (rows: Row[]) => Promise<void>): Promise<void> {
    const conn = await this.getPool().getConnection()
    try {
      const pseudo: TableSchema = {
        key: plan.id,
        namespace: plan.namespace ?? this.cfg.database,
        name: plan.name,
        kind: "table",
        columns: plan.columns.map((c) => ({ name: c.name, type: c.type, sourceType: c.nativeType, nullable: c.nullable })),
        primaryKey: plan.primaryKey,
        uniqueKeys: [],
        estimatedRows: 0,
      }
      await this.streamWholeTable(
        conn,
        `SELECT ${mysqlSelectList(pseudo.columns)} FROM ${qualifiedMy(pseudo.namespace, plan.name)}`,
        pseudo,
        batchSize,
        (rows) => onBatch(rows),
        new AbortController().signal
      )
    } finally {
      conn.release()
    }
  }

  async readTargetByKeys(plan: TargetTablePlan, keyColumns: string[], keys: Row[]): Promise<Row[]> {
    const rows = await this.readByKeys(plan, keyColumns, keys.map((k) => keyColumns.map((c) => k[c])))
    const pseudo: TableSchema = {
      key: plan.id,
      namespace: plan.namespace ?? this.cfg.database,
      name: plan.name,
      kind: "table",
      columns: plan.columns.map((c) => ({ name: c.name, type: c.type, sourceType: c.nativeType, nullable: c.nullable })),
      primaryKey: plan.primaryKey,
      uniqueKeys: [],
      estimatedRows: 0,
    }
    return rows.map((r) => canonicalMysqlRow(r, pseudo))
  }
}
