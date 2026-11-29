import ZongJi from "@vlasky/zongji"
import type mysql from "mysql2/promise"
import type { Row, TableSchema } from "../../core/canonical.js"
import type { CdcPosition, CdcStream, CdcTransaction, ChangeEvent } from "../types.js"
import { canonicalMysqlRow } from "./types.js"
import { log } from "../../logger.js"

interface RowsEvent {
  getEventName(): string
  tableId: number
  tableMap: Record<number, { parentSchema: string; tableName: string }>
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
  const includeSchema: Record<string, string[]> = {}
  for (const t of opts.tables) (includeSchema[t.namespace] ??= []).push(t.name)

  const zongji = new ZongJi({
    host: opts.options.host,
    port: opts.options.port,
    user: opts.options.user,
    password: opts.options.password,
    ssl: opts.options.ssl as never,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    timezone: "Z",
    charset: "utf8mb4",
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

  const fail = (err: Error) => {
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

  zongji.on("binlog", ((evt: RowsEvent & { timestamp: number; query?: string }) => {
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
          const table = byKey.get(key)
          if (!table) return
          if (!current.commit) current.commit = { file: currentFile(), pos: evt.nextPosition - evt.size }
          if (name === "writerows") {
            for (const r of evt.rows as Row[]) current.events.push({ op: "insert", tableKey: key, after: canonicalMysqlRow(r, table) })
          } else if (name === "updaterows") {
            for (const r of evt.rows as { before: Row; after: Row }[]) {
              const before = canonicalMysqlRow(r.before, table)
              current.events.push({ op: "update", tableKey: key, before, after: canonicalMysqlRow(r.after, table) })
            }
          } else {
            for (const r of evt.rows as Row[]) {
              current.events.push({ op: "delete", tableKey: key, before: canonicalMysqlRow(r, table) })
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
          if (/^(ALTER|DROP|RENAME|TRUNCATE)\s/.test(q)) {
            log.warn("DDL di sumber MySQL terdeteksi saat CDC", { query: String(evt.query).slice(0, 300) })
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
      reject(err)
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
