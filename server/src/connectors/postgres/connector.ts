import pg from "pg"
import { ConnectorClosedError } from "../closed.js"
import type { Socket } from "node:net"
import { WriteWatchdog } from "../write-watchdog.js"
import { KEEPALIVE_MS } from "../keepalive.js"
import crypto from "node:crypto"
import type { ColumnDef, Row, TableSchema, UniqueKey } from "../../core/canonical.js"
import { RowBudget } from "../batching.js"
import { isoToPgEra, normalizeForCompare, toPlainJson } from "../../core/canonical.js"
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
import { PgTypeRegistry, builtinPgTypes, canonicalToPg, pgToCanonical, qualified, quoteIdent } from "./types.js"
import { startPgStream } from "./cdc.js"
import { compareLsn } from "./lsn.js"
import { log } from "../../logger.js"
import { referencingTables, type FkRow } from "../fk.js"

export function pgClientConfig(cfg: ConnectionConfig): pg.ClientConfig {
  const ssl =
    cfg.options.ssl === "require"
      ? { rejectUnauthorized: false }
      : cfg.options.ssl === "verify"
        ? { rejectUnauthorized: true }
        : false
  return {
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.username ?? undefined,
    password: cfg.password ?? undefined,
    ssl,
    application_name: "universal-db-migrator",
    connectionTimeoutMillis: 15_000,
    // QA Q12: the OS default (often 2 hours) left a dead connection unnoticed; first probe after 30 s idle
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_MS,
  }
}

const SYSTEM_SCHEMAS = ["pg_catalog", "information_schema"]
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function tableRef(t: TableSchema) {
  return qualified(t.namespace, t.name)
}

/** Table key ("schema.name") as a regclass expression for a text parameter. */
const REGCLASS_OF = (p: string) => `to_regclass(quote_ident(split_part(${p}, '.', 1)) || '.' || quote_ident(substr(${p}, length(split_part(${p}, '.', 1)) + 2)))`

/** Partitioned table → its leaf partitions ("schema.name", sorted). Only partitioned tables appear. */
export type PartitionLayout = Record<string, string[]>

/** How often a CDC stream looks for partitions attached to or detached from the tables it replicates. */
const PARTITION_POLL_MS = Number(process.env.RM_PG_PARTITION_POLL_MS ?? 5000)

/** A PostgreSQL column default as a portable literal, the current time, a random UUID, or other. */
export function classifyPgDefault(expr: string): { kind: "literal" | "now" | "uuid" | "other"; literal?: string | number | boolean } {
  const e = expr.trim()
  if (/^(now\(\)|CURRENT_TIMESTAMP(\(\d\))?|transaction_timestamp\(\)|statement_timestamp\(\)|clock_timestamp\(\)|LOCALTIMESTAMP(\(\d\))?|CURRENT_DATE)(::[\w\s]+)?$/i.test(e)) return { kind: "now" }
  if (/^(gen_random_uuid|uuid_generate_v4)\(\)$/i.test(e)) return { kind: "uuid" }
  if (/^(true|false)$/i.test(e)) return { kind: "literal", literal: /^true$/i.test(e) }
  const str = /^'((?:[^']|'')*)'(::[\w\s."]+(\[\])?)?$/.exec(e)
  if (str) {
    const v = str[1].replace(/''/g, "'")
    // a numeric literal written as text ('0'::numeric)
    if (str[2] && /::(numeric|integer|bigint|smallint|real|double precision|decimal)/i.test(str[2]) && /^-?\d+(\.\d+)?$/.test(v)) return { kind: "literal", literal: Number(v) }
    return { kind: "literal", literal: v }
  }
  const num = /^\(?(-?\d+(\.\d+)?)\)?(::[\w\s]+)?$/.exec(e)
  if (num) return { kind: "literal", literal: Number(num[1]) }
  return { kind: "other" }
}

/** Converts a canonical value into a pg query parameter. */
export function toPgParam(value: unknown, type?: string, nativeType?: string): unknown {
  if (value === null || value === undefined) return null
  if (Array.isArray(value) && nativeType?.endsWith("[]")) {
    // native PostgreSQL array: node-pg builds the array literal from a JS array
    const el = (v: unknown): unknown => (Array.isArray(v) ? v.map(el) : toPgParam(v))
    return value.map(el)
  }
  if (typeof value === "bigint") return value.toString()
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN"
    if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity"
    // node-pg sends String(-0), which is "0" (QA B2: float8 -0 arrived as 0)
    if (Object.is(value, -0)) return "-0"
    return value
  }
  if (Buffer.isBuffer(value)) return value
  // QA Q18: years before Christ in PostgreSQL's own notation (an ISO "-0043-03-15" is rejected)
  if (typeof value === "string" && (type === "date" || type === "timestamp" || type === "timestamptz")) return isoToPgEra(value) ?? value
  if (type === "json" || type === "array" || type === "document") return JSON.stringify(toPlainJson(value))
  if (typeof value === "object") return JSON.stringify(toPlainJson(value))
  return value
}

/** How long to wait for a previous walsender to let go of a replication slot. */
const SLOT_RELEASE_WAIT_MS = 30_000

/**
 * Waits until no walsender holds the slot. Gives up quietly after `ms`: the stream then reports PostgreSQL's own error
 * ("replication slot ... is active for PID n"), which is retried like any other temporary failure.
 */
export async function waitSlotFree(pool: { query: (sql: string, params: unknown[]) => Promise<{ rows: { active_pid: number | null }[] }> }, slot: string, ms: number) {
  const deadline = Date.now() + ms
  for (;;) {
    const { rows } = await pool.query("SELECT active_pid FROM pg_replication_slots WHERE slot_name = $1", [slot])
    if (!rows.length || rows[0].active_pid === null) return
    if (Date.now() >= deadline) return
    await new Promise((r) => setTimeout(r, 200))
  }
}

export class PostgresConnector implements SourceConnector, TargetConnector {
  readonly type = "postgresql" as const
  private pool: pg.Pool | null = null
  /** Every open connection (pool and dedicated), for cancelRunning. */
  private readonly clients = new Set<pg.Client>()
  private registry: PgTypeRegistry | null = null
  private readonly clientConfig: pg.ClientConfig
  /** Column types of target tables (for parameter conversion), keyed by plan id. */
  private readonly targetPlans = new Map<string, TargetTablePlan>()

  constructor(private readonly cfg: ConnectionConfig) {
    this.clientConfig = pgClientConfig(cfg)
  }

  private async getRegistry(): Promise<PgTypeRegistry> {
    if (!this.registry) {
      const client = new pg.Client({ ...this.clientConfig, types: builtinPgTypes })
      client.on("error", () => {}) // see getPool: errors surface on the query instead of killing the process
      await client.connect()
      try {
        this.registry = await PgTypeRegistry.load(client)
      } finally {
        await client.end()
      }
    }
    return this.registry
  }

  /** Set by close(): pools are not opened again (see closed.ts). */
  private closed = false

  async getPool(): Promise<pg.Pool> {
    if (this.closed) throw new ConnectorClosedError()
    if (!this.pool) {
      const registry = await this.getRegistry()
      this.pool = new pg.Pool({
        ...this.clientConfig,
        max: Math.max(4, (this.cfg.maxParallelReaders ?? 4) + 2),
        idleTimeoutMillis: 20_000,
        types: registry.pgTypes,
      })
      this.pool.on("error", (err) => {
        // an idle client lost its connection: the next query gets a new one; the job is told (onConnectionLost)
        this.lostListener?.(err)
      })
      // A client checked out of the pool has no 'error' listener of pg's own: a connection terminated while a write
      // runs (target restart, failover, pg_terminate_backend) emitted an unhandled 'error' and killed the whole
      // process with every job in it (QA Q4). The listener goes on every client when it is created; the query in
      // progress still fails and the job retries.
      this.pool.on("connect", (c) => {
        c.on("error", (err) => this.lostListener?.(err))
        this.track(c)
      })
    }
    return this.pool
  }

  private lostListener: ((err: Error) => void) | null = null

  onConnectionLost(listener: ((err: Error) => void) | null): void {
    this.lostListener = listener
  }

  async newClient(): Promise<pg.Client> {
    const registry = await this.getRegistry()
    const client = new pg.Client({ ...this.clientConfig, types: registry.pgTypes })
    client.on("error", () => {})
    await client.connect()
    this.track(client)
    return client
  }

  private track(c: pg.Client) {
    this.clients.add(c)
    c.once("end", () => this.clients.delete(c))
  }

  async cancelRunning(): Promise<void> {
    const pids = [...this.clients].map((c) => (c as unknown as { processID?: number }).processID).filter((p): p is number => !!p)
    if (!pids.length) return
    // a separate connection: the pool may be full of the very statements being cancelled
    const admin = new pg.Client({ ...this.clientConfig, types: builtinPgTypes, connectionTimeoutMillis: 10_000 })
    admin.on("error", () => {})
    try {
      await admin.connect()
      await admin.query(
        `SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE pid = ANY($1::int[]) AND state <> 'idle'`,
        [pids]
      )
    } finally {
      await admin.end().catch(() => {})
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const p = this.pool
    this.pool = null
    if (!p) return
    // QA Q12: Pool.end waits for every checked-out client; one stuck on a dead connection never comes back
    let timer: NodeJS.Timeout | undefined
    const ended = await Promise.race([p.end().then(() => true), new Promise<false>((r) => (timer = setTimeout(() => r(false), 10_000)))])
    clearTimeout(timer)
    if (!ended) {
      const clients = (p as unknown as { _clients?: { connection?: { stream?: Socket } }[] })._clients ?? []
      for (const c of clients) c.connection?.stream?.destroy()
    }
  }

  // ------------------------------------------------------------------ source

  async test() {
    const started = Date.now()
    const client = new pg.Client({ ...this.clientConfig, types: builtinPgTypes })
    client.on("error", () => {})
    await client.connect()
    try {
      const { rows } = await client.query("SELECT version() AS v")
      return { version: String(rows[0].v), latencyMs: Date.now() - started }
    } finally {
      await client.end()
    }
  }

  async serverClockMs(): Promise<number> {
    const pool = await this.getPool()
    // text cast: independent of the type parsers registered on the pool
    const { rows } = await pool.query("SELECT (extract(epoch FROM clock_timestamp()) * 1000)::text AS ms")
    return Number(rows[0].ms)
  }

  async introspect(opts: { tables?: string[] } = {}): Promise<TableSchema[]> {
    const all = await this.introspectAll()
    if (!opts.tables) return all
    const wanted = new Set(opts.tables)
    return all.filter((t) => wanted.has(t.key))
  }

  private async introspectAll(): Promise<TableSchema[]> {
    const pool = await this.getPool()
    const schemas = this.cfg.options.schemas?.filter(Boolean)
    const params: unknown[] = [SYSTEM_SCHEMAS]
    let schemaFilter = ""
    if (schemas?.length) {
      params.push(schemas)
      schemaFilter = "AND n.nspname = ANY($2)"
    }
    const { rows } = await pool.query(
      `SELECT n.nspname AS schema, c.relname AS table, c.relreplident AS replident,
              GREATEST(c.reltuples, 0)::bigint::text AS reltuples,
              a.attname AS column, a.attnum, a.attnotnull, a.atttypmod AS typmod, a.attidentity, a.attgenerated,
              format_type(a.atttypid, a.atttypmod) AS formatted,
              bt.typname, bt.typtype, bt.typcategory, et.typname AS elem_typname,
              pg_get_expr(d.adbin, d.adrelid) AS default_expr
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         JOIN pg_type t ON t.oid = a.atttypid
         -- resolve domains to their base type
         JOIN pg_type bt ON bt.oid = CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END
         LEFT JOIN pg_type et ON et.oid = bt.typelem AND bt.typcategory = 'A'
         LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
        WHERE c.relkind IN ('r', 'p')
          AND NOT c.relispartition
          AND n.nspname <> ALL($1)
          AND n.nspname NOT LIKE 'pg\\_toast%'
          AND n.nspname NOT LIKE 'pg\\_temp%'
          ${schemaFilter}
        ORDER BY n.nspname, c.relname, a.attnum`,
      params
    )
    const keys = await pool.query(
      `SELECT n.nspname AS schema, c.relname AS table, ic.relname AS index_name, i.indisprimary AS primary,
              (i.indexprs IS NOT NULL OR i.indpred IS NOT NULL) AS special,
              array(SELECT a.attname::text
                      FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
                      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
                     ORDER BY k.ord) AS columns,
              array_length(i.indkey::int2[], 1) AS ncols
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_class ic ON ic.oid = i.indexrelid
        WHERE (i.indisprimary OR i.indisunique)
          AND n.nspname <> ALL($1)
          ${schemaFilter}
        ORDER BY ic.relname`,
      params
    )

    const fks = await pool.query(
      `SELECT n.nspname AS schema, c.relname AS table, con.conname AS name,
              rn.nspname AS ref_schema, rc.relname AS ref_table,
              array(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
                      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.ord) AS columns,
              array(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
                      JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.ord) AS ref_columns
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_class rc ON rc.oid = con.confrelid
         JOIN pg_namespace rn ON rn.oid = rc.relnamespace
        WHERE con.contype = 'f' AND n.nspname <> ALL($1) ${schemaFilter}
        ORDER BY con.conname`,
      params
    )
    const tables = new Map<string, TableSchema>()
    for (const r of rows) {
      const key = `${r.schema}.${r.table}`
      let t = tables.get(key)
      if (!t) {
        const ri = r.replident as string
        t = {
          key,
          namespace: r.schema,
          name: r.table,
          kind: "table",
          columns: [],
          primaryKey: [],
          uniqueKeys: [],
          estimatedRows: Number(r.reltuples),
          replicaIdentity: ri === "f" ? "full" : ri === "i" ? "index" : ri === "n" ? "nothing" : "default",
        }
        tables.set(key, t)
      }
      const mapped = pgToCanonical({
        typname: r.typname,
        typtype: r.typtype,
        typcategory: r.typcategory,
        formatted: r.formatted,
        typmod: r.typmod,
        elemTypname: r.elem_typname ?? undefined,
      })
      const col: ColumnDef = {
        name: r.column,
        sourceType: r.formatted,
        nullable: !r.attnotnull,
        autoIncrement: Boolean(r.attidentity) || /^nextval\(/.test(r.default_expr ?? ""),
        ...(r.attgenerated === "s" ? { generated: true } : {}),
        ...mapped,
      }
      t.columns.push(col)
    }
    for (const k of keys.rows) {
      const t = tables.get(`${k.schema}.${k.table}`)
      if (!t || k.special) continue
      const cols: string[] = k.columns
      if (!cols.length || cols.length !== k.ncols) continue
      if (k.primary) t.primaryKey = cols
      else {
        const nullable = cols.some((c) => t.columns.find((x) => x.name === c)?.nullable ?? true)
        const uk: UniqueKey = { name: k.index_name, columns: cols, nullable }
        t.uniqueKeys.push(uk)
      }
    }
    for (const f of fks.rows) {
      const t = tables.get(`${f.schema}.${f.table}`)
      if (!t) continue
      ;(t.foreignKeys ??= []).push({
        name: f.name,
        columns: f.columns,
        refTable: `${f.ref_schema}.${f.ref_table}`,
        refColumns: f.ref_columns,
      })
    }
    return [...tables.values()]
  }

  async sampleRandom(table: TableSchema, limit: number, total: number): Promise<Row[]> {
    const pool = await this.getPool()
    const n = Math.max(1, Math.min(limit, 1000))
    // oversample 1.5× then shuffle, so the LIMIT does not cut the end of the table
    const pct = total > n ? Math.min(100, (150 * n) / total) : 100
    const sample = pct < 100 ? ` TABLESAMPLE BERNOULLI (${pct.toFixed(6)})` : ""
    const { rows } = await pool.query(`SELECT * FROM ${tableRef(table)}${sample} ORDER BY random() LIMIT ${n}`)
    return rows
  }

  async sampleRows(table: TableSchema, limit: number): Promise<Row[]> {
    const pool = await this.getPool()
    const order = table.primaryKey.length ? ` ORDER BY ${table.primaryKey.map(quoteIdent).join(", ")}` : ""
    const { rows } = await pool.query(`SELECT * FROM ${tableRef(table)}${order} LIMIT ${Math.max(1, Math.min(limit, 1000))}`)
    return rows
  }

  async countRows(table: TableSchema | TargetTablePlan, filter?: Row): Promise<number> {
    const pool = await this.getPool()
    const ref = "namespace" in table && table.namespace !== undefined ? qualified(table.namespace, table.name) : quoteIdent(table.name)
    const values: unknown[] = []
    let where = ""
    if (filter && Object.keys(filter).length) {
      where =
        " WHERE " +
        Object.entries(filter)
          .map(([k, v]) => {
            values.push(toPgParam(v))
            return `${quoteIdent(k)} = $${values.length}`
          })
          .join(" AND ")
    }
    const { rows } = await pool.query(`SELECT count(*)::text AS n FROM ${ref}${where}`, values)
    return Number(rows[0].n)
  }

  async describeObjects(tables: TableSchema[]): Promise<SourceObjects[]> {
    const pool = await this.getPool()
    const out: SourceObjects[] = []
    for (const t of tables) {
      const rel = (await pool.query<{ oid: number | null }>("SELECT to_regclass($1)::oid AS oid", [tableRef(t)])).rows[0]?.oid
      if (!rel) continue
      const o: SourceObjects = { table: t.key, indexes: [], foreignKeys: [], defaults: [], checks: [], identity: null }
      const { rows: idx } = await pool.query(
        `SELECT i.relname AS name, ix.indisunique AS uniq, pg_get_indexdef(ix.indexrelid) AS def,
                ix.indexprs IS NOT NULL OR ix.indpred IS NOT NULL OR 0 = ANY (ix.indkey::int2[]) AS complex,
                array(SELECT a.attname FROM unnest(ix.indkey::int2[]) WITH ORDINALITY k(n, ord)
                        JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.n ORDER BY k.ord)::text[] AS cols
           FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid
          WHERE ix.indrelid = $1 AND NOT ix.indisprimary ORDER BY i.relname`,
        [rel]
      )
      for (const r of idx) o.indexes.push({ name: r.name, unique: r.uniq, columns: r.cols, ...(r.complex ? { expression: String(r.def) } : {}) })
      const act: Record<string, string> = { a: "NO ACTION", r: "RESTRICT", c: "CASCADE", n: "SET NULL", d: "SET DEFAULT" }
      const { rows: fks } = await pool.query(
        `SELECT c.conname AS name, c.confdeltype AS del, c.confupdtype AS upd, n.nspname || '.' || r.relname AS ref,
                array(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(n, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.ord)::text[] AS cols,
                array(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY k(n, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.ord)::text[] AS rcols
           FROM pg_constraint c JOIN pg_class r ON r.oid = c.confrelid JOIN pg_namespace n ON n.oid = r.relnamespace
          WHERE c.conrelid = $1 AND c.contype = 'f' ORDER BY c.conname`,
        [rel]
      )
      for (const r of fks) o.foreignKeys.push({ name: r.name, columns: r.cols, refTable: r.ref, refColumns: r.rcols, onDelete: act[r.del] ?? "NO ACTION", onUpdate: act[r.upd] ?? "NO ACTION" })
      const { rows: cks } = await pool.query(
        "SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1 AND contype = 'c' ORDER BY conname",
        [rel]
      )
      for (const r of cks) o.checks.push({ name: r.name, expression: String(r.def).replace(/^CHECK \((.*)\)( NOT VALID)?$/s, "$1") })
      const { rows: cols } = await pool.query(
        `SELECT a.attname AS col, a.attidentity AS ident, a.attgenerated AS gen, pg_get_expr(d.adbin, d.adrelid) AS def
           FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
        [rel]
      )
      for (const r of cols) {
        if (r.ident === "a" || r.ident === "d" || /^nextval\(/.test(r.def ?? "")) {
          o.identity ??= r.col
          continue
        }
        if (!r.def || r.gen === "s") continue
        o.defaults.push({ column: r.col, expression: r.def, ...classifyPgDefault(String(r.def)) })
      }
      out.push(o)
    }
    return out
  }

  async checkPrerequisites(tables: TableSchema[], forCdc: boolean): Promise<Prerequisite[]> {
    const pool = await this.getPool()
    const out: Prerequisite[] = []
    const info = (
      await pool.query(
        `SELECT current_setting('server_version_num')::int AS version,
                current_setting('wal_level') AS wal_level,
                current_setting('max_replication_slots')::int AS max_slots,
                current_setting('max_wal_senders')::int AS max_senders,
                (SELECT count(*) FROM pg_replication_slots)::int AS used_slots,
                r.rolreplication AS replication, r.rolsuper AS superuser, current_user AS username
           FROM pg_roles r WHERE r.rolname = current_user`
      )
    ).rows[0]
    out.push({
      key: "version",
      label: "Versi PostgreSQL",
      ok: info.version >= 100000,
      severity: "error",
      detail: `Versi ${Math.floor(info.version / 10000)}.${info.version % 100}`,
      fix: info.version >= 100000 ? undefined : "Butuh PostgreSQL 10 atau lebih baru",
    })
    // SELECT privileges
    if (tables.length) {
      const { rows } = await pool.query(
        `SELECT t AS key FROM unnest($1::text[]) AS t
          WHERE NOT has_table_privilege(current_user, (quote_ident(split_part(t, '.', 1)) || '.' || quote_ident(substr(t, length(split_part(t, '.', 1)) + 2)))::regclass, 'SELECT')`,
        [tables.map((t) => t.key)]
      )
      out.push({
        key: "select",
        label: "Hak SELECT pada tabel",
        ok: rows.length === 0,
        severity: "error",
        detail: rows.length ? `Tidak bisa membaca: ${rows.map((r) => r.key).join(", ")}` : "Semua tabel terpilih bisa dibaca",
        fix: rows.length
          ? rows.map((r) => `GRANT SELECT ON ${r.key.split(".").map(quoteIdent).join(".")} TO ${quoteIdent(info.username)};`).join("\n")
          : undefined,
      })
    }
    if (!forCdc) return out

    out.push({
      key: "wal_level",
      label: "wal_level = logical",
      ok: info.wal_level === "logical",
      severity: "error",
      detail: `wal_level sekarang: ${info.wal_level}`,
      fix:
        info.wal_level === "logical"
          ? undefined
          : "ALTER SYSTEM SET wal_level = logical;  -- lalu restart PostgreSQL",
    })
    out.push({
      key: "replication_role",
      label: "User punya hak REPLICATION",
      ok: info.replication || info.superuser,
      severity: "error",
      detail: info.replication || info.superuser ? `User ${info.username} boleh membaca WAL` : `User ${info.username} belum punya REPLICATION`,
      fix: info.replication || info.superuser ? undefined : `ALTER ROLE ${quoteIdent(info.username)} WITH REPLICATION;`,
    })
    const freeSlots = info.max_slots - info.used_slots
    out.push({
      key: "slots",
      label: "Slot replikasi tersedia",
      ok: freeSlots >= 2,
      severity: freeSlots >= 1 ? "warning" : "error",
      detail: `${freeSlots} dari ${info.max_slots} slot kosong (1 slot per job + 1 slot sementara per tabel yang sedang di-snapshot)`,
      fix: freeSlots >= 2 ? undefined : "ALTER SYSTEM SET max_replication_slots = 20;  -- lalu restart",
    })
    // Tables without a usable replica identity: UPDATE/DELETE would fail ON THE SOURCE once published.
    // read the replica identity live: the cached schema may predate an ALTER TABLE … REPLICA IDENTITY FULL
    const liveIdentity = new Map<string, string>()
    if (tables.length) {
      const { rows } = await pool.query<{ key: string; ri: string }>(
        `SELECT t AS key, c.relreplident AS ri FROM unnest($1::text[]) AS t
           JOIN pg_class c ON c.oid = to_regclass(quote_ident(split_part(t, '.', 1)) || '.' || quote_ident(substr(t, length(split_part(t, '.', 1)) + 2)))`,
        [tables.map((t) => t.key)]
      )
      for (const r of rows) liveIdentity.set(r.key, r.ri === "f" ? "full" : r.ri === "i" ? "index" : r.ri === "n" ? "nothing" : "default")
    }
    const identityOf = (t: TableSchema) => liveIdentity.get(t.key) ?? t.replicaIdentity
    const risky = tables.filter(
      (t) => (identityOf(t) === "default" && t.primaryKey.length === 0) || identityOf(t) === "nothing"
    )
    out.push({
      key: "replica_identity",
      label: "Replica identity tabel tanpa primary key",
      ok: risky.length === 0,
      severity: "error",
      detail: risky.length
        ? `Tabel tanpa primary key harus punya REPLICA IDENTITY FULL sebelum CDC. Tanpa itu, UPDATE/DELETE di aplikasi sumber akan GAGAL setelah tabel masuk publication: ${risky.map((t) => t.key).join(", ")}`
        : "Semua tabel punya primary key atau replica identity",
      fix: risky.length
        ? risky.map((t) => `ALTER TABLE ${tableRef(t)} REPLICA IDENTITY FULL;`).join("\n")
        : undefined,
    })
    // Partitioned tables: a publication without publish_via_partition_root sends partition changes under each
    // partition's name. The job maps them back, but TRUNCATE/DROP of single partitions cannot be replicated.
    const partitioned = await this.partitionedTables(tables.map((t) => t.key))
    if (partitioned.length) {
      const { rows: pubs } = await pool.query<{ pubname: string }>(
        `SELECT DISTINCT p.pubname FROM pg_publication p JOIN pg_publication_rel pr ON pr.prpubid = p.oid
          WHERE pr.prrelid IN (SELECT ${REGCLASS_OF("t")} FROM unnest($1::text[]) AS t) AND NOT p.pubviaroot AND p.pubname NOT LIKE 'rm\\_pub\\_%'`,
        [partitioned]
      )
      const v13 = info.version >= 130000
      out.push({
        key: "partitions",
        label: "Tabel berpartisi",
        ok: v13 && pubs.length === 0,
        severity: "warning",
        detail:
          (v13
            ? `Tabel berpartisi: ${partitioned.join(", ")}. Publication buatan aplikasi memakai publish_via_partition_root; partisi baru dan ATTACH/DETACH PARTITION ikut direplikasi. TRUNCATE atau DROP satu partisi TIDAK direplikasi (job memberi peringatan; ulangi snapshot tabelnya).`
            : `PostgreSQL di bawah 13 tidak punya publish_via_partition_root; perubahan partisi dipetakan ke tabel induknya oleh job.`) +
          (pubs.length ? ` Publication manual tanpa publish_via_partition_root: ${pubs.map((p) => p.pubname).join(", ")}.` : ""),
        fix: pubs.length ? pubs.map((p) => `ALTER PUBLICATION ${quoteIdent(p.pubname)} SET (publish_via_partition_root = true);`).join("\n") : undefined,
      })
    }
    if (!info.superuser && tables.length) {
      const { rows } = await pool.query(
        `SELECT t AS key FROM unnest($1::text[]) AS t
          JOIN pg_class c ON c.oid = (quote_ident(split_part(t, '.', 1)) || '.' || quote_ident(substr(t, length(split_part(t, '.', 1)) + 2)))::regclass
         WHERE NOT pg_has_role(current_user, c.relowner, 'USAGE')`,
        [tables.map((t) => t.key)]
      )
      out.push({
        key: "publication_owner",
        label: "Bisa membuat publication",
        ok: rows.length === 0,
        severity: "warning",
        detail: rows.length
          ? `Membuat publication butuh kepemilikan tabel. Bukan pemilik: ${rows.map((r) => r.key).join(", ")}. Minta DBA membuat publication, lalu isi namanya di pengaturan job.`
          : "User pemilik semua tabel terpilih",
        fix: rows.length
          ? `CREATE PUBLICATION rm_pub_manual FOR TABLE ${tables.map(tableRef).join(", ")};`
          : undefined,
      })
    }
    return out
  }

  async planChunks(table: TableSchema, keyColumns: string[], parallelism: number): Promise<ChunkState[]> {
    const whole: ChunkState = { id: "c0", lower: null, upper: null, lastKey: null, done: false, rowsRead: 0 }
    if (parallelism <= 1 || keyColumns.length === 0) return [whole]
    const first = table.columns.find((c) => c.name === keyColumns[0])
    if (!first || !["int16", "int32", "int64"].includes(first.type)) return [whole]
    const pool = await this.getPool()
    const col = quoteIdent(first.name)
    const { rows } = await pool.query(`SELECT min(${col})::text AS lo, max(${col})::text AS hi FROM ${tableRef(table)}`)
    if (rows[0].lo === null) return [whole]
    const lo = BigInt(rows[0].lo)
    const hi = BigInt(rows[0].hi)
    const span = hi - lo + 1n
    const n = BigInt(Math.min(parallelism, 64))
    if (span < n * 1000n) return [whole]
    const step = span / n
    const chunks: ChunkState[] = []
    for (let i = 0n; i < n; i++) {
      const lower = i === 0n ? null : (lo + step * i).toString()
      const upper = i === n - 1n ? null : (lo + step * (i + 1n)).toString()
      chunks.push({ id: `c${i}`, lower, upper, lastKey: null, done: false, rowsRead: 0 })
    }
    return chunks
  }

  async openTableReader(
    table: TableSchema,
    keyColumns: string[],
    opts: { consistent: boolean; readers: number }
  ): Promise<TableReader> {
    const readers: pg.Client[] = []
    let replication: pg.Client | null = null
    let point: SnapshotPoint | null = null
    try {
      let snapshotName: string | null = null
      if (opts.consistent) {
        replication = new pg.Client({ ...this.clientConfig, replication: "database", types: builtinPgTypes } as pg.ClientConfig)
        replication.on("error", () => {})
        await replication.connect()
        const version = Number((await (await this.getPool()).query("SHOW server_version_num")).rows[0].server_version_num)
        const slot = `rm_tmp_${crypto.randomBytes(6).toString("hex")}`
        const sql =
          version >= 150000
            ? `CREATE_REPLICATION_SLOT ${slot} TEMPORARY LOGICAL pgoutput (SNAPSHOT 'export')`
            : `CREATE_REPLICATION_SLOT ${slot} TEMPORARY LOGICAL pgoutput EXPORT_SNAPSHOT`
        const res = await replication.query(sql)
        snapshotName = res.rows[0].snapshot_name
        point = { lsn: res.rows[0].consistent_point }
      }
      const count = Math.max(1, opts.readers)
      for (let i = 0; i < count; i++) {
        const c = await this.newClient()
        readers.push(c)
        if (snapshotName) {
          await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
          await c.query(`SET TRANSACTION SNAPSHOT '${snapshotName.replace(/'/g, "''")}'`)
        }
      }
    } catch (err) {
      await Promise.allSettled(readers.map((c) => c.end()))
      if (replication) await replication.end().catch(() => {})
      throw err
    }

    const free = [...readers]
    const waiters: ((c: pg.Client) => void)[] = []
    const acquire = () =>
      new Promise<pg.Client>((resolve) => {
        const c = free.pop()
        if (c) resolve(c)
        else waiters.push(resolve)
      })
    const release = (c: pg.Client) => {
      const w = waiters.shift()
      if (w) w(c)
      else free.push(c)
    }
    const inSnapshot = Boolean(point)
    const cols = table.columns.map((c) => quoteIdent(c.name)).join(", ")
    const ref = tableRef(table)

    const reader: TableReader = {
      point,
      readChunk: async (chunk, batchSize, onBatch, signal) => {
        const client = await acquire()
        try {
          if (keyColumns.length === 0) {
            // No key: one cursor over the whole table (not resumable).
            if (!inSnapshot) await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
            const cursor = `rm_cur_${crypto.randomBytes(4).toString("hex")}`
            await client.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR SELECT ${cols} FROM ${ref}`)
            try {
              const budget = new RowBudget(batchSize)
              for (;;) {
                if (signal.aborted) throw new Error("dibatalkan")
                const limit = budget.next
                const { rows } = await client.query(`FETCH ${limit} FROM ${cursor}`)
                if (!rows.length) break
                budget.observe(rows)
                await onBatch(rows, null)
                if (rows.length < limit) break
              }
            } finally {
              await client.query(`CLOSE ${cursor}`).catch(() => {})
              if (!inSnapshot) await client.query("COMMIT").catch(() => {})
            }
            return
          }
          const keyList = keyColumns.map(quoteIdent)
          const firstKey = keyList[0]
          let last = chunk.lastKey
          const budget = new RowBudget(batchSize)
          for (;;) {
            if (signal.aborted) throw new Error("dibatalkan")
            const limit = budget.next
            const values: unknown[] = []
            const conds: string[] = []
            if (chunk.lower !== null) {
              values.push(toPgParam(chunk.lower))
              conds.push(`${firstKey} >= $${values.length}`)
            }
            if (chunk.upper !== null) {
              values.push(toPgParam(chunk.upper))
              conds.push(`${firstKey} < $${values.length}`)
            }
            if (last) {
              const ph = last.map((v) => {
                values.push(toPgParam(v))
                return `$${values.length}`
              })
              conds.push(`(${keyList.join(", ")}) > (${ph.join(", ")})`)
            }
            const where = conds.length ? ` WHERE ${conds.join(" AND ")}` : ""
            const { rows } = await client.query(
              `SELECT ${cols} FROM ${ref}${where} ORDER BY ${keyList.join(", ")} LIMIT ${limit}`,
              values
            )
            if (!rows.length) break
            budget.observe(rows)
            const lastRow = rows[rows.length - 1]
            last = keyColumns.map((k) => lastRow[k])
            await onBatch(rows, last)
            if (rows.length < limit) break
          }
        } finally {
          release(client)
        }
      },
      close: async () => {
        await Promise.allSettled(
          readers.map(async (c) => {
            if (inSnapshot) await c.query("COMMIT").catch(() => {})
            await c.end()
          })
        )
        if (replication) await replication.end().catch(() => {})
      },
    }
    return reader
  }

  async readByKeys(table: TableSchema | TargetTablePlan, keyColumns: string[], keys: unknown[][]): Promise<Row[]> {
    if (!keys.length) return []
    const pool = await this.getPool()
    const ref = table.namespace !== undefined ? qualified(table.namespace, table.name) : quoteIdent(table.name)
    const out: Row[] = []
    const perQuery = Math.max(1, Math.floor(30000 / keyColumns.length))
    for (let i = 0; i < keys.length; i += perQuery) {
      const part = keys.slice(i, i + perQuery)
      const values: unknown[] = []
      const tuples = part.map((k) => `(${k.map((v) => (values.push(toPgParam(v)), `$${values.length}`)).join(", ")})`)
      const { rows } = await pool.query(
        `SELECT * FROM ${ref} WHERE (${keyColumns.map(quoteIdent).join(", ")}) IN (${tuples.join(", ")})`,
        values
      )
      out.push(...rows)
    }
    return out
  }

  async prepareCdc(ctx: { jobSeq: number; jobKey: string; tables: TableSchema[]; resources: CdcResources; publication?: string }) {
    const pool = await this.getPool()
    // Protect the source: publishing a table without replica identity makes its UPDATE/DELETE fail.
    const unsafe = ctx.tables.filter(
      (t) => (t.replicaIdentity === "default" && t.primaryKey.length === 0) || t.replicaIdentity === "nothing"
    )
    if (unsafe.length) {
      throw new Error(
        `Tabel tanpa primary key harus diberi REPLICA IDENTITY FULL sebelum CDC (jika tidak, UPDATE/DELETE di aplikasi sumber akan gagal): ${unsafe
          .map((t) => `ALTER TABLE ${tableRef(t)} REPLICA IDENTITY FULL;`)
          .join(" ")}`
      )
    }
    const resources: CdcResources = { ...ctx.resources }
    const suffix = `${ctx.jobSeq}_${ctx.jobKey.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12)}`
    let slot = (resources.slot as string) ?? `rm_slot_${suffix}`
    if (resources.slot) {
      // a stored slot that lives in another database was never ours (older versions named slots by job number only)
      const { rows } = await pool.query("SELECT 1 FROM pg_replication_slots WHERE slot_name = $1 AND database <> current_database()", [slot])
      if (rows.length) slot = `rm_slot_${suffix}`
    }
    let publication = ctx.publication || (resources.publication as string) || `rm_pub_${suffix}`
    const tableList = ctx.tables.map(tableRef).join(", ")

    if (ctx.publication) {
      const { rows } = await pool.query("SELECT 1 FROM pg_publication WHERE pubname = $1", [ctx.publication])
      if (!rows.length) throw new Error(`Publication "${ctx.publication}" tidak ditemukan di database sumber`)
      resources.publicationCreated = false
    } else {
      const { rows } = await pool.query("SELECT 1 FROM pg_publication WHERE pubname = $1", [publication])
      // publish_via_partition_root: changes of every partition (also partitions created or attached later, and rows
      // moving between partitions) arrive under the partitioned table's own name, which is what the job replicates.
      // Without it they arrive under each partition's name and were dropped (QA Q2). PostgreSQL 13+.
      const viaRoot = (await this.serverVersionNum()) >= 130000
      try {
        if (rows.length) {
          await pool.query(`ALTER PUBLICATION ${quoteIdent(publication)} SET TABLE ${tableList}`)
          if (viaRoot) await pool.query(`ALTER PUBLICATION ${quoteIdent(publication)} SET (publish_via_partition_root = true)`)
        } else
          await pool.query(`CREATE PUBLICATION ${quoteIdent(publication)} FOR TABLE ${tableList}${viaRoot ? " WITH (publish_via_partition_root = true)" : ""}`)
      } catch (err) {
        throw new Error(
          `Gagal membuat publication ${publication}: ${(err as Error).message}. Minta DBA membuat publication untuk tabel-tabel ini lalu isi namanya di pengaturan job.`
        )
      }
      resources.publicationCreated = true
    }
    publication = ctx.publication || publication
    resources.publication = publication

    const existing = await pool.query<{ lsn: string | null; database: string | null; same_db: boolean }>(
      `SELECT confirmed_flush_lsn::text AS lsn, database, database = current_database() AS same_db
         FROM pg_replication_slots WHERE slot_name = $1`,
      [slot]
    )
    if (existing.rows.length && !existing.rows[0].same_db) {
      throw new Error(
        `Slot replikasi ${slot} sudah dipakai database lain (${existing.rows[0].database}). Hapus slot itu (SELECT pg_drop_replication_slot('${slot}')) atau ulangi snapshot job ini.`
      )
    }
    const parts = await this.partitionLayout(ctx.tables.map((t) => t.key))
    let start: string
    if (existing.rows.length) {
      start = existing.rows[0].lsn ?? "0/0"
    } else {
      const { rows } = await pool.query("SELECT lsn::text AS lsn FROM pg_create_logical_replication_slot($1, 'pgoutput')", [slot])
      start = rows[0].lsn
    }
    resources.slot = slot
    return { start: { lsn: start, parts }, resources }
  }

  /** Tabel baru saat CDC: a publication the DBA owns must already publish the tables (the app never alters it). */
  async cdcTableFixes(tables: TableSchema[], ctx: { resources: CdcResources; publication?: string }): Promise<string[]> {
    const publication = ctx.publication || (ctx.resources.publication as string | undefined)
    if (!publication || (ctx.resources.publicationCreated && !ctx.publication)) return []
    const missing = await this.unpublished(publication, tables)
    return missing.map((t) => `ALTER PUBLICATION ${quoteIdent(publication)} ADD TABLE ${tableRef(t)};`)
  }

  /** Tabel baru saat CDC: adds the tables to the publication this job created (its own resource, like at creation). */
  async addCdcTables(tables: TableSchema[], ctx: { resources: CdcResources; publication?: string }): Promise<CdcResources> {
    const publication = ctx.resources.publication as string | undefined
    if (!publication || !ctx.resources.publicationCreated || ctx.publication) return ctx.resources
    const missing = await this.unpublished(publication, tables)
    if (missing.length) await (await this.getPool()).query(`ALTER PUBLICATION ${quoteIdent(publication)} ADD TABLE ${missing.map(tableRef).join(", ")}`)
    return ctx.resources
  }

  private async unpublished(publication: string, tables: TableSchema[]): Promise<TableSchema[]> {
    const { rows } = await (await this.getPool()).query<{ key: string }>(
      `SELECT t AS key FROM unnest($2::text[]) AS t
        WHERE NOT EXISTS (SELECT 1 FROM pg_publication p WHERE p.pubname = $1 AND p.puballtables)
          AND NOT EXISTS (SELECT 1 FROM pg_publication_tables pt WHERE pt.pubname = $1 AND pt.schemaname || '.' || pt.tablename = t)`,
      [publication, tables.map((t) => t.key)]
    )
    const keys = new Set(rows.map((r) => r.key))
    return tables.filter((t) => keys.has(t.key))
  }

  private versionNum: number | null = null
  private async serverVersionNum(): Promise<number> {
    if (this.versionNum === null) {
      const { rows } = await (await this.getPool()).query("SELECT current_setting('server_version_num')::int AS v")
      this.versionNum = Number(rows[0].v)
    }
    return this.versionNum
  }

  /** Leaf partitions of each partitioned table among `keys` (PostgreSQL 12+; empty on older servers). */
  async partitionLayout(keys: string[]): Promise<PartitionLayout> {
    if (!keys.length || (await this.serverVersionNum()) < 120000) return {}
    const { rows } = await (await this.getPool()).query<{ root: string; leaf: string }>(
      `SELECT t AS root, n.nspname || '.' || c.relname AS leaf
         FROM unnest($1::text[]) AS t
         JOIN pg_class r ON r.oid = ${REGCLASS_OF("t")} AND r.relkind = 'p'
         CROSS JOIN LATERAL pg_partition_tree(r.oid) pt
         JOIN pg_class c ON c.oid = pt.relid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE pt.isleaf`,
      [keys]
    )
    const out: PartitionLayout = {}
    for (const r of rows) (out[r.root] ??= []).push(r.leaf)
    for (const k of Object.keys(out)) out[k].sort()
    return out
  }

  /** Partitioned tables among `keys` (also those without any partition yet). */
  private async partitionedTables(keys: string[]): Promise<string[]> {
    if (!keys.length) return []
    const { rows } = await (await this.getPool()).query<{ k: string }>(
      `SELECT t AS k FROM unnest($1::text[]) AS t JOIN pg_class r ON r.oid = ${REGCLASS_OF("t")} WHERE r.relkind = 'p'`,
      [keys]
    )
    return rows.map((r) => r.k)
  }

  /** Reads every row of one (leaf) table in batches, by physical order. */
  private async *readAllRows(key: string): AsyncGenerator<Row[]> {
    const pool = await this.getPool()
    const [ns, ...rest] = key.split(".")
    const ref = qualified(ns, rest.join("."))
    let last: string | null = null
    for (;;) {
      const { rows }: { rows: Row[] } = await pool.query(
        `SELECT ctid::text AS "__rm_ctid", * FROM ONLY ${ref} ${last ? "WHERE ctid > $1::tid" : ""} ORDER BY ctid LIMIT 5000`,
        last ? [last] : []
      )
      if (!rows.length) return
      last = String(rows[rows.length - 1].__rm_ctid)
      for (const r of rows) delete r.__rm_ctid
      yield rows
      if (rows.length < 5000) return
    }
  }

  async streamChanges(ctx: {
    from: CdcPosition
    tables: TableSchema[]
    resources: CdcResources
    onTransaction: (tx: CdcTransaction) => Promise<void>
    onIdle?: (info: { position?: CdcPosition }) => void
  }): Promise<CdcStream> {
    const slotName = ctx.resources.slot as string
    const pool = await this.getPool()
    const { rows } = await pool.query<{ database: string | null; same_db: boolean }>(
      "SELECT database, database = current_database() AS same_db FROM pg_replication_slots WHERE slot_name = $1",
      [slotName]
    )
    if (!rows.length) {
      throw new Error(
        `Slot replikasi ${slotName} tidak ada lagi di sumber (mungkin dihapus manual). Perubahan sejak posisi terakhir tidak bisa diambil; pilih "Ulangi snapshot" agar slot baru dibuat dan data disalin ulang.`
      )
    }
    if (!rows[0].same_db) {
      throw new Error(
        `Slot replikasi ${slotName} milik database lain (${rows[0].database}). Pilih "Ulangi snapshot" agar job membuat slot barunya sendiri.`
      )
    }
    // The walsender of a previous run (pause, restart, a dropped connection) can still hold the slot for a moment.
    await waitSlotFree(pool, slotName, SLOT_RELEASE_WAIT_MS)
    const registry = await this.getRegistry()

    // ── partitioned tables (QA Q2) ──
    const keys = ctx.tables.map((t) => t.key)
    const byKey = new Map(ctx.tables.map((t) => [t.key, t]))
    const partitioned = await this.partitionedTables(keys)
    let layout: PartitionLayout = await this.partitionLayout(keys)
    // the layout the job had applied when it stopped; positions written by older versions have none
    const applied = (ctx.from.parts as PartitionLayout | undefined) ?? null
    const warnings = new Set<string>((ctx.from.partWarn as string[] | undefined) ?? [])
    if (partitioned.length) {
      const pub = (
        await pool.query<{ via: boolean | null }>("SELECT pubviaroot AS via FROM pg_publication WHERE pubname = $1", [ctx.resources.publication]).catch(
          () => ({ rows: [] as { via: boolean | null }[] })
        )
      ).rows[0]
      const viaRoot = pub?.via === true
      if (!applied && !viaRoot) {
        // an older version dropped every change of these partitions (they arrived under the partitions' names)
        warnings.add(
          `Job ini berjalan dengan versi lama yang MENGABAIKAN perubahan pada partisi ${partitioned.join(", ")}: target bisa sudah tidak sama. Pilih "Ulangi snapshot".`
        )
      }
      if (!viaRoot && ctx.resources.publicationCreated && (await this.serverVersionNum()) >= 130000) {
        await pool
          .query(`ALTER PUBLICATION ${quoteIdent(String(ctx.resources.publication))} SET (publish_via_partition_root = true)`)
          .catch((err) => log.warn("publish_via_partition_root gagal diaktifkan", { error: (err as Error).message }))
      }
    }
    // a relation of a partition we know (now or when the job stopped) belongs to its root, also once detached
    const leafRoot = new Map<string, string>()
    for (const l of [applied ?? {}, layout]) for (const [root, leaves] of Object.entries(l)) for (const leaf of leaves) leafRoot.set(leaf, root)

    let current: PartitionLayout = applied ?? layout
    let stopped = false
    const stream = await startPgStream({
      clientConfig: this.clientConfig,
      registry,
      slot: ctx.resources.slot as string,
      publication: ctx.resources.publication as string,
      fromLsn: (ctx.from.lsn as string) ?? "0/0",
      tables: new Set(keys),
      onTransaction: ctx.onTransaction,
      onIdle: ctx.onIdle,
      positionExtra: () => (partitioned.length ? { parts: current, ...(warnings.size ? { partWarn: [...warnings] } : {}) } : {}),
      resolveRoot: partitioned.length
        ? async (oid, key) => {
            const known = leafRoot.get(key)
            if (known) return known
            const { rows } = await pool.query<{ root: string }>(
              `SELECT n.nspname || '.' || c.relname AS root FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.oid = pg_partition_root($1::oid)`,
              [oid]
            )
            return rows[0]?.root ?? null
          }
        : undefined,
      onPartitionTruncate: (leaf, root) => {
        warnings.add(
          `TRUNCATE partisi ${leaf} tidak direplikasi (tabel ${root} di target tidak dikosongkan seluruhnya): baris lama partisi itu masih ada di target. Ulangi snapshot tabel ${root}.`
        )
        log.warn("TRUNCATE partisi tidak direplikasi", { leaf, root })
      },
    })

    // Attached partitions bring rows that never passed through the WAL as inserts; detached ones take rows away
    // without deletes. Once the stream has delivered everything up to the moment the change was seen, the rows of
    // an attached partition are upserted and those of a detached one deleted; later WAL changes then apply on top.
    const reconcile = async (next: PartitionLayout) => {
      const lsn = (await pool.query<{ l: string }>("SELECT pg_current_wal_lsn()::text AS l")).rows[0].l
      while (!stopped && compareLsn(stream.deliveredLsn(), lsn) < 0) await sleep(200)
      if (stopped) return false
      for (const root of new Set([...Object.keys(current), ...Object.keys(next)])) {
        const before = new Set(current[root] ?? [])
        const after = new Set(next[root] ?? [])
        const table = byKey.get(root)
        if (!table) continue
        for (const leaf of after) {
          if (before.has(leaf)) continue
          leafRoot.set(leaf, root)
          for await (const rows of this.readAllRows(leaf)) {
            if (stopped) return false
            await stream.inject(rows.map((after) => ({ op: "insert" as const, tableKey: root, after })))
          }
          log.info("partisi baru disalin", { root, leaf })
        }
        for (const leaf of before) {
          if (after.has(leaf)) continue
          const exists = (await pool.query("SELECT to_regclass($1) IS NOT NULL AS e", [leaf.split(".").map((p) => quoteIdent(p)).join(".")])).rows[0].e
          if (!exists) {
            warnings.add(`Partisi ${leaf} dihapus (DROP) dari ${root}: barisnya masih ada di target. Ulangi snapshot tabel ${root}.`)
            continue
          }
          const keyCols = table.primaryKey
          for await (const rows of this.readAllRows(leaf)) {
            if (stopped) return false
            await stream.inject(
              rows.map((before) => ({
                op: "delete" as const,
                tableKey: root,
                before,
                key: keyCols.length ? Object.fromEntries(keyCols.map((c) => [c, before[c]])) : null,
              }))
            )
          }
          log.info("partisi dilepas, barisnya dihapus di target", { root, leaf })
        }
      }
      current = next
      // a synthetic transaction stores the new layout even when no row moved
      await stream.inject([])
      return true
    }
    let checking = false
    const check = async () => {
      if (checking || stopped || !partitioned.length) return
      checking = true
      try {
        layout = await this.partitionLayout(keys)
        if (JSON.stringify(layout) !== JSON.stringify(current)) await reconcile(layout)
      } catch (err) {
        log.warn("pemeriksaan partisi gagal", { error: (err as Error).message })
      } finally {
        checking = false
      }
    }
    // a warning found at start is stored at once, not only with the next transaction
    if (warnings.size) await stream.inject([])
    void check()
    const timer = partitioned.length ? setInterval(() => void check(), PARTITION_POLL_MS) : null
    return {
      ...stream,
      // stop() returns once the slot is really released, so a job that resumes at once does not collide with it
      async stop() {
        stopped = true
        if (timer) clearInterval(timer)
        await stream.stop()
        await waitSlotFree(pool, slotName, SLOT_RELEASE_WAIT_MS).catch(() => {})
      },
    }
  }

  async cdcBacklog(ctx: { resources: CdcResources; read: CdcPosition | null; applied: CdcPosition | null }): Promise<CdcBacklog> {
    const pool = await this.getPool()
    const applied = String(ctx.applied?.lsn ?? "0/0")
    const { rows } = await pool.query<{
      head: string
      behind: string | null
      retained: string | null
      wal_status: string | null
      found: boolean
      reading: boolean
      sent_caught_up: boolean | null
      sent: string | null
      confirmed: string | null
      unread: string | null
    }>(
      `WITH h AS (SELECT CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_lsn() END AS head)
       SELECT h.head::text AS head,
              pg_wal_lsn_diff(h.head, GREATEST($2::pg_lsn, s.confirmed_flush_lsn))::bigint::text AS behind,
              pg_wal_lsn_diff(h.head, s.restart_lsn)::bigint::text AS retained,
              s.wal_status, s.slot_name IS NOT NULL AS found, s.active_pid IS NOT NULL AS reading,
              -- the walsender decodes all WAL (also other databases): when it has sent up to the head, nothing is unread
              (SELECT r.sent_lsn >= h.head FROM pg_stat_replication r WHERE r.pid = s.active_pid) AS sent_caught_up,
              -- how far the walsender has decoded: a big transaction is decoded for a long time before it is sent
              (SELECT r.sent_lsn::text FROM pg_stat_replication r WHERE r.pid = s.active_pid) AS sent,
              s.confirmed_flush_lsn::text AS confirmed,
              (SELECT pg_wal_lsn_diff(h.head, r.sent_lsn)::bigint::text FROM pg_stat_replication r WHERE r.pid = s.active_pid) AS unread
         FROM h LEFT JOIN pg_replication_slots s ON s.slot_name = $1`,
      [String(ctx.resources.slot ?? ""), applied]
    )
    const r = rows[0]
    let warning: string | null = null
    if (!r.found) warning = `Slot ${String(ctx.resources.slot)} tidak ada di server; CDC tidak bisa dilanjutkan tanpa "Ulangi snapshot"`
    else if (r.wal_status === "lost") warning = "WAL yang dibutuhkan slot sudah dihapus server (wal_status=lost); pilih \"Ulangi snapshot\""
    else if (r.wal_status === "unreserved") warning = "Slot melewati max_slot_wal_keep_size dan WAL-nya bisa segera dihapus; jalankan job agar mengejar"
    else if (Number(r.retained ?? 0) > 5 * 1024 ** 3) warning = "Slot menahan lebih dari 5 GB WAL di server sumber"
    const partWarn = [...new Set([...((ctx.applied?.partWarn as string[] | undefined) ?? []), ...((ctx.read?.partWarn as string[] | undefined) ?? [])])]
    if (partWarn.length) warning = [warning, ...partWarn].filter(Boolean).join(" ")
    return {
      head: `LSN ${r.head}`,
      bytes: r.behind === null ? null : Math.max(0, Number(r.behind)),
      retainedBytes: r.retained === null ? null : Math.max(0, Number(r.retained)),
      // no walsender holds the slot yet (just (re)connected): nothing has been read, so it is not caught up. Unknown
      // (null) only when a walsender reads but its position is not visible to this account
      caughtUp: r.found && !r.reading ? false : (r.sent_caught_up ?? null),
      warning,
      headPoint: { lsn: r.head },
      readPoint: r.sent ? { lsn: r.sent } : r.confirmed ? { lsn: r.confirmed } : null,
      unreadBytes: r.unread === null ? null : Math.max(0, Number(r.unread)),
    }
  }

  describePosition(p: CdcPosition | SnapshotPoint | null | undefined): string {
    if (!p?.lsn) return "–"
    // the replication protocol pads LSNs ("00000000/8C412368"); show them like PostgreSQL does ("0/8C412368")
    const [hi, lo] = String(p.lsn).split("/")
    const trim = (x: string | undefined) => (x ?? "0").replace(/^0+(?=.)/, "").toUpperCase()
    return `LSN ${trim(hi)}/${trim(lo)}`
  }

  async cleanupCdc(resources: CdcResources): Promise<void> {
    const pool = await this.getPool()
    if (resources.slot) {
      // A slot can only be dropped when no walsender uses it.
      await pool.query(
        `SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE slot_name = $1 AND active_pid IS NOT NULL`,
        [resources.slot]
      )
      await pool.query(
        `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = $1`,
        [resources.slot]
      )
    }
    if (resources.publication && resources.publicationCreated) {
      await pool.query(`DROP PUBLICATION IF EXISTS ${quoteIdent(resources.publication as string)}`)
    }
  }

  comparePoints(a: SnapshotPoint, b: SnapshotPoint): number {
    return compareLsn(String(a.lsn), String(b.lsn))
  }

  // ------------------------------------------------------------------ target

  /**
   * TableIdentity (see connectors/types.ts): the server by postmaster start time + listening port (readable by any
   * user, unlike system_identifier), then the database and table OIDs. An unqualified target name resolves through
   * search_path, exactly like the writes do.
   */
  async tableIdentity(ref: { namespace?: string; name: string }): Promise<string | null> {
    const pool = await this.getPool()
    const name = ref.namespace !== undefined ? qualified(ref.namespace, ref.name) : quoteIdent(ref.name)
    const { rows } = await pool.query<{ rel: string | null; db: string; started: string; port: string | null }>(
      `SELECT to_regclass($1)::oid::text AS rel, (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS db,
              to_char(pg_postmaster_start_time() AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS') AS started,
              coalesce(inet_server_port()::text, current_setting('port')) AS port`,
      [name]
    )
    const r = rows[0]
    return r?.rel ? `pg:${r.started}:${r.port}:${r.db}:${r.rel}` : null
  }

  nativeTypeFor(col: { type: import("../../core/canonical.js").CanonicalType; length?: number; precision?: number; scale?: number; isKey: boolean }) {
    return canonicalToPg(col)
  }

  private columnDdl(c: TargetColumn): string {
    return `${quoteIdent(c.name)} ${c.nativeType}${c.nullable ? "" : " NOT NULL"}`
  }

  private createSql(plan: TargetTablePlan): string[] {
    const ref = qualified(plan.namespace, plan.name)
    const defs = plan.columns.map((c) => this.columnDdl(c))
    if (plan.primaryKey.length) defs.push(`PRIMARY KEY (${plan.primaryKey.map(quoteIdent).join(", ")})`)
    const out: string[] = []
    if (plan.namespace) out.push(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(plan.namespace)}`)
    out.push(`CREATE TABLE IF NOT EXISTS ${ref} (\n  ${defs.join(",\n  ")}\n)`)
    for (const idx of plan.indexes) {
      out.push(
        `CREATE ${idx.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${quoteIdent(idx.name)} ON ${ref} (${idx.fields.map(quoteIdent).join(", ")})`
      )
    }
    return out
  }

  async describeEnsure(plans: TargetTablePlan[]): Promise<string[]> {
    const out: string[] = []
    for (const plan of plans) {
      if (plan.action === "recreate") out.push(`DROP TABLE IF EXISTS ${qualified(plan.namespace, plan.name)}`)
      out.push(...this.createSql(plan))
      if (plan.action === "truncate") out.push(`TRUNCATE TABLE ${qualified(plan.namespace, plan.name)}`)
    }
    return out
  }

  async ensureTables(plans: TargetTablePlan[]): Promise<void> {
    const pool = await this.getPool()
    for (const plan of plans) {
      this.targetPlans.set(plan.id, plan)
      for (const sql of this.createSql(plan)) await pool.query(sql)
      // Existing table: add columns that are missing (schema drift).
      const { rows } = await pool.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = coalesce($1, current_schema()) AND table_name = $2`,
        [plan.namespace ?? null, plan.name]
      )
      const existing = new Set(rows.map((r) => r.column_name as string))
      for (const c of plan.columns) {
        if (!existing.has(c.name)) {
          await pool.query(`ALTER TABLE ${qualified(plan.namespace, plan.name)} ADD COLUMN ${quoteIdent(c.name)} ${c.nativeType}`)
        }
      }
    }
  }

  async targetIds(plans: TargetTablePlan[]): Promise<Record<string, string | null>> {
    const pool = await this.getPool()
    const out: Record<string, string | null> = {}
    for (const p of plans) {
      const { rows } = await pool.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [qualified(p.namespace, p.name)])
      out[p.id] = rows[0]?.ok ? "ada" : null
    }
    return out
  }

  async alterColumnTypes(plan: TargetTablePlan, columns: TargetColumn[]): Promise<void> {
    const pool = await this.getPool()
    for (const c of columns) {
      await pool.query(
        `ALTER TABLE ${qualified(plan.namespace, plan.name)} ALTER COLUMN ${quoteIdent(c.name)} TYPE ${c.nativeType} USING ${quoteIdent(c.name)}::${c.nativeType}`
      )
    }
  }

  registerPlans(plans: TargetTablePlan[]) {
    for (const p of plans) this.targetPlans.set(p.id, p)
  }

  async advanceSequences(plan: TargetTablePlan): Promise<string[]> {
    const pool = await this.getPool()
    const ref = qualified(plan.namespace, plan.name)
    const { rows } = await pool.query<{ col: string; seq: string }>(
      `SELECT a.attname AS col, pg_get_serial_sequence($1, a.attname) AS seq FROM pg_attribute a
        WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped AND pg_get_serial_sequence($1, a.attname) IS NOT NULL`,
      [ref]
    )
    const out: string[] = []
    for (const r of rows) {
      const { rows: moved } = await pool.query<{ v: string }>(
        `SELECT setval($1::regclass, m)::text AS v
           FROM (SELECT max(${quoteIdent(r.col)})::bigint AS m FROM ${ref}) x,
                (SELECT COALESCE(last_value, start_value - 1) AS cur FROM pg_sequences
                  WHERE (quote_ident(schemaname) || '.' || quote_ident(sequencename))::regclass = $1::regclass) s
          WHERE m IS NOT NULL AND m > s.cur`,
        [r.seq]
      )
      if (moved.length) out.push(`Sequence ${r.seq} (kolom ${plan.name}.${r.col}) dimajukan ke ${moved[0].v}`)
    }
    return out
  }

  /** Every foreign key in the target database pointing at the given tables (plan ids), including from tables outside the job. */
  async targetReferencingTables(plans: TargetTablePlan[]): Promise<{ parent: string; child: string }[]> {
    const { rows } = await (await this.getPool()).query<FkRow>(
      `SELECT cn.nspname AS cs, c.relname AS ct, pn.nspname AS ps, p.relname AS pt FROM pg_constraint k
         JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace
         JOIN pg_class p ON p.oid = k.confrelid JOIN pg_namespace pn ON pn.oid = p.relnamespace
        WHERE k.contype = 'f' AND p.relname = ANY($1::text[])`,
      [plans.map((p) => p.name)]
    )
    return referencingTables(rows, plans, "public")
  }

  async targetForeignKeys(plans: TargetTablePlan[]): Promise<{ child: string; parent: string }[]> {
    const DEFAULT = "public"
    const { rows } = await (await this.getPool()).query(
      `SELECT cn.nspname AS cs, c.relname AS ct, pn.nspname AS ps, p.relname AS pt FROM pg_constraint k
         JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace
         JOIN pg_class p ON p.oid = k.confrelid JOIN pg_namespace pn ON pn.oid = p.relnamespace
        WHERE k.contype = 'f' AND c.relname = ANY($1::text[])`,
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
    const pool = await this.getPool()
    if (plan.action === "recreate") {
      await pool.query(`DROP TABLE IF EXISTS ${qualified(plan.namespace, plan.name)}`)
      for (const sql of this.createSql(plan)) await pool.query(sql)
      return
    }
    await pool.query(`TRUNCATE TABLE ${qualified(plan.namespace, plan.name)}`)
  }

  async deleteOlderThan(plan: TargetTablePlan, column: string, cutoff: Date): Promise<number> {
    const pool = await this.getPool()
    const r = await pool.query(`DELETE FROM ${qualified(plan.namespace, plan.name)} WHERE ${quoteIdent(column)} < $1`, [cutoff])
    return r.rowCount ?? 0
  }

  async listSqlObjects(): Promise<SqlObject[]> {
    const pool = await this.getPool()
    const schemas = this.cfg.options.schemas?.filter(Boolean)
    const params: unknown[] = [SYSTEM_SCHEMAS]
    let filter = ""
    if (schemas?.length) {
      params.push(schemas)
      filter = " AND n.nspname = ANY($2)"
    }
    const noExt = (cls: string, col: string) => `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${cls}'::regclass AND d.objid = ${col} AND d.deptype = 'e')`
    const { rows } = await pool.query<{ id: string; kind: SqlObject["kind"]; ns: string; name: string }>(
      `SELECT c.oid::text AS id, CASE c.relkind WHEN 'v' THEN 'view' ELSE 'materialized_view' END AS kind, n.nspname AS ns, c.relname AS name
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('v', 'm') AND n.nspname <> ALL($1) AND n.nspname NOT LIKE 'pg\\_%'${filter} AND ${noExt("pg_class", "c.oid")}
       UNION ALL
       SELECT p.oid::text, CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END, n.nspname,
              p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prokind IN ('f', 'p') AND n.nspname <> ALL($1) AND n.nspname NOT LIKE 'pg\\_%'${filter} AND ${noExt("pg_proc", "p.oid")}
        ORDER BY 3, 4`,
      params
    )
    return rows.map((r) => ({ id: r.id, kind: r.kind, namespace: r.ns, name: r.name }))
  }

  async sqlObjectDefinition(obj: SqlObject): Promise<string | null> {
    if (!/^\d+$/.test(obj.id)) return null
    const pool = await this.getPool()
    if (obj.kind === "view" || obj.kind === "materialized_view") {
      const { rows } = await pool.query<{ ns: string; name: string; def: string; m: boolean }>(
        `SELECT n.nspname AS ns, c.relname AS name, pg_get_viewdef(c.oid, true) AS def, c.relkind = 'm' AS m
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = $1::oid AND c.relkind IN ('v', 'm')`,
        [obj.id]
      )
      const r = rows[0]
      return r ? `CREATE ${r.m ? "MATERIALIZED VIEW" : "VIEW"} ${qualified(r.ns, r.name)} AS\n${r.def}` : null
    }
    const { rows } = await pool.query<{ def: string }>("SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p WHERE p.oid = $1::oid AND p.prokind IN ('f', 'p')", [obj.id])
    return rows[0]?.def ?? null
  }

  async swapShadow(plan: TargetTablePlan, shadow: TargetTablePlan): Promise<void> {
    const pool = await this.getPool()
    const client = await pool.connect()
    const old = `${plan.name}__rm_old`
    let dead: Error | undefined
    try {
      await client.query("BEGIN")
      await client.query(`DROP TABLE IF EXISTS ${qualified(plan.namespace, old)}`)
      await client.query(`ALTER TABLE IF EXISTS ${qualified(plan.namespace, plan.name)} RENAME TO ${quoteIdent(old)}`)
      await client.query(`ALTER TABLE ${qualified(shadow.namespace, shadow.name)} RENAME TO ${quoteIdent(plan.name)}`)
      await client.query(`DROP TABLE IF EXISTS ${qualified(plan.namespace, old)}`)
      await client.query("COMMIT")
    } catch (err) {
      // ROLLBACK failing means the connection itself is gone: drop it instead of returning it to the pool
      if (!(await client.query("ROLLBACK").then(() => true, () => false))) dead = err as Error
      throw err
    } finally {
      client.release(dead)
    }
  }

  private planFor(tableId: string): TargetTablePlan {
    const plan = this.targetPlans.get(tableId)
    if (!plan) throw new Error(`Tabel target ${tableId} belum disiapkan`)
    return plan
  }

  private colType(plan: TargetTablePlan, name: string) {
    return plan.columns.find((c) => c.name === name)?.type
  }

  private param(plan: TargetTablePlan, name: string, value: unknown) {
    const col = plan.columns.find((c) => c.name === name)
    return toPgParam(value, col?.type, col?.nativeType)
  }

  /** QA Q12: writes on a connection that died silently are cut off (see write-watchdog.ts). */
  private watchdog = new WriteWatchdog(async (pids) => {
    const admin = new pg.Client({ ...this.clientConfig, types: builtinPgTypes, connectionTimeoutMillis: 10_000 })
    admin.on("error", () => {})
    try {
      await admin.connect()
      const { rows } = await admin.query<{ pid: number; state: string | null }>(
        "SELECT pid, state FROM pg_stat_activity WHERE pid = ANY($1::int[])",
        [pids]
      )
      // "idle in transaction" while our client waits for a reply: the server is waiting for us
      return new Map(rows.map((r) => [r.pid, r.state === "active" ? "busy" : r.state?.startsWith("idle") ? "waiting" : "busy"] as const))
    } finally {
      await admin.end().catch(() => {})
    }
  })

  async write(ops: WriteOp[]): Promise<void> {
    if (!ops.length) return
    const pool = await this.getPool()
    const client = await pool.connect()
    let dead: Error | undefined
    const inner = client as unknown as { processID?: number; connection?: { stream?: Socket } }
    const done = this.watchdog.begin(inner.processID, inner.connection?.stream)
    try {
      await client.query("BEGIN")
      let i = 0
      while (i < ops.length) {
        const op = ops[i]
        if (op.kind === "upsert" || op.kind === "insert") {
          // Group consecutive upserts/inserts into the same table with the same column set.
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
          if (op.kind === "upsert") await this.execUpsert(client, op.table, group, op.keyColumns)
          else await this.execInsert(client, op.table, group)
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
          await this.execDelete(client, op.table, keys)
          i = j
          continue
        }
        if (op.kind === "deleteMatch") {
          await this.execDeleteMatch(client, op.table, op.row)
        } else if (op.kind === "replaceChildren") {
          await this.execDelete(client, op.table, [op.parentKey])
          if (op.rows.length) await this.execInsert(client, op.table, op.rows)
        } else if (op.kind === "deleteChildren") {
          await this.execDelete(client, op.table, [op.parentKey])
        } else {
          throw new Error(`Operasi ${op.kind} tidak didukung untuk target PostgreSQL`)
        }
        i++
      }
      await client.query("COMMIT")
    } catch (err) {
      if (!(await client.query("ROLLBACK").then(() => true, () => false))) dead = err as Error
      throw err
    } finally {
      done()
      client.release(dead)
    }
  }

  private async execInsert(client: pg.PoolClient, tableId: string, rows: Row[]) {
    if (!rows.length) return
    const plan = this.planFor(tableId)
    const cols = Object.keys(rows[0]).filter((k) => rows[0][k] !== undefined)
    const perStmt = Math.max(1, Math.floor(60000 / Math.max(1, cols.length)))
    for (let s = 0; s < rows.length; s += perStmt) {
      const part = rows.slice(s, s + perStmt)
      const values: unknown[] = []
      const tuples = part.map(
        (r) => `(${cols.map((c) => (values.push(this.param(plan, c, r[c])), `$${values.length}`)).join(", ")})`
      )
      await client.query(
        `INSERT INTO ${qualified(plan.namespace, plan.name)} (${cols.map(quoteIdent).join(", ")}) VALUES ${tuples.join(", ")}`,
        values
      )
    }
  }

  private async execUpsert(client: pg.PoolClient, tableId: string, rows: Row[], keyColumns: string[]) {
    if (!rows.length) return
    const plan = this.planFor(tableId)
    // The same key twice in one statement is an error in PostgreSQL: keep the last version.
    const byKey = new Map<string, Row>()
    for (const r of rows) byKey.set(keyColumns.map((k) => normalizeForCompare(r[k])).join("\u0001"), r)
    const unique = [...byKey.values()]
    const cols = Object.keys(unique[0]).filter((k) => unique[0][k] !== undefined)
    const updateCols = cols.filter((c) => !keyColumns.includes(c))
    const conflict = updateCols.length
      ? `DO UPDATE SET ${updateCols.map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`).join(", ")}`
      : "DO NOTHING"
    const perStmt = Math.max(1, Math.floor(60000 / Math.max(1, cols.length)))
    for (let s = 0; s < unique.length; s += perStmt) {
      const part = unique.slice(s, s + perStmt)
      const values: unknown[] = []
      const tuples = part.map(
        (r) => `(${cols.map((c) => (values.push(this.param(plan, c, r[c])), `$${values.length}`)).join(", ")})`
      )
      await client.query(
        `INSERT INTO ${qualified(plan.namespace, plan.name)} (${cols.map(quoteIdent).join(", ")}) VALUES ${tuples.join(", ")}
         ON CONFLICT (${keyColumns.map(quoteIdent).join(", ")}) ${conflict}`,
        values
      )
    }
  }

  private async execDelete(client: pg.PoolClient, tableId: string, keys: Row[]) {
    if (!keys.length) return
    const plan = this.planFor(tableId)
    const cols = Object.keys(keys[0])
    const perStmt = Math.max(1, Math.floor(60000 / Math.max(1, cols.length)))
    for (let s = 0; s < keys.length; s += perStmt) {
      const part = keys.slice(s, s + perStmt)
      const values: unknown[] = []
      const tuples = part.map(
        (k) => `(${cols.map((c) => (values.push(this.param(plan, c, k[c])), `$${values.length}`)).join(", ")})`
      )
      await client.query(
        `DELETE FROM ${qualified(plan.namespace, plan.name)} WHERE (${cols.map(quoteIdent).join(", ")}) IN (${tuples.join(", ")})`,
        values
      )
    }
  }

  /** Deletes ONE row equal to `row` in every column (tables without a key). */
  private async execDeleteMatch(client: pg.PoolClient, tableId: string, row: Row) {
    const plan = this.planFor(tableId)
    const ref = qualified(plan.namespace, plan.name)
    const values: unknown[] = []
    const conds = Object.keys(row)
      .filter((c) => row[c] !== undefined)
      .map((c) => {
        values.push(this.param(plan, c, row[c]))
        const t = this.colType(plan, c)
        // json/jsonb equality needs a cast of the parameter
        const cast = t === "json" || t === "array" || t === "document" ? "::jsonb" : ""
        return `${quoteIdent(c)} IS NOT DISTINCT FROM $${values.length}${cast}`
      })
    await client.query(`DELETE FROM ${ref} WHERE ctid = (SELECT ctid FROM ${ref} WHERE ${conds.join(" AND ")} LIMIT 1)`, values)
  }

  async scanAll(plan: TargetTablePlan, batchSize: number, onBatch: (rows: Row[]) => Promise<void>): Promise<void> {
    const client = await this.newClient()
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
      await client.query(`DECLARE rm_scan NO SCROLL CURSOR FOR SELECT * FROM ${qualified(plan.namespace, plan.name)}`)
      const budget = new RowBudget(batchSize)
      for (;;) {
        const { rows } = await client.query(`FETCH ${budget.next} FROM rm_scan`)
        if (!rows.length) break
        budget.observe(rows)
        await onBatch(rows)
      }
      await client.query("COMMIT")
    } finally {
      await client.end()
    }
  }

  async readTargetByKeys(plan: TargetTablePlan, keyColumns: string[], keys: Row[]): Promise<Row[]> {
    return this.readByKeys(plan, keyColumns, keys.map((k) => keyColumns.map((c) => k[c])))
  }
}
