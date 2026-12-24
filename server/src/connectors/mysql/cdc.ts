import { KEEPALIVE_MS } from "../keepalive.js"
import ZongJi from "@vlasky/zongji"
import type mysql from "mysql2/promise"
import type { Row, TableSchema } from "../../core/canonical.js"
import type { CdcPosition, CdcStream, CdcTransaction, ChangeEvent } from "../types.js"
import { canonicalBinlogRow, mysqlColumnFromType } from "./types.js"
import { log } from "../../logger.js"

interface RowsEvent {
  getEventName(): string
  tableId: number
  tableMap: Record<number, { parentSchema: string; tableName: string; columnSchemas?: { COLUMN_NAME: string; COLUMN_TYPE: string }[] }>
  rows: Row[] | { before: Row; after: Row }[]
  nextPosition: number
  size: number
}

/**
 * Reads the MySQL binlog with zongji and groups row events into transactions.
 * Backpressure: the binlog connection is paused while too many transactions wait.
 */
export async function startMysqlStream(opts: {
  options: mysql.PoolOptions
  serverId: number
  from: { file: string; pos: number }
  tables: TableSchema[]
  onTransaction: (tx: CdcTransaction) => Promise<void>
}): Promise<CdcStream> {
  const byKey = new Map(opts.tables.map((t) => [t.key, t]))
  // ALTER TABLE gives the table a new binlog table id; zongji then reads the current columns again. Rows are decoded
  // with those columns, so new/renamed columns keep their values and the runner sees the changed column set.
  const byTableId = new Map<number, TableSchema>()
  const schemaFor = (evt: RowsEvent, key: string, base: TableSchema): TableSchema => {
    const cached = byTableId.get(evt.tableId)
    if (cached) return cached
    const cs = evt.tableMap[evt.tableId]?.columnSchemas
    let schema = base
    if (cs?.length) {
      const same = cs.length === base.columns.length && cs.every((c, i) => c.COLUMN_NAME === base.columns[i].name && c.COLUMN_TYPE === base.columns[i].sourceType)
      if (!same) {
        const columns = cs.map((c) => {
          const old = base.columns.find((x) => x.name === c.COLUMN_NAME)
          return old && old.sourceType === c.COLUMN_TYPE ? old : mysqlColumnFromType(c.COLUMN_NAME, c.COLUMN_TYPE)
        })
        schema = { ...base, columns }
        byKey.set(key, schema)
      }
    }
    byTableId.set(evt.tableId, schema)
    return schema
  }
  const includeSchema: Record<string, string[]> = {}
  for (const t of opts.tables) (includeSchema[t.namespace] ??= []).push(t.name)

  const zongji = new ZongJi({
    host: opts.options.host,
    port: opts.options.port,
    user: opts.options.user,
    password: opts.options.password,
    ssl: opts.options.ssl as never,
    allowPublicKeyRetrieval: opts.options.allowPublicKeyRetrieval,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    // JSON as text with exact 64-bit integers; parsed without losing digits (QA Q9)
    jsonStrings: true,
    timezone: "Z",
    charset: "utf8mb4",
    // QA Q12: probe an idle binlog connection after 30 s
    enableKeepAlive: true,
    keepAliveInitialDelay: KEEPALIVE_MS,
  } as never)

  let stopped = false
  let current: { events: ChangeEvent[]; commit: { file: string; pos: number } | null } = { events: [], commit: null }
  const queue: CdcTransaction[] = []
  let processing = false
  let pausedByUs = false
  const HIGH = 200
  const LOW = 20

  let resolveDone!: () => void
  let rejectDone!: (err: Error) => void
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  // An error during startup rejects `done` before it is ever handed to the engine (startup throws instead);
  // keep that from surfacing as an unhandled rejection. The engine still sees the rejection when it awaits `done`.
  done.catch(() => {})

  const fail = (err: Error) => {
    err = explainBinlogError(err)
    if (stopped) return
    stopped = true
    try {
      zongji.stop()
    } catch {
      // ignore
    }
    rejectDone(err)
  }

  const conn = () => (zongji as unknown as { connection?: { pause(): void; resume(): void } }).connection

  const pump = async () => {
    if (processing) return
    processing = true
    try {
      while (queue.length && !stopped) {
        const tx = queue.shift()!
        await opts.onTransaction(tx)
        if (pausedByUs && queue.length <= LOW) {
          pausedByUs = false
          conn()?.resume()
        }
      }
    } catch (err) {
      fail(err as Error)
    } finally {
      processing = false
    }
  }

  const currentFile = () => String((zongji as unknown as { options: { filename?: string } }).options.filename ?? opts.from.file)

  const commitTransaction = (evt: { timestamp: number }) => {
    const tx = current
    current = { events: [], commit: null }
    const options = (zongji as unknown as { options: { filename?: string; position?: number } }).options
    queue.push({
      position: { file: String(options.filename), pos: Number(options.position) },
      commit: tx.commit ?? { file: String(options.filename), pos: Number(options.position) },
      events: tx.events,
      timestampMs: evt.timestamp,
    })
    if (queue.length >= HIGH && !pausedByUs) {
      pausedByUs = true
      conn()?.pause()
    }
    void pump()
  }

  zongji.on("binlog", ((evt: RowsEvent & { timestamp: number; query?: string; schema?: string }) => {
    if (stopped) return
    const name = evt.getEventName()
    try {
      switch (name) {
        case "tablemap": {
          if (!current.commit) current.commit = { file: currentFile(), pos: evt.nextPosition - evt.size }
          return
        }
        case "writerows":
        case "updaterows":
        case "deleterows": {
          const meta = evt.tableMap[evt.tableId]
          if (!meta) return
          const key = `${meta.parentSchema}.${meta.tableName}`
          const base = byKey.get(key)
          if (!base) return
          const table = schemaFor(evt, key, base)
          if (!current.commit) current.commit = { file: currentFile(), pos: evt.nextPosition - evt.size }
          if (name === "writerows") {
            for (const r of evt.rows as Row[]) current.events.push({ op: "insert", tableKey: key, after: canonicalBinlogRow(r, table) })
          } else if (name === "updaterows") {
            for (const r of evt.rows as { before: Row; after: Row }[]) {
              const before = canonicalBinlogRow(r.before, table)
              current.events.push({ op: "update", tableKey: key, before, after: canonicalBinlogRow(r.after, table) })
            }
          } else {
            for (const r of evt.rows as Row[]) {
              current.events.push({ op: "delete", tableKey: key, before: canonicalBinlogRow(r, table) })
            }
          }
          return
        }
        case "xid":
          commitTransaction(evt)
          return
        case "query": {
          const q = String(evt.query ?? "").trim().toUpperCase()
          // Non-transactional engines (MyISAM) end their statements with a COMMIT query event.
          if (q === "COMMIT" && current.events.length) {
            commitTransaction(evt)
            return
          }
          const truncated = /^TRUNCATE\s/.test(q) ? truncatedTable(String(evt.query), evt.schema) : null
          if (truncated && byKey.has(truncated) && !current.events.length) {
            current.events.push({ op: "truncate", tableKey: truncated })
            commitTransaction(evt)
            return
          }
          if (/^(ALTER|DROP|RENAME|TRUNCATE)\s/.test(q)) {
            log.info("DDL di sumber MySQL terdeteksi saat CDC", { query: String(evt.query).slice(0, 300) })
          }
          // A statement outside any transaction (DDL such as CREATE TABLE, GRANT, … — also for other tables or
          // databases) is passed on as an empty transaction, in binlog order. Without this the read position and
          // the checkpoint would stay before it: the job would look stalled and its lag would keep growing while
          // nothing else is written to the server.
          if (!current.events.length && !current.commit && !/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|XA)\b/.test(q)) {
            commitTransaction(evt)
          }
          return
        }
        default:
          return
      }
    } catch (err) {
      fail(err as Error)
    }
  }) as (...args: unknown[]) => void)

  zongji.on("error", ((err: Error) => fail(err)) as (...args: unknown[]) => void)

  await new Promise<void>((resolve, reject) => {
    const onReady = () => {
      zongji.removeListener("error", onEarlyError)
      resolve()
    }
    const onEarlyError = (err: Error) => {
      zongji.removeListener("ready", onReady)
      reject(explainBinlogError(err))
    }
    zongji.once("ready", onReady)
    zongji.once("error", onEarlyError)
    zongji.start({
      serverId: opts.serverId,
      filename: opts.from.file,
      position: opts.from.pos,
      includeEvents: ["tablemap", "writerows", "updaterows", "deleterows", "xid", "query", "rotate"],
      includeSchema,
    })
  }).catch((err) => {
    stopped = true
    try {
      zongji.stop()
    } catch {
      // ignore
    }
    throw err
  })

  return {
    done,
    async ack(_position: CdcPosition) {
      // MySQL keeps binlogs by retention time; nothing to acknowledge.
    },
    async stop() {
      if (stopped) return
      stopped = true
      try {
        zongji.stop()
      } finally {
        resolveDone()
      }
    },
  }
}

/** "<db>.<table>" of a TRUNCATE statement (unqualified names use the statement's current database). */
export function truncatedTable(query: string, schema: string | undefined): string | null {
  const m = /^\s*TRUNCATE\s+(?:TABLE\s+)?(`(?:[^`]|``)+`|[^\s.`;]+)(?:\s*\.\s*(`(?:[^`]|``)+`|[^\s.`;]+))?/i.exec(query)
  if (!m) return null
  const unq = (x: string) => (x.startsWith("`") ? x.slice(1, -1).replace(/``/g, "`") : x)
  if (m[2]) return `${unq(m[1])}.${unq(m[2])}`
  return schema ? `${schema}.${unq(m[1])}` : null
}

/**
 * ER_MASTER_FATAL_ERROR_READING_BINLOG (1236): the binlog file of the checkpoint was purged (binlog_expire_logs_seconds,
 * PURGE BINARY LOGS, a restored server…). Those changes cannot be read any more; say so instead of the raw server text.
 */
export function explainBinlogError(err: Error): Error {
  const e = err as Error & { errno?: number; code?: string }
  if (e.errno !== 1236 && e.code !== "ER_MASTER_FATAL_ERROR_READING_BINLOG" && !/binary log index file|could not find first log file/i.test(e.message)) return err
  return Object.assign(
    new Error(
      `File binlog MySQL pada posisi terakhir job sudah tidak ada di server (terhapus oleh retensi binlog atau PURGE BINARY LOGS). ` +
        `Perubahan sejak posisi itu tidak bisa diambil lagi; pilih "Ulangi snapshot" agar data disalin ulang. Pesan server: ${e.message}`
    ),
    { code: "BINLOG_GONE", cause: err }
  )
}
