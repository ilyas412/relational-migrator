import type oracledb from "oracledb"
import type { ColumnDef, Row, TableSchema } from "../../core/canonical.js"
import { normalizeForCompare } from "../../core/canonical.js"
import type { CdcBacklog, CdcPosition, CdcResources, CdcStream, CdcTransaction, ChangeEvent, ConnectionConfig, SnapshotPoint } from "../types.js"
import type { OracleConnector } from "./connector.js"
import { QUERY_OPTS, openOracle } from "./connector.js"
import { parseRedoInsert, parseRedoWhere, parseTruncate, resolvePositional } from "./redo.js"
import { canonicalFromRedo, canonicalOracleRow, oracleBindExpr, oracleSelectList, qualifiedOra, quoteOra, toOracleBind } from "./types.js"

/**
 * CDC with LogMiner (Oracle 19c and later: no CONTINUOUS_MINE, the redo/archived log files are added explicitly).
 *
 * Every poll mines one SCN window [lo, hi) from CDB$ROOT (or the database itself when it is not multitenant) with
 * DICT_FROM_ONLINE_CATALOG. Records are buffered per transaction (XID) in memory and handled at COMMIT; ROLLBACK drops
 * them. COMMITTED_DATA_ONLY is not used: it only returns transactions that start inside the window, so a transaction
 * spanning two polls would be lost; buffering per XID keeps them across windows.
 *
 * Rows are not rebuilt from SQL_REDO. At commit the connector re-reads every changed row by ROWID with
 * `AS OF SCN <commit scn>` (flashback query), so types such as LOBs, JSON or TIMESTAMP WITH TIME ZONE come from the
 * same code as the snapshot. Only the WHERE clause of UPDATE/DELETE redo is parsed: it holds the old key
 * (supplemental logging of the primary key), or the whole old row for tables without a key (supplemental logging ALL).
 *
 * A transaction is applied as: old keys of every touched pre-existing row deleted, then the final state of every row
 * that still exists upserted. That is exact for any order of changes inside the transaction (key swaps included).
 *
 * Resume: the position is { scn: where mining restarts (the oldest start of a transaction still open), commitScn and
 * xids: the last applied commit }. Transactions already applied (commit < commitScn, or = commitScn with an XID in
 * xids) are skipped after a restart, so nothing is applied twice or missed.
 */

const OP = { INSERT: 1, DELETE: 2, UPDATE: 3, DDL: 5, COMMIT: 7, SEL_LOB_LOCATOR: 9, LOB_WRITE: 10, LOB_TRIM: 11, LOB_ERASE: 29, ROLLBACK: 36 } as const
const DATA_OPS = new Set<number>([OP.INSERT, OP.DELETE, OP.UPDATE, OP.SEL_LOB_LOCATOR, OP.LOB_WRITE, OP.LOB_TRIM, OP.LOB_ERASE])
/** Largest SCN range mined at once while catching up. */
const MAX_WINDOW = 2_000_000n
const IDLE_MS = 1000
/** Without the flush table, redo younger than this may still be in the log buffer (LGWR writes at least every 3 s). */
const UNFLUSHED_MS = 3500

export function describeScn(p: CdcPosition | SnapshotPoint | null | undefined): string {
  if (!p?.scn) return "–"
  const commit = p.commitScn && String(p.commitScn) !== String(p.scn) ? ` · commit ${String(p.commitScn)}` : ""
  return `SCN ${String(p.scn)}${commit}`
}

interface RedoRecord {
  scn: bigint
  op: number
  key: string
  rowid: string | null
  rollback: boolean
  redo: string
}

interface OpenTx {
  start: bigint
  records: RedoRecord[]
  /** SQL_REDO continued over several rows (CSF = 1). */
  pending: RedoRecord | null
}

interface LogFile {
  name: string
  first: bigint
  next: bigint | null
}

/**
 * Redo threads whose logs do not reach back to `from` (RAC: one thread per instance; single instance: thread 1).
 * Every thread with logs in the window must have one starting at or before `from`, else changes of that thread
 * are gone. A thread whose earliest log is its sequence 1 started after `from` (instance added) and is not a gap.
 */
export function threadsMissingStart(files: { thread: string; seq: bigint; first: bigint }[], from: bigint): string[] {
  const earliest = new Map<string, { seq: bigint; first: bigint }>()
  for (const f of files) {
    const e = earliest.get(f.thread)
    if (!e || f.first < e.first) earliest.set(f.thread, { seq: f.seq, first: f.first })
  }
  return [...earliest].filter(([, e]) => e.first > from && e.seq !== 1n).map(([t]) => t).sort()
}

export interface OracleStreamOptions {
  cfg: ConnectionConfig
  connector: OracleConnector
  from: CdcPosition
  tables: TableSchema[]
  /** PDB name of the source when the database is a CDB (filter on SRC_CON_NAME), else null. */
  pdb: string | null
  onTransaction: (tx: CdcTransaction) => Promise<void>
  onIdle?: (info: { position?: CdcPosition }) => void
  /** tables read at each transaction's own commit, never grouped (change history needs every intermediate state) */
  exactTables?: string[]
}

const big = (v: unknown) => BigInt(String(v ?? "0"))
const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`

export async function startOracleStream(o: OracleStreamOptions): Promise<CdcStream> {
  const cdbService = String(o.cfg.options.cdbService ?? "").trim()
  const conn = await openOracle(o.cfg, o.pdb && cdbService ? cdbService : undefined)
  let stopped = false
  let wake: (() => void) | null = null
  const tables = new Map(o.tables.map((t) => [t.key, t]))
  const exact = new Set(o.exactTables ?? [])

  const finish = async () => {
    try {
      await conn.execute("BEGIN DBMS_LOGMNR.END_LOGMNR; END;").catch(() => {})
    } finally {
      await conn.close().catch(() => {})
    }
  }

  let flushTable = false
  let offsetMinutes = 0
  try {
    const r = await conn.execute<{ N: string }>(`SELECT COUNT(*) AS N FROM user_tables WHERE table_name = 'RM_FLUSH'`, [], QUERY_OPTS)
    flushTable = Number(r.rows?.[0]?.N) > 0
    // TIMESTAMP in V$LOGMNR_CONTENTS is the database server's local time (SYSDATE)
    const z = await conn.execute<{ M: string }>(`SELECT TO_CHAR(ROUND((SYSDATE - CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS DATE)) * 1440)) AS M FROM dual`, [], QUERY_OPTS)
    offsetMinutes = Number(z.rows?.[0]?.M ?? 0)
  } catch (err) {
    await finish()
    throw err
  }

  let lo = big(o.from.scn)
  let lastCommit = big(o.from.commitScn ?? o.from.scn)
  let lastXids = new Set<string>(((o.from.xids as string[] | undefined) ?? []).map(String))
  const open = new Map<string, OpenTx>()
  /** (time, SCN) samples for the delayed window end without the flush table. */
  const samples: { at: number; scn: bigint }[] = []

  const owners = () => [...new Set([...tables.values()].map((t) => t.namespace))]
  const names = () => [...new Set([...tables.values()].map((t) => t.name))]

  /**
   * scn: where mining resumes (held back by open transactions); commitScn/xids: last applied commit;
   * minedScn: how far the redo has been read (the backlog/lag compares the source head with it, not with scn, so a
   * quiet source or a long open transaction does not look like unread changes).
   */
  const position = (resumeAt: bigint, mined: bigint): CdcPosition => ({
    scn: resumeAt.toString(),
    commitScn: lastCommit.toString(),
    xids: [...lastXids],
    minedScn: mined.toString(),
  })
  const oldestOpen = (): bigint | null => {
    let m: bigint | null = null
    for (const tx of open.values()) if (m === null || tx.start < m) m = tx.start
    return m
  }

  async function currentScn(): Promise<bigint> {
    const r = await conn.execute<{ S: string }>(`SELECT TO_CHAR(current_scn) AS S FROM v$database`, [], QUERY_OPTS)
    return big(r.rows![0].S)
  }

  /**
   * More than one open redo thread = RAC. The flush commit only makes the connected instance's LGWR write; other
   * instances may still hold older redo in memory, so the window end then waits UNFLUSHED_MS like without the flush
   * table (every LGWR writes at least every 3 s). Checked again every minute (instances can start or stop).
   */
  let openThreads = 1
  let threadsCheckedAt = 0
  async function multiInstance(): Promise<boolean> {
    if (Date.now() - threadsCheckedAt >= 60_000) {
      threadsCheckedAt = Date.now()
      try {
        const r = await conn.execute<{ N: string }>(`SELECT TO_CHAR(COUNT(*)) AS N FROM v$thread WHERE status = 'OPEN'`, [], QUERY_OPTS)
        openThreads = Number(r.rows?.[0]?.N ?? 1)
      } catch {
        // V$THREAD not readable (SELECT_CATALOG_ROLE missing): keep the last known value
      }
    }
    return openThreads > 1
  }

  /** Window end: every redo record below it is on disk. */
  async function safeEnd(): Promise<bigint> {
    const now = await currentScn()
    if (flushTable && !(await multiInstance())) {
      // the commit makes LGWR write the log buffer, i.e. all redo generated before `now`
      await conn.execute(`UPDATE RM_FLUSH SET scn = :s WHERE id = 1`, { s: now.toString() })
      await conn.commit()
      return now
    }
    const t = Date.now()
    samples.push({ at: t, scn: now })
    while (samples.length > 1 && t - samples[1].at >= UNFLUSHED_MS) samples.shift()
    const old = samples[0]
    return t - old.at >= UNFLUSHED_MS ? old.scn : lo
  }

  /** Online and archived logs covering [from, to): online copies preferred (the current log is not archived yet). */
  async function logsFor(from: bigint, to: bigint): Promise<LogFile[]> {
    const online = await conn.execute<{ NAME: string; F: string; N: string | null; SEQ: string; TH: string; ST: string }>(
      `SELECT MIN(f.member) AS NAME, TO_CHAR(l.first_change#) AS F, TO_CHAR(l.next_change#) AS N, TO_CHAR(l.sequence#) AS SEQ,
              TO_CHAR(l.thread#) AS TH, l.status AS ST
         FROM v$log l JOIN v$logfile f ON f.group# = l.group#
        WHERE f.status IS NULL OR f.status <> 'INVALID'
        GROUP BY l.first_change#, l.next_change#, l.sequence#, l.thread#, l.status`,
      [],
      QUERY_OPTS
    )
    const files = new Map<string, LogFile & { thread: string; seq: bigint }>()
    for (const r of online.rows ?? []) {
      if (r.ST === "UNUSED") continue
      const next = r.N === null || big(r.N) > 10n ** 18n ? null : big(r.N)
      if (next !== null && next <= from) continue
      if (big(r.F) >= to) continue
      files.set(`${r.TH}:${r.SEQ}`, { name: r.NAME, first: big(r.F), next, thread: r.TH, seq: big(r.SEQ) })
    }
    const arch = await conn.execute<{ NAME: string; F: string; N: string; SEQ: string; TH: string }>(
      `SELECT name AS NAME, TO_CHAR(first_change#) AS F, TO_CHAR(next_change#) AS N, TO_CHAR(sequence#) AS SEQ, TO_CHAR(thread#) AS TH
         FROM v$archived_log
        WHERE name IS NOT NULL AND status = 'A' AND deleted = 'NO' AND standby_dest = 'NO'
          AND next_change# > :f AND first_change# < :t`,
      { f: from.toString(), t: to.toString() },
      QUERY_OPTS
    )
    for (const r of arch.rows ?? []) {
      const k = `${r.TH}:${r.SEQ}`
      if (!files.has(k)) files.set(k, { name: r.NAME, first: big(r.F), next: big(r.N), thread: r.TH, seq: big(r.SEQ) })
    }
    const list = [...files.values()].sort((a, b) => (a.first < b.first ? -1 : a.first > b.first ? 1 : 0))
    const gaps = threadsMissingStart(list, from)
    if (list.length && gaps.length) {
      throw new ArchiveGoneError(
        `Redo/archived log thread ${gaps.join(", ")} untuk SCN ${from} sudah tidak ada di server (RAC: tiap instance punya thread redo sendiri; dihapus oleh retensi arsip/RMAN). CDC tidak bisa melanjutkan tanpa kehilangan perubahan: pilih "Ulangi snapshot".`
      )
    }
    if (!list.length || list[0].first > from) {
      throw new ArchiveGoneError(
        `Redo/archived log untuk SCN ${from} sudah tidak ada di server (dihapus oleh retensi arsip/RMAN). CDC tidak bisa melanjutkan tanpa kehilangan perubahan: pilih "Ulangi snapshot".`
      )
    }
    return list
  }

  async function mine(from: bigint, to: bigint, onRecord: (r: Row) => void): Promise<void> {
    const files = await logsFor(from, to)
    for (let i = 0; i < files.length; i++) {
      try {
        await conn.execute(`BEGIN DBMS_LOGMNR.ADD_LOGFILE(LOGFILENAME => :n, OPTIONS => :o); END;`, { n: files[i].name, o: i === 0 ? 1 : 3 })
      } catch (err) {
        // still listed in V$ARCHIVED_LOG but the file itself is gone (deleted outside RMAN) or unreadable
        const message = (err as Error).message.split("\n")[0]
        if (!/ORA-01284|ORA-00308|ORA-27037/.test(message)) throw err
        throw new ArchiveGoneError(
          `File redo/archived log ${files[i].name} untuk SCN ${from} tidak bisa dibuka (${message}). Bila file itu sudah dihapus (retensi arsip/RMAN atau dihapus manual), CDC tidak bisa melanjutkan tanpa kehilangan perubahan: pilih "Ulangi snapshot". Bila file masih ada, perbaiki hak bacanya lalu pilih "Lanjutkan dari checkpoint".`
        )
      }
    }
    // 16 = DICT_FROM_ONLINE_CATALOG
    await conn.execute(`BEGIN DBMS_LOGMNR.START_LOGMNR(STARTSCN => :s, ENDSCN => :e, OPTIONS => 16); END;`, { s: from.toString(), e: to.toString() })
    try {
      const ownerList = owners().map(sqlString).join(", ") || "''"
      const nameList = names().map(sqlString).join(", ") || "''"
      const pdbFilter = o.pdb ? ` AND src_con_name = ${sqlString(o.pdb)}` : ""
      const res = await conn.execute<Row>(
        `SELECT TO_CHAR(scn) AS SCN, RAWTOHEX(xid) AS XID, operation_code AS OP, seg_owner AS OWNER, table_name AS TNAME, row_id AS RID,
                rollback AS RB, csf AS CSF, sql_redo AS REDO, TO_CHAR(timestamp, 'YYYY-MM-DD"T"HH24:MI:SS') AS TS
           FROM v$logmnr_contents
          WHERE scn >= :s AND scn < :e
            AND (operation_code IN (7, 36) OR (seg_owner IN (${ownerList}) AND table_name IN (${nameList})${pdbFilter}))`,
        { s: from.toString(), e: to.toString() },
        { ...QUERY_OPTS, resultSet: true, fetchArraySize: 1000 }
      )
      const rs = res.resultSet!
      try {
        for (;;) {
          const rows = await rs.getRows(1000)
          if (!rows.length) break
          for (const r of rows) onRecord(r)
        }
      } finally {
        await rs.close().catch(() => {})
      }
    } finally {
      await conn.execute("BEGIN DBMS_LOGMNR.END_LOGMNR; END;").catch(() => {})
    }
  }

  /**
   * Builds the transaction's events from the changed rows re-read at the commit SCN, or taken from `shared`: the rows
   * of a whole group of consecutive transactions read once at the group's last commit (see flushGroup).
   */
  async function buildEvents(records: RedoRecord[], commitScn: bigint, shared?: Map<string, Row>): Promise<ChangeEvent[]> {
    if (!shared) await resolveRowids(records, commitScn)
    const events: ChangeEvent[] = []
    interface Touch {
      key: string
      rowid: string
      inserted: boolean
      /** old key (keyed) / old row (keyless) of a row that existed before the transaction */
      before: Row | null
    }
    const touches = new Map<string, Touch>()
    const order: Touch[] = []
    for (const r of records) {
      if (r.op === OP.DDL) {
        const tr = parseTruncate(r.redo)
        if (tr) events.push({ op: "truncate", tableKey: r.key })
        else {
          // ALTER TABLE …: re-read the table so the next rows carry the new columns (the engine follows from there)
          const [fresh] = await o.connector.introspect({ tables: [r.key] }).catch(() => [])
          if (fresh?.columns.length) tables.set(r.key, fresh)
        }
        continue
      }
      if (!r.rowid) continue
      const id = `${r.key}\u0000${r.rowid}`
      let t = touches.get(id)
      if (!t) {
        t = { key: r.key, rowid: r.rowid, inserted: r.op === OP.INSERT && !r.rollback, before: null }
        touches.set(id, t)
        order.push(t)
      }
      if (!t.inserted && t.before === null && (r.op === OP.UPDATE || r.op === OP.DELETE) && !r.rollback) {
        const table = tables.get(r.key)
        if (table) t.before = beforeFromRedo(table, r.redo)
      }
    }
    // re-read final states per table
    let finals = shared
    if (!finals) {
      finals = new Map<string, Row>()
      const byTable = new Map<string, string[]>()
      for (const t of order) {
        const list = byTable.get(t.key) ?? []
        list.push(t.rowid)
        byTable.set(t.key, list)
      }
      for (const [key, rowids] of byTable) {
        const table = tables.get(key)
        if (!table) continue
        for (const [rid, row] of await readRowsAt(o.connector, table, rowids, commitScn)) finals.set(`${key}\u0000${rid}`, row)
      }
    }
    // 1) old keys of rows that existed before the transaction, unless the same key survives (then it is upserted)
    const surviving = new Set<string>()
    for (const t of order) {
      const row = finals.get(`${t.key}\u0000${t.rowid}`)
      const table = tables.get(t.key)
      if (row && table?.primaryKey.length) surviving.add(`${t.key}\u0000${keyString(table, row)}`)
    }
    const deleted = new Set<string>()
    for (const t of order) {
      if (!t.before) continue
      const table = tables.get(t.key)!
      if (table.primaryKey.length) {
        const ks = `${t.key}\u0000${keyString(table, t.before)}`
        if (surviving.has(ks) || deleted.has(ks)) continue
        deleted.add(ks)
        events.push({ op: "delete", tableKey: t.key, key: t.before })
      } else {
        events.push({ op: "delete", tableKey: t.key, before: t.before })
      }
    }
    // 2) final state of every row that still exists
    for (const t of order) {
      const row = finals.get(`${t.key}\u0000${t.rowid}`)
      if (!row) continue
      const table = tables.get(t.key)!
      events.push({ op: t.inserted || !table.primaryKey.length ? "insert" : "update", tableKey: t.key, after: row })
    }
    return events
  }

  /**
   * LogMiner gives no ROWID (AAAAAAAAAAAAAAAAAA) for an INSERT whose row has a LOB and for LOB writes: the ROWID is
   * then taken from the redo text (LOB writes name it), or the row is found by its key (from the INSERT values) as of
   * the commit SCN. A row inserted and changed again in the same transaction is found by its later records.
   */
  async function resolveRowids(records: RedoRecord[], commitScn: bigint) {
    const lookups = new Map<string, { rec: RedoRecord; key: Row }[]>()
    for (const r of records) {
      if (r.op === OP.DDL || validRowid(r.rowid)) continue
      const inRedo = /ROWID\s*=\s*'([A-Za-z0-9+/]{18})'/.exec(r.redo)?.[1]
      if (validRowid(inRedo)) {
        r.rowid = inRedo!
        continue
      }
      r.rowid = null
      const table = tables.get(r.key)
      if (!table) continue
      if (r.op === OP.INSERT && table.primaryKey.length) {
        // a LOB insert is followed by LOB writes/updates of the same row that do name its ROWID
        const later = laterRowid(records, r, table)
        if (later) {
          r.rowid = later
          continue
        }
      }
      let values: Map<string, string | null>
      try {
        values = resolvePositional(r.op === OP.INSERT ? parseRedoInsert(r.redo) : parseRedoWhere(r.redo), table.columns)
      } catch {
        continue
      }
      const cols = table.primaryKey.length ? table.primaryKey : table.columns.filter((c) => !["text", "binary", "json"].includes(c.type)).map((c) => c.name)
      const key: Row = {}
      let complete = true
      for (const name of cols) {
        if (!values.has(name)) {
          complete = false
          break
        }
        key[name] = canonicalFromRedo(values.get(name) ?? null, table.columns.find((c) => c.name === name)!)
      }
      if (!complete || !Object.keys(key).length) continue
      const list = lookups.get(r.key) ?? []
      list.push({ rec: r, key })
      lookups.set(r.key, list)
    }
    for (const [tableKey, list] of lookups) {
      const table = tables.get(tableKey)!
      const found = await rowidsByKey(o.connector, table, list.map((l) => l.key), commitScn)
      const taken = new Set<string>()
      for (const l of list) {
        const candidates = found.get(rowKeyString(Object.keys(l.key), l.key)) ?? []
        const rid = candidates.find((c) => !taken.has(c)) ?? candidates[0]
        if (rid) {
          l.rec.rowid = rid
          if (!table.primaryKey.length) taken.add(rid)
        }
      }
    }
  }

  function laterRowid(records: RedoRecord[], ins: RedoRecord, table: TableSchema): string | null {
    let values: Map<string, string | null>
    try {
      values = resolvePositional(parseRedoInsert(ins.redo), table.columns)
    } catch {
      return null
    }
    if (!table.primaryKey.every((k) => values.has(k))) return null
    const want = table.primaryKey.map((k) => values.get(k)).join("\u0001")
    for (let i = records.indexOf(ins) + 1; i < records.length; i++) {
      const r = records[i]
      if (r.key !== ins.key || r.op !== OP.UPDATE || !validRowid(r.rowid)) continue
      let where: Map<string, string | null>
      try {
        where = resolvePositional(parseRedoWhere(r.redo), table.columns)
      } catch {
        continue
      }
      if (table.primaryKey.map((k) => where.get(k)).join("\u0001") === want) return r.rowid
    }
    return null
  }

  function beforeFromRedo(table: TableSchema, redo: string): Row | null {
    let where: Map<string, string | null>
    try {
      where = resolvePositional(parseRedoWhere(redo), table.columns)
    } catch {
      return null
    }
    const cols: ColumnDef[] = table.primaryKey.length ? table.primaryKey.map((k) => table.columns.find((c) => c.name === k)!).filter(Boolean) : table.columns
    const out: Row = {}
    for (const c of cols) {
      if (!where.has(c.name)) {
        // a key column missing from the redo: supplemental logging of the key is off
        if (table.primaryKey.length) return null
        continue
      }
      out[c.name] = canonicalFromRedo(where.get(c.name) ?? null, c)
    }
    return out
  }

  function keyString(table: TableSchema, row: Row): string {
    return table.primaryKey.map((k) => normalizeForCompare(row[k])).join("\u0001")
  }

  interface Pending {
    xid: string
    scn: bigint
    ts: string | null
    records: RedoRecord[]
    /** where mining resumes once this transaction is applied: the oldest transaction still open at its commit */
    resumeAt: bigint
  }
  /** At most this many transactions share one re-read of their rows. */
  const GROUP_MAX = 1000

  /**
   * Takes a commit off the open list. Returns the transaction to apply, or null for commits of other transactions
   * (most of the redo, the flush row included) and for transactions applied before a restart.
   */
  function takeCommit(xid: string, commitScn: bigint, ts: string | null): Pending | null {
    const tx = open.get(xid)
    open.delete(xid)
    if (!tx || !tx.records.length) return null
    if (commitScn < lastCommit || (commitScn === lastCommit && lastXids.has(xid))) return null
    return { xid, scn: commitScn, ts, records: tx.records, resumeAt: oldestOpen() ?? commitScn }
  }

  async function emit(p: Pending, events: ChangeEvent[]) {
    if (p.scn === lastCommit) lastXids.add(p.xid)
    else lastXids = new Set([p.xid])
    lastCommit = p.scn
    const timestampMs = p.ts ? Date.parse(p.ts + "Z") - offsetMinutes * 60_000 : Date.now()
    await o.onTransaction({ position: position(p.resumeAt, p.scn), commit: { scn: p.scn.toString() }, events, timestampMs })
  }

  /**
   * Applies consecutive transactions. Their changed rows are re-read ONCE, at the last commit of the group, instead of
   * one flashback query per transaction (that query was most of the cost: ~200 small transactions/s). Each
   * transaction still deletes its own old keys (from its redo) and upserts its rows, now with their state at the end
   * of the group: intermediate states inside a group are skipped, the target reaches the exact source state at that
   * SCN, and a restart in the middle re-applies later transactions (idempotent upserts).
   */
  async function flushGroup(group: Pending[]) {
    if (!group.length) return
    if (group.length === 1) {
      const p = group[0]
      await emit(p, await buildEvents(p.records, p.scn))
      return
    }
    // highest commit of the group (LogMiner returns commits in SCN order; the max does not rely on it)
    const readScn = group.reduce((m, p) => (p.scn > m ? p.scn : m), group[0].scn)
    const byTable = new Map<string, Set<string>>()
    for (const p of group) {
      await resolveRowids(p.records, p.scn)
      for (const r of p.records) {
        if (r.op === OP.DDL || !r.rowid) continue
        const set = byTable.get(r.key) ?? new Set<string>()
        set.add(r.rowid)
        byTable.set(r.key, set)
      }
    }
    const finals = new Map<string, Row>()
    for (const [key, rowids] of byTable) {
      const table = tables.get(key)
      if (!table) continue
      for (const [rid, row] of await readRowsAt(o.connector, table, [...rowids], readScn)) finals.set(`${key}\u0000${rid}`, row)
    }
    // Safety net: a row inserted/updated in the group should exist at the group's last commit unless a delete in the
    // group explains its absence. Otherwise that transaction is built the old way (rows read at its own commit), so
    // grouping can never drop a change that the per-commit read would have delivered.
    const deletedInGroup = new Set<string>()
    for (const p of group) for (const r of p.records) if (r.op === OP.DELETE && r.rowid && !r.rollback) deletedInGroup.add(`${r.key}\u0000${r.rowid}`)
    let fallbacks = 0
    for (const p of group) {
      if (stopped) return
      const unexplained = p.records.some((r) => {
        if (r.rollback || !r.rowid || (r.op !== OP.INSERT && r.op !== OP.UPDATE)) return false
        const id = `${r.key}\u0000${r.rowid}`
        return !finals.has(id) && !deletedInGroup.has(id)
      })
      if (unexplained) fallbacks++
      await emit(p, unexplained ? await buildEvents(p.records, p.scn) : await buildEvents(p.records, p.scn, finals))
    }
    if (fallbacks) console.warn(`Oracle CDC: ${fallbacks} dari ${group.length} transaksi dibaca ulang per commit (baris tidak ada pada SCN ${readScn})`)
  }

  const loop = async () => {
    while (!stopped) {
      const end0 = await safeEnd()
      if (end0 <= lo) {
        await sleep(IDLE_MS)
        continue
      }
      const end = end0 - lo > MAX_WINDOW ? lo + MAX_WINDOW : end0
      let emitted = false
      // records are collected first and handled after END_LOGMNR: re-reading rows needs the PDB connection and
      // onTransaction may take time (target writes)
      const handled: ({ commit: true; xid: string; scn: bigint; ts: string | null } | { commit: false; xid: string })[] = []
      await mine(lo, end, (r) => {
        const xid = String(r.XID)
        const scn = big(r.SCN)
        const op = Number(r.OP)
        if (op === OP.COMMIT) {
          const ts = r.TS === null ? null : String(r.TS)
          // every commit in the database (and the flush row of this stream) appears here: only captured
          // transactions count, or a quiet source would never be reported idle
          handled.push({ commit: true, xid, scn, ts })
          return
        }
        if (op === OP.ROLLBACK) {
          handled.push({ commit: false, xid })
          return
        }
        if (!DATA_OPS.has(op) && op !== OP.DDL) return
        const key = `${String(r.OWNER)}.${String(r.TNAME)}`
        if (!tables.has(key)) return
        // the buffer starts at the transaction's first record of a captured table: mining resumes from there
        let tx = open.get(xid)
        if (!tx) {
          tx = { start: scn, records: [], pending: null }
          open.set(xid, tx)
        }
        const redo = r.REDO === null ? "" : String(r.REDO)
        if (tx.pending) {
          tx.pending.redo += redo
          if (Number(r.CSF) === 0) tx.pending = null
          return
        }
        const rec: RedoRecord = { scn, op, key, rowid: r.RID === null ? null : String(r.RID), rollback: Number(r.RB) === 1, redo }
        if (process.env.RM_ORACLE_DEBUG) console.log("[logminer]", scn, op, key, rec.rowid, rec.rollback ? "RB" : "", Number(r.CSF), redo.slice(0, 160).replace(/\s+/g, " "))
        tx.records.push(rec)
        if (Number(r.CSF) === 1) tx.pending = rec
      })
      let group: Pending[] = []
      for (const h of handled) {
        if (stopped) return
        if (!h.commit) {
          open.delete(h.xid)
          continue
        }
        const p = takeCommit(h.xid, h.scn, h.ts)
        if (!p) continue
        emitted = true
        // DDL (TRUNCATE / ALTER TABLE), or a table with change history: rows read at a later commit of the group
        // would record values of the future, and a ROWID reused by a later insert would show up as an update of the
        // new row (QA riwayat-perubahan ora-pg). Those transactions are applied on their own, read at their commit
        if (p.records.some((r) => r.op === OP.DDL || exact.has(r.key))) {
          // the transactions before it are applied first, then this one on its own
          await flushGroup(group)
          group = []
          await flushGroup([p])
          continue
        }
        group.push(p)
        if (group.length >= GROUP_MAX) {
          await flushGroup(group)
          group = []
        }
      }
      if (stopped) return
      await flushGroup(group)
      lo = end
      if (!emitted && !open.size) o.onIdle?.({ position: position(lo, lo) })
      if (end === end0) await sleep(IDLE_MS)
    }
  }

  const sleep = (ms: number) =>
    new Promise<void>((r) => {
      const t = setTimeout(r, ms)
      wake = () => {
        clearTimeout(t)
        r()
      }
    })

  const done = loop().finally(finish)
  return {
    done,
    ack: async () => {},
    stop: async () => {
      stopped = true
      wake?.()
      await done.catch(() => {})
    },
  }
}

export class ArchiveGoneError extends Error {}

const validRowid = (r: string | null | undefined): r is string => !!r && /^[A-Za-z0-9+/]{18}$/.test(r) && r !== "AAAAAAAAAAAAAAAAAA"

function rowKeyString(cols: string[], row: Row): string {
  return cols.map((c) => normalizeForCompare(row[c])).join("\u0001")
}

/** ROWIDs of the rows holding `keys` as of the commit SCN (key string → rowids). */
async function rowidsByKey(connector: OracleConnector, table: TableSchema, keys: Row[], scn: bigint): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  if (!keys.length) return out
  const cols = Object.keys(keys[0])
  const defs = cols.map((c) => table.columns.find((x) => x.name === c)!)
  const ref = qualifiedOra(table.namespace, table.name)
  const per = Math.max(1, Math.floor(1000 / cols.length))
  for (let i = 0; i < keys.length; i += per) {
    const part = keys.slice(i, i + per)
    const binds: unknown[] = []
    const conds = part.map(
      (k) =>
        `(${cols
          .map((c, j) => {
            const v = toOracleBind(k[c], defs[j].type)
            if (v === null || v === "") return `${quoteOra(c)} IS NULL`
            binds.push(v)
            return `${quoteOra(c)} = ${oracleBindExpr(`:${binds.length}`, defs[j].type, defs[j].sourceType)}`
          })
          .join(" AND ")})`
    )
    const sql = (asOf: boolean) =>
      `SELECT ROWIDTOCHAR(ROWID) AS "RM$ROWID", ${oracleSelectList(defs)} FROM ${ref}${asOf ? ` AS OF SCN TO_NUMBER('${scn}')` : ""} WHERE ${conds.join(" OR ")}`
    let rows: Row[]
    try {
      rows = await connector.query(sql(true), binds as oracledb.BindParameters)
    } catch (err) {
      if (!/ORA-01466|ORA-01555|ORA-08181/.test((err as Error).message)) throw err
      rows = await connector.query(sql(false), binds as oracledb.BindParameters)
    }
    for (const r of rows) {
      const canon = canonicalOracleRow(r, { columns: defs })
      const k = rowKeyString(cols, canon)
      const list = out.get(k) ?? []
      list.push(String(r["RM$ROWID"]))
      out.set(k, list)
    }
  }
  return out
}

/** Rows by ROWID as of the commit SCN; falls back to the current state when the table changed since (ORA-01466). */
async function readRowsAt(connector: OracleConnector, table: TableSchema, rowids: string[], scn: bigint): Promise<Map<string, Row>> {
  const out = new Map<string, Row>()
  const unique = [...new Set(rowids)].filter(validRowid)
  const cols = oracleSelectList(table.columns)
  const ref = qualifiedOra(table.namespace, table.name)
  for (let i = 0; i < unique.length; i += 1000) {
    const part = unique.slice(i, i + 1000)
    const binds = Object.fromEntries(part.map((r, j) => [`r${j}`, r]))
    const list = part.map((_, j) => `CHARTOROWID(:r${j})`).join(", ")
    const run = (asOf: boolean) =>
      connector.query(`SELECT ROWIDTOCHAR(ROWID) AS "RM$ROWID", ${cols} FROM ${ref}${asOf ? ` AS OF SCN TO_NUMBER('${scn}')` : ""} WHERE ROWID IN (${list})`, binds)
    let rows: Row[]
    try {
      rows = await run(true)
    } catch (err) {
      // definition changed after the commit, or undo for that SCN is gone (long downtime): the current state is
      // newer but later transactions are applied after this one anyway
      if (!/ORA-01466|ORA-01555|ORA-08181/.test((err as Error).message)) throw err
      try {
        rows = await run(false)
      } catch (err2) {
        // TRUNCATE (or MOVE) gave the table a new data object: the ROWIDs of this transaction no longer exist. After
        // a TRUNCATE the rows are gone and the truncate event clears the target; see LAPORAN (ALTER TABLE MOVE).
        if (!/ORA-01410/.test((err2 as Error).message)) throw err2
        rows = []
      }
    }
    for (const r of rows) out.set(String(r["RM$ROWID"]), canonicalOracleRow(r, table))
  }
  return out
}

export async function oracleCdcBacklog(
  connector: OracleConnector,
  ctx: { resources: CdcResources; read: CdcPosition | null; applied: CdcPosition | null }
): Promise<CdcBacklog> {
  const head = await connector.currentScn()
  if (head === null) return { head: "–", bytes: null, caughtUp: null }
  const read = ctx.read ?? ctx.applied
  // how far LogMiner has read (older positions have no minedScn: the last commit is the best known)
  const mined = read ? String(read.minedScn ?? read.commitScn ?? read.scn) : null
  let caughtUp: boolean | null = null
  if (mined) {
    try {
      const [r] = await connector.query<{ S: string }>(
        `SELECT TO_CHAR(ROUND((CAST(SYSTIMESTAMP AS DATE) - CAST(SCN_TO_TIMESTAMP(TO_NUMBER(:s)) AS DATE)) * 86400)) AS S FROM dual`,
        { s: mined }
      )
      caughtUp = Number(r.S) <= 10
    } catch {
      caughtUp = false
    }
  }
  let warning: string | null = null
  if (ctx.applied?.scn) {
    try {
      const [r] = await connector.query<{ F: string | null }>(
        `SELECT TO_CHAR(MIN(f)) AS F FROM (
           SELECT MIN(first_change#) AS f FROM v$archived_log WHERE name IS NOT NULL AND status = 'A' AND deleted = 'NO' AND standby_dest = 'NO'
           UNION ALL SELECT MIN(first_change#) FROM v$log WHERE status <> 'UNUSED')`
      )
      if (r.F !== null && big(r.F) > big(ctx.applied.scn)) {
        warning = `Archived log sejak SCN ${String(ctx.applied.scn)} sudah dihapus server (retensi arsip); CDC tidak bisa lanjut, pilih "Ulangi snapshot"`
      }
    } catch {
      // no access to V$ARCHIVED_LOG: the stream reports a missing log itself
    }
  }
  return {
    head: `SCN ${head}`,
    bytes: null,
    caughtUp,
    headPoint: { scn: head },
    readPoint: mined ? { scn: mined } : null,
    warning,
  }
}

export type { oracledb }
