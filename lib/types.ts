export type Role = "admin" | "operator" | "viewer"
export type DbType = "postgresql" | "mysql" | "mongodb" | "oracle" | "sqlserver"
export type JobMode = "snapshot" | "snapshot_cdc" | "cdc"
export type JobStatus =
  | "draft"
  | "queued"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"

export const CANONICAL_TYPES = [
  "int16",
  "int32",
  "int64",
  "decimal",
  "float32",
  "float64",
  "boolean",
  "string",
  "text",
  "date",
  "time",
  "timestamp",
  "timestamptz",
  "binary",
  "json",
  "uuid",
  "objectid",
  "array",
  "document",
] as const
export type CanonicalType = (typeof CANONICAL_TYPES)[number]

export type AccessScope = "all" | "limited"

export interface User {
  id: string
  email: string
  name: string
  role: Role
  /** "limited": only the granted connections and the pipelines/jobs between them (admins are always "all") */
  scope?: AccessScope
}

export interface ConnectionOptions {
  ssl?: "disable" | "require" | "verify"
  schemas?: string[]
  authSource?: string
  replicaSet?: string
  directConnection?: boolean
  uri?: string
  sampleSize?: number
  /** Oracle: service of the CDB root (LogMiner runs there when the database is a PDB) */
  cdbService?: string
}

export interface Connection {
  id: string
  name: string
  type: DbType
  host: string
  port: number
  database: string
  username: string | null
  hasPassword: boolean
  options: ConnectionOptions
  maxConcurrentJobs: number
  maxParallelReaders: number
  rowsPerSecond: number
  createdAt: string
  updatedAt: string
  runningJobs?: number
  schemaRefreshedAt?: string | null
  tableCount?: number
}

export interface ColumnDef {
  name: string
  sourceType: string
  type: CanonicalType
  nullable: boolean
  length?: number
  precision?: number
  scale?: number
  autoIncrement?: boolean
  elementType?: CanonicalType
  children?: ColumnDef[]
  elementChildren?: ColumnDef[]
  presence?: number
  mixedTypes?: string[]
}

export interface TableSchema {
  key: string
  namespace: string
  name: string
  kind: "table" | "collection"
  columns: ColumnDef[]
  primaryKey: string[]
  uniqueKeys: { name: string; columns: string[]; nullable: boolean }[]
  foreignKeys?: {
    name: string
    columns: string[]
    refTable: string
    refColumns: string[]
  }[]
  estimatedRows: number
  replicaIdentity?: string
  /** Listing entry only: columns have not been read from the source yet. */
  light?: boolean
}

export interface ColumnMapping {
  source: string
  target: string
  include: boolean
  type?: CanonicalType
  nativeType?: string
}

export type ProcessorKind =
  | "filter"
  | "set"
  | "rename"
  | "remove"
  | "mask"
  | "replace"
  | "convert"
  | "default"
  | "lookup"
  | "flatten"
  | "parseJson"

export interface ProcessorConfig {
  id: string
  kind: ProcessorKind
  enabled?: boolean
  label?: string
  expression?: string
  field?: string
  renames?: { from: string; to: string }[]
  fields?: string[]
  mode?: "full" | "partial" | "email" | "hash" | "null"
  keepStart?: number
  keepEnd?: number
  maskChar?: string
  find?: string
  replacement?: string
  regex?: boolean
  ignoreCase?: boolean
  to?: CanonicalType
  targetField?: string
  entries?: { key: string; value: string }[]
  fallback?: "keep" | "null" | "value"
  fallbackValue?: string
  separator?: string
  removeOriginal?: boolean
}

export type IdentityStrategy =
  | "primaryKey"
  | "uniqueKey"
  | "customKey"
  | "rowHash"
  | "appendOnly"
  | "fullRefresh"

export interface QualityRule {
  id: string
  name: string
  expression: string
  action: "log" | "reject" | "pause"
  thresholdCount: number
  thresholdPercent?: number
  minRows: number
}

export interface TableMapping {
  source: string
  enabled: boolean
  target: { name: string; namespace?: string }
  mode: "table" | "collection" | "embed"
  embed?: {
    parent: string
    field: string
    kind: "array" | "object"
    foreignKey: { child: string; parent: string }[]
  }
  identity: {
    strategy: IdentityStrategy
    columns: string[]
    refreshIntervalMinutes?: number
  }
  columns: ColumnMapping[]
  processors: ProcessorConfig[]
  /** Aturan kualitas data (docs/rancangan/aturan-kualitas.md); absent on pipelines without rules. */
  quality?: QualityRule[]
  /** Riwayat perubahan (docs/rancangan/riwayat-perubahan.md); absent when off. */
  history?: { enabled: boolean; table?: string; retentionDays: number }
  extraColumn?: string
  arrayTables: {
    field: string
    table: string
    parentKeyColumn: string
    indexColumn: string
    columns: ColumnMapping[]
  }[]
  keepUnmapped: boolean
  targetAction: "create" | "truncate" | "recreate"
}

export interface PipelineDefinition {
  tables: TableMapping[]
  /** Aturan massal; a value set per table wins. */
  rules?: BulkRules
}

export interface RenameRule {
  tables: string
  find: string
  replace: string
  regex: boolean
  prefix: string
  suffix: string
}
export interface BulkRules {
  tableNames: RenameRule[]
  columnNames: (RenameRule & { columns: string })[]
  columnTypes: { tables: string; columns: string; sourceType?: string; type: string; nativeType?: string }[]
  masks: { tables: string; columns: string; mode: "full" | "partial" | "email" | "hash" | "null"; keepStart: number; keepEnd: number; maskChar: string }[]
}
export interface RuleChange {
  table: string
  kind: "tableName" | "columnName" | "columnType" | "mask"
  column?: string
  before: string
  after: string
  skipped?: string
}

export interface Pipeline {
  id: string
  name: string
  description: string
  sourceConnectionId: string
  targetConnectionId: string
  definition: PipelineDefinition
  version: number
  createdAt: string
  updatedAt: string
  source?: { name: string; type: DbType }
  target?: { name: string; type: DbType }
  tableCount?: number
  jobCount?: number
}

export interface PlanIssue {
  table?: string
  column?: string
  message: string
}

export interface Prerequisite {
  key: string
  label: string
  ok: boolean
  severity: "error" | "warning" | "info"
  detail: string
  fix?: string
}

export interface PlanResult {
  errors: PlanIssue[]
  warnings: PlanIssue[]
  statements: string[]
  tables: {
    source: string
    target: string
    mode: string
    strategy: string
    estimatedRows: number
    columns: {
      name: string
      type: string
      nativeType: string
      nullable: boolean
    }[]
  }[]
  prerequisites: Prerequisite[]
  prerequisitesError?: string
}

export interface JobSettings {
  batchSize: number
  tableParallelism: number
  readersPerTable: number
  cdcFlushMs: number
  maxRetries: number
  pgPublication?: string
  autoValidate: "none" | "count" | "sample"
  /** Tabel baru saat CDC. Missing on settings stored before the feature (= ignore). */
  newTables?: { mode: "ignore" | "notify" | "auto"; patterns: string[] }
}

export interface JobSummary {
  id: string
  seq: number
  name: string
  pipelineId: string
  pipelineName: string | null
  pipelineVersion: number
  source: { name: string; type: DbType } | null
  target: { name: string; type: DbType } | null
  mode: JobMode
  status: JobStatus
  statusLabel: string
  desiredState: "pause" | "cancel" | "stop" | "restart" | null
  /** tables waiting for "Ulangi tabel" (copied at the job's next start) */
  resnapshotTables: string[]
  priority: number
  dependsOn: { id: string; name: string }[]
  /** dependencies outside the user's access: counted, never named */
  hiddenDependencies: number
  scheduleCron: string | null
  nextRunAt: string | null
  /** the zone the server reads scheduleCron in; null without a schedule */
  scheduleTimezone: string | null
  workerId: string | null
  queuedAt: string | null
  startedAt: string | null
  finishedAt: string | null
  notBefore: string | null
  snapshotCompletedAt: string | null
  runCount: number
  retryCount: number
  error: string | null
  tables: number
  doneTables: number
  estimatedRows: number
  rowsWritten: number
  rowsError: number
  openErrors: number
  progress: number
  phase: string | null
  lagMs: number | null
  cdcState?: CdcState | null
  lastCommitAt: string | null
  createdAt: string
  updatedAt: string
}

export interface JobTable {
  tableKey: string
  phase:
    | "pending"
    | "snapshotting"
    | "snapshotted"
    | "streaming"
    | "skipped"
    | "failed"
  attempt: number
  estimatedRows: number
  rowsRead: number
  rowsWritten: number
  rowsError: number
  chunks: { id: string; done: boolean; rowsRead: number }[]
  lastRefreshAt: string | null
  /** reset by "Ulangi tabel" and not copied yet */
  resnapshot: boolean
  error: string | null
  updatedAt: string
}

export interface StageCounter {
  in: number
  out: number
  dropped: number
  errors: number
  ms: number
}

export interface JobMetrics {
  phase: string
  startedAt: string
  tables: Record<
    string,
    {
      read: number
      written: number
      errors: number
      dropped: number
      ignored: number
      skipped: number
      cdcEvents: number
      estimated: number
      lastEventAt: string | null
      /** Snapshot of the table started / finished in the current run (newer servers only). */
      startedAt?: string | null
      finishedAt?: string | null
      ratePerSec?: number
    }
  >
  stages: Record<string, Record<string, StageCounter>>
  cdc: CdcMetrics
}

export type CdcState =
  "connecting" | "streaming" | "idle" | "reading" | "catching_up" | "stalled"

export interface CdcBacklog {
  head: string
  bytes: number | null
  retainedBytes?: number | null
  retentionSeconds?: number | null
  caughtUp: boolean | null
  warning?: string | null
  checkedAt: string
  error?: string | null
}

/** GoldenGate-style CDC process metrics; fields after `position` are missing on metrics from older runs. */
export interface CdcMetrics {
  transactions: number
  events: number
  lagMs: number | null
  lastCommitAt: string | null
  position: unknown
  state?: CdcState
  connectedAt?: string | null
  lastIdleAt?: string | null
  /** Source clock − worker clock in ms (commit times are corrected by it for lag); null when unknown. */
  sourceClockOffsetMs?: number | null
  reader?: {
    lastReadAt: string | null
    readLagMs: number | null
    position: unknown
    positionLabel: string
    transactions: number
    events: number
  }
  writer?: {
    lastCheckpointAt: string | null
    checkpointLagMs: number | null
    positionLabel: string
    pendingEvents: number
    applying: boolean
    events: number
  }
  backlog?: CdcBacklog | null
}

export interface ThroughputPoint {
  minute: string
  written: number
  errors: number
  cdcEvents: number
  lagMs: number | null
  backlogBytes: number | null
}

export interface JobDetail {
  job: JobSummary & {
    settings: JobSettings
    definition: PipelineDefinition
    waitingReason: string | null
  }
  tables: JobTable[]
  metrics: JobMetrics | null
  metricsUpdatedAt: string | null
  cdc: {
    start: Record<string, unknown> | null
    position: Record<string, unknown> | null
    resources: Record<string, unknown>
    /** checkpoint (or start) position, human readable */
    positionLabel?: string | null
  }
  runs: {
    run_number: number
    worker_id: string
    status: string
    started_at: string
    finished_at: string | null
    error: string | null
  }[]
}

export interface ValidationTableResult {
  table: string
  target: string
  status: "passed" | "failed" | "skipped" | "error"
  sourceCount: number | null
  targetCount: number | null
  compared: number
  mismatched: number
  missing: number
  extra: number
  notes: string[]
  examples: {
    key: unknown
    column?: string
    expected?: unknown
    actual?: unknown
    problem: string
  }[]
  /** Peran viewer: kunci dan nilai contoh dibuang oleh API. */
  valuesHidden?: boolean
}

export interface Validation {
  id: string
  job_id: string
  mode: "count" | "sample" | "full"
  status: "running" | "passed" | "failed" | "error"
  sample_size: number | null
  started_at: string
  finished_at: string | null
  summary: {
    tables: number
    passed: number
    failed: number
    errored: number
    compared: number
    mismatched: number
  } | null
  results: ValidationTableResult[] | null
  error: string | null
  created_by?: string
}

export interface DashboardData {
  counts: {
    connections: number
    pipelines: number
    jobs: number
    openErrors: number
  }
  jobsByStatus: Partial<Record<JobStatus, number>>
  today: { written: number; errors: number }
  days: { day: string; written: number; errors: number }[]
  validations: {
    id: string
    job_id: string
    job_name: string
    mode: "count" | "sample" | "full"
    status: Validation["status"]
    finished_at: string | null
    summary: Validation["summary"]
  }[]
  workers: {
    id: string
    hostname: string
    slots: number
    /** WORKER_CDC_SLOTS: streaming CDC jobs do not use the snapshot slots */
    cdc_slots: number
    heartbeat_at: string
    running: number
    /** running jobs that stream CDC (counted against cdc_slots) */
    running_cdc: number
  }[]
  activeJobs: {
    id: string
    name: string
    mode: JobMode
    status: JobStatus
    phase: string | null
    source: { name: string; type: DbType }
    target: { name: string; type: DbType }
    rowsWritten: number
    estimatedRows: number
    progress: number
    lagMs: number | null
    snapshotDone: boolean
  }[]
}

export interface Worker {
  id: string
  hostname: string
  pid: number | null
  slots: number
  cdc_slots: number
  started_at: string
  heartbeat_at: string
  running: number
  running_cdc: number
}

export interface AuditEntry {
  id: string
  user_email: string | null
  action: string
  entity_type: string | null
  entity_id: string | null
  details: Record<string, unknown> | null
  created_at: string
}

export interface ManagedUser extends User {
  scope: AccessScope
  connectionIds: string[]
  active: boolean
  created_at: string
  last_login_at: string | null
}

export interface JobLog {
  id: number
  ts: string
  level: "debug" | "info" | "warn" | "error"
  message: string
  details: Record<string, unknown> | null
}

export interface ErrorRecord {
  id: number
  table_key: string
  stage: string
  op: string
  payload: unknown
  error: string
  attempts: number
  status: "open" | "resolved" | "ignored"
  created_at: string
  updated_at: string
  /** Peran viewer: payload dibuang dan nilai di pesan disamarkan oleh API. */
  valuesHidden?: boolean
}

// ---------------------------------------------------------------------------
// Notifications & app settings

export type NotificationSubscription =
  | "job.failed"
  | "job.retrying"
  | "job.completed"
  | "cdc.lag"
  | "validation.failed"
  | "schedule.skipped"
  | "table.new"
  | "quality.violated"

export type ChannelType = "telegram" | "email" | "webhook"

export interface NotificationChannel {
  id: string
  name: string
  type: ChannelType
  config: Record<string, unknown>
  events: NotificationSubscription[]
  jobIds: string[]
  enabled: boolean
  /** Which secret fields have a stored value (the values themselves never leave the server). */
  secretSet: Record<string, boolean>
  secretError: string | null
  lastDelivery: { status: "sent" | "failed" | "pending"; error: string | null; at: string } | null
  createdAt: string
  updatedAt: string
}

export interface NotificationDelivery {
  id: number
  channelId: string
  channelName: string
  channelType: ChannelType
  status: "pending" | "sending" | "sent" | "failed"
  attempts: number
  lastError: string | null
  sentAt: string | null
  nextAttemptAt: string
}

export interface NotificationEventItem {
  id: number
  kind: NotificationSubscription | "cdc.lag_recovered"
  severity: "info" | "success" | "warning" | "critical"
  title: string
  body: string
  jobId: string | null
  jobName: string | null
  createdAt: string
  deliveries: NotificationDelivery[]
}

export interface AppSettings {
  publicUrl: string | null
  lagThresholdSeconds: number
  lagSustainMinutes: number
  scheduleTimezone: string | null
}

export interface AppSettingsView {
  settings: AppSettings
  effective: { scheduleTimezone: string; systemTimezone: string; envTimezone: string | null }
}

export interface SchedulePreview {
  timezone: string
  nextRuns: string[]
  error: string | null
}
