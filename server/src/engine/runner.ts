import { fillUnchangedColumns } from "./unchanged.js"
import { foreignKeyLevels } from "./fk-order.js"
import { CascadeExpander, describeCascadeIssue } from "./cascade.js"
import { SourceProgress } from "./source-lag.js"
import { pool, withTransaction } from "../db/pool.js"
import { normalizeForCompare, type TableSchema } from "../core/canonical.js"
import { compilePipeline, type CompiledPipeline, type CompiledTable } from "../core/compile.js"
import { conflictsForCompiled, sameTableMessage } from "./same-table.js"
import type { JobSettings, TableMapping } from "../core/definition.js"
import { transformEvents } from "../core/transform.js"
import { ACTION_LABEL, QUALITY_STAGE, thresholdReached } from "../core/quality.js"
import { historyEventId } from "../core/history.js"
import { sourceKeyOf } from "../core/transform.js"
import { decodeStorable, encodeStorable } from "../core/serde.js"
import { createConnector, isPermissionError, isTransientError, type Connector } from "../connectors/registry.js"
import type { CdcPosition, CdcStream, CdcTransaction, ChangeEvent, ChunkState, SnapshotPoint } from "../connectors/types.js"
import { SnapshotSchemaChangedError } from "../connectors/types.js"
import { getConnection, getSchemaFor, mergeSchemaCache, toConfig } from "../connections/repo.js"
import { getCheckpoint, getJobTables, jobSettings, type JobRow, type JobTableRow } from "../jobs/repo.js"
import { whenAborted, JobMetrics, PgKeyMap, SourceClock, jobLog, saveErrorRecords, throttle, type PendingError } from "./support.js"
import { TargetPermissionError, writeWithIsolation } from "./writer.js"
import { approxRowBytes, batchMaxBytes } from "../connectors/batching.js"
import { diffColumns, evolveMapping, isEmptyDiff, observedDrift, widenFromDocuments, type SchemaDiff } from "./schema-evolution.js"
import { draftMapping, targetName } from "../core/draft.js"
import { commonTargetNamespace, pickNewTables, type NewTablesMode } from "./new-tables.js"
import { emitEvent } from "../notifications/service.js"
import { messages } from "../notifications/messages.js"
import { runValidation } from "../validation/validator.js"

export type RunOutcome =
  | { status: "completed" }
  | { status: "paused" }
  | { status: "cancelled" }
  | { status: "requeue"; reason: string }
  | { status: "failed"; error: string; transient: boolean }

class StopRequested extends Error {
  constructor() {
    super("dihentikan")
  }
}

/** Identity strategies whose transform has no side effects (no key map), so a batch can be transformed again. */
const KEYED = new Set(["primaryKey", "uniqueKey", "customKey"])

/** Configuration problems that retrying will not fix. */
export class JobConfigError extends Error {}

/** Waits for a cleanup step at most `ms`; its errors are ignored. */
async function bounded(p: Promise<unknown> | undefined, ms = 15_000): Promise<void> {
  if (!p) return
  let timer: NodeJS.Timeout | undefined
  await Promise.race([p.catch(() => {}), new Promise<void>((r) => (timer = setTimeout(r, ms)))])
  clearTimeout(timer)
}

const MAX_ERROR_RECORDS = 10_000

/** "850 ms", "12,4 dtk", "3 mnt 5 dtk", "2 jam 4 mnt" */
export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = ms / 1000
  if (s < 60) return `${s.toLocaleString("id-ID", { maximumFractionDigits: 1 })} dtk`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} mnt ${Math.round(s % 60)} dtk`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h} jam ${m % 60} mnt`
  return `${Math.floor(h / 24)} hari ${h % 24} jam`
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ["KB", "MB", "GB", "TB"]
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toLocaleString("id-ID", { maximumFractionDigits: 1 })} ${units[i]}`
}

export class JobRunner {
  private readonly stop = new AbortController()
  /** Set when run() has ended (stops the repeated cancelling of running statements). */
  private finished = false
  private cancelling: Promise<void> | null = null
  private stopReason: "pause" | "cancel" | "stop" | "restart" | "shutdown" | null = null
  /** Aturan kualitas: ambang yang sudah ditangani di run ini, dan ringkasan log terakhir per aturan. */
  private qualityFired = new Set<string>()
  private qualitySummary = new Map<string, { at: number; errors: number }>()
  readonly metrics = new JobMetrics()
  private readonly keyMap: PgKeyMap
  private source!: Connector
  private target!: Connector
  private sourceConnId: string
  private sourceRps = 0
  /** the source connection's "Maks pembaca paralel" (per table): a load limit set on the connection */
  private sourceMaxReaders = 0
  private compiled!: CompiledPipeline
  private readonly settings: JobSettings
  private readonly tableRows = new Map<string, JobTableRow>()
  /** this run already decided whether the one automatic validation after the snapshot is due (panduan #13) */
  private autoValidateChecked = false
  private timers: NodeJS.Timeout[] = []
  private stream: CdcStream | null = null
  private refreshing = new Set<string>()
  /** Column sets already handled by evolveTable (so an unresolvable drift is not re-read for every batch). */
  private driftSeen = new Set<string>()
  /** Last time a table was re-read because values stopped fitting its mapping. */
  private typeRecheckAt = new Map<string, number>()

  constructor(
    private readonly job: JobRow,
    private readonly workerId: string
  ) {
    this.keyMap = new PgKeyMap(job.id)
    this.settings = jobSettings(job)
    this.sourceConnId = job.source_connection_id
  }

  get jobId() {
    return this.job.id
  }

  /** Called by the scheduler on shutdown: stop quickly, the job is queued again. */
  shutdown() {
    if (!this.stopReason) this.stopReason = "shutdown"
    this.stop.abort()
  }

  /**
   * Panduan #13 (owner's decision 28-12-2026): a snapshot+CDC job counts rows once, the first time CDC is in sync
   * (idle, lag 0) after its snapshot. "Once" is kept in the database, not in memory: an automatic validation
   * (created_by NULL) started after snapshot_completed_at means it already ran, also across restarts; a new snapshot
   * makes it due again. Setting "Tidak ada" turns it off.
   */
  private async autoValidateWhenSynced() {
    if (this.autoValidateChecked) return
    this.autoValidateChecked = true
    if (this.job.mode !== "snapshot_cdc" || this.settings.autoValidate === "none" || this.stop.signal.aborted) return
    try {
      const { rows } = await pool.query<{ due: boolean }>(
        `SELECT j.snapshot_completed_at IS NOT NULL AND NOT EXISTS (
                  SELECT 1 FROM validations v
                   WHERE v.job_id = j.id AND v.created_by IS NULL AND v.started_at >= j.snapshot_completed_at) AS due
           FROM jobs j WHERE j.id = $1`,
        [this.job.id]
      )
      if (!rows[0]?.due) return
      await runValidation(this.job.id, "count", 200, null)
      await this.log("info", "Validasi otomatis (jumlah baris) dimulai: CDC sinkron dengan lag 0 setelah snapshot")
    } catch (err) {
      await this.log("warn", `Validasi otomatis tidak bisa dimulai: ${(err as Error).message}`).catch(() => {})
    }
  }

  private log(level: "debug" | "info" | "warn" | "error", message: string, details?: Record<string, unknown>) {
    return jobLog(this.job.id, level, message, details)
  }

  /**
   * Cancel: the statements running right now (a long snapshot query, a big write) are cancelled at the source and
   * the target instead of being waited for (B4); the loops then stop at their next abort check. The job's
   * resources are cleaned afterwards with new statements.
   */
  private cancelRunning() {
    this.cancelling ??= this.cancelLoop()
  }

  /** Stops the repeated cancelling (before the job's own cleanup statements run) and waits for a round in flight. */
  private async stopCancelling() {
    this.finished = true
    await this.cancelling
  }

  private async cancelLoop() {
    // repeated until the run has ended: a cancelled statement can be followed by another one already on its way
    // (a step that tolerates the error of the first one), which must not wait either
    for (let round = 0; !this.finished; round++) {
      const started = Date.now()
      const results = await Promise.allSettled([this.source?.cancelRunning?.(), this.target?.cancelRunning?.()])
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
      if (round === 0 || failed.length)
        await this.log(failed.length ? "warn" : "info", `Batalkan: kueri yang sedang berjalan dihentikan (${Date.now() - started} ms)`, {
          errors: failed.map((f) => String((f.reason as Error)?.message ?? f.reason)),
        }).catch(() => {})
      for (let w = 0; w < 10 && !this.finished; w++) await new Promise((r) => setTimeout(r, 200))
    }
  }

  private checkStop() {
    if (this.stop.signal.aborted) throw new StopRequested()
  }

  async run(): Promise<RunOutcome> {
    try {
      // Replace the previous run's last metrics right away: until the first periodic save (after setup, which can
      // take a while) the job would show as "running" with the old CDC state, e.g. "idle" while it is catching up.
      this.metrics.phase = "starting"
      await this.metrics.persist(this.job.id).catch(() => {})
      await this.setup()
      this.startTimers()
      await this.takeResnapshotRequests()
      // tabel baru saat CDC: tables existing now are not "new" (a failed listing is retried by the check during CDC)
      await this.checkNewTables().catch((err) => this.log("warn", `Daftar tabel sumber untuk "tabel baru" belum bisa dibaca: ${(err as Error).message}`))
      const cdc = this.job.mode !== "snapshot"
      let checkpoint = await getCheckpoint(this.job.id)

      if (this.job.restart_snapshot) {
        await this.resetForRestart()
        checkpoint = await getCheckpoint(this.job.id)
      }

      if (cdc && !checkpoint.cdc_start) {
        this.metrics.phase = "preparing_cdc"
        const streamTables = this.streamTables()
        const prepared = await this.source.prepareCdc({
          jobSeq: Number(this.job.seq),
          jobKey: this.job.id.replace(/-/g, ""),
          tables: streamTables,
          resources: checkpoint.resources ?? {},
          publication: this.settings.pgPublication,
        })
        await pool.query("UPDATE job_checkpoints SET cdc_start = $2, resources = $3, updated_at = now() WHERE job_id = $1", [
          this.job.id,
          JSON.stringify(prepared.start),
          JSON.stringify(prepared.resources),
        ])
        checkpoint = await getCheckpoint(this.job.id)
        await this.log("info", "CDC disiapkan", { start: prepared.start, resources: prepared.resources })
      }

      // a table added to the job (also while the first snapshot is still running) is registered with CDC before its
      // snapshot point is taken, so no change falls between the two; nothing to do when CDC was prepared just now
      if (cdc && checkpoint.cdc_start && this.resnapshotTodo().length) checkpoint = await this.followAddedTables(checkpoint)
      const fresh = await pool.query("SELECT snapshot_completed_at FROM jobs WHERE id = $1", [this.job.id])
      const snapshotDone = Boolean(fresh.rows[0]?.snapshot_completed_at)
      if (this.job.mode !== "cdc" && !snapshotDone) {
        await this.snapshotPhase()
      } else if (this.job.mode !== "cdc" && this.resnapshotTodo().length) {
        await this.snapshotPhase(true)
      } else if (this.job.mode === "cdc") {
        await pool.query(
          `UPDATE job_tables SET phase = 'streaming', updated_at = now() WHERE job_id = $1 AND phase IN ('pending', 'snapshotting')`,
          [this.job.id]
        )
      }

      if (this.job.mode === "snapshot") {
        this.metrics.phase = "completed"
        return { status: "completed" }
      }

      await this.cdcPhase(checkpoint)
      return await this.outcomeForStop()
    } catch (err) {
      if (err instanceof StopRequested || this.stop.signal.aborted) return await this.outcomeForStop()
      let message = (err as Error).message
      // QA Q17: a privilege missing elsewhere (creating tables, reading the source) says what to do as well
      if (isPermissionError(err) && !(err instanceof TargetPermissionError))
        message = `Izin ditolak: ${message}. Beri akun koneksi hak yang dibutuhkan, lalu klik "Lanjutkan dari checkpoint".`
      await this.log("error", `Job gagal: ${message}`)
      return { status: "failed", error: message, transient: !(err instanceof JobConfigError) && isTransientError(err) }
    } finally {
      this.finished = true
      for (const t of this.timers) clearInterval(t)
      // QA Q12: closing a connection that died silently never returns (pg Pool.end waits for the client stuck on
      // it); bounded, so the job ends and its retry starts from the checkpoint
      if (this.stream) await bounded(this.stream.stop())
      await this.keyMap.flush().catch(() => {})
      await this.metrics.persist(this.job.id).catch(() => {})
      await bounded(this.source?.close())
      await bounded(this.target?.close())
    }
  }

  private async outcomeForStop(): Promise<RunOutcome> {
    switch (this.stopReason) {
      case "pause":
        this.metrics.phase = "paused"
        await this.log("info", "Job dijeda")
        return { status: "paused" }
      case "cancel":
        this.metrics.phase = "cancelled"
        // the slot / publication are dropped with new statements, which must not be cancelled in turn
        await this.stopCancelling()
        await this.cleanupResources()
        await this.log("info", "Job dibatalkan")
        return { status: "cancelled" }
      case "stop":
        this.metrics.phase = "completed"
        // rows inserted through CDC carry their key as well
        for (const t of this.compiled.tables) await this.advanceSequences(t)
        await this.cleanupResources()
        await this.log("info", "CDC dihentikan dan job diselesaikan")
        return { status: "completed" }
      case "restart":
        await this.log("info", "Job dihentikan sebentar untuk menyalin tabel terpilih atau tabel baru; langsung antre lagi")
        return { status: "requeue", reason: "ulangi tabel" }
      default:
        return { status: "requeue", reason: "worker berhenti" }
    }
  }

  private async cleanupResources() {
    const cp = await getCheckpoint(this.job.id)
    if (cp.resources && Object.keys(cp.resources).length) {
      try {
        await this.source.cleanupCdc(cp.resources)
        await pool.query("UPDATE job_checkpoints SET resources = '{}'::jsonb WHERE job_id = $1", [this.job.id])
        await this.log("info", "Sumber daya CDC di sumber dihapus", { resources: cp.resources })
      } catch (err) {
        await this.log("warn", `Gagal menghapus slot/publication di sumber: ${(err as Error).message}`)
      }
    }
  }

  /** Connections the target server closed since the last report, and the first reason given. */
  private targetLost: { count: number; reason: string } | null = null

  /**
   * Gladi 27-12-2026: target sessions killed while CDC ran left nothing in the job log (the pool silently opened new
   * connections), so the operator never saw the cut. One warning per burst, a couple of seconds after it starts.
   */
  private targetConnectionLost(err: Error) {
    if (this.finished || this.stop.signal.aborted) return
    if (this.targetLost) {
      this.targetLost.count++
      return
    }
    this.targetLost = { count: 1, reason: err.message }
    const t = setTimeout(() => {
      const lost = this.targetLost
      this.targetLost = null
      if (!lost || this.finished) return
      void this.log(
        "warn",
        `Koneksi ke database target diputus server (${lost.count} koneksi: ${lost.reason}). Koneksi baru dibuka otomatis; penulisan yang terkena gangguan dicoba ulang.`,
        { connections: lost.count, reason: lost.reason }
      )
    }, 2000)
    this.timers.push(t)
  }

  // ------------------------------------------------------------------ setup

  private async setup() {
    const sourceRow = await getConnection(this.job.source_connection_id)
    const targetRow = await getConnection(this.job.target_connection_id)
    this.sourceRps = sourceRow.rows_per_second
    this.sourceMaxReaders = sourceRow.max_parallel_readers
    this.source = createConnector(toConfig(sourceRow))
    this.target = createConnector(toConfig(targetRow))
    this.target.onConnectionLost?.((err) => this.targetConnectionLost(err))
    this.metrics.phase = "introspecting"
    let schema: TableSchema[]
    // Only the pipeline's own tables: reading a whole source database at every start/restart can take very long
    // (MongoDB samples documents of every collection) and loads a source shared with other applications.
    const sourceTables = [...new Set(this.job.definition.tables.map((t) => t.source))]
    try {
      schema = await this.source.introspect({ tables: sourceTables })
    } catch (err) {
      throw Object.assign(new Error(`Gagal membaca skema sumber: ${(err as Error).message}`), { code: (err as { code?: string }).code })
    }
    // The source tables may have been altered while the job was not running: follow the change (see schema-evolution)
    const pendingWiden: { key: string; diff: SchemaDiff }[] = []
    if (sourceRow.type !== "mongodb") {
      const cached = await getSchemaFor(this.job.source_connection_id, []).catch(() => null)
      for (const fresh of schema) {
        const old = cached?.tables.find((t) => t.key === fresh.key && !t.light)
        if (!old?.columns?.length) continue
        const diff = diffColumns(old, fresh)
        if (isEmptyDiff(diff)) continue
        await this.applyDefinitionDiff(fresh.key, diff)
        if (diff.widened.length) pendingWiden.push({ key: fresh.key, diff })
      }
    }
    await mergeSchemaCache(this.job.source_connection_id, schema)
    this.compiled = compilePipeline(this.job.definition, schema, sourceRow.type, this.target)
    if (this.compiled.errors.length) {
      throw new JobConfigError(
        `Pemetaan tidak valid: ${this.compiled.errors.map((e) => `${e.table ?? ""}${e.column ? `.${e.column}` : ""}: ${e.message}`).join("; ")}`
      )
    }
    this.metrics.phase = "preparing_target"
    // Continuing CDC after a restart: a target table that vanished (dropped outside the app) must not be silently
    // re-created empty: everything copied before would be gone while the job looks healthy.
    if (this.job.snapshot_completed_at && !this.job.restart_snapshot && this.target.targetIds) {
      // tables waiting for a snapshot of their own are copied again anyway (also into a re-created target)
      const { rows: again } = await pool.query<{ table_key: string }>(
        "SELECT table_key FROM job_tables WHERE job_id = $1 AND resnapshot UNION SELECT unnest(resnapshot_tables) FROM jobs WHERE id = $1",
        [this.job.id]
      )
      const skip = new Set(again.flatMap((r) => this.resnapshotGroup(r.table_key).flatMap((t) => [t.plan?.id, ...t.arrays.map((a) => a.plan.id)])))
      const plans = this.mainPlans().filter((p) => !skip.has(p.id))
      const ids = await this.target.targetIds(plans)
      const missing = plans.filter((p) => !ids[p.id])
      if (missing.length) {
        throw new JobConfigError(
          `Tabel/koleksi target ${missing.map((p) => p.name).join(", ")} tidak ada lagi (dihapus di luar aplikasi?). Data yang sudah disalin ikut hilang; pilih "Ulangi snapshot" untuk menyalin ulang.`
        )
      }
    }
    // Last check before anything is created, dropped, truncated or written: the target must not be a source table
    // (the connections may have been edited, or a DNS name moved, since the job was created).
    const same = await conflictsForCompiled(this.source, this.target, this.compiled)
    if (same.length) throw new JobConfigError(sameTableMessage(same))
    await this.target.ensureTables(this.compiled.plans)
      // QA Q10: an existing target table whose key collation merges different source keys
      if (this.target.keyCollationIssues) for (const w of await this.target.keyCollationIssues(this.compiled.plans).catch(() => [])) await this.log("warn", w)
    for (const w of pendingWiden) await this.widenTarget(this.compiled.byKey.get(w.key), w.diff)

    // job_tables rows for every table
    for (const t of this.compiled.tables) {
      await pool.query(
        `INSERT INTO job_tables(job_id, table_key, needs_clear, estimated_rows) VALUES ($1, $2, $3, $4)
         ON CONFLICT (job_id, table_key) DO NOTHING`,
        [this.job.id, t.key, (t.plan?.action ?? "create") !== "create", Math.max(0, t.source.estimatedRows)]
      )
    }
    for (const row of await getJobTables(this.job.id)) {
      this.tableRows.set(row.table_key, row)
      const c = this.metrics.table(row.table_key)
      c.read = Number(row.rows_read)
      c.written = Number(row.rows_written)
      c.errors = Number(row.rows_error)
      c.estimated = Number(row.estimated_rows)
    }
    if (Number(this.job.retry_count) > 0) {
      await this.log("info", `Menyambung kembali setelah gangguan (percobaan ulang ke-${this.job.retry_count}); melanjutkan dari checkpoint terakhir`)
    }
    await this.log("info", `Job dimulai di worker ${this.workerId} (run ke-${this.job.run_count})`, {
      tables: this.compiled.tables.length,
      mode: this.job.mode,
    })
  }

  private startTimers() {
    // desired state (pause/cancel/stop) from the API
    this.timers.push(
      setInterval(async () => {
        try {
          const { rows } = await pool.query("SELECT desired_state FROM jobs WHERE id = $1", [this.job.id])
          const desired = rows[0]?.desired_state as "pause" | "cancel" | "stop" | "restart" | null
          if (desired && !this.stopReason) {
            this.stopReason = desired
            this.stop.abort()
            if (desired === "cancel") this.cancelRunning()
          }
        } catch {
          // metadata DB hiccup: try again next tick
        }
      }, 1000)
    )
    this.timers.push(
      setInterval(() => {
        this.metrics.persist(this.job.id).catch(() => {})
      }, 2000)
    )
  }

  private streamTables(): TableSchema[] {
    return this.compiled.tables.filter((t) => t.strategy !== "fullRefresh").map((t) => t.source)
  }

  // ───────────── tabel baru saat CDC (docs/rancangan/tabel-baru-cdc.md) ─────────────

  private newTablesMode(): NewTablesMode {
    const mode = this.settings.newTables?.mode ?? "ignore"
    if (this.job.mode === "snapshot") return "ignore"
    // a CDC-only job never copies table contents: rows written before a table is followed would be missing
    return mode === "auto" && this.job.mode === "cdc" ? "notify" : mode
  }

  private async listSourceKeys(): Promise<string[]> {
    const tables = this.source.listTables ? await this.source.listTables() : await this.source.introspect()
    return tables.map((t) => t.key)
  }

  /**
   * Masa simpan riwayat perubahan (docs/rancangan/riwayat-perubahan.md): baris riwayat lebih tua dari retentionDays
   * dihapus saat CDC mulai dan tiap RM_HISTORY_PURGE_MINUTES (bawaan 60). Gagal hanya dicatat; CDC tetap jalan.
   */
  private startHistoryPurge() {
    const minutes = Number(process.env.RM_HISTORY_PURGE_MINUTES) > 0 ? Number(process.env.RM_HISTORY_PURGE_MINUTES) : 60
    let busy = false
    const purge = async () => {
      if (busy || this.stop.signal.aborted) return
      busy = true
      try {
        for (const t of this.compiled.tables) {
          const h = t.history
          if (!h?.retentionDays) continue
          if (!this.target.deleteOlderThan) {
            await this.log("warn", `Masa simpan riwayat ${h.plan.name} belum didukung target ini`)
            continue
          }
          const cutoff = new Date(Date.now() - h.retentionDays * 86_400_000)
          try {
            const n = await this.target.deleteOlderThan(h.plan, h.cols.commitAt, cutoff)
            if (n > 0) await this.log("info", `Riwayat ${h.plan.name}: ${n} baris lebih tua dari ${h.retentionDays} hari dihapus`, { table: t.key, deleted: n })
          } catch (err) {
            await this.log("warn", `Masa simpan riwayat ${h.plan.name} gagal dijalankan: ${(err as Error).message}. Dicoba lagi tiap ${minutes} menit.`)
          }
        }
      } finally {
        busy = false
      }
    }
    void purge()
    this.timers.push(setInterval(() => void purge(), minutes * 60_000))
  }

  private startNewTableChecks() {
    const seconds = Number(process.env.RM_NEW_TABLE_POLL_SECONDS) > 0 ? Number(process.env.RM_NEW_TABLE_POLL_SECONDS) : 60
    let busy = false
    let failing = false
    const check = async () => {
      if (busy || this.stop.signal.aborted) return
      busy = true
      try {
        await this.checkNewTables()
        failing = false
      } catch (err) {
        if (!failing) await this.log("warn", `Pemeriksaan tabel baru di sumber gagal: ${(err as Error).message}. Dicoba lagi tiap ${seconds} detik; CDC tetap jalan.`)
        failing = true
      } finally {
        busy = false
      }
    }
    this.timers.push(setInterval(() => void check(), seconds * 1000))
  }

  /**
   * Finds source tables created since the job started watching (the first call records the existing ones) and, by the
   * job's setting, reports them or adds them: the definition gets a mapping and the job restarts to create, copy and
   * follow them with the "Ulangi tabel" mechanism. The app never prepares the source itself: commands a DBA must run
   * are logged and notified, and the table is added on a later check once they have been run.
   */
  private async checkNewTables() {
    const mode = this.newTablesMode()
    if (mode === "ignore") return
    const { rows } = await pool.query<{ new_tables: JobRow["new_tables"] }>("SELECT new_tables FROM jobs WHERE id = $1", [this.job.id])
    const state = rows[0]?.new_tables
    const listed = await this.listSourceKeys()
    if (!state) {
      await pool.query("UPDATE jobs SET new_tables = $2 WHERE id = $1 AND new_tables IS NULL", [this.job.id, JSON.stringify({ seen: listed, waiting: [] })])
      await this.log(
        "info",
        `Tabel baru saat CDC: ${mode === "auto" ? "ditambahkan otomatis" : "diberitahukan"}. ${listed.length} tabel sumber yang sudah ada dicatat; hanya tabel yang dibuat sesudah ini dianggap baru.`
      )
      return
    }
    const patterns = this.settings.newTables?.patterns ?? []
    const fresh = pickNewTables({ listed, inJob: this.job.definition.tables.map((m) => m.source), seen: state.seen, patterns })
    if (!fresh.length) return
    const ref = { id: this.job.id, name: this.job.name, mode: this.job.mode }
    const seen = new Set(state.seen)
    const waiting = new Set(state.waiting)
    const save = (db: { query: typeof pool.query } = pool) =>
      db.query("UPDATE jobs SET new_tables = $2 WHERE id = $1", [this.job.id, JSON.stringify({ seen: [...seen], waiting: [...waiting] })])

    if (mode === "notify") {
      for (const k of fresh) seen.add(k)
      await save()
      const how =
        this.job.mode === "cdc"
          ? "Job CDC saja tidak menyalin isi tabel, jadi tabel baru tidak ditambahkan otomatis; tambahkan lewat pipeline dan job Snapshot + CDC."
          : 'Tambahkan lewat pipeline, atau pilih "Tambahkan otomatis" di pengaturan job.'
      await this.log("warn", `Tabel baru di sumber: ${fresh.join(", ")}. Job ini tidak menyalinnya. ${how}`, { tables: fresh })
      await emitEvent(messages.tableNew(ref, "warning", `tabel baru di sumber (${fresh.length})`, [`Tabel: ${fresh.join(", ")}`, `Job ini tidak menyalinnya. ${how}`], { tables: fresh }))
      return
    }

    const checkpoint = await getCheckpoint(this.job.id)
    const ctx = { resources: checkpoint.resources ?? {}, publication: this.settings.pgPublication }
    const schemas = await this.source.introspect({ tables: fresh })
    const def = structuredClone(this.job.definition)
    const namespace = commonTargetNamespace(def.tables.map((m) => m.target.namespace))
    const known = this.compiled.tables.map((t) => t.source)
    const added: { mapping: TableMapping; schema: TableSchema; target: string }[] = []
    const TABLE_CHECKS = new Set(["select", "replica_identity", "supplemental_tables", "iot", "cdc_tables", "cdc_access"])
    for (const key of fresh) {
      const t = schemas.find((s) => s.key === key)
      if (!t) continue // dropped again before it could be read: checked again next time if it comes back
      const prereq = (await this.source.checkPrerequisites([t], true)).filter((p) => !p.ok && p.severity === "error" && TABLE_CHECKS.has(p.key))
      const fixes = [...prereq.map((p) => p.fix ?? `${p.label}: ${p.detail}`), ...((await this.source.cdcTableFixes?.([t], ctx)) ?? [])]
      if (fixes.length) {
        if (!waiting.has(key)) {
          waiting.add(key)
          await save()
          const lines = [`Tabel baru ${key} belum bisa diikuti CDC. Portage tidak mengubah pengaturan sumber sendiri; minta DBA menjalankan:`, ...fixes]
          await this.log("warn", `${lines.join("\n")}\nTabel ditambahkan otomatis begitu perintah ini dijalankan (diperiksa ulang berkala).`, { table: key, fixes })
          await emitEvent(messages.tableNew(ref, "warning", `tabel baru ${key} butuh DBA`, [...lines, "Tabel ditambahkan otomatis begitu perintah ini dijalankan."], { table: key, fixes }))
        }
        continue
      }
      const mapping = draftMapping(t, this.source.type, this.target.type, namespace)
      const trialDef = { ...def, tables: [...def.tables, ...added.map((a) => a.mapping), mapping] }
      const trial = compilePipeline(trialDef, [...known, ...added.map((a) => a.schema), t], this.source.type, this.target)
      const problem = trial.errors.length
        ? trial.errors.map((e) => `${e.table ?? ""}${e.column ? `.${e.column}` : ""}: ${e.message}`).join("; ")
        : (await conflictsForCompiled(this.source, this.target, trial)).length
          ? "tabel targetnya adalah tabel sumber"
          : null
      seen.add(key)
      waiting.delete(key)
      if (problem) {
        await save()
        await this.log("warn", `Tabel baru ${key} tidak bisa ditambahkan otomatis: ${problem}. Tambahkan lewat pipeline.`, { table: key })
        await emitEvent(messages.tableNew(ref, "warning", `tabel baru ${key} tidak bisa ditambahkan`, [problem, "Tambahkan lewat pipeline."], { table: key }))
        continue
      }
      // the target name after the pipeline's bulk rules (aturan massal), as the job will create it
      const plan = trial.byKey.get(key)?.plan
      added.push({ mapping, schema: t, target: plan ? `${plan.namespace ? `${plan.namespace}.` : ""}${plan.name}` : mapping.target.name })
    }
    if (!added.length) return void (await save())
    const keys = added.map((a) => a.mapping.source)
    def.tables.push(...added.map((a) => a.mapping))
    await withTransaction(async (c) => {
      await c.query(
        `UPDATE jobs SET definition = $2, resnapshot_tables = ARRAY(SELECT DISTINCT unnest(resnapshot_tables || $3::text[])),
                desired_state = COALESCE(desired_state, 'restart'), updated_at = now() WHERE id = $1`,
        [this.job.id, JSON.stringify(def), keys]
      )
      await save(c)
    })
    // a schema change followed before the restart must not write back the definition without the new tables
    this.job.definition = def
    await this.log(
      "info",
      `Tabel baru ${keys.join(", ")} ditambahkan otomatis: job berhenti sebentar, membuat tabel target, menyalinnya, lalu melanjutkan CDC dari checkpoint tanpa celah`,
      { tables: keys, targets: added.map((a) => a.target) }
    )
    await emitEvent(
      messages.tableNew(ref, "info", `tabel baru ditambahkan (${keys.length})`, [
        `Tabel: ${keys.map((k, i) => `${k} → ${added[i].target}`).join(", ")}`,
        "Tabel target dibuat, disalin, lalu diikuti CDC.",
      ], { tables: keys })
    )
  }

  /** Registers tables waiting for their own copy with the running CDC (only the job's own resources change). */
  private async followAddedTables<C extends { resources: Record<string, unknown> | null }>(checkpoint: C): Promise<C> {
    if (!this.source.addCdcTables) return checkpoint
    const tables = this.resnapshotTodo().filter((t) => t.strategy !== "fullRefresh").map((t) => t.source)
    const before = checkpoint.resources ?? {}
    const after = await this.source.addCdcTables(tables, { resources: before, publication: this.settings.pgPublication })
    if (JSON.stringify(after) === JSON.stringify(before)) return checkpoint
    await pool.query("UPDATE job_checkpoints SET resources = $2, updated_at = now() WHERE job_id = $1", [this.job.id, JSON.stringify(after)])
    return { ...checkpoint, resources: after }
  }

  /** Tables reset by "Ulangi tabel" and not copied yet. */
  private resnapshotTodo(): CompiledTable[] {
    return this.compiled.tables.filter((t) => {
      const row = this.tableRows.get(t.key)
      return row?.resnapshot && row.phase !== "snapshotted" && row.phase !== "streaming"
    })
  }

  /** A table and the tables embedded in it (emptying a parent collection removes its embedded children too). */
  private resnapshotGroup(key: string): CompiledTable[] {
    const t = this.compiled.byKey.get(key)
    if (!t) return []
    return [t, ...this.compiled.tables.filter((c) => c.embed?.parent.key === key)]
  }

  /**
   * "Ulangi tabel" (docs/rancangan/ulangi-tabel.md): resets the requested tables for a snapshot of their own. A table
   * that has to be emptied while a foreign key of another job table points at it is refused before anything is touched.
   */
  private async takeResnapshotRequests() {
    const { rows } = await pool.query<{ resnapshot_tables: string[] }>("SELECT resnapshot_tables FROM jobs WHERE id = $1", [this.job.id])
    const requested = rows[0]?.resnapshot_tables ?? []
    // a full "Ulangi snapshot" copies every table anyway (resetForRestart clears the list)
    if (!requested.length || this.job.restart_snapshot) return
    const finish = (keys: string[]) =>
      pool.query(
        "UPDATE jobs SET resnapshot_tables = ARRAY(SELECT unnest(resnapshot_tables) EXCEPT SELECT unnest($2::text[])), updated_at = now() WHERE id = $1",
        [this.job.id, keys]
      )
    if (this.job.mode === "cdc") {
      await this.log("warn", `Ulangi tabel diabaikan: job mode CDC saja tidak punya snapshot (${requested.join(", ")})`)
      return void (await finish(requested))
    }
    const unknown = requested.filter((k) => !this.compiled.byKey.has(k))
    if (unknown.length) await this.log("warn", `Ulangi tabel: ${unknown.join(", ")} tidak ada lagi di job ini, diabaikan`)
    const chosen = new Map<string, CompiledTable>()
    const added: string[] = []
    for (const k of requested) {
      for (const t of this.resnapshotGroup(k)) {
        if (!chosen.has(t.key) && !requested.includes(t.key)) added.push(t.key)
        chosen.set(t.key, t)
      }
    }
    if (added.length) await this.log("info", `Ulangi tabel: ${added.join(", ")} ikut diulang karena disematkan di dokumen tabel induk yang diulang`)
    const refused = new Map<string, string[]>()
    const mustEmpty = [...chosen.values()].filter((t) => t.plan && !t.embed && !this.canRerunInPlace(t))
    if (mustEmpty.length && this.target.targetReferencingTables) {
      // any FK in the target counts, also from tables outside the job: TRUNCATE/DELETE would fail there (QA ulangi-tabel 1e)
      const edges = await this.target.targetReferencingTables(mustEmpty.map((t) => t.plan!))
      for (const t of mustEmpty) {
        const children = [...new Set(edges.filter((e) => e.parent === t.plan!.id).map((e) => e.child))]
        if (children.length) refused.set(t.key, children)
      }
    }
    for (const [key, children] of refused) {
      chosen.delete(key)
      await this.log(
        "error",
        `Ulangi tabel ${key} ditolak: tabel target harus dikosongkan (tanpa kunci utama, target MongoDB, atau ada prosesor filter/flatten/lookup), padahal dirujuk foreign key dari ${children.join(", ")}. Hapus foreign key itu sementara, atau pakai "Ulangi snapshot" untuk seluruh job. Tidak ada yang diubah.`
      )
    }
    const keys = [...chosen.keys()]
    await withTransaction(async (c) => {
      if (keys.length)
        await c.query(
          `UPDATE job_tables SET phase = 'pending', resnapshot = true, snapshot_point = NULL, chunks = '[]'::jsonb, needs_clear = true,
                  error = NULL, rows_read = 0, rows_written = 0, rows_error = 0, updated_at = now()
            WHERE job_id = $1 AND table_key = ANY($2)`,
          [this.job.id, keys]
        )
      await c.query(
        "UPDATE jobs SET resnapshot_tables = ARRAY(SELECT unnest(resnapshot_tables) EXCEPT SELECT unnest($2::text[])), updated_at = now() WHERE id = $1",
        [this.job.id, requested]
      )
    })
    for (const row of await getJobTables(this.job.id)) {
      if (!keys.includes(row.table_key)) continue
      this.tableRows.set(row.table_key, row)
      const m = this.metrics.table(row.table_key)
      m.read = 0
      m.written = 0
      m.errors = 0
      m.finishedAt = null
    }
  }

  private async resetForRestart() {
    await pool.query(
      `UPDATE job_tables SET phase = 'pending', snapshot_point = NULL, chunks = '[]'::jsonb, needs_clear = true, error = NULL,
              rows_read = 0, rows_written = 0, rows_error = 0, resnapshot = false, updated_at = now()
        WHERE job_id = $1`,
      [this.job.id]
    )
    await pool.query("UPDATE job_checkpoints SET cdc_start = NULL, cdc_position = NULL, updated_at = now() WHERE job_id = $1", [
      this.job.id,
    ])
    await pool.query("UPDATE jobs SET restart_snapshot = false, snapshot_completed_at = NULL, resnapshot_tables = '{}' WHERE id = $1", [this.job.id])
    for (const row of await getJobTables(this.job.id)) {
      this.tableRows.set(row.table_key, row)
      const c = this.metrics.table(row.table_key)
      c.read = 0
      c.written = 0
      c.errors = 0
    }
    await this.log("info", "Snapshot diulang dari awal; tabel target dikosongkan lebih dulu")
  }

  // ------------------------------------------------------------------ snapshot

  /**
   * partial: only the tables reset by "Ulangi tabel" (docs/rancangan/ulangi-tabel.md), on a job whose snapshot is done.
   * CDC continues from its checkpoint afterwards; a table that fails here is left out of CDC (its changes are skipped
   * until it is copied again, which skips them anyway) instead of stopping every other table.
   */
  private async snapshotPhase(partial = false) {
    this.metrics.phase = "snapshot"
    const todo = (
      partial
        ? this.resnapshotTodo()
        : this.compiled.tables.filter((t) => {
            const phase = this.tableRows.get(t.key)?.phase
            return phase !== "snapshotted" && phase !== "streaming"
          })
    ).sort((a, b) => Number(Boolean(a.embed)) - Number(Boolean(b.embed)))
    await this.log(
      "info",
      partial
        ? `Ulangi snapshot ${todo.length} tabel: ${todo.map((t) => t.key).join(", ")}${this.job.mode === "snapshot_cdc" ? ". Tabel lain menunggu dan melanjutkan CDC dari checkpoint sesudahnya (perubahan sumber tetap tertahan di log sumber)" : ""}`
        : `Snapshot ${todo.length} tabel (paralel ${this.settings.tableParallelism})`
    )
    const stages = await this.snapshotStages(todo)
    const progressTimer = this.startSnapshotProgress()

    const failures: string[] = []
    const results: PromiseSettledResult<void>[] = []
    for (const stage of stages) {
      let next = 0
      const workers = Array.from({ length: Math.min(this.settings.tableParallelism, stage.length) }, async () => {
      while (next < stage.length) {
        this.checkStop()
        const t = stage[next++]
        try {
          await this.snapshotTableFollowingDdl(t)
        } catch (err) {
          if (err instanceof StopRequested || this.stop.signal.aborted) throw new StopRequested()
          if (isTransientError(err) || err instanceof TargetPermissionError) throw err
          failures.push(`${t.key}: ${(err as Error).message}`)
          await pool.query("UPDATE job_tables SET phase = 'failed', error = $3, updated_at = now() WHERE job_id = $1 AND table_key = $2", [
            this.job.id,
            t.key,
            (err as Error).message,
          ])
          await this.log("error", `Snapshot tabel ${t.key} gagal: ${(err as Error).message}`)
        }
      }
      })
      results.push(...(await Promise.allSettled(workers)))
      // a failed stage stops here: its children would only fail on the missing parents
      if (results.some((r) => r.status === "rejected") || failures.length) break
    }
    clearInterval(progressTimer)
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined
    if (rejected) throw rejected.reason
    if (partial) {
      if (failures.length) {
        await this.log(
          "error",
          `Ulangi snapshot gagal untuk ${failures.length} tabel: ${failures.join(" | ")}. Tabel itu tidak mengikuti CDC sampai berhasil diulang (dicoba lagi saat job dijalankan ulang); tabel lain tetap jalan.`
        )
        return
      }
      await pool.query("UPDATE jobs SET snapshot_completed_at = now(), updated_at = now() WHERE id = $1", [this.job.id])
      await this.log("info", `Ulangi snapshot selesai: ${todo.map((t) => t.key).join(", ")}`)
      return
    }
    if (failures.length) throw new JobConfigError(`Snapshot gagal untuk ${failures.length} tabel: ${failures.join(" | ")}`)

    await pool.query("UPDATE jobs SET snapshot_completed_at = now(), updated_at = now() WHERE id = $1", [this.job.id])
    await this.log("info", "Snapshot selesai untuk semua tabel")
    // QA Q11: the copy carries rows and the primary key only
    await this.log(
      "info",
      "Yang disalin hanya baris dan kunci utama: indeks, unik, foreign key, default, check, dan sequence/identity/AUTO_INCREMENT tidak dibuat di target. Ambil skrip SQL-nya di tab \"Siap pindah\" dan jalankan sendiri sebelum aplikasi dialihkan."
    )
  }

  /** QA Q11/E7: target sequences of a table created beforehand follow the copied keys (a failure is only logged). */
  private async advanceSequences(t: CompiledTable) {
    if (!t.plan || !this.target.advanceSequences) return
    try {
      for (const m of await this.target.advanceSequences(t.plan)) await this.log("info", m)
    } catch (err) {
      await this.log("warn", `Sequence target ${t.key} tidak bisa dimajukan: ${(err as Error).message}. Jalankan skrip di tab "Siap pindah" sebelum aplikasi menulis ke target.`)
    }
  }

  /** Notes from the source about values it had to change (e.g. MySQL zero dates read as NULL). */
  private async logSourceNotices() {
    for (const n of this.source.takeNotices?.(this.compiled.tables.map((t) => t.source)) ?? []) await this.log("warn", n)
  }

  /**
   * QA Q16: groups of tables to copy one after the other, parents before children when the target has foreign keys
   * between them. Embedded tables (MongoDB documents) still follow their parent collections.
   */
  private async snapshotStages(todo: CompiledTable[]): Promise<CompiledTable[][]> {
    const plain = todo.filter((t) => t.plan && !t.embed)
    const rest = todo.filter((t) => !(t.plan && !t.embed))
    const edges =
      this.target.targetForeignKeys && plain.length > 1
        ? await this.target.targetForeignKeys(this.compiled.tables.filter((t) => t.plan && !t.embed).map((t) => t.plan!)).catch(() => [])
        : []
    if (!edges.length) return [todo]
    const byPlan = new Map(plain.map((t) => [t.plan!.id, t]))
    const { levels, cycle } = foreignKeyLevels([...byPlan.keys()], edges)
    const stages = levels.map((l) => l.map((id) => byPlan.get(id)!))
    if (cycle.length) {
      await this.log(
        "warn",
        `Foreign key di target membentuk siklus antara ${cycle.map((id) => byPlan.get(id)!.plan!.name).join(", ")}: urutan induk-anak tidak bisa dipenuhi, baris yang menunjuk baris yang belum tersalin akan masuk daftar Baris gagal. Nonaktifkan foreign key itu selama snapshot (atau buat setelahnya lewat tab "Siap pindah"), lalu coba ulang Baris gagal.`
      )
      stages.push(cycle.map((id) => byPlan.get(id)!))
    }
    if (stages.length > 1)
      await this.log("info", `Target punya foreign key: tabel disalin bertahap, induk lebih dulu (${stages.map((g) => g.map((t) => t.plan!.name).join(", ")).join(" → ")})`)
    if (rest.length) stages.push(rest)
    return stages
  }

  /**
   * Every 5 s: rows/second per table being copied. Every 10 s (30 s after the first 5 minutes): one log line per
   * such table saying how far it is
   * ("public.orders: 1.234.567 / ~2.000.000 baris (61,7 %) · 45.210 baris/dtk · ≈ 17 dtk lagi").
   */
  private startSnapshotProgress(): NodeJS.Timeout {
    const started = Date.now()
    let lastLog = started
    const timer = setInterval(() => {
      const active = [...this.metrics.tables].filter(([, c]) => c.startedAt && !c.finishedAt)
      this.metrics.sampleRates(active.map(([k]) => k))
      const now = Date.now()
      if (now - lastLog < (now - started < 5 * 60_000 ? 10_000 : 30_000) - 500) return
      lastLog = now
      for (const [key, c] of active) {
        const pct = c.estimated > 0 ? Math.min(100, (c.written / c.estimated) * 100) : null
        const left = c.estimated > c.written && c.ratePerSec > 0 ? ((c.estimated - c.written) / c.ratePerSec) * 1000 : null
        void this.log(
          "info",
          `Snapshot ${key}: ${c.written.toLocaleString("id-ID")} / ~${c.estimated.toLocaleString("id-ID")} baris${
            pct === null ? "" : ` (${pct.toLocaleString("id-ID", { maximumFractionDigits: 1 })}%)`
          } · ${Math.round(c.ratePerSec).toLocaleString("id-ID")} baris/dtk${left === null ? "" : ` · ≈ ${formatMs(left)} lagi`}`,
          { table: key, written: c.written, estimated: c.estimated, ratePerSec: Math.round(c.ratePerSec) }
        )
      }
    }, 5000)
    this.timers.push(timer)
    return timer
  }

  /** Clears everything a table wrote in the target (before a fresh snapshot attempt). */
  private async clearTargetFor(t: CompiledTable) {
    if (t.embed) {
      await this.target.write([
        { kind: "embedObjectUnset", table: t.embed.parent.plan!.id, field: t.embed.config.field, elementKey: {} },
      ])
      return
    }
    if (t.plan) await this.target.clearTable(t.plan)
    for (const a of t.arrays) await this.target.clearTable(a.plan)
  }

  /**
   * Snapshot of one table; when the source can't keep reading it because its structure changed mid-snapshot
   * (SnapshotSchemaChangedError), the mapping follows the new structure and the table is copied again from an empty
   * target at a new snapshot point (rows of the interrupted copy may be stale). At most 3 restarts.
   */
  private async snapshotTableFollowingDdl(t: CompiledTable) {
    for (let restart = 0; ; restart++) {
      try {
        const done = await this.snapshotTable(t, false)
        await this.logSourceNotices()
        return done
      } catch (err) {
        if (!(err instanceof SnapshotSchemaChangedError) || restart >= 3) throw err
        this.checkStop()
        await this.log("warn", `Struktur tabel sumber ${t.key} berubah saat snapshot; snapshot tabel ini diulang dari awal dengan struktur baru`, {
          table: t.key,
          error: err.message,
        })
        await new Promise((r) => setTimeout(r, 2000))
        await this.evolveTable(this.compiled.byKey.get(t.key) ?? t)
        t = this.compiled.byKey.get(t.key) ?? t
        const row = this.tableRows.get(t.key)!
        row.chunks = []
        row.needs_clear = true
        await pool.query("UPDATE job_tables SET chunks = '[]', needs_clear = true, updated_at = now() WHERE job_id = $1 AND table_key = $2", [this.job.id, t.key])
      }
    }
  }

  /**
   * QA Q19: whether a rerun can overwrite the target table in place (upsert, then delete rows gone from the source)
   * instead of emptying it first. Needs a key that maps one-to-one onto the target, between relational databases, with
   * no processor that drops rows or changes the key; otherwise the table is emptied as before.
   */
  private canRerunInPlace(t: CompiledTable): boolean {
    if (!t.hasKey || !KEYED.has(t.strategy) || !t.plan || t.embed || t.arrays.length) return false
    if (t.sourceType === "mongodb" || t.targetType === "mongodb") return false
    if (t.keyTargets.length !== t.identityColumns.length) return false
    const keys = new Set([...t.identityColumns, ...t.keyTargets.map((k) => k.source)])
    if (t.processors.some((p) => p.kind === "filter" || p.kind === "flatten" || p.kind === "lookup" || p.writes.some((w) => keys.has(w)))) return false
    return t.keyTargets.every((k, i) => k.source === t.identityColumns[i] && k.type === t.source.columns.find((c) => c.name === k.source)?.type)
  }

  /** Deletes target rows whose key no longer exists at the source (after an in-place rerun). */
  private async pruneOrphans(t: CompiledTable) {
    const plan = t.plan!
    const keys = t.keyTargets
    const norm = (vals: unknown[]) => vals.map((v, i) => normalizeForCompare(v, keys[i].type)).join("\u0001")
    // collected first and deleted after the scan: deleting while the scan holds its read open could block on it
    const gone: Record<string, unknown>[] = []
    await this.target.scanAll(plan, 2000, async (rows) => {
      this.checkStop()
      const wanted = rows.map((r) => keys.map((k) => r[k.target]))
      const found = await this.source.readByKeys(t.source, t.identityColumns, wanted)
      const present = new Set(found.map((r) => norm(t.identityColumns.map((c) => r[c]))))
      for (let i = 0; i < rows.length; i++) {
        if (!present.has(norm(wanted[i]))) gone.push(Object.fromEntries(keys.map((k) => [k.target, rows[i][k.target]])))
      }
    })
    for (let i = 0; i < gone.length; i += 500) {
      this.checkStop()
      await this.target.write(gone.slice(i, i + 500).map((key) => ({ kind: "delete" as const, table: plan.id, key })))
    }
    if (gone.length) await this.log("info", `${gone.length.toLocaleString("id-ID")} baris di target ${t.key} tidak ada lagi di sumber dan dihapus`)
  }

  private async snapshotTable(t: CompiledTable, refresh: boolean) {
    const row = this.tableRows.get(t.key)!
    const consistent = this.job.mode !== "snapshot" && !refresh && t.strategy !== "fullRefresh"
    const keyColumns = t.hasKey ? t.identityColumns : []
    const useShadow = t.strategy === "fullRefresh" && Boolean(t.shadowPlan)
    // a table that was being copied — or failed while being copied — continues from its chunk checkpoints
    const resumable =
      !refresh &&
      !useShadow &&
      t.hasKey &&
      (row.phase === "snapshotting" || row.phase === "failed") &&
      Array.isArray(row.chunks) &&
      row.chunks.length > 0
    const readersWanted = Math.max(1, Math.min(this.settings.readersPerTable, this.sourceMaxReaders || Infinity))
    if (!resumable && readersWanted < this.settings.readersPerTable) {
      await this.log(
        "info",
        `Snapshot ${t.key} memakai ${readersWanted} pembaca (job meminta ${this.settings.readersPerTable}, dibatasi koneksi sumber: maks ${this.sourceMaxReaders} pembaca paralel per tabel)`
      )
    }
    let chunks: ChunkState[]
    let attempt = row.snapshot_attempt
    // QA Q19: a rerun keeps a keyed table in place instead of emptying it (readers saw 0 rows; see canRerunInPlace).
    // needs_clear stays set until the orphan pass is done, so a resumed run still removes them.
    let inPlace = resumable && row.needs_clear && this.canRerunInPlace(t)

    if (resumable) {
      chunks = (decodeStorable(row.chunks) as ChunkState[]).map((c) => ({ ...c }))
      const done = chunks.filter((c) => c.done).length
      const copied = this.metrics.table(t.key).written
      await this.log(
        "info",
        `Melanjutkan snapshot ${t.key} dari checkpoint: ${copied.toLocaleString("id-ID")} baris sudah tersalin, ${done}/${chunks.length} bagian selesai`,
        { chunks: chunks.length, done, copied }
      )
    } else {
      if (useShadow) {
        await this.target.clearTable(t.shadowPlan!)
        await this.target.ensureTables([t.shadowPlan!])
      } else if (row.needs_clear && this.canRerunInPlace(t)) {
        inPlace = true
        await this.log("info", `Target ${t.key} tidak dikosongkan: baris ditimpa dengan data sumber terbaru, lalu baris yang sudah tidak ada di sumber dihapus`)
      } else if (row.needs_clear || !t.hasKey) {
        // tables without a key can't be upserted: start from an empty target, otherwise rows double
        await this.clearTargetFor(t)
        await this.log("info", `Target untuk ${t.key} dikosongkan sebelum snapshot`)
      }
      if (!t.hasKey && t.strategy === "rowHash" && t.targetType === "mongodb") await this.keyMap.reset(t.key)
      attempt++
      chunks = await this.source.planChunks(t.source, keyColumns, readersWanted)
    }

    const readers = Math.max(1, Math.min(readersWanted, chunks.filter((c) => !c.done).length || 1))
    const reader = await this.source.openTableReader(t.source, keyColumns, { consistent, readers })
    try {
      let point: SnapshotPoint | null = resumable ? (row.snapshot_point as SnapshotPoint | null) : reader.point
      if (consistent && !resumable && !point && !t.hasKey) {
        throw new JobConfigError(
          "Tabel tanpa kunci butuh snapshot konsisten untuk CDC, tetapi sumber tidak memberi titik konsisten (MySQL: beri hak LOCK TABLES)"
        )
      }
      if (!consistent) point = null
      const counters = this.metrics.table(t.key)
      if (!resumable) {
        counters.read = 0
        counters.written = 0
        counters.errors = 0
      }
      counters.startedAt = new Date().toISOString()
      counters.finishedAt = null
      counters.ratePerSec = 0
      if (t.hasKey) this.metrics.checkpointedCounters.add(t.key)
      if (t.source.estimatedRows <= 0 || refresh) {
        counters.estimated = await this.source.countRows(t.source).catch(() => counters.estimated)
      } else counters.estimated = t.source.estimatedRows

      await pool.query(
        `UPDATE job_tables SET phase = 'snapshotting', snapshot_attempt = $3, snapshot_point = $4, chunks = $5,
                needs_clear = $7, error = NULL, estimated_rows = $6, updated_at = now()
          WHERE job_id = $1 AND table_key = $2`,
        [
          this.job.id,
          t.key,
          attempt,
          point ? JSON.stringify(point) : null,
          JSON.stringify(encodeStorable(chunks)),
          counters.estimated,
          inPlace,
        ]
      )
      row.phase = "snapshotting"
      row.snapshot_attempt = attempt

      // counters are saved together with the chunk checkpoint, so a resumed run starts from exact numbers
      const saveChunks = async () => {
        await pool.query(
          `UPDATE job_tables SET chunks = $3, rows_read = $4, rows_written = $5, rows_error = $6, updated_at = now()
            WHERE job_id = $1 AND table_key = $2`,
          [this.job.id, t.key, JSON.stringify(encodeStorable(chunks)), counters.read, counters.written, counters.errors]
        )
      }

      let nextChunk = 0
      const pending = chunks.filter((c) => !c.done)
      await Promise.all(
        Array.from({ length: Math.min(readers, pending.length) }, async () => {
          while (nextChunk < pending.length) {
            this.checkStop()
            const chunk = pending[nextChunk++]
            await reader.readChunk(
              chunk,
              this.settings.batchSize,
              async (rows, lastKey) => {
                this.checkStop()
                await throttle(this.sourceConnId, this.sourceRps, rows.length, this.stop.signal)
                counters.read += rows.length
                const events: ChangeEvent[] = rows.map((r) => ({ op: "insert", tableKey: t.key, after: r }))
                await this.applyEvents(events.map((e) => ({ table: t, event: e })), "snapshot", useShadow)
                chunk.lastKey = lastKey
                chunk.rowsRead += rows.length
                if (t.hasKey) await saveChunks()
              },
              this.stop.signal
            )
            chunk.done = true
            await saveChunks()
          }
        })
      )
      this.checkStop()
      if (inPlace) {
        await this.pruneOrphans(t)
        await pool.query("UPDATE job_tables SET needs_clear = false WHERE job_id = $1 AND table_key = $2", [this.job.id, t.key])
        row.needs_clear = false
      }
      if (useShadow) {
        await this.target.swapShadow(t.plan!, t.shadowPlan!)
        await pool.query("UPDATE job_tables SET last_refresh_at = now() WHERE job_id = $1 AND table_key = $2", [this.job.id, t.key])
      }
      await this.advanceSequences(t)
      const phase = "snapshotted"
      await pool.query("UPDATE job_tables SET phase = $3, resnapshot = false, updated_at = now() WHERE job_id = $1 AND table_key = $2", [this.job.id, t.key, phase])
      row.phase = phase
      row.resnapshot = false
      row.snapshot_point = point
      counters.finishedAt = new Date().toISOString()
      this.metrics.checkpointedCounters.delete(t.key)
      const took = Date.now() - Date.parse(counters.startedAt!)
      await this.log(
        "info",
        `Snapshot ${t.key} selesai: ${counters.written.toLocaleString("id-ID")} baris ditulis dalam ${formatMs(took)}${
          counters.errors ? `, ${counters.errors.toLocaleString("id-ID")} error` : ""
        }`
      )
    } finally {
      await reader.close().catch(() => {})
    }
  }

  // ------------------------------------------------------------------ apply

  /** Transforms and writes events (in order) with per-event error isolation. */
  private async applyEvents(items: { table: CompiledTable; event: ChangeEvent }[], phase: "snapshot" | "cdc", useShadow = false): Promise<void> {
    if (!items.length) return
    if (phase === "cdc") {
      items = await this.followSchemaChanges(items)
      // TRUNCATE at the source: apply what came before it, empty the target table, then continue (source order)
      const cut = items.findIndex((x) => x.event.op === "truncate")
      if (cut >= 0) {
        await this.applyEvents(items.slice(0, cut), phase, useShadow)
        await this.truncateTarget(items[cut].table)
        return this.applyEvents(items.slice(cut + 1), phase, useShadow)
      }
    }
    const ops: { op: import("../connectors/types.js").WriteOp; eventIndex: number }[] = []
    const failed = new Map<number, { stage: string; message: string }>()
    const outcome = new Array<"ok" | "dropped" | "ignored">(items.length).fill("ok")

    // transform consecutive runs of the same table together
    let i = 0
    while (i < items.length) {
      const table = items[i].table
      let j = i
      while (j < items.length && items[j].table === table) j++
      const events = items.slice(i, j).map((x) => x.event)
      const res = await transformEvents(table, events, { phase, metrics: this.metrics, keyMap: this.keyMap, useShadow })
      if (table.quality.length) await this.checkQuality(table)
      for (const o of res.ops) ops.push({ op: o.op, eventIndex: i + o.eventIndex })
      for (const e of res.errors) failed.set(i + e.eventIndex, { stage: e.stage, message: e.message })
      // events with neither ops nor errors were dropped by a filter or ignored
      const withOps = new Set(res.ops.map((o) => o.eventIndex))
      for (let k = 0; k < events.length; k++) {
        if (!withOps.has(k) && !failed.has(i + k)) outcome[i + k] = table.strategy === "fullRefresh" && phase === "cdc" ? "ignored" : "dropped"
      }
      i = j
    }

    // A type change at the source (e.g. int → bigint) is not visible in the change events themselves; when values
    // stop fitting the mapping, read the source table again (at most every 30 s per table) and follow the change.
    // Nothing has been written yet, so the batch is simply transformed again with the new mapping.
    // a quality rule rejecting rows is not a type change at the source
    const typeFailures = [...failed].filter(([, f]) => f.stage !== QUALITY_STAGE).map(([idx]) => idx)
    if (phase === "cdc" && typeFailures.length && items.every((x) => KEYED.has(x.table.strategy))) {
      let changed = false
      for (const key of new Set(typeFailures.map((idx) => items[idx].table.key))) {
        const t = this.compiled.byKey.get(key)
        const last = this.typeRecheckAt.get(key) ?? 0
        if (!t || Date.now() - last < 30_000) continue
        this.typeRecheckAt.set(key, Date.now())
        if (t.sourceType === "mongodb") {
          const rows = [...failed.keys()].filter((idx) => items[idx].table.key === key).flatMap((idx) => (items[idx].event.after ? [items[idx].event.after!] : []))
          const fresh = widenFromDocuments(t.source, rows)
          if (fresh && (await this.evolveTable(t, fresh))) changed = true
        } else if (await this.evolveTable(t)) changed = true
      }
      if (changed) return this.applyEvents(items.map((it) => ({ ...it, table: this.compiled.byKey.get(it.table.key) ?? it.table })), phase, useShadow)
    }

    const writeStart = performance.now()
    await writeWithIsolation(
      this.target,
      ops,
      (indexes, err) => {
        for (const idx of indexes) failed.set(idx, { stage: "writer", message: err.message })
      },
      this.stop.signal
    )
    await this.keyMap.flush()
    const writeMs = performance.now() - writeStart

    const errors: PendingError[] = []
    const perTable = new Map<string, { written: number; errors: number; dropped: number; ignored: number }>()
    items.forEach((item, idx) => {
      const c = perTable.get(item.table.key) ?? { written: 0, errors: 0, dropped: 0, ignored: 0 }
      perTable.set(item.table.key, c)
      const f = failed.get(idx)
      if (f) {
        c.errors++
        errors.push({ tableKey: item.table.key, stage: f.stage, event: item.event, message: f.message })
      } else if (outcome[idx] === "dropped") c.dropped++
      else if (outcome[idx] === "ignored") c.ignored++
      else c.written++
    })
    for (const [key, c] of perTable) {
      this.metrics.addWritten(key, c.written)
      this.metrics.addErrors(key, c.errors)
      const tc = this.metrics.table(key)
      tc.dropped += c.dropped
      tc.ignored += c.ignored
      const w = this.metrics.stage(key, "writer")
      // time spent writing, shared between the tables of the batch by their number of events
      w.ms += (writeMs * (c.written + c.errors + c.dropped + c.ignored)) / items.length
      w.in += c.written + c.errors
      w.out += c.written
      w.errors += errors.filter((e) => e.tableKey === key && e.stage === "writer").length
    }
    if (errors.length) {
      const saved = await saveErrorRecords(this.job.id, errors, MAX_ERROR_RECORDS)
      if (saved < errors.length) {
        await this.log("warn", `Batas ${MAX_ERROR_RECORDS} Baris gagal tercapai; ${errors.length - saved} error tidak disimpan detailnya`)
      }
      const sample = errors[0]
      await this.log("warn", `${errors.length} baris gagal dan masuk daftar Baris gagal`, { table: sample.tableKey, stage: sample.stage, error: sample.message })
    }
  }

  /**
   * Aturan kualitas (docs/rancangan/aturan-kualitas.md): sekali per aturan per run saat ambang tercapai: log,
   * notifikasi (maks sekali per jam per job + aturan), dan jeda bila aksinya jeda. Sesudahnya ringkasan log paling
   * sering sekali per menit.
   */
  private async checkQuality(table: CompiledTable) {
    for (const r of table.quality) {
      const c = this.metrics.stage(table.key, r.stageId)
      if (!c.errors) continue
      const id = `${table.key}\u0000${r.id}`
      if (!this.qualityFired.has(id)) {
        if (!thresholdReached(r, c)) continue
        this.qualityFired.add(id)
        this.qualitySummary.set(id, { at: Date.now(), errors: c.errors })
        const paused = r.action === "pause"
        await this.log("warn", `Aturan kualitas "${r.name}" (${ACTION_LABEL[r.action]}) di ${table.key}: ${c.errors} dari ${c.in} baris melanggar${paused ? "; job dijeda" : ""}`, {
          table: table.key,
          rule: r.id,
          evaluated: c.in,
          violated: c.errors,
        })
        const { rows } = await pool.query(
          `SELECT 1 FROM notification_events WHERE kind = 'quality.violated' AND job_id = $1 AND data->>'rule' = $2 AND data->>'table' = $3
             AND created_at > now() - interval '1 hour' LIMIT 1`,
          [this.job.id, r.id, table.key]
        )
        if (!rows.length) {
          await emitEvent(messages.qualityViolated({ id: this.job.id, name: this.job.name, mode: this.job.mode }, table.key, r, c.in, c.errors, paused))
        }
        if (paused) await pool.query("UPDATE jobs SET desired_state = COALESCE(desired_state, 'pause'), updated_at = now() WHERE id = $1 AND status = 'running'", [this.job.id])
        continue
      }
      const last = this.qualitySummary.get(id)!
      if (c.errors > last.errors && Date.now() - last.at >= 60_000) {
        this.qualitySummary.set(id, { at: Date.now(), errors: c.errors })
        await this.log("warn", `Aturan kualitas "${r.name}" di ${table.key}: ${c.errors} dari ${c.in} baris melanggar sejak job berjalan`, {
          table: table.key,
          rule: r.id,
          evaluated: c.in,
          violated: c.errors,
        })
      }
    }
  }

  /** Target plans of the tables themselves (not shadow copies), except fullRefresh tables. */
  private mainPlans() {
    const out = new Map<string, import("../connectors/types.js").TargetTablePlan>()
    // fullRefresh tables are copied again (shadow swap) on their own schedule: they are expected to change identity
    for (const t of this.compiled.tables) {
      if (t.strategy === "fullRefresh") continue
      if (t.plan) out.set(t.plan.id, t.plan)
      for (const a of t.arrays) out.set(a.plan.id, a.plan)
    }
    return [...out.values()]
  }

  // ------------------------------------------------------------------ source schema changes

  /** Detects ALTER TABLE at a relational source from the column set of change events and follows it. */
  private async followSchemaChanges(items: { table: CompiledTable; event: ChangeEvent }[]) {
    if (!items.length || items[0].table.sourceType === "mongodb") return items
    const groups = new Map<string, ChangeEvent[]>()
    for (const it of items) {
      const g = groups.get(it.table.key) ?? []
      g.push(it.event)
      groups.set(it.table.key, g)
    }
    let changed = false
    for (const [key, events] of groups) {
      const t = this.compiled.byKey.get(key)
      if (!t || !observedDrift(t.source, events)) continue
      const cols = new Set<string>()
      for (const e of events) for (const r of [e.after, e.before]) if (r) for (const k of Object.keys(r)) cols.add(k)
      const sig = `${key}|${[...cols].sort().join(",")}|${t.source.columns.map((c) => `${c.name}:${c.sourceType}`).join(",")}`
      if (this.driftSeen.has(sig)) continue
      this.driftSeen.add(sig)
      if (await this.evolveTable(t)) changed = true
    }
    if (!changed) return items
    return items.map((it) => ({ ...it, table: this.compiled.byKey.get(it.table.key) ?? it.table }))
  }

  private async evolveTable(t: CompiledTable, known?: TableSchema): Promise<boolean> {
    const [fresh] = known ? [known] : await this.source.introspect({ tables: [t.key] })
    if (!fresh?.columns?.length) {
      await this.log("warn", `Perubahan skema di sumber pada ${t.key}, tetapi tabelnya tidak bisa dibaca lagi`)
      return false
    }
    const diff = diffColumns(t.source, fresh)
    if (isEmptyDiff(diff)) return false
    await this.applyDefinitionDiff(t.key, diff)
    const schemas = new Map(this.compiled.tables.map((x) => [x.key, x.source]))
    schemas.set(t.key, fresh)
    const compiled = compilePipeline(this.job.definition, [...schemas.values()], t.sourceType, this.target)
    if (compiled.errors.length) {
      throw new JobConfigError(
        `Perubahan skema di sumber pada ${t.key} tidak bisa diikuti otomatis: ${compiled.errors.map((e) => `${e.column ?? e.table ?? ""}: ${e.message}`).join("; ")}`
      )
    }
    const nt = compiled.byKey.get(t.key)
    const plans = compiled.plans.filter((p) => p.id === nt?.plan?.id || nt?.arrays.some((a) => a.plan.id === p.id))
    // new columns are added by ensureTables (existing tables get the missing columns)
    await this.target.ensureTables(plans.map((p) => ({ ...p, action: "create" as const })))
    await this.widenTarget(nt, diff)
    await mergeSchemaCache(this.job.source_connection_id, [fresh])
    this.compiled = compiled
    return true
  }

  /** Updates (and stores) the job's mapping for one table after a source schema change; logs what changes. */
  private async applyDefinitionDiff(key: string, diff: SchemaDiff) {
    const def = structuredClone(this.job.definition)
    const notes: string[] = []
    def.tables = def.tables.map((m) => {
      if (m.source !== key) return m
      const r = evolveMapping(m, diff, (name) => targetName(name, this.source.type, this.target.type))
      if (r.added.length) notes.push(`kolom baru ${r.added.join(", ")} ditambahkan ke target`)
      if (r.removed.length) notes.push(`kolom ${r.removed.join(", ")} tidak ada lagi di sumber (kolom target dan isinya dibiarkan, tidak diisi lagi)`)
      return r.mapping
    })
    if (diff.widened.length) notes.push(`tipe ${diff.widened.map((w) => `${w.after.name} ${w.before.sourceType} → ${w.after.sourceType}`).join(", ")} diperbesar`)
    if (diff.otherTypeChanges.length)
      notes.push(`tipe ${diff.otherTypeChanges.map((w) => `${w.after.name} ${w.before.sourceType} → ${w.after.sourceType}`).join(", ")} berubah dan TIDAK diterapkan ke target; nilai yang tidak muat masuk daftar Baris gagal`)
    this.job.definition = def
    await pool.query("UPDATE jobs SET definition = $2, updated_at = now() WHERE id = $1", [this.job.id, JSON.stringify(def)])
    await this.log(diff.otherTypeChanges.length || diff.removed.length ? "warn" : "info", `Struktur tabel sumber ${key} berubah: ${notes.join("; ")}`, {
      added: diff.added.map((c) => c.name),
      removed: diff.removed,
      widened: diff.widened.map((w) => w.after.name),
      otherTypeChanges: diff.otherTypeChanges.map((w) => w.after.name),
    })
  }

  private async widenTarget(t: CompiledTable | undefined, diff: SchemaDiff) {
    if (!t?.plan || !diff.widened.length || !this.target.alterColumnTypes) return
    const targets = new Set(t.columns.filter((c) => diff.widened.some((w) => w.after.name === c.source)).map((c) => c.target))
    const cols = t.plan.columns.filter((c) => targets.has(c.name))
    if (!cols.length) return
    try {
      await this.target.alterColumnTypes(t.plan, cols)
    } catch (err) {
      await this.log("warn", `Tipe kolom target ${cols.map((c) => c.name).join(", ")} tidak bisa diperbesar: ${(err as Error).message}`)
    }
  }

  private async truncateTarget(t: CompiledTable) {
    if (t.strategy === "fullRefresh") return
    if (!t.plan || t.mapping.mode === "embed") {
      await this.log("warn", `TRUNCATE di sumber ${t.key} tidak diterapkan: tabel ini disematkan ke dokumen induk`)
      return
    }
    await this.target.clearTable({ ...t.plan, action: "truncate" })
    for (const a of t.arrays) await this.target.clearTable({ ...a.plan, action: "truncate" })
    await this.log("info", `TRUNCATE di sumber ${t.key} diterapkan: tabel target ${t.plan.name} dikosongkan`)
  }

  // ------------------------------------------------------------------ CDC

  private async cdcPhase(checkpoint: { cdc_start: CdcPosition | null; cdc_position: CdcPosition | null; resources: Record<string, unknown> }) {
    this.checkStop()
    this.metrics.phase = "cdc"
    const skipPoints = new Map<string, SnapshotPoint>()
    /** tables whose "Ulangi tabel" copy failed: not followed until copied again (that copy skips these changes anyway) */
    const notFollowed = new Set<string>()
    for (const t of this.compiled.tables) {
      const row = this.tableRows.get(t.key)
      if (row?.snapshot_point) skipPoints.set(t.key, row.snapshot_point as SnapshotPoint)
      if (row?.resnapshot && row.phase !== "snapshotted") notFollowed.add(t.key)
    }
    if (notFollowed.size)
      await this.log("warn", `Tabel ${[...notFollowed].join(", ")} tidak mengikuti CDC sampai snapshot-nya berhasil diulang`)
    await pool.query(
      // a table still waiting for its own copy stays out (it would otherwise be followed without that copy)
      `UPDATE job_tables SET phase = 'streaming', updated_at = now() WHERE job_id = $1 AND phase IN ('snapshotted', 'pending') AND NOT resnapshot`,
      [this.job.id]
    )
    const from = (checkpoint.cdc_position ?? checkpoint.cdc_start) as CdcPosition
    if (!from) throw new JobConfigError("Posisi awal CDC tidak ada; ulangi snapshot")
    // QA Q3: foreign-key cascades the source does not log (MySQL) are applied by the job itself where provable
    let cascade: CascadeExpander | null = null
    if (this.source.cascadeRules) {
      const rules = await this.source.cascadeRules(this.compiled.tables.map((t) => t.source))
      cascade = new CascadeExpander(rules, this.compiled.byKey, this.source, this.target)
      for (const issue of cascade.issues) await this.log("warn", describeCascadeIssue(issue))
      if (cascade.active) await this.log("info", "Perubahan berantai foreign key (CASCADE/SET NULL) diterapkan job di target", { rules: rules.map((r) => r.name) })
      if (!cascade.active) cascade = null
    }
    const cascadeWarned = new Set<string>()
    const cascadeWarn = (msg: string) => {
      if (cascadeWarned.has(msg)) return
      cascadeWarned.add(msg)
      void this.log("warn", msg)
    }
    const cdc = this.metrics.cdc
    const describe = (p: unknown) => {
      try {
        return this.source.describePosition(p as CdcPosition)
      } catch {
        return "–"
      }
    }
    cdc.state = "connecting"
    cdc.position = from
    cdc.reader.position = from
    cdc.reader.positionLabel = describe(from)
    cdc.writer.positionLabel = describe(from)
    await this.log(
      "info",
      checkpoint.cdc_position ? `CDC dilanjutkan dari checkpoint ${describe(from)}` : `CDC dimulai dari ${describe(from)}`,
      { from }
    )

    // Commit timestamps come from the source's clock; lags are measured on the worker's clock.
    const clock = new SourceClock(this.source.serverClockMs ? () => this.source.serverClockMs!() : undefined)
    try {
      const offset = await clock.measure()
      if (offset !== null) {
        cdc.sourceClockOffsetMs = offset
        if (Math.abs(offset) >= 2000) {
          await this.log(
            "warn",
            `Jam server sumber ${offset < 0 ? "tertinggal" : "lebih cepat"} ${formatMs(Math.abs(offset))} dari jam worker; lag CDC dikoreksi otomatis. Sinkronkan jam (NTP) di server sumber.`,
            { offsetMs: offset }
          )
        }
      }
    } catch {
      // the source can't report its clock: lags use the raw commit timestamps
    }
    /** Commit timestamp of a transaction on the worker's clock (whole ms; PostgreSQL commit times carry µs). */
    const localTs = (tx: CdcTransaction | undefined): number | null => (tx?.timestampMs ? Math.round(clock.toLocal(tx.timestampMs)) : null)
    const localMs = (ms: number | null | undefined): number | null => (ms ? Math.round(clock.toLocal(ms)) : null)

    let buffer: CdcTransaction[] = []
    let bufferedEvents = 0
    /** Approximate size of the buffered events: large rows must not pile up until batchSize events. */
    let bufferedBytes = 0
    /** Bytes of the batch being written (read-ahead counts it against the limit). */
    let inFlightBytes = 0
    const maxBufferedBytes = batchMaxBytes()
    let chain: Promise<void> = Promise.resolve()
    let fatal: Error | null = null
    let rejectFatal!: (e: Error) => void
    const fatalPromise = new Promise<never>((_, reject) => {
      rejectFatal = reject
    })
    fatalPromise.catch(() => {})

    /** Commit time (ms) of the oldest transaction in the batch being applied, null when idle. */
    let applyingOldestMs: number | null = null
    /** Time up to which every change is known to be applied: the low-watermark lag is measured from. */
    let watermarkMs: number | null = null
    let lastReadMs = 0
    // "stalled" means no read for 60 s while the source has news: counted from the stream start, not from 1970
    // (the first read of a log-mining source can take a few seconds)
    const streamStartMs = Date.now()
    let lastIdleMs = 0
    /** Resume point the source handed over while idle; saved as checkpoint when nothing is pending. */
    let idlePosition: CdcPosition | null = null
    let lastIdleSaveMs = 0
    /** Latest position the reader is known to have read up to (a transaction, or an idle resume point). */
    let readThrough: CdcPosition | null = null
    /** Unread changes in the source log, from the log head at each backlog probe (B2). */
    const progress = new SourceProgress((a, b) => this.source.comparePoints(a, b))
    /** Unread bytes the latest source probe measured (sources that can tell, e.g. PostgreSQL); null/undefined: unknown. */
    let probeUnreadBytes: number | null | undefined

    const markIdle = (at: number) => {
      lastIdleMs = at
      watermarkMs = Math.max(watermarkMs ?? 0, at)
      cdc.lastIdleAt = new Date(at).toISOString()
    }

    const doFlush = async () => {
      // QA A1: after a failed batch nothing later may be written or checkpointed — the checkpoint would move past the
      // failed changes and they would never be read again. What is buffered is read again from the checkpoint.
      if (fatal || !buffer.length) return
      const txs = buffer
      buffer = []
      bufferedEvents = 0
      inFlightBytes = bufferedBytes
      bufferedBytes = 0
      applyingOldestMs = localTs(txs.find((t) => t.timestampMs)) ?? Date.now()
      cdc.writer.applying = true
      try {
        // QA Q6: columns the source left out (unchanged TOAST) are filled in where the row is written anew
        const applyCdc = async (list: { table: CompiledTable; event: ChangeEvent }[]) => {
          await fillUnchangedColumns(list, this.source)
          await this.applyEvents(list, "cdc")
        }
        let items: { table: CompiledTable; event: ChangeEvent }[] = []
        const all: { table: CompiledTable; event: ChangeEvent }[] = []
        const take = (tx: CdcTransaction, ev: ChangeEvent, index: string) => {
          const t = this.compiled.byKey.get(ev.tableKey)
          if (!t) return
          // riwayat perubahan: id yang sama bila transaksi ini dibaca ulang dari checkpoint
          if (t.history && ev.op !== "truncate") {
            ev.rm = {
              id: historyEventId(tx.commit, index, ev.tableKey, ev.op, (t.hasKey ? sourceKeyOf(t, ev) : null) ?? ev.before ?? ev.after ?? null),
              commitMs: tx.timestampMs || null,
            }
          }
          const counters = this.metrics.table(t.key)
          counters.cdcEvents++
          const point = skipPoints.get(t.key)
          if (notFollowed.has(t.key) || (point && this.source.comparePoints(tx.commit, point) < 0)) {
            counters.skipped++
            return
          }
          items.push({ table: t, event: ev })
          all.push({ table: t, event: ev })
        }
        for (const tx of txs) {
          for (const [idx, ev] of tx.events.entries()) {
            if (cascade?.cascades(ev) && this.compiled.byKey.has(ev.tableKey)) {
              // the child rows are looked up in the target: everything before this change must be written first
              if (items.length) await applyCdc(items)
              items = []
              const extra = await cascade.expand(ev, cascadeWarn)
              // cascaded child events: the parent's position plus the child's own key keeps their ids stable
              for (const e of extra.before) take(tx, e, `${idx}<`)
              take(tx, ev, String(idx))
              for (const e of extra.after) take(tx, e, `${idx}>`)
              continue
            }
            take(tx, ev, String(idx))
          }
        }
        await applyCdc(items)
        items = all
        const last = txs[txs.length - 1]
        await pool.query("UPDATE job_checkpoints SET cdc_position = $2, updated_at = now() WHERE job_id = $1", [
          this.job.id,
          JSON.stringify(last.position),
        ])
        if (this.stream) await this.stream.ack(last.position)
        const appliedAt = Date.now()
        cdc.transactions += txs.length
        cdc.events += items.length
        cdc.writer.events += items.length
        this.metrics.addCdcApplied(items.length)
        cdc.position = last.position
        cdc.writer.positionLabel = describe(last.position)
        cdc.writer.lastCheckpointAt = new Date(appliedAt).toISOString()
        const lastLocal = localTs(last)
        if (last.timestampMs && lastLocal !== null) {
          cdc.lastCommitAt = new Date(last.timestampMs).toISOString()
          cdc.writer.checkpointLagMs = Math.max(0, appliedAt - lastLocal)
          watermarkMs = Math.max(watermarkMs ?? 0, lastLocal)
        }
        const now = new Date().toISOString()
        for (const it of items) this.metrics.table(it.table.key).lastEventAt = now
      } finally {
        applyingOldestMs = null
        inFlightBytes = 0
        cdc.writer.applying = false
        cdc.writer.pendingEvents = bufferedEvents
      }
    }
    const flush = () => {
      chain = chain.then(doFlush).catch((err) => {
        fatal = err as Error
        rejectFatal(err as Error)
      })
      return chain
    }

    const onTransaction = async (tx: CdcTransaction) => {
      if (fatal) throw fatal
      const now = Date.now()
      lastReadMs = now
      idlePosition = null
      buffer.push(tx)
      bufferedEvents += tx.events.length
      for (const e of tx.events) {
        const r = e.after ?? e.before ?? e.key
        bufferedBytes += r ? approxRowBytes(r) : 16
      }
      cdc.reader.lastReadAt = new Date(now).toISOString()
      cdc.reader.transactions++
      cdc.reader.events += tx.events.length
      cdc.reader.position = tx.position
      readThrough = tx.position
      cdc.reader.positionLabel = describe(tx.position)
      const txLocal = localTs(tx)
      if (txLocal !== null) cdc.reader.readLagMs = Math.max(0, now - txLocal)
      cdc.writer.pendingEvents = bufferedEvents
      if (bufferedEvents >= this.settings.batchSize || buffer.length >= 2000 || bufferedBytes + inFlightBytes >= maxBufferedBytes) {
        // the next batch is read while one is written (the reader no longer waits for every write; B10).
        // Batches are still applied and checkpointed one after the other through the chain, and the batch being
        // written counts against the byte limit, so memory stays bounded by batchMaxBytes.
        if (cdc.writer.applying) await chain
        if (fatal) throw fatal
        void flush()
      }
    }

    const onIdle = (info: { position?: CdcPosition }) => {
      // after a failed batch the reader's position is ahead of what is applied
      if (fatal) return
      const now = Date.now()
      if (info.position) readThrough = info.position
      // only meaningful when everything read so far has been applied
      if (buffer.length || applyingOldestMs !== null) return
      // the stream is quiet but the source still holds unread changes (PostgreSQL sends keepalives while it decodes)
      if (progress.unreadSince() !== null) return
      markIdle(now)
      if (info.position) idlePosition = info.position
    }

    this.stream = await this.source.streamChanges({
      from,
      tables: this.streamTables(),
      resources: checkpoint.resources ?? {},
      onTransaction,
      onIdle,
      exactTables: this.compiled.tables.filter((t) => t.history).map((t) => t.source.key),
    })
    cdc.connectedAt = new Date().toISOString()
    cdc.state = "streaming"
    if (this.newTablesMode() !== "ignore") this.startNewTableChecks()
    if (this.compiled.tables.some((t) => t.history?.retentionDays)) this.startHistoryPurge()
    this.timers.push(
      setInterval(() => {
        if (buffer.length) void flush()
      }, this.settings.cdcFlushMs)
    )

    // live lag + process state, once a second (GoldenGate "lag" and "time since checkpoint")
    let lastState: string = cdc.state
    // QA Q12: a stream that stays stalled reconnects from the checkpoint by itself instead of waiting forever
    let stalledSince: number | null = null
    /** Start of the running source backlog probe: one that never returns sits on a dead pooled connection. */
    let backlogProbeSince: number | null = null
    const STUCK_MS = Number(process.env.RM_CDC_STUCK_MS) > 0 ? Number(process.env.RM_CDC_STUCK_MS) : 120_000
    let lastStatsLog = Date.now()
    let appliedAtLastLog = 0
    const IDLE_FRESH_MS = 90_000
    const tick = async () => {
      const now = Date.now()
      // a transaction still arriving from the source counts as pending: its changes are on their way, not applied
      const pendingOldest = applyingOldestMs ?? localTs(buffer.find((t) => t.timestampMs)) ?? localMs(this.stream?.openTransactionSince?.())
      const idleFresh = lastIdleMs > 0 && lastIdleMs >= lastReadMs && now - lastIdleMs < IDLE_FRESH_MS
      // Gladi 27-12-2026: a reader that is only a few bytes behind the head is the usual picture of a busy server
      // (other databases keep writing WAL, the walsender decodes it all) and says nothing on its own; whether such a
      // gap lasts is what SourceProgress (unreadSince) measures over two probes. Only a gap the source cannot size
      // (no walsender yet) or a large one counts as "behind" here.
      const behindKnown =
        cdc.backlog &&
        cdc.backlog.caughtUp === false &&
        now - Date.parse(cdc.backlog.checkedAt) < 15_000 &&
        !(typeof probeUnreadBytes === "number" && probeUnreadBytes < 1024 * 1024)
      // monitoring.test 26-12-2026: right after a (re)connect the source's first keepalive looks like "caught up"
      // (PostgreSQL sends the start position before decoding anything) and the job showed "idle" while the
      // changes after the checkpoint were still to come. A source that can be probed is idle only once a probe of
      // this stream has run: the previous stream's result says nothing about this one.
      const probedThisStream = !this.source.cdcBacklog || (!!cdc.backlog && Date.parse(cdc.backlog.checkedAt) >= streamStartMs)
      const unreadSince = progress.unreadSince()
      if (pendingOldest !== null) {
        cdc.lagMs = Math.max(0, now - Math.min(pendingOldest, unreadSince ?? pendingOldest))
        cdc.state = cdc.lagMs > 30_000 ? "catching_up" : "streaming"
      } else if (unreadSince !== null) {
        // nothing received, but the source log has changes the reader has not reached yet
        cdc.lagMs = Math.max(0, now - unreadSince, watermarkMs === null ? 0 : now - watermarkMs)
        cdc.state = now - Math.max(lastReadMs, progress.readMovedAt, streamStartMs) > 60_000 ? "stalled" : "reading"
      } else if (idleFresh && !behindKnown && probedThisStream) {
        cdc.lagMs = 0
        cdc.state = "idle"
      } else if (watermarkMs === null) {
        cdc.lagMs = null
        cdc.state = behindKnown ? "catching_up" : "streaming"
      } else {
        cdc.lagMs = Math.max(0, now - watermarkMs)
        // a reader whose position keeps moving (keepalives, other tables' WAL) is not stalled, even with nothing to apply
        cdc.state = behindKnown && now - Math.max(lastReadMs, progress.readMovedAt, streamStartMs) > 60_000 ? "stalled" : cdc.lagMs > 30_000 ? "catching_up" : "streaming"
      }
      cdc.writer.pendingEvents = bufferedEvents
      if (cdc.state === "idle" && cdc.lagMs === 0) void this.autoValidateWhenSynced()
      this.metrics.sampleCdc()
      if (backlogProbeSince !== null && now - backlogProbeSince >= STUCK_MS && !fatal) {
        fatal = Object.assign(
          new Error(`Pemeriksaan log sumber tidak menjawab ${formatMs(now - backlogProbeSince)} (koneksi kemungkinan putus tanpa pemberitahuan). Menyambung ulang dari checkpoint.`),
          { code: "ETIMEDOUT" }
        )
        rejectFatal(fatal)
      }
      if (cdc.state === "stalled") {
        stalledSince ??= now
        if (now - stalledSince >= STUCK_MS && !fatal) {
          fatal = Object.assign(
            new Error(
              `CDC macet ${formatMs(now - stalledSince)}: sumber punya perubahan baru tetapi tidak ada yang terbaca (koneksi kemungkinan putus tanpa pemberitahuan). Menyambung ulang dari checkpoint ${cdc.writer.positionLabel ?? ""}.`.trim()
            ),
            { code: "ETIMEDOUT" }
          )
          rejectFatal(fatal)
        }
      } else stalledSince = null
      if (clock.supported) {
        void clock.refresh().then(() => {
          if (clock.measured) cdc.sourceClockOffsetMs = clock.offsetMs
        })
      }

      // checkpoint the idle position so the source can free its log and a restart starts close to the head
      if (!fatal && idlePosition && !buffer.length && applyingOldestMs === null && now - lastIdleSaveMs > 10_000) {
        const pos = idlePosition
        idlePosition = null
        lastIdleSaveMs = now
        try {
          await pool.query("UPDATE job_checkpoints SET cdc_position = $2, updated_at = now() WHERE job_id = $1", [
            this.job.id,
            JSON.stringify(pos),
          ])
          cdc.position = pos
          cdc.writer.positionLabel = describe(pos)
          cdc.writer.lastCheckpointAt = new Date(now).toISOString()
        } catch {
          // metadata DB hiccup: the next idle signal tries again
        }
      }

      if (cdc.state !== lastState) {
        const label: Record<string, string> = {
          streaming: "mengalir",
          idle: "idle, sudah sinkron dengan sumber",
          catching_up: "mengejar ketertinggalan",
          reading: "menunggu sumber: log sumber berisi perubahan yang belum terbaca (decode/membaca)",
          stalled: "macet: sumber punya perubahan baru tetapi tidak ada yang terbaca",
          connecting: "menyambung",
        }
        const level = cdc.state === "stalled" ? "warn" : "info"
        await this.log(level, `CDC ${label[cdc.state]}${cdc.lagMs ? ` · lag ${formatMs(cdc.lagMs)}` : ""}`, {
          lagMs: cdc.lagMs,
          position: cdc.writer.positionLabel,
        })
        lastState = cdc.state
      }
      // a periodic statistics line, like a GoldenGate report file
      const every = cdc.state === "idle" ? 15 * 60_000 : 60_000
      if (now - lastStatsLog >= 60_000) await this.logSourceNotices()
      if (now - lastStatsLog >= every) {
        const applied = cdc.writer.events - appliedAtLastLog
        appliedAtLastLog = cdc.writer.events
        const minutes = (now - lastStatsLog) / 60_000
        lastStatsLog = now
        const backlog = cdc.backlog?.bytes != null ? ` · backlog ${formatBytes(cdc.backlog.bytes)}` : ""
        await this.log(
          "info",
          `Statistik CDC: ${applied.toLocaleString("id-ID")} perubahan dalam ${minutes >= 1.5 ? `${Math.round(minutes)} menit` : "1 menit"} terakhir · lag ${
            cdc.lagMs === null ? "–" : formatMs(cdc.lagMs)
          } · checkpoint ${cdc.writer.positionLabel}${backlog}`,
          { applied, lagMs: cdc.lagMs, readPosition: cdc.reader.positionLabel, checkpoint: cdc.writer.positionLabel }
        )
      }
    }
    let ticking = false
    this.timers.push(
      setInterval(() => {
        if (ticking) return
        ticking = true
        tick().finally(() => (ticking = false))
      }, 1000)
    )

    // source backlog (how far the source log is ahead), every 5 s
    // target tables dropped (MongoDB: also dropped and implicitly re-created by our own writes) while CDC runs
    if (this.target.targetIds) {
      const plans = this.mainPlans()
      const known = await this.target.targetIds(plans).catch(() => null)
      let checking = false
      if (known) {
        this.timers.push(
          setInterval(() => {
            if (checking || fatal) return
            checking = true
            this.target
              .targetIds!(plans)
              .then((now) => {
                const gone = plans.filter((p) => known[p.id] && now[p.id] !== known[p.id])
                if (gone.length && !fatal) {
                  fatal = new JobConfigError(
                    `Tabel/koleksi target ${gone.map((p) => p.name).join(", ")} dihapus atau dibuat ulang di luar aplikasi saat CDC berjalan. Data yang sudah disalin hilang; pilih "Ulangi snapshot" untuk menyalin ulang.`
                  )
                  rejectFatal(fatal)
                }
              })
              .catch(() => {})
              .finally(() => (checking = false))
          }, 10_000)
        )
      }
    }

    if (this.source.cdcBacklog) {
      let lastWarning: string | null = null
      let probing = false
      const probe = async () => {
        backlogProbeSince = Date.now()
        try {
          const b = await this.source.cdcBacklog!({
            resources: checkpoint.resources ?? {},
            read: readThrough ?? (cdc.reader.position as CdcPosition) ?? null,
            applied: (cdc.position as CdcPosition) ?? null,
          })
          const at = Date.now()
          const { headPoint, readPoint, unreadBytes, ...shown } = b
          // a reader more than 1 MB behind is not the usual few bytes of a busy server: no need to wait one more probe
          progress.record(at, headPoint, readPoint, (unreadBytes ?? 0) >= 1024 * 1024)
          probeUnreadBytes = unreadBytes
          cdc.backlog = { ...shown, checkedAt: new Date(at).toISOString(), error: null }
          if (b.caughtUp === true && progress.unreadSince() === null && !buffer.length && applyingOldestMs === null && lastReadMs < at && this.stream?.openTransactionSince?.() == null) markIdle(at)
          if (b.warning && b.warning !== lastWarning) await this.log("warn", b.warning)
          lastWarning = b.warning ?? null
        } catch (err) {
          cdc.backlog = {
            ...(cdc.backlog ?? { head: "–", bytes: null, caughtUp: null }),
            checkedAt: new Date().toISOString(),
            error: (err as Error).message,
          }
        } finally {
          backlogProbeSince = null
        }
      }
      void probe()
      this.timers.push(
        setInterval(() => {
          if (probing) return
          probing = true
          probe().finally(() => (probing = false))
        }, 5000)
      )
    }

    // periodic full refresh for fullRefresh tables
    const refreshTables = this.compiled.tables.filter((t) => t.strategy === "fullRefresh" && t.mapping.identity.refreshIntervalMinutes)
    if (refreshTables.length) {
      this.timers.push(
        setInterval(() => {
          for (const t of refreshTables) void this.maybeRefresh(t)
        }, 30_000)
      )
    }

    // Test seam: widen the window between starting the stream and waiting on it (a pause that lands here used to be
    // lost, the job hung "running"). Only set by test/integration/pause-cdc-start.test.ts.
    const startDelay = Number(process.env.RM_TEST_CDC_START_DELAY_MS ?? 0)
    if (startDelay > 0) await new Promise((r) => setTimeout(r, startDelay))
    const stopped = whenAborted(this.stop.signal)
    try {
      await Promise.race([this.stream.done, stopped, fatalPromise])
    } finally {
      const s = this.stream
      this.stream = null
      await bounded(s.stop())
      // write what is already buffered (complete transactions only); a cancelled job drops it (B4)
      if (this.stopReason !== "cancel") await flush()
      await chain.catch(() => {})
    }
    if (fatal) throw fatal
    if (!this.stop.signal.aborted) throw new Error("Stream CDC berhenti")
  }

  private async maybeRefresh(t: CompiledTable) {
    if (this.refreshing.has(t.key) || this.stop.signal.aborted) return
    const minutes = t.mapping.identity.refreshIntervalMinutes!
    const { rows } = await pool.query(
      "SELECT last_refresh_at FROM job_tables WHERE job_id = $1 AND table_key = $2",
      [this.job.id, t.key]
    )
    const last = rows[0]?.last_refresh_at ? new Date(rows[0].last_refresh_at).getTime() : 0
    if (Date.now() - last < minutes * 60_000) return
    this.refreshing.add(t.key)
    try {
      await this.log("info", `Full refresh tabel ${t.key}`)
      await this.snapshotTable(t, true)
    } catch (err) {
      if (!(err instanceof StopRequested)) await this.log("error", `Full refresh ${t.key} gagal: ${(err as Error).message}`)
    } finally {
      this.refreshing.delete(t.key)
    }
  }
}

