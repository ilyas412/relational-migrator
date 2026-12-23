import type pg from "pg"
import { LogicalReplicationService, PgoutputPlugin } from "pg-logical-replication"
import type { Row } from "../../core/canonical.js"
import type { CdcPosition, CdcStream, CdcTransaction, ChangeEvent } from "../types.js"
import type { PgTypeRegistry } from "./types.js"
import { compareLsn, maxLsn } from "./lsn.js"
import { log } from "../../logger.js"

interface RelationColumn {
  name: string
  typeOid: number
  parser: (raw: string) => unknown
}
interface Relation {
  schema: string
  name: string
  replicaIdentity: "default" | "nothing" | "full" | "index"
  columns: RelationColumn[]
  keyColumns: string[]
}

/** Copies a tuple, keeping `undefined` for columns pgoutput did not send (unchanged TOAST). */
function tuple(t: Record<string, unknown> | null | undefined): Row | null {
  if (!t) return null
  const out: Row = {}
  for (const k of Object.keys(t)) out[k] = t[k]
  return out
}

export async function startPgStream(opts: {
  clientConfig: pg.ClientConfig
  registry: PgTypeRegistry
  slot: string
  publication: string
  fromLsn: string
  tables: Set<string>
  onTransaction: (tx: CdcTransaction) => Promise<void>
  onIdle?: (info: { position?: CdcPosition }) => void
}): Promise<CdcStream> {
  const service = new LogicalReplicationService(opts.clientConfig, {
    // We acknowledge only what is durably written to the target.
    acknowledge: { auto: false, timeoutSeconds: 0 },
    flowControl: { enabled: true },
  })
  const plugin = new PgoutputPlugin({ protoVersion: 1, publicationNames: [opts.publication] })

  // Use our precise parsers (exact numerics, no JS Date) for every relation column.
  // Patched at parse time so it applies before the following row messages are decoded.
  const originalParse = plugin.parse.bind(plugin)
  plugin.parse = (buffer: Buffer) => {
    const msg = originalParse(buffer)
    if (msg && msg.tag === "relation") {
      for (const col of msg.columns as RelationColumn[]) col.parser = opts.registry.parser(col.typeOid)
    }
    return msg
  }

  let acked = opts.fromLsn
  /** End LSN of the last transaction handed to the engine (acknowledged or not). */
  let delivered = opts.fromLsn
  let current: { commitLsn: string; events: ChangeEvent[] } | null = null
  let stopped = false
  let resolveDone!: () => void
  let rejectDone!: (err: Error) => void
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  // An error during startup rejects `done` before it is ever handed to the engine (startup throws instead);
  // keep that from surfacing as an unhandled rejection. The engine still sees the rejection when it awaits `done`.
  done.catch(() => {})

  const keyOf = (rel: Relation) => `${rel.schema}.${rel.name}`

  service.on("data", async (_lsn: string, msg: Record<string, unknown> & { tag: string }) => {
    switch (msg.tag) {
      case "begin":
        current = { commitLsn: String(msg.commitLsn), events: [] }
        return
      case "insert":
      case "update":
      case "delete": {
        const rel = msg.relation as unknown as Relation
        const tableKey = keyOf(rel)
        if (!current || !opts.tables.has(tableKey)) return
        if (msg.tag === "insert") {
          current.events.push({ op: "insert", tableKey, after: tuple(msg.new as Row) })
        } else if (msg.tag === "update") {
          const old = tuple(msg.old as Row | null)
          current.events.push({
            op: "update",
            tableKey,
            after: tuple(msg.new as Row),
            before: rel.replicaIdentity === "full" ? old : null,
            key: tuple(msg.key as Row | null) ?? (old ? pick(old, rel.keyColumns) : null),
          })
        } else {
          const old = tuple(msg.old as Row | null)
          current.events.push({
            op: "delete",
            tableKey,
            before: rel.replicaIdentity === "full" ? old : null,
            key: tuple(msg.key as Row | null) ?? (old ? pick(old, rel.keyColumns) : null),
          })
        }
        return
      }
      case "truncate": {
        const names = ((msg.relations as unknown as Relation[]) ?? []).map(keyOf).filter((k) => opts.tables.has(k))
        if (current) for (const tableKey of names) current.events.push({ op: "truncate", tableKey })
        return
      }
      case "commit": {
        const tx = current
        current = null
        if (!tx) return
        const endLsn = String(msg.commitEndLsn)
        delivered = maxLsn(delivered, endLsn)
        await opts.onTransaction({
          position: { lsn: endLsn },
          commit: { lsn: tx.commitLsn },
          events: tx.events,
          timestampMs: Number(msg.commitTime as bigint) / 1000,
        })
        return
      }
      default:
        return
    }
  })

  // A keepalive carries the server's WAL end. When no transaction is open and everything delivered has been
  // written to the target, nothing before that point concerns this job any more: confirming it lets the server
  // recycle WAL produced by other tables or databases (otherwise an idle job makes WAL pile up on a busy server).
  service.on("heartbeat", async (lsn: string, _ts: number, shouldRespond: boolean) => {
    const caughtUp = current === null && compareLsn(delivered, acked) <= 0
    if (caughtUp && lsn && compareLsn(lsn, acked) > 0) {
      acked = lsn
      delivered = maxLsn(delivered, lsn)
    }
    if (caughtUp || shouldRespond) await service.acknowledge(acked).catch(() => {})
    if (caughtUp) opts.onIdle?.({ position: { lsn: acked } })
  })

  service.on("error", (err: Error) => {
    if (stopped) return
    stopped = true
    clearInterval(statusTimer)
    service.stop().catch(() => {})
    rejectDone(err)
  })

  // Standby status every 10s so the server does not time out an idle consumer.
  const statusTimer = setInterval(() => {
    if (!stopped) service.acknowledge(acked).catch(() => {})
  }, 10_000)

  service
    .subscribe(plugin, opts.slot, opts.fromLsn)
    .then(() => {
      if (!stopped) {
        stopped = true
        clearInterval(statusTimer)
        rejectDone(new Error("Stream replikasi PostgreSQL berhenti tanpa diminta"))
      }
    })
    .catch((err: Error) => {
      if (!stopped) {
        stopped = true
        clearInterval(statusTimer)
        rejectDone(err)
      }
    })

  return {
    done,
    async ack(position: CdcPosition) {
      const lsn = String(position.lsn)
      acked = maxLsn(acked, lsn)
      if (!stopped) await service.acknowledge(acked)
    },
    async stop() {
      if (stopped) return
      stopped = true
      clearInterval(statusTimer)
      try {
        await service.acknowledge(acked).catch(() => {})
        await service.stop()
      } finally {
        resolveDone()
      }
    },
  }
}

function pick(row: Row, cols: string[]): Row | null {
  if (!cols.length) return null
  const out: Row = {}
  for (const c of cols) out[c] = row[c]
  return out
}

export { compareLsn }
