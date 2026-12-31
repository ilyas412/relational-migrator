import { pool, type Queryable } from "../db/pool.js"
import type { JobSettings, PipelineDefinition } from "../core/definition.js"
import { jobSettingsSchema } from "../core/definition.js"
import { notFound } from "../http/errors.js"

export type JobMode = "snapshot" | "snapshot_cdc" | "cdc"
export type JobStatus = "draft" | "queued" | "running" | "paused" | "completed" | "failed" | "cancelled"

export interface JobRow {
  id: string
  seq: string
  name: string
  pipeline_id: string
  pipeline_version: number
  source_connection_id: string
  target_connection_id: string
  definition: PipelineDefinition
  mode: JobMode
  status: JobStatus
  desired_state: "pause" | "cancel" | "stop" | "restart" | null
  priority: number
  depends_on: string[]
  schedule_cron: string | null
  next_run_at: string | null
  settings: Partial<JobSettings>
  worker_id: string | null
  lease_until: string | null
  queued_at: string | null
  started_at: string | null
  finished_at: string | null
  snapshot_completed_at: string | null
  restart_snapshot: boolean
  /** tables waiting for a snapshot of their own (docs/rancangan/ulangi-tabel.md) */
  resnapshot_tables: string[]
  /** Tabel baru saat CDC: source tables already seen, and those waiting for a DBA. NULL until the first check. */
  new_tables: { seen: string[]; waiting: string[] } | null
  run_count: number
  retry_count: number
  not_before: string | null
  error: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

export async function getJob(id: string, db: Queryable = pool): Promise<JobRow> {
  const { rows } = await db.query<JobRow>("SELECT * FROM jobs WHERE id = $1", [id])
  if (!rows[0]) throw notFound("Job tidak ditemukan")
  return rows[0]
}

export function jobSettings(job: Pick<JobRow, "settings">): JobSettings {
  return jobSettingsSchema.parse(job.settings ?? {})
}

export interface JobTableRow {
  job_id: string
  table_key: string
  phase: "pending" | "snapshotting" | "snapshotted" | "streaming" | "skipped" | "failed"
  snapshot_point: Record<string, unknown> | null
  snapshot_attempt: number
  estimated_rows: string
  rows_read: string
  rows_written: string
  rows_error: string
  chunks: unknown[]
  needs_clear: boolean
  /** reset for a snapshot of its own (docs/rancangan/ulangi-tabel.md) */
  resnapshot: boolean
  last_refresh_at: string | null
  error: string | null
}

export async function getJobTables(jobId: string): Promise<JobTableRow[]> {
  const { rows } = await pool.query<JobTableRow>("SELECT * FROM job_tables WHERE job_id = $1 ORDER BY table_key", [jobId])
  return rows
}

export interface CheckpointRow {
  job_id: string
  cdc_start: Record<string, unknown> | null
  cdc_position: Record<string, unknown> | null
  resources: Record<string, unknown>
}

export async function getCheckpoint(jobId: string): Promise<CheckpointRow> {
  const { rows } = await pool.query<CheckpointRow>(
    `INSERT INTO job_checkpoints(job_id) VALUES ($1) ON CONFLICT (job_id) DO UPDATE SET job_id = EXCLUDED.job_id RETURNING *`,
    [jobId]
  )
  return rows[0]
}
