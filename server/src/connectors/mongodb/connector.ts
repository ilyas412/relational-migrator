import { KEEPALIVE_MS } from "../keepalive.js"
import { ConnectorClosedError } from "../closed.js"
import { MongoClient, type AnyBulkWriteOperation, type ChangeStream, type Db, type Document } from "mongodb"
import { EJSON, Timestamp } from "bson"
import type { CanonicalType, Row, TableSchema } from "../../core/canonical.js"
import { RowAccumulator } from "../batching.js"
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
  TargetConnector,
  TargetTablePlan,
  WriteOp,
} from "../types.js"
import { canonicalToMongo, inferColumns } from "./types.js"
import { compactDocOps, isDocOp, mongoWriteParallel, partitionByKey } from "./bulk.js"
import { log } from "../../logger.js"

export function mongoUri(cfg: ConnectionConfig): string {
  const o = cfg.options
  if (o.uri) {
    // Inject username/password from the form when the URI has none.
    if (cfg.username && !/\/\/[^/]*@/.test(o.uri)) {
      const auth = `${encodeURIComponent(cfg.username)}:${encodeURIComponent(cfg.password ?? "")}@`
      return o.uri.replace(/^(mongodb(?:\+srv)?:\/\/)/, `$1${auth}`)
    }
    return o.uri
  }
  const auth = cfg.username ? `${encodeURIComponent(cfg.username)}:${encodeURIComponent(cfg.password ?? "")}@` : ""
  const params = new URLSearchParams()
  if (o.authSource) params.set("authSource", o.authSource)
  if (o.replicaSet) params.set("replicaSet", o.replicaSet)
  if (o.directConnection) params.set("directConnection", "true")
  if (o.ssl === "require") {
    params.set("tls", "true")
    params.set("tlsAllowInvalidCertificates", "true")
  } else if (o.ssl === "verify") params.set("tls", "true")
  const q = params.toString()
  return `mongodb://${auth}${cfg.host}:${cfg.port}/${encodeURIComponent(cfg.database)}${q ? `?${q}` : ""}`
}

function tsToPoint(ts: unknown): SnapshotPoint {
  const t = ts as Timestamp
  return { t: Number(t.high ?? t.getHighBits()), i: Number(t.low ?? t.getLowBits()) }
}

/**
 * The cluster time just after `p`. `operationTime` names the last applied oplog entry, which a read started afterwards
 * already sees; `startAtOperationTime` is inclusive. Starting the change stream (and skipping snapshot-covered events)
 * from the next tick keeps that entry from being applied twice: one `insertMany` is a single entry of up to
 * 500 documents, so the last batch written before a job started was replayed in full.
 */
export function afterPoint(p: SnapshotPoint): SnapshotPoint {
  const t = Number(p.t)
  const i = Number(p.i)
  return i >= 0xffffffff ? { t: t + 1, i: 0 } : { t, i: i + 1 }
}

/** The comparable part of a change stream resume token, uppercased hex; null for other shapes. */
function tokenData(token: unknown): string | null {
  const data = (token as { _data?: unknown } | null | undefined)?._data
  return typeof data === "string" && /^[0-9a-f]+$/i.test(data) ? data.toUpperCase() : null
}

/** Cluster time encoded at the start of a change stream resume token (`_data` = "82" + 8 byte timestamp + …). */
function tokenTime(p: CdcPosition | null | undefined): { t: number; i: number } | null {
  const data = (p?.token as { _data?: unknown } | undefined)?._data
  if (typeof data !== "string" || !data.startsWith("82") || data.length < 18) return null
  return { t: parseInt(data.slice(2, 10), 16), i: parseInt(data.slice(10, 18), 16) }
}

function formatClusterTime(p: SnapshotPoint): string {
  const d = new Date(Number(p.t) * 1000)
  return `${d.toISOString().replace("T", " ").slice(0, 19)}Z #${Number(p.i)}`
}

function compareTs(a: SnapshotPoint, b: SnapshotPoint): number {
  const ta = Number(a.t)
  const tb = Number(b.t)
  if (ta !== tb) return ta < tb ? -1 : 1
  const ia = Number(a.i)
  const ib = Number(b.i)
  return ia < ib ? -1 : ia > ib ? 1 : 0
}

/** Builds a filter that matches all fields of `key` (dotted under `prefix`). */
function prefixed(prefix: string, key: Row): Document {
  const out: Document = {}
  for (const [k, v] of Object.entries(key)) out[`${prefix}.${k}`] = v
  return out
}

export class MongoConnector implements SourceConnector, TargetConnector {
  readonly type = "mongodb" as const
  private client: MongoClient | null = null
  /** Target plans by id: write ops address a plan id ("<namespace>.<name>"), not a collection name. */
  private readonly targetPlans = new Map<string, TargetTablePlan>()

  constructor(private readonly cfg: ConnectionConfig) {}

  /** Collection for a write op's `table`: the registered plan's name, else the value itself (a plain collection name). */
  private collectionName(table: string): string {
    return this.targetPlans.get(table)?.name ?? table
  }

  /** Set by close(): the client is not opened again (see closed.ts). */
  private closed = false

  async getClient(): Promise<MongoClient> {
    if (this.closed) throw new ConnectorClosedError()
    if (!this.client) {
      const client = new MongoClient(mongoUri(this.cfg), {
        promoteValues: false,
        promoteLongs: false,
        serverSelectionTimeoutMS: 15_000,
        // QA Q12: the driver default is 120 s
        keepAliveInitialDelay: KEEPALIVE_MS,
        appName: "universal-db-migrator",
        maxPoolSize: Math.max(5, (this.cfg.maxParallelReaders ?? 4) + 3),
      })
      await client.connect()
      this.client = client
    }
    return this.client
  }

  async db(): Promise<Db> {
    return (await this.getClient()).db(this.cfg.database)
  }

  async close(): Promise<void> {
    this.closed = true
    const c = this.client
    this.client = null
    if (c) await c.close()
  }

  /** Closing the client with force ends every operation and cursor in flight (the server kills the cursors). */
  async cancelRunning(): Promise<void> {
    const c = this.client
    this.client = null
    if (c) await c.close(true)
  }

  // ------------------------------------------------------------------ source

  async test() {
    const started = Date.now()
    const client = new MongoClient(mongoUri(this.cfg), { serverSelectionTimeoutMS: 15_000 })
    try {
      await client.connect()
      const info = await client.db(this.cfg.database).command({ buildInfo: 1 })
      return { version: `MongoDB ${info.version}`, latencyMs: Date.now() - started }
    } finally {
      await client.close()
    }
  }

  async serverClockMs(): Promise<number> {
    const db = await this.db()
    // hello.localTime: wall clock of the member answering (the primary, which also stamps the cluster time)
    const hello = await db.admin().command({ hello: 1 }, { readPreference: "primary" })
    const t = hello.localTime as Date | undefined
    if (!(t instanceof Date)) throw new Error("hello tidak mengembalikan localTime")
    return t.getTime()
  }

  async listTables(): Promise<TableSchema[]> {
    const db = await this.db()
    const colls = (await db.listCollections({ type: "collection" }, { nameOnly: false }).toArray()).filter((c) => !c.name.startsWith("system."))
    const out: TableSchema[] = new Array(colls.length)
    // estimatedDocumentCount reads collection metadata only (no scan, no sampling); a few at a time
    let next = 0
    const worker = async () => {
      while (next < colls.length) {
        const i = next++
        const name = colls[i].name
        const estimated = Number(await db.collection(name).estimatedDocumentCount().catch(() => 0))
        out[i] = {
          key: `${this.cfg.database}.${name}`,
          namespace: this.cfg.database,
          name,
          kind: "collection",
          columns: [],
          primaryKey: ["_id"],
          uniqueKeys: [],
          estimatedRows: estimated,
          light: true,
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, colls.length) }, worker))
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }

  async introspect(opts: { tables?: string[] } = {}): Promise<TableSchema[]> {
    const db = await this.db()
    const sampleSize = Math.max(10, Math.min(this.cfg.options.sampleSize ?? 1000, 50000))
    const filter: Document = { type: "collection" }
    if (opts.tables) {
      const prefix = `${this.cfg.database}.`
      filter.name = { $in: opts.tables.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)) }
    }
    const colls = await db.listCollections(filter, { nameOnly: false }).toArray()
    const out: TableSchema[] = []
    for (const c of colls) {
      if (c.name.startsWith("system.")) continue
      const coll = db.collection(c.name)
      // the client keeps BSON wrappers (promoteValues: false), so counts come back as Int32/Long objects
      const estimated = Number(await coll.estimatedDocumentCount())
      const docs = estimated
        ? ((await coll.aggregate([{ $sample: { size: sampleSize } }], { allowDiskUse: true }).toArray()) as Record<string, unknown>[])
        : []
      const indexes = await coll.indexes().catch(() => [])
      const uniqueKeys = indexes
        .filter((i) => i.unique && i.name !== "_id_")
        .map((i) => ({ name: String(i.name), columns: Object.keys(i.key), nullable: !i.partialFilterExpression }))
      out.push({
        key: `${this.cfg.database}.${c.name}`,
        namespace: this.cfg.database,
        name: c.name,
        kind: "collection",
        columns: inferColumns(docs),
        primaryKey: ["_id"],
        uniqueKeys,
        estimatedRows: estimated,
      })
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }

  async sampleRandom(table: TableSchema, limit: number): Promise<Row[]> {
    const db = await this.db()
    return (await db.collection(table.name).aggregate([{ $sample: { size: Math.max(1, Math.min(limit, 1000)) } }]).toArray()) as Row[]
  }

  async sampleRows(table: TableSchema, limit: number): Promise<Row[]> {
    const db = await this.db()
    return (await db.collection(table.name).find({}).sort({ _id: 1 }).limit(Math.max(1, Math.min(limit, 1000))).toArray()) as Row[]
  }

  async countRows(table: TableSchema | TargetTablePlan, filter?: Row): Promise<number> {
    const db = await this.db()
    // promoteValues: false makes the driver return an Int32/Long wrapper, not a number
    return Number(await db.collection(table.name).countDocuments(filter ?? {}))
  }

  async describeObjects(tables: TableSchema[]): Promise<SourceObjects[]> {
    const db = await this.db()
    const out: SourceObjects[] = []
    for (const t of tables) {
      const indexes = await db.collection(t.name).indexes().catch(() => [])
      out.push({
        table: t.key,
        indexes: indexes
          .filter((i) => i.name !== "_id_")
          .map((i) => {
            const plain = Object.values(i.key).every((v) => v === 1 || v === -1) && !i.partialFilterExpression
            return { name: String(i.name), unique: !!i.unique, columns: Object.keys(i.key), ...(plain ? {} : { expression: JSON.stringify(i.key) }) }
          }),
        foreignKeys: [],
        defaults: [],
        checks: [],
        identity: null,
      })
    }
    return out
  }

  async checkPrerequisites(tables: TableSchema[], forCdc: boolean): Promise<Prerequisite[]> {
    const db = await this.db()
    const out: Prerequisite[] = []
    const build = await db.command({ buildInfo: 1 })
    const major = Number(String(build.version).split(".")[0])
    out.push({
      key: "version",
      label: "Versi MongoDB",
      ok: major >= 4,
      severity: "error",
      detail: `Versi ${build.version}`,
      fix: major >= 4 ? undefined : "Butuh MongoDB 4.0 atau lebih baru",
    })
    if (!forCdc) return out
    const hello = await db.admin().command({ hello: 1 }).catch(() => db.admin().command({ isMaster: 1 }))
    const replica = Boolean(hello.setName) || hello.msg === "isdbgrid"
    out.push({
      key: "replica_set",
      label: "Replica set atau sharded cluster",
      ok: replica,
      severity: "error",
      detail: replica ? `Replica set: ${hello.setName ?? "mongos"}` : "Change streams butuh replica set (server tunggal pun bisa dijadikan replica set 1 anggota)",
      fix: replica
        ? undefined
        : "Jalankan mongod dengan --replSet rs0, lalu di mongosh: rs.initiate()",
    })
    if (replica && tables.length) {
      let ok = true
      let detail = "Change stream bisa dibuka"
      try {
        const stream = db.watch([], { maxAwaitTimeMS: 100 })
        await stream.tryNext()
        await stream.close()
      } catch (err) {
        ok = false
        detail = `Change stream gagal dibuka: ${(err as Error).message}`
      }
      out.push({
        key: "change_stream",
        label: "Hak membaca change stream",
        ok,
        severity: "error",
        detail,
        fix: ok ? undefined : `db.grantRolesToUser("<user>", [{ role: "read", db: "${this.cfg.database}" }])`,
      })
    }
    return out
  }

  async planChunks(): Promise<ChunkState[]> {
    return [{ id: "c0", lower: null, upper: null, lastKey: null, done: false, rowsRead: 0 }]
  }

  private async operationTime(): Promise<SnapshotPoint | null> {
    const db = await this.db()
    const res = await db.command({ ping: 1 })
    return res.operationTime ? tsToPoint(res.operationTime) : null
  }

  async openTableReader(table: TableSchema, _keyColumns: string[], opts: { consistent: boolean }): Promise<TableReader> {
    const db = await this.db()
    // events up to and including this entry are visible to the reads below: CDC skips them (point is exclusive)
    const seen = opts.consistent ? await this.operationTime() : null
    const point = seen ? afterPoint(seen) : null
    return {
      point,
      readChunk: async (chunk, batchSize, onBatch, signal) => {
        const filter: Document = chunk.lastKey ? { _id: { $gt: chunk.lastKey[0] } } : {}
        const cursor = db.collection(table.name).find(filter).sort({ _id: 1 }).batchSize(batchSize)
        try {
          const acc = new RowAccumulator(batchSize)
          for await (const doc of cursor) {
            if (signal.aborted) throw new Error("dibatalkan")
            if (acc.push(doc as Row)) {
              const batch = acc.take()
              await onBatch(batch, [batch[batch.length - 1]._id])
            }
          }
          if (acc.rows.length) {
            const batch = acc.take()
            await onBatch(batch, [batch[batch.length - 1]._id])
          }
        } finally {
          await cursor.close()
        }
      },
      close: async () => {},
    }
  }

  async readByKeys(table: TableSchema | TargetTablePlan, keyColumns: string[], keys: unknown[][]): Promise<Row[]> {
    if (!keys.length) return []
    const db = await this.db()
    const coll = db.collection(table.name)
    const out: Row[] = []
    for (let i = 0; i < keys.length; i += 1000) {
      const part = keys.slice(i, i + 1000)
      const filter: Document =
        keyColumns.length === 1
          ? { [keyColumns[0]]: { $in: part.map((k) => k[0]) } }
          : { $or: part.map((k) => Object.fromEntries(keyColumns.map((c, j) => [c, k[j]]))) }
      out.push(...((await coll.find(filter).toArray()) as Row[]))
    }
    return out
  }

  async prepareCdc(ctx: { resources: CdcResources }) {
    const point = await this.operationTime()
    if (!point) throw new Error("Server MongoDB tidak mengembalikan operationTime; CDC butuh replica set")
    return { start: { at: afterPoint(point) } as CdcPosition, resources: { ...ctx.resources } }
  }

  async streamChanges(ctx: {
    from: CdcPosition
    tables: TableSchema[]
    resources: CdcResources
    onTransaction: (tx: CdcTransaction) => Promise<void>
    onIdle?: (info: { position?: CdcPosition }) => void
  }): Promise<CdcStream> {
    const db = await this.db()
    const names = ctx.tables.map((t) => t.name)
    const byName = new Map(ctx.tables.map((t) => [t.name, t]))
    const pipeline = [
      { $match: { "ns.coll": { $in: names }, operationType: { $in: ["insert", "update", "replace", "delete"] } } },
    ]
    const options: Document = { fullDocument: "updateLookup", maxAwaitTimeMS: 1000 }
    if (ctx.from.token) options.resumeAfter = ctx.from.token
    else if (ctx.from.at) {
      const at = ctx.from.at as { t: number; i: number }
      options.startAtOperationTime = new Timestamp({ t: Number(at.t), i: Number(at.i) })
    }
    const stream: ChangeStream = db.watch(pipeline, options)
    // Resume tokens (`_data`, hex KeyString) sort in event order. Anything at or before the resume point was
    // already applied, so it is skipped even if the server or driver hands it over again.
    const resumeData = tokenData(ctx.from.token)
    let stopped = false
    const done = (async () => {
      try {
        while (!stopped) {
          // tryNext returns null once every change before the server's current point has been returned.
          // The resume token is then the post-batch token: a safe checkpoint even when the watched collections
          // are quiet, so the position never falls out of the oplog window.
          const change = await stream.tryNext()
          if (stopped) break
          if (change === null) {
            const token = stream.resumeToken
            ctx.onIdle?.(token ? { position: { token } } : {})
            continue
          }
          const c = change as Document
          const data = tokenData(c._id)
          if (resumeData && data && data <= resumeData) {
            log.warn("Change stream mengirim ulang event sebelum titik resume; dilewati", { resumeData, data })
            continue
          }
          const table = byName.get(c.ns?.coll)
          if (!table) continue
          const commit = tsToPoint(c.clusterTime)
          const position: CdcPosition = { token: c._id }
          const key = { _id: c.documentKey?._id }
          let events: CdcTransaction["events"]
          if (c.operationType === "delete") events = [{ op: "delete", tableKey: table.key, key }]
          else if (!c.fullDocument) {
            // The document was deleted after this update; a delete event follows.
            events = [{ op: "delete", tableKey: table.key, key }]
          } else {
            events = [{ op: c.operationType === "insert" ? "insert" : "update", tableKey: table.key, after: c.fullDocument as Row, key }]
          }
          await ctx.onTransaction({ position, commit, events, timestampMs: Number(commit.t) * 1000 })
        }
      } catch (err) {
        if (!stopped) throw err
      }
      if (!stopped) throw new Error("Change stream MongoDB berhenti tanpa diminta")
    })()
    // keep unhandled rejections away until the engine awaits `done`
    done.catch(() => {})
    return {
      done,
      ack: async () => {},
      stop: async () => {
        if (stopped) return
        stopped = true
        await stream.close().catch(() => {})
        await done.catch(() => {})
      },
    }
  }

  async cdcBacklog(ctx: { resources: CdcResources; read: CdcPosition | null; applied: CdcPosition | null }): Promise<CdcBacklog> {
    const head = await this.operationTime()
    let retentionSeconds: number | null = null
    let warning: string | null = null
    try {
      // oplog window: how far back a resume token can still be used (needs read access to "local")
      const client = await this.getClient()
      const first = await client.db("local").collection("oplog.rs").find({}, { projection: { ts: 1 } }).sort({ $natural: 1 }).limit(1).next()
      if (first?.ts && head) {
        const firstT = tsToPoint(first.ts)
        retentionSeconds = Math.max(0, Number(head.t) - Number(firstT.t))
        const applied = tokenTime(ctx.applied)
        if (applied && applied.t < Number(firstT.t)) {
          warning = 'Posisi CDC sudah keluar dari jendela oplog; job tidak bisa melanjutkan, pilih "Ulangi snapshot"'
        }
      }
    } catch {
      // no access to the oplog: the window stays unknown
    }
    // the reader's position: the time of its last resume token (also the post-batch token while idle)
    const read = tokenTime(ctx.read ?? ctx.applied)
    return {
      head: head ? `cluster time ${formatClusterTime(head)}` : "–",
      bytes: null,
      retentionSeconds,
      caughtUp: null,
      warning,
      headPoint: head,
      readPoint: read,
    }
  }

  describePosition(p: CdcPosition | SnapshotPoint | null | undefined): string {
    if (!p) return "–"
    if (p.t !== undefined) return `cluster time ${formatClusterTime(p)}`
    if (p.at) return `cluster time ${formatClusterTime(p.at as SnapshotPoint)}`
    const t = tokenTime(p)
    return t ? `resume token @ ${formatClusterTime(t)}` : "resume token"
  }

  async cleanupCdc(): Promise<void> {}

  comparePoints(a: SnapshotPoint, b: SnapshotPoint): number {
    return compareTs(a, b)
  }

  // ------------------------------------------------------------------ target

  nativeTypeFor(col: { type: CanonicalType; precision?: number; scale?: number }) {
    return canonicalToMongo(col)
  }

  async describeEnsure(plans: TargetTablePlan[]): Promise<string[]> {
    const out: string[] = []
    for (const p of plans) {
      if (p.action === "recreate") out.push(`db.${p.name}.drop()`)
      out.push(`db.createCollection("${p.name}")  // jika belum ada`)
      for (const idx of p.indexes) {
        out.push(`db.${p.name}.createIndex({ ${idx.fields.map((f) => `"${f}": 1`).join(", ")} }${idx.unique ? ", { unique: true }" : ""})`)
      }
      if (p.action === "truncate") out.push(`db.${p.name}.deleteMany({})`)
    }
    return out
  }

  /**
   * TableIdentity (see connectors/types.ts): the collection UUID, the same on every member of a replica set and new
   * for a collection dropped and created again. Views have none (null): they cannot be written to.
   */
  async tableIdentity(ref: { namespace?: string; name: string }): Promise<string | null> {
    const db = await this.db()
    const [c] = await db.listCollections({ name: ref.name }).toArray()
    const uuid = (c as { info?: { uuid?: { toString(enc: string): string } } } | undefined)?.info?.uuid
    return uuid ? `mg:${uuid.toString("hex")}` : null
  }

  async ensureTables(plans: TargetTablePlan[]): Promise<void> {
    const db = await this.db()
    const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name))
    for (const p of plans) {
      this.targetPlans.set(p.id, p)
      if (!existing.has(p.name)) {
        await db.createCollection(p.name).catch((err) => {
          if (!/already exists/i.test(String(err?.message))) throw err
        })
      }
      for (const idx of p.indexes) {
        await db.collection(p.name).createIndex(Object.fromEntries(idx.fields.map((f) => [f, 1])), { name: idx.name, unique: idx.unique })
      }
    }
  }

  async targetIds(plans: TargetTablePlan[]): Promise<Record<string, string | null>> {
    const db = await this.db()
    const infos = await db.listCollections({ name: { $in: plans.map((p) => p.name) } }).toArray()
    const by = new Map(infos.map((i) => [i.name, String((i as { info?: { uuid?: { toString(enc: string): string } } }).info?.uuid?.toString("hex") ?? "ada")]))
    return Object.fromEntries(plans.map((p) => [p.id, by.get(p.name) ?? null]))
  }

  registerPlans(plans: TargetTablePlan[]) {
    for (const p of plans) this.targetPlans.set(p.id, p)
  }

  async clearTable(plan: TargetTablePlan): Promise<void> {
    const db = await this.db()
    if (plan.action === "recreate") {
      await db.collection(plan.name).drop().catch(() => {})
      await this.ensureTables([{ ...plan, action: "create" }])
      return
    }
    await db.collection(plan.name).deleteMany({})
  }

  async deleteOlderThan(plan: TargetTablePlan, column: string, cutoff: Date): Promise<number> {
    const db = await this.db()
    const r = await db.collection(plan.name).deleteMany({ [column]: { $lt: cutoff } })
    return r.deletedCount ?? 0
  }

  async swapShadow(plan: TargetTablePlan, shadow: TargetTablePlan): Promise<void> {
    const db = await this.db()
    await db.collection(shadow.name).rename(plan.name, { dropTarget: true })
    // indexes of the main collection are recreated on the renamed collection
    await this.ensureTables([{ ...plan, action: "create" }])
  }

  async write(ops: WriteOp[]): Promise<void> {
    if (!ops.length) return
    const db = await this.db()
    let i = 0
    while (i < ops.length) {
      const table = ops[i].table
      const items: { key: string | null; bulk: AnyBulkWriteOperation<Document>[] }[] = []
      while (i < ops.length && ops[i].table === table) {
        items.push({ key: docKey(ops[i]), bulk: this.toBulk(ops[i]) })
        i++
      }
      const coll = db.collection(this.collectionName(table))
      // reordering across documents is only safe when no other unique index links them
      if (!(await this.onlyIdUnique(coll))) {
        const all = items.flatMap((x) => x.bulk)
        if (all.length) await coll.bulkWrite(all, { ordered: true })
        continue
      }
      const run = ops.slice(i - items.length, i)
      if (run.every(isDocOp)) {
        await this.writeDocOps(coll, run)
        continue
      }
      for (const batch of groupBulk(items)) if (batch.length) await coll.bulkWrite(batch, { ordered: true })
    }
  }

  /**
   * Operations on single documents only (the usual CDC flush): compacted per document, then spread over a few
   * parallel bulkWrites by key (see bulk.ts). Every group is awaited before an error is reported, so a retry of the
   * batch (error isolation, checkpoint) never runs while a part of it is still being written.
   */
  private async writeDocOps(coll: import("mongodb").Collection<Document>, run: WriteOp[]) {
    const keyOf = (op: WriteOp) => docKey(op)!
    const compact = compactDocOps(run as Parameters<typeof compactDocOps>[0], keyOf)
    const parts = partitionByKey(compact, keyOf, mongoWriteParallel())
    const results = await Promise.allSettled(
      parts.map(async (part) => {
        for (const batch of groupBulk(part.map((op) => ({ key: keyOf(op), bulk: this.toBulk(op) })))) {
          if (batch.length) await coll.bulkWrite(batch, { ordered: true })
        }
      })
    )
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected")
    if (failed) throw failed.reason
  }

  private uniqueCache = new Map<string, { at: number; onlyId: boolean }>()
  private async onlyIdUnique(coll: import("mongodb").Collection<Document>): Promise<boolean> {
    const hit = this.uniqueCache.get(coll.collectionName)
    if (hit && Date.now() - hit.at < 60_000) return hit.onlyId
    let onlyId = false
    try {
      const idx = await coll.indexes()
      onlyId = !idx.some((i) => i.unique && !(Object.keys(i.key).length === 1 && "_id" in i.key))
    } catch (err) {
      // collection not created yet: nothing to collide with
      onlyId = (err as { codeName?: string }).codeName === "NamespaceNotFound"
    }
    this.uniqueCache.set(coll.collectionName, { at: Date.now(), onlyId })
    return onlyId
  }

  private toBulk(op: WriteOp): AnyBulkWriteOperation<Document>[] {
    switch (op.kind) {
      case "replaceDoc":
        return [{ replaceOne: { filter: byId(op.id), replacement: stripId(op.doc), upsert: true } }]
      case "setFields": {
        const update: Document = {}
        const fields = stripId(op.fields)
        if (Object.keys(fields).length) update.$set = fields
        if (op.unset?.length) update.$unset = Object.fromEntries(op.unset.map((f) => [f, ""]))
        if (!Object.keys(update).length) update.$setOnInsert = byId(op.id)
        return [{ updateOne: { filter: byId(op.id), update, upsert: true } }]
      }
      case "insertDoc":
        return [{ insertOne: { document: op.doc } }]
      case "deleteDoc":
        return [{ deleteOne: { filter: byId(op.id) } }]
      case "embedArrayPull":
        return [
          {
            updateMany: {
              filter: { [op.field]: { $elemMatch: op.elementKey } },
              update: { $pull: { [op.field]: op.elementKey } } as Document,
            },
          },
        ]
      case "embedArrayUpsert": {
        const out: AnyBulkWriteOperation<Document>[] = []
        if (op.pullFirst) {
          out.push({
            updateMany: {
              filter: { [op.field]: { $elemMatch: op.elementKey }, _id: { $ne: op.parentId } } as Document,
              update: { $pull: { [op.field]: op.elementKey } } as Document,
            },
          })
        }
        const keyMatch = Object.entries(op.elementKey).map(([k, v]) => ({ $eq: [`$$e.${k}`, { $literal: v }] }))
        out.push({
          updateOne: {
            filter: byId(op.parentId),
            update: [
              {
                $set: {
                  [op.field]: {
                    $concatArrays: [
                      {
                        $filter: {
                          input: { $cond: [{ $isArray: `$${op.field}` }, `$${op.field}`, []] },
                          as: "e",
                          cond: { $not: [{ $and: keyMatch }] },
                        },
                      },
                      [{ $literal: op.element }],
                    ],
                  },
                },
              },
            ],
            upsert: true,
          },
        })
        return out
      }
      case "embedObjectSet": {
        const out: AnyBulkWriteOperation<Document>[] = []
        if (op.pullFirst) {
          out.push({
            updateMany: {
              filter: { ...prefixed(op.field, op.elementKey), _id: { $ne: op.parentId } } as Document,
              update: { $unset: { [op.field]: "" } },
            },
          })
        }
        out.push({ updateOne: { filter: byId(op.parentId), update: { $set: { [op.field]: op.element } }, upsert: true } })
        return out
      }
      case "embedObjectUnset":
        return [{ updateMany: { filter: prefixed(op.field, op.elementKey), update: { $unset: { [op.field]: "" } } } }]
      default:
        throw new Error(`Operasi ${op.kind} tidak didukung untuk target MongoDB`)
    }
  }

  async scanAll(plan: TargetTablePlan, batchSize: number, onBatch: (rows: Row[]) => Promise<void>): Promise<void> {
    const db = await this.db()
    const acc = new RowAccumulator(batchSize)
    for await (const doc of db.collection(plan.name).find({}).batchSize(batchSize)) {
      if (acc.push(doc as Row)) await onBatch(acc.take())
    }
    if (acc.rows.length) await onBatch(acc.take())
  }

  async readTargetByKeys(plan: TargetTablePlan, keyColumns: string[], keys: Row[]): Promise<Row[]> {
    return this.readByKeys(plan, keyColumns, keys.map((k) => keyColumns.map((c) => k[c])))
  }

  async countEmbedded(collection: string, field: string, kind: "array" | "object"): Promise<number> {
    const db = await this.db()
    if (kind === "object") return Number(await db.collection(collection).countDocuments({ [field]: { $type: "object" } }))
    const res = await db
      .collection(collection)
      .aggregate([
        { $project: { n: { $cond: [{ $isArray: `$${field}` }, { $size: `$${field}` }, 0] } } },
        { $group: { _id: null, total: { $sum: "$n" } } },
      ])
      .toArray()
    return Number(res[0]?.total ?? 0)
  }

  async readEmbedded(collection: string, field: string, keyFields: string[], keys: Row[]): Promise<Row[]> {
    if (!keys.length) return []
    const db = await this.db()
    const out: Row[] = []
    for (let i = 0; i < keys.length; i += 500) {
      const part = keys.slice(i, i + 500)
      const or = part.map((k) => Object.fromEntries(keyFields.map((f) => [`${field}.${f}`, k[f]])))
      const docs = await db
        .collection(collection)
        .aggregate([{ $match: { $or: or } }, { $unwind: `$${field}` }, { $match: { $or: or } }, { $replaceRoot: { newRoot: `$${field}` } }])
        .toArray()
      out.push(...(docs as Row[]))
    }
    return out
  }
}

const byId = (id: unknown): Document => ({ _id: id })

/** The document an op touches (null: several documents / unknown, which orders it after everything before it). */
function docKey(op: WriteOp): string | null {
  switch (op.kind) {
    case "replaceDoc":
    case "setFields":
    case "deleteDoc":
      return EJSON.stringify({ k: op.id as Document }, { relaxed: false })
    case "insertDoc":
      return op.doc._id === undefined ? null : EJSON.stringify({ k: op.doc._id as Document }, { relaxed: false })
    default:
      return null
  }
}

type BulkCommand = "insert" | "update" | "delete"
const commandOf = (b: AnyBulkWriteOperation<Document>): BulkCommand =>
  "insertOne" in b ? "insert" : "deleteOne" in b || "deleteMany" in b ? "delete" : "update"

/**
 * Splits ops into batches of one server command each (insert/update/delete). An ordered bulkWrite sends a new
 * command every time the op type changes, so a CDC batch alternating upserts and deletes became hundreds of round
 * trips. Ops on different documents commute, so each op goes into the earliest batch of its type that comes after
 * the previous op on the same document; ops touching several documents keep their exact position.
 */
export function groupBulk(items: { key: string | null; bulk: AnyBulkWriteOperation<Document>[] }[]): AnyBulkWriteOperation<Document>[][] {
  const batches: { cmd: BulkCommand; ops: AnyBulkWriteOperation<Document>[] }[] = []
  const lastBatch = new Map<string, number>()
  let floor = 0
  for (const it of items) {
    if (it.key === null || it.bulk.length !== 1) {
      for (const b of it.bulk) {
        const cmd = commandOf(b)
        const last = batches[batches.length - 1]
        if (last && last.cmd === cmd) last.ops.push(b)
        else batches.push({ cmd, ops: [b] })
      }
      floor = Math.max(0, batches.length - 1)
      if (it.key !== null) lastBatch.set(it.key, floor)
      continue
    }
    const b = it.bulk[0]
    const cmd = commandOf(b)
    let k = Math.max(floor, lastBatch.get(it.key) ?? floor)
    while (k < batches.length && batches[k].cmd !== cmd) k++
    if (k === batches.length) batches.push({ cmd, ops: [] })
    batches[k].ops.push(b)
    lastBatch.set(it.key, k)
  }
  return batches.map((x) => x.ops).filter((x) => x.length)
}

function stripId(doc: Row): Row {
  if (!("_id" in doc)) return doc
  const { _id: _ignored, ...rest } = doc
  return rest
}

export { log as mongoLog }
