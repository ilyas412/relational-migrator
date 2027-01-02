import type { CanonicalType, Row, TableSchema } from "../core/canonical.js"

export type DbType = "postgresql" | "mysql" | "mongodb" | "oracle" | "sqlserver"

export interface ConnectionOptions {
  /** TLS: disable | require (no CA check) | verify (CA check). */
  ssl?: "disable" | "require" | "verify"
  /** PostgreSQL: schemas to introspect (default: all non-system schemas). */
  schemas?: string[]
  /** MongoDB: authSource, replicaSet, directConnection. */
  authSource?: string
  replicaSet?: string
  directConnection?: boolean
  /** MongoDB: use a full connection string instead of host/port (password still from the field). */
  uri?: string
  /** MongoDB: number of documents sampled to infer the schema. */
  sampleSize?: number
  /**
   * Oracle multitenant (CDB): service name of CDB$ROOT, where LogMiner runs for CDC (the connection itself opens the
   * PDB service in `database`). Empty for a non-CDB database.
   */
  cdbService?: string
}

export interface ConnectionConfig {
  id?: string
  name?: string
  type: DbType
  host: string
  port: number
  database: string
  username?: string | null
  password?: string | null
  options: ConnectionOptions
  maxParallelReaders?: number
  rowsPerSecond?: number
}

export interface Prerequisite {
  key: string
  label: string
  ok: boolean
  severity: "error" | "warning" | "info"
  detail: string
  /** SQL/command to fix the problem. */
  fix?: string
}

/** A key range of a table that is read independently (and resumed independently). */
export interface ChunkState {
  id: string
  /** Inclusive lower bound on the first key column (null = open). */
  lower: unknown | null
  /** Exclusive upper bound on the first key column (null = open). */
  upper: unknown | null
  /** Last key read (all key columns, JSON-serializable), null = not started. */
  lastKey: unknown[] | null
  done: boolean
  rowsRead: number
}

/** Consistent point of a table snapshot, comparable with CDC positions of the same source. */
export type SnapshotPoint = Record<string, unknown>
/** Resume position of a CDC stream (JSON). */
export type CdcPosition = Record<string, unknown>

export interface TableReader {
  /** Point the data read by this reader is consistent with (null when not consistent). */
  point: SnapshotPoint | null
  readChunk(
    chunk: ChunkState,
    batchSize: number,
    onBatch: (rows: Row[], lastKey: unknown[] | null) => Promise<void>,
    signal: AbortSignal
  ): Promise<void>
  close(): Promise<void>
}

export interface ChangeEvent {
  /** truncate: every row of the table was removed at the source (TRUNCATE TABLE). */
  op: "insert" | "update" | "delete" | "truncate"
  tableKey: string
  /** Row after the change (insert/update). Columns with undefined were not sent (unchanged TOAST). */
  after?: Row | null
  /** Full row before the change, when the source provides it. */
  before?: Row | null
  /** Key columns of the row (delete/update without full before image). */
  key?: Row | null
  /** Set by the engine for tables with change history: deterministic event id and source commit time. */
  rm?: { id: string; commitMs: number | null }
}

export interface CdcTransaction {
  /** Position to store after this transaction is written (resume point). */
  position: CdcPosition
  /** Comparable position of the commit, used against per-table snapshot points. */
  commit: SnapshotPoint
  events: ChangeEvent[]
  timestampMs: number
}

export interface CdcStream {
  /** Resolves when stopped, rejects on a stream error. */
  done: Promise<void>
  /** Confirms everything up to `position` is durably written (lets the source free logs). */
  ack(position: CdcPosition): Promise<void>
  stop(): Promise<void>
  /**
   * Commit time (ms) of a transaction still being received (begun, not yet delivered), or null. A big transaction
   * takes a while to arrive after the source has sent it all: the job is not idle meanwhile (monitoring B2).
   */
  openTransactionSince?(): number | null
}

export interface CdcResources {
  [k: string]: unknown
}

/** How far the source log is ahead of this job (GoldenGate-style backlog). */
export interface CdcBacklog {
  /** Current end of the source log, human readable (LSN, binlog file:pos, cluster time). */
  head: string
  /** Bytes of source log not yet applied by this job (PostgreSQL WAL / MySQL binlog); null when unknown. */
  bytes: number | null
  /** Source log the server keeps for this job (PostgreSQL slot). */
  retainedBytes?: number | null
  /** How long the source keeps its log (MongoDB oplog window), in seconds. */
  retentionSeconds?: number | null
  /** true when the reader has read everything up to the head; null when the source cannot tell. */
  caughtUp: boolean | null
  /** Something the operator should act on (slot about to be lost, binlog purged…). */
  warning?: string | null
  /** The head as a point comparable with comparePoints, to measure the lag from the source position. */
  headPoint?: SnapshotPoint | null
  /** How far the source reader really is (PostgreSQL: WAL decoded by the walsender), comparable with headPoint. */
  readPoint?: SnapshotPoint | null
  /** Bytes between readPoint and the head, when the source can tell (PostgreSQL). */
  unreadBytes?: number | null
}

/**
 * A foreign key whose ON DELETE / ON UPDATE action changes child rows at the source without those changes reaching
 * the change log (MySQL/InnoDB: cascaded changes are not written to the binlog).
 */
export interface CascadeRule {
  name: string
  /** Table keys, as in TableSchema.key. */
  child: string
  parent: string
  childColumns: string[]
  parentColumns: string[]
  onDelete: "CASCADE" | "SET NULL" | "SET DEFAULT" | "RESTRICT" | "NO ACTION"
  onUpdate: "CASCADE" | "SET NULL" | "SET DEFAULT" | "RESTRICT" | "NO ACTION"
}

/** What makes a source table usable by an application beyond its rows (QA Q11: not carried over by the copy). */
export interface SourceObjects {
  /** TableSchema.key */
  table: string
  /** Secondary indexes and unique constraints (not the primary key). expression: not a plain column list. */
  indexes: { name: string; columns: string[]; unique: boolean; expression?: string }[]
  foreignKeys: { name: string; columns: string[]; refTable: string; refColumns: string[]; onDelete: string; onUpdate: string }[]
  /** kind: literal (value in `literal`), now (current time), uuid (random UUID), other (expression in source syntax). */
  defaults: { column: string; expression: string; kind: "literal" | "now" | "uuid" | "other"; literal?: string | number | boolean }[]
  checks: { name: string; expression: string }[]
  /** Column filled by the database (serial, identity, AUTO_INCREMENT). */
  identity: string | null
}

/** View, prosedur, atau fungsi di sumber (konversi SQL dengan AI); `id` hanya dimengerti konektor yang membuatnya. */
export interface SqlObject {
  id: string
  kind: "view" | "materialized_view" | "procedure" | "function" | "package"
  namespace: string
  name: string
}

export interface SourceConnector {
  readonly type: DbType
  test(): Promise<{ version: string; latencyMs: number }>
  /**
   * Reads table/collection schemas. `tables` (keys "<namespace>.<name>") limits the work to those tables: a job only
   * needs its own tables, and reading a whole database can be slow and load the source (MongoDB samples documents).
   */
  introspect(opts?: { tables?: string[] }): Promise<TableSchema[]>
  /**
   * Cheap listing of what exists (names and estimated sizes, `light: true`, no columns). Only for sources where a
   * full introspect is expensive (MongoDB samples documents); others omit it and `introspect` is used.
   */
  listTables?(): Promise<TableSchema[]>
  /** Konversi SQL dengan AI: daftar view/prosedur/fungsi milik pengguna (bukan objek sistem). Hanya membaca katalog. */
  listSqlObjects?(): Promise<SqlObject[]>
  /** Teks DDL satu objek dari listSqlObjects, atau null bila sudah tidak ada. */
  sqlObjectDefinition?(obj: SqlObject): Promise<string | null>
  /** QA Q14: up to `limit` rows picked at random across the whole table (`total`: its row count). */
  sampleRandom?(table: TableSchema, limit: number, total: number): Promise<Row[]>
  sampleRows(table: TableSchema, limit: number): Promise<Row[]>
  /** Notes about values read from these tables since the last call (e.g. MySQL zero dates read as NULL). */
  takeNotices?(tables: TableSchema[]): string[]
  countRows(table: TableSchema): Promise<number>
  checkPrerequisites(tables: TableSchema[], forCdc: boolean): Promise<Prerequisite[]>
  /**
   * Why this source can never stream changes, whatever a DBA prepares (e.g. SQL Server Express has no Agent and no
   * CDC), or null. Checked when a CDC job is created so it is refused with a clear message instead of failing later.
   */
  cdcUnavailable?(): Promise<string | null>
  /** Splits a table into ranges on its key (or a single range when it can't be split). */
  planChunks(table: TableSchema, keyColumns: string[], parallelism: number): Promise<ChunkState[]>
  /** Opens a reader for one table. consistent=true captures a CDC-comparable snapshot point. */
  openTableReader(table: TableSchema, keyColumns: string[], opts: { consistent: boolean; readers: number }): Promise<TableReader>
  /** Reads rows by key (validation). */
  readByKeys(table: TableSchema, keyColumns: string[], keys: unknown[][]): Promise<Row[]>
  /**
   * Foreign keys of the source whose cascaded changes are missing from the change stream (only MySQL; other
   * sources log cascaded changes as ordinary row changes). Rules where `tables` holds the parent or the child.
   */
  cascadeRules?(tables: TableSchema[]): Promise<CascadeRule[]>
  /** Indexes, foreign keys, defaults, checks and identity of the tables, for the cutover SQL (QA Q11). */
  describeObjects?(tables: TableSchema[]): Promise<SourceObjects[]>
  /** Prepares CDC (slot/publication/binlog position) and returns the starting position. */
  /**
   * jobKey: unique id of the job (UUID without dashes). Resource names (slot, publication, server id)
   * include it so two installations — or a reset metadata database — never collide on one source.
   */
  prepareCdc(ctx: { jobSeq: number; jobKey: string; tables: TableSchema[]; resources: CdcResources; publication?: string }): Promise<{
    start: CdcPosition
    resources: CdcResources
  }>
  streamChanges(ctx: {
    from: CdcPosition
    tables: TableSchema[]
    resources: CdcResources
    onTransaction: (tx: CdcTransaction) => Promise<void>
    /**
     * Called when the source says the reader is caught up and every delivered transaction has been acknowledged.
     * `position` (when given) is a later, safe resume point: an idle job can checkpoint it so the source frees its log.
     */
    onIdle?: (info: { position?: CdcPosition }) => void
    /**
     * Source tables (keys) whose events must carry the row state of their own commit, not a later one (change
     * history). A source that batches several commits into one read (Oracle) reads these per commit.
     */
    exactTables?: string[]
  }): Promise<CdcStream>
  /** Measures the source log ahead of the job; `read` is the last position delivered, `applied` the last checkpoint. */
  cdcBacklog?(ctx: { resources: CdcResources; read: CdcPosition | null; applied: CdcPosition | null }): Promise<CdcBacklog>
  /**
   * Current wall-clock time of the source server (ms since epoch). Commit timestamps come from the source's clock,
   * so the engine uses this to correct lag for clock skew between the source and the worker.
   */
  serverClockMs?(): Promise<number>
  /** Human readable CDC position or commit point. */
  describePosition(p: CdcPosition | SnapshotPoint | null | undefined): string
  /**
   * Tabel baru saat CDC: commands a DBA must run before CDC can follow these tables, beyond checkPrerequisites (e.g. a
   * PostgreSQL publication the DBA owns). Empty = ready.
   */
  cdcTableFixes?(tables: TableSchema[], ctx: { resources: CdcResources; publication?: string }): Promise<string[]>
  /**
   * Tabel baru saat CDC: lets a running CDC follow tables added to the job, before their snapshot point is taken. Only
   * changes the job's own resources (e.g. a publication the app created); returns the updated resources.
   */
  addCdcTables?(tables: TableSchema[], ctx: { resources: CdcResources; publication?: string }): Promise<CdcResources>
  /** Removes CDC resources created for a job (slot, publication). */
  cleanupCdc(resources: CdcResources): Promise<void>
  /** -1/0/1: a < b, equal, a > b (for commit positions vs snapshot points). */
  comparePoints(a: SnapshotPoint, b: SnapshotPoint): number
  close(): Promise<void>
  /** Cancels the statements running right now on this connector's connections (job cancelled); they fail with an error. */
  cancelRunning?(): Promise<void>
  /** See {@link TableIdentity}. */
  tableIdentity?(ref: TableRef): Promise<string | null>
}

// ---------------------------------------------------------------------------
// Target side
// ---------------------------------------------------------------------------

export interface TargetColumn {
  name: string
  type: CanonicalType
  nativeType: string
  nullable: boolean
  elementType?: CanonicalType
  length?: number
  precision?: number
  scale?: number
}

export interface TargetTablePlan {
  /** Unique id inside a job: "<namespace>.<name>". */
  id: string
  kind: "table" | "collection"
  namespace?: string
  name: string
  columns: TargetColumn[]
  primaryKey: string[]
  indexes: { name: string; fields: string[]; unique: boolean }[]
  action: "create" | "truncate" | "recreate"
}

export type WriteOp =
  // relational
  | { kind: "upsert"; table: string; row: Row; keyColumns: string[] }
  | { kind: "insert"; table: string; row: Row }
  | { kind: "delete"; table: string; key: Row }
  | { kind: "deleteMatch"; table: string; row: Row }
  | { kind: "replaceChildren"; table: string; parentKey: Row; rows: Row[] }
  | { kind: "deleteChildren"; table: string; parentKey: Row }
  // mongodb
  | { kind: "replaceDoc"; table: string; id: unknown; doc: Row }
  | { kind: "setFields"; table: string; id: unknown; fields: Row; unset?: string[] }
  | { kind: "insertDoc"; table: string; doc: Row }
  | { kind: "deleteDoc"; table: string; id: unknown }
  | { kind: "embedArrayUpsert"; table: string; parentId: unknown; field: string; elementKey: Row; element: Row; pullFirst: boolean }
  | { kind: "embedArrayPull"; table: string; field: string; elementKey: Row }
  | { kind: "embedObjectSet"; table: string; parentId: unknown; field: string; element: Row; elementKey: Row; pullFirst: boolean }
  | { kind: "embedObjectUnset"; table: string; field: string; elementKey: Row }

export interface WriteOpMeta {
  op: WriteOp
  /** Index into the batch's source events, for error isolation. */
  eventIndex: number
}

export interface TargetConnector {
  readonly type: DbType
  /**
   * Called when the database server closes one of the connector's connections (restart, failover, a killed session).
   * The pool opens a new connection by itself; the job reports it (gladi 27-12-2026: a short cut left no trace).
   */
  onConnectionLost?(listener: ((err: Error) => void) | null): void
  /** Native type for a canonical column + warnings about precision/range loss. */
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
  /** DDL/commands that ensureTables would run (shown in the plan). */
  describeEnsure(plans: TargetTablePlan[]): Promise<string[]>
  ensureTables(plans: TargetTablePlan[]): Promise<void>
  /**
   * Key columns of EXISTING target tables whose collation treats different source keys as equal (case or accent
   * insensitive, trailing spaces ignored): rows would overwrite each other (QA Q10). One message per problem.
   */
  /**
   * QA Q11/E7: moves sequences owned by the target table's own columns (serial/identity of a table created beforehand)
   * past the highest copied value, never lower. Copied rows carry their key, which does not advance the sequence, so
   * the application's first insert failed with "duplicate key". Returns one message per sequence moved.
   */
  advanceSequences?(plan: TargetTablePlan): Promise<string[]>
  /** QA Q16: foreign keys between the given target tables (plan ids), to copy parents before children. */
  targetForeignKeys?(plans: TargetTablePlan[]): Promise<{ child: string; parent: string }[]>
  /** Foreign keys from any target table (also outside the job) pointing at the given plans; child is "schema.table". */
  targetReferencingTables?(plans: TargetTablePlan[]): Promise<{ parent: string; child: string }[]>
  keyCollationIssues?(plans: TargetTablePlan[]): Promise<string[]>
  /**
   * Identity of each target table/collection (plan id → id, null = missing). MongoDB: collection UUID, so a collection
   * dropped and implicitly re-created by a later write is noticed; relational targets: "ada" when the table exists.
   */
  targetIds?(plans: TargetTablePlan[]): Promise<Record<string, string | null>>
  /** Changes the type of existing target columns (source column widened while CDC runs). */
  alterColumnTypes?(plan: TargetTablePlan, columns: TargetColumn[]): Promise<void>
  clearTable(plan: TargetTablePlan): Promise<void>
  /** Riwayat perubahan: deletes rows whose `column` (timestamp) is older than `cutoff`; returns how many. */
  deleteOlderThan?(plan: TargetTablePlan, column: string, cutoff: Date): Promise<number>
  /** Replaces `plan` with the fully loaded `shadow` table atomically (fullRefresh). */
  swapShadow(plan: TargetTablePlan, shadow: TargetTablePlan): Promise<void>
  /** Writes ops in order (one transaction for relational targets). */
  write(ops: WriteOp[]): Promise<void>
  countRows(plan: TargetTablePlan, filter?: Row): Promise<number>
  /** Validation reads (keys are rows holding the key columns). */
  readTargetByKeys(plan: TargetTablePlan, keyColumns: string[], keys: Row[]): Promise<Row[]>
  /** Streams all rows (for multiset validation of tables without a key). */
  scanAll(plan: TargetTablePlan, batchSize: number, onBatch: (rows: Row[]) => Promise<void>): Promise<void>
  /** Validation of embedded children: counts and reads elements. */
  countEmbedded?(collection: string, field: string, kind: "array" | "object"): Promise<number>
  readEmbedded?(collection: string, field: string, keyFields: string[], keys: Row[]): Promise<Row[]>
  close(): Promise<void>
  /** Cancels the statements running right now on this connector's connections (job cancelled); they fail with an error. */
  cancelRunning?(): Promise<void>
  /** See {@link TableIdentity}. */
  tableIdentity?(ref: TableRef): Promise<string | null>
}

/** A table/collection as either side names it: a source table (namespace set) or a target plan (namespace optional). */
export interface TableRef {
  namespace?: string
  name: string
}

/**
 * TableIdentity: a string that is equal for two connections exactly when they reach the same physical table on the same
 * server and database, whatever host name, IP, port or proxy each connection uses (server ids, database ids and
 * object ids, never the configured host). null when the table does not exist. Used to refuse a job whose target is
 * one of its own source tables: truncate/recreate would wipe the source.
 */

/**
 * The source table's structure changed (DDL) while its snapshot was being read, and the source cannot keep reading
 * the old structure (Oracle: AS OF SCN after DROP COLUMN gives ORA-00904/ORA-01466; PostgreSQL and MySQL block the
 * DDL until the snapshot ends instead). The runner reads the table's structure again and restarts its snapshot.
 */
export class SnapshotSchemaChangedError extends Error {}
