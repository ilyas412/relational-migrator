import sql from "mssql"
import type { ColumnDef, Row, TableSchema } from "../../core/canonical.js"
import type { CdcBacklog, CdcPosition, CdcResources, CdcStream, CdcTransaction, ChangeEvent, SnapshotPoint } from "../types.js"
import type { SqlServerConnector } from "./connector.js"
import { canonicalSqlServerValue, compareLsn, describeLsn, isMaxType, lsnHex, qualifiedMs, quoteMs, sqlServerSelectExpr, updateMaskHas } from "./types.js"

/** "schema.table" → [schema, table] (the schema is the part before the first dot, as the connector writes keys) */
const splitKey = (key: string): [string, string] => [key.slice(0, key.indexOf(".")), key.slice(key.indexOf(".") + 1)]

/**
 * CDC from SQL Server's own Change Data Capture: the capture job (SQL Server Agent) copies committed changes of every
 * enabled table into cdc.<instance>_CT with the commit LSN (__$start_lsn). The stream reads
 * cdc.fn_cdc_get_all_changes_<instance>(from, to, 'all update old') per table for a window of LSNs, merges the
 * tables by commit LSN into transactions and checkpoints the commit LSN of each applied transaction.
 *
 * Positions: { lsn } = last applied commit LSN (20 hex characters). Commits: { lsn, t } with the commit time from
 * cdc.lsn_time_mapping (server local time), compared against snapshot points { t } (see openTableReader).
 */

/** Transactions per window: bounds memory and the time before the first transaction of a backlog is applied. */
const WINDOW_TXS = Number(process.env.RM_SQLSERVER_WINDOW_TXS ?? 2000)
const POLL_MS = Number(process.env.RM_SQLSERVER_POLL_MS ?? 1000)
/** Capture instances (and their columns) are read again this often, to notice instances added for DDL. */
const INSTANCE_REFRESH_MS = 30_000
const ZERO_LSN = "00000000000000000000"

/** Times as "YYYY-MM-DD HH:MM:SS.fffffff" (commit times have 3 digits, snapshot points 7): padded, comparable as text. */
const timeKey = (t: unknown) => String(t ?? "").padEnd(27, "0")

export function compareSqlServerPoints(a: SnapshotPoint, b: SnapshotPoint): number {
  if ((a.snapshot || b.snapshot) && a.t && b.t) {
    const x = timeKey(a.t)
    const y = timeKey(b.t)
    if (x !== y) return x < y ? -1 : 1
    // a commit at exactly the point's time belongs before the snapshot (cannot happen with the lock margins)
    if (a.snapshot && !b.snapshot) return 1
    if (b.snapshot && !a.snapshot) return -1
    return 0
  }
  const x = String(a.lsn ?? "")
  const y = String(b.lsn ?? "")
  return compareLsn(x.padStart(20, "0"), y.padStart(20, "0"))
}

export function describeSqlServerPosition(p: CdcPosition | SnapshotPoint | null | undefined): string {
  if (!p) return "–"
  if (p.lsn) return `LSN ${describeLsn(String(p.lsn))}`
  if (p.t) return `commit sampai ${String(p.t).slice(0, 23)}${p.lock === 0 ? " (tanpa kunci tabel)" : ""}`
  return "–"
}

/** Thrown when the changes after the job's position were removed by the CDC cleanup job (retention). */
export class CdcCleanupGoneError extends Error {
  code = "SQLSERVER_CDC_GONE"
}

interface Instance {
  name: string
  /** sys.fn_cdc_get_min_lsn: the lowest LSN still in the change table. */
  createDate: string
  columns: { name: string; ordinal: number }[]
}

interface ChangeRow {
  lsn: string
  seq: string
  op: number
  table: string
  row: Row
}

export interface SqlServerStreamOptions {
  connector: SqlServerConnector
  from: CdcPosition
  tables: TableSchema[]
  /** Server time when CDC was prepared for the job ("YYYY-MM-DD HH:MM:SS.fff"): instances created before it are the base ones. */
  preparedAt?: string | null
  /** Tabel baru saat CDC: server time each table added later was first followed (same role as preparedAt for it). */
  addedAt?: Record<string, string>
  onTransaction: (tx: CdcTransaction) => Promise<void>
  onIdle?: (info: { position?: CdcPosition }) => void
}

export async function startSqlServerStream(o: SqlServerStreamOptions): Promise<CdcStream> {
  const c = o.connector
  const pool = await c.getPool()
  let stopped = false
  let wake: (() => void) | null = null
  let running: sql.Request | null = null
  const tables = new Map(o.tables.map((t) => [t.key, t]))
  const offsetMin = await c.serverOffsetMinutes()
  let lo = String(o.from.lsn ?? ZERO_LSN).padStart(20, "0")
  let instances = new Map<string, Instance[]>()
  let instancesAt = 0
  let ddlCount = -1
  /** pipeline table key → its capture instances, for a table renamed in the source while the job runs */
  const renamedFrom = new Map<string, Instance[]>()

  const request = () => {
    running = pool.request()
    return running
  }

  async function loadInstances() {
    const keys = [...tables.keys()]
    const rows = (
      await request().query<{ S: string; T: string; CI: string; CD: string; C: string; O: number }>(
        `SELECT s.name AS S, t.name AS T, ct.capture_instance AS CI, CONVERT(varchar(23), ct.create_date, 121) AS CD, cc.column_name AS C, cc.column_ordinal AS O
           FROM cdc.change_tables ct
           JOIN sys.tables t ON t.object_id = ct.source_object_id JOIN sys.schemas s ON s.schema_id = t.schema_id
           JOIN cdc.captured_columns cc ON cc.object_id = ct.object_id
          ORDER BY ct.create_date, ct.capture_instance, cc.column_ordinal`
      )
    ).recordset
    // instances of every captured table (a renamed pipeline table is found by its instance names)
    const all = new Map<string, Instance[]>()
    const where = new Map<string, string>()
    for (const r of rows) {
      const key = `${r.S}.${r.T}`
      where.set(r.CI, key)
      const list = all.get(key) ?? []
      let inst = list.find((i) => i.name === r.CI)
      if (!inst) {
        inst = { name: r.CI, createDate: r.CD, columns: [] }
        list.push(inst)
      }
      inst.columns.push({ name: r.C, ordinal: r.O })
      all.set(key, list)
    }
    const next = new Map<string, Instance[]>()
    for (const key of keys) {
      const own = all.get(key)
      if (own) {
        next.set(key, own)
        continue
      }
      // sp_rename of a captured table: SQL Server keeps capturing it into the same capture instance under the new
      // name, so the job keeps reading that instance for the pipeline's table (nothing lost, the target table stays);
      // the backlog check names it in the job log, the pipeline needs the new name before the next snapshot
      const prev = instances.get(key) ?? renamedFrom.get(key) ?? []
      const renamed = prev.map((i) => where.get(i.name)).find((k) => k && k !== key)
      if (renamed) {
        const moved = (all.get(renamed) ?? []).filter((i) => prev.some((p) => p.name === i.name))
        if (moved.length) {
          renamedFrom.set(key, moved)
          next.set(key, moved)
        }
      }
    }
    // DDL on a captured table (cdc.ddl_history: DROP/ALTER COLUMN …): read the tables again, so a dropped column is no
    // longer sent (the capture instance keeps it and fills it with NULL, which would overwrite the target's values) and
    // a widened column is read with its new type
    const [dc] = (await request().query<{ N: number }>(`SELECT COUNT(*) AS N FROM cdc.ddl_history`)).recordset
    const ddlChanged = ddlCount !== -1 && Number(dc.N) !== ddlCount
    ddlCount = Number(dc.N)
    for (const key of keys) {
      if (!next.has(key)) {
        // DROP TABLE removes the table's capture instances with it: the table is gone, so the job goes on with the other
        // tables (as with PostgreSQL/MySQL/Oracle sources; the backlog check names it in the job log). An instance
        // disabled while the table still exists would lose its changes silently, so that stops the job.
        const [ex] = (await request().input("k", sql.NVarChar(400), qualifiedMs(...splitKey(key))).query<{ X: number | null }>(`SELECT OBJECT_ID(@k, 'U') AS X`)).recordset
        if (ex?.X === null || ex?.X === undefined) {
          tables.delete(key)
          continue
        }
        throw new Error(`Capture instance CDC untuk tabel ${key} tidak ada lagi (sp_cdc_disable_table?); CDC tidak bisa lanjut, pilih "Ulangi snapshot" setelah CDC tabel diaktifkan lagi`)
      }
      // a capture instance with columns the job's table schema does not know yet (added by DDL): read the table again
      const t = tables.get(key)!
      const known = new Set(t.columns.map((x) => x.name))
      if (!renamedFrom.has(key) && (ddlChanged || next.get(key)!.some((i) => i.columns.some((col) => !known.has(col.name))))) {
        const [fresh] = await c.introspect({ tables: [key] }).catch(() => [])
        if (fresh?.columns.length) tables.set(key, fresh)
      }
    }
    instances = next
    instancesAt = Date.now()
  }

  /** Capture instances as a comparable string: a change between reading a window and advancing means re-reading it. */
  const signature = () =>
    [...instances.entries()]
      .map(([k, l]) => `${k}:${l.map((i) => `${i.name}@${i.createDate}`).join(",")}`)
      .sort()
      .join(";")

  async function lsnQuery(text: string, params: Record<string, string | null> = {}): Promise<Row[]> {
    const req = request()
    for (const [k, v] of Object.entries(params)) req.input(k, sql.VarBinary(10), v === null ? null : Buffer.from(v, "hex"))
    return (await req.query(text)).recordset ?? []
  }

  async function maxLsn(): Promise<string> {
    const [r] = await lsnQuery(`SELECT sys.fn_cdc_get_max_lsn() AS M`)
    return lsnHex(r?.M as Buffer | null) ?? ZERO_LSN
  }

  /** Checks that the change table still has everything after `lo` (the cleanup job removes old changes). */
  async function checkNotCleaned(key: string, list: Instance[]) {
    if (lo === ZERO_LSN) return
    const [mt] = await lsnQuery(`SELECT CONVERT(varchar(23), tran_end_time, 121) AS T FROM cdc.lsn_time_mapping WHERE start_lsn = @lo`, { lo })
    const loTime = (mt?.T as string | undefined) ?? null
    for (const inst of list) {
      const [r] = await lsnQuery(`SELECT sys.fn_cdc_get_min_lsn(N'${inst.name.replace(/'/g, "''")}') AS M, sys.fn_cdc_increment_lsn(@lo) AS N`, { lo })
      const min = lsnHex(r.M as Buffer)
      const next = lsnHex(r.N as Buffer)!
      if (!min || min === ZERO_LSN || compareLsn(min, next) <= 0) continue
      // an instance created after the position (a second instance for DDL) legitimately starts later, as long as an
      // older instance still holds the changes before its start
      if (loTime !== null && timeKey(inst.createDate) > timeKey(loTime)) {
        if (list.some((x) => x !== inst && timeKey(x.createDate) < timeKey(inst.createDate))) continue
        // the table's instance already existed when the job prepared CDC (the position is simply older than the
        // instance: nothing was committed in between); only an instance added later means an older one was dropped
        const since = o.addedAt?.[key] ?? o.preparedAt
        if (!since || timeKey(inst.createDate) <= timeKey(since)) continue
        throw new CdcCleanupGoneError(
          `Capture instance lama tabel ${key} dihapus (sp_cdc_disable_table) sebelum CDC mencapai awal capture instance baru ${inst.name} (${describeLsn(min)}); ` +
            `perubahan antara ${describeLsn(lo)} dan awal instance baru hilang. Pilih "Ulangi snapshot". Hapus instance lama hanya setelah job melewati awal instance baru (lihat lag/posisi job).`
        )
      }
      throw new CdcCleanupGoneError(
        `Perubahan tabel ${key} sejak ${describeLsn(lo)} sudah dihapus job cleanup CDC SQL Server (retensi; perubahan tertua yang tersisa ${describeLsn(min)}). ` +
          `CDC tidak bisa lanjut tanpa celah; pilih "Ulangi snapshot". Agar tidak terulang, perpanjang retensi (sys.sp_cdc_change_job @job_type = N'cleanup', @retention = <menit>) melebihi jeda terpanjang job.`
      )
    }
  }

  /** Changes of one table in (lo, to]; with two capture instances, the newer one from its start. */
  async function readTable(key: string, to: string): Promise<ChangeRow[]> {
    const t = tables.get(key)!
    const list = instances.get(key) ?? []
    const out: ChangeRow[] = []
    const mins: (string | null)[] = []
    for (const inst of list) {
      const [r] = await lsnQuery(`SELECT sys.fn_cdc_get_min_lsn(N'${inst.name.replace(/'/g, "''")}') AS M`)
      mins.push(lsnHex(r.M as Buffer))
    }
    const [fr] = await lsnQuery(`SELECT sys.fn_cdc_increment_lsn(@lo) AS F`, { lo })
    const from = lsnHex(fr.F as Buffer)!
    for (let i = 0; i < list.length; i++) {
      const inst = list[i]
      const min = mins[i]
      if (!min || min === ZERO_LSN) continue
      const start = compareLsn(from, min) < 0 ? min : from
      // the newer instance takes over at its own start
      const nextMin = i + 1 < list.length ? mins[i + 1] : null
      let end = to
      if (nextMin && nextMin !== ZERO_LSN) {
        const [d] = await lsnQuery(`SELECT sys.fn_cdc_decrement_lsn(@n) AS D`, { n: nextMin })
        const before = lsnHex(d.D as Buffer)!
        if (compareLsn(before, end) < 0) end = before
      }
      if (compareLsn(start, end) > 0) continue
      const defs = inst.columns.map((col) => ({ col, def: t.columns.find((x) => x.name === col.name) })).filter((x): x is { col: { name: string; ordinal: number }; def: ColumnDef } => !!x.def)
      const select = defs.map((d) => sqlServerSelectExpr(d.def)).join(", ")
      const dropped = inst.columns.filter((col) => !t.columns.some((x) => x.name === col.name)).map((col) => col.name)
      const fn = `cdc.${quoteMs(`fn_cdc_get_all_changes_${inst.name}`)}`
      const rows = await lsnQuery(
        `SELECT ${select ? select + ", " : ""}__$start_lsn AS [__$start_lsn], __$seqval AS [__$seqval], __$operation AS [__$operation], __$update_mask AS [__$update_mask]
           FROM ${fn}(@f, @t, N'all update old') ORDER BY __$start_lsn, __$seqval, __$operation`,
        { f: start, t: end }
      )
      for (const r of rows) {
        const op = Number(r.__$operation)
        const mask = r.__$update_mask as Buffer | null
        const row: Row = {}
        for (const { col, def } of defs) {
          const v = r[col.name]
          // an update that did not change a (max)/LOB column: the change table holds NULL, not the value
          if ((op === 3 || op === 4) && (v === null || v === undefined) && isMaxType(def.sourceType) && !updateMaskHas(mask, col.ordinal)) {
            row[col.name] = undefined
            continue
          }
          row[col.name] = canonicalSqlServerValue(v, def)
        }
        // columns the instance still captures but the source table no longer has (DROP COLUMN): sent as "unchanged"
        // so the target keeps its values (absent would mean NULL for the mapping)
        for (const name of dropped) row[name] = undefined
        out.push({ lsn: lsnHex(r.__$start_lsn as Buffer)!, seq: lsnHex(r.__$seqval as Buffer)!, op, table: key, row })
      }
    }
    return out
  }

  /** Merges the tables' change rows into transactions (one per commit LSN), in commit order. */
  function assemble(rows: ChangeRow[], times: Map<string, string>): CdcTransaction[] {
    rows.sort((a, b) => compareLsn(a.lsn, b.lsn) || compareLsn(a.seq, b.seq) || a.op - b.op)
    const txs: CdcTransaction[] = []
    let cur: CdcTransaction | null = null
    let pendingBefore: ChangeRow | null = null
    for (const r of rows) {
      if (!cur || cur.position.lsn !== r.lsn) {
        const t = times.get(r.lsn) ?? null
        cur = {
          position: { lsn: r.lsn },
          commit: { lsn: r.lsn, ...(t ? { t } : {}) },
          events: [],
          timestampMs: t ? Date.parse(t.replace(" ", "T") + "Z") - offsetMin * 60_000 : Date.now(),
        }
        txs.push(cur)
        pendingBefore = null
      }
      const table = tables.get(r.table)!
      const keyOf = (row: Row) => (table.primaryKey.length ? Object.fromEntries(table.primaryKey.map((k) => [k, row[k]])) : null)
      if (r.op === 3) {
        pendingBefore = r
        continue
      }
      let ev: ChangeEvent
      if (r.op === 1) ev = { op: "delete", tableKey: r.table, before: r.row, key: keyOf(r.row) }
      else if (r.op === 2) ev = { op: "insert", tableKey: r.table, after: r.row }
      else {
        const before = pendingBefore && pendingBefore.seq === r.seq && pendingBefore.table === r.table ? pendingBefore.row : null
        ev = { op: "update", tableKey: r.table, after: r.row, before, key: keyOf(before ?? r.row) }
      }
      pendingBefore = null
      cur.events.push(ev)
    }
    return txs
  }

  async function loop() {
    while (!stopped) {
      if (Date.now() - instancesAt >= INSTANCE_REFRESH_MS) await loadInstances()
      const cap = await c.captureState().catch(() => null)
      const hi = await maxLsn()
      if (compareLsn(hi, lo) <= 0) {
        // nothing new in the change tables; idle only when the capture job has also read the log to its end (B2)
        if (cap === null || cap.caughtUp) o.onIdle?.({ position: { lsn: lo } })
        await sleep(POLL_MS)
        continue
      }
      const [w] = await lsnQuery(
        `SELECT MAX(start_lsn) AS E FROM (SELECT TOP (${WINDOW_TXS}) start_lsn FROM cdc.lsn_time_mapping WHERE start_lsn > @lo AND start_lsn <= @hi ORDER BY start_lsn) x`,
        { lo, hi }
      )
      const to = lsnHex(w?.E as Buffer | null) ?? hi
      // the instances are read again for every window with changes: a second instance created or the old one dropped
      // by the DBA since the last refresh would otherwise be missed, and a window read from a dropped instance only is
      // empty — the position would move past changes that exist only in the new one (data loss)
      await loadInstances()
      const before = signature()
      for (const [key, list] of instances) await checkNotCleaned(key, list)
      const rows: ChangeRow[] = []
      for (const key of tables.keys()) rows.push(...(await readTable(key, to)))
      await loadInstances()
      if (signature() !== before) continue
      const times = new Map<string, string>()
      if (rows.length) {
        const tm = await lsnQuery(
          `SELECT start_lsn AS L, CONVERT(varchar(23), tran_end_time, 121) AS T FROM cdc.lsn_time_mapping WHERE start_lsn > @lo AND start_lsn <= @to AND tran_id <> 0x00`,
          { lo, to }
        )
        for (const r of tm) times.set(lsnHex(r.L as Buffer)!, String(r.T))
      }
      for (const tx of assemble(rows, times)) {
        if (stopped) return
        await o.onTransaction(tx)
      }
      lo = to
      if (compareLsn(to, hi) >= 0) {
        if (!rows.length && (cap === null || cap.caughtUp)) o.onIdle?.({ position: { lsn: lo } })
        await sleep(POLL_MS)
      }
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

  await loadInstances()
  const done = loop()
  return {
    done,
    ack: async () => {},
    stop: async () => {
      stopped = true
      wake?.()
      ;(running as sql.Request | null)?.cancel()
      await done.catch(() => {})
    },
  }
}

export async function sqlServerCdcBacklog(
  c: SqlServerConnector,
  ctx: { resources: CdcResources; read: CdcPosition | null; applied: CdcPosition | null }
): Promise<CdcBacklog> {
  // the head is the last transaction with changes: the capture job also writes empty marker entries (tran_id 0x00)
  // into lsn_time_mapping every few minutes while the database is quiet; they hold no change, so a reader that has not
  // passed one yet is not behind (otherwise every quiet source showed a short "stalled" state every ~5 minutes)
  const [r] = await c.query<{ M: Buffer | null }>(`SELECT MAX(start_lsn) AS M FROM cdc.lsn_time_mapping WHERE tran_id <> 0x00`)
  const head = lsnHex(r?.M) ?? ZERO_LSN
  const read = String((ctx.read ?? ctx.applied)?.lsn ?? "") || null
  const cap = await c.captureState().catch(() => null)
  const warnings: string[] = []
  if (cap?.running === false) {
    warnings.push(`Job capture CDC tidak berjalan (sesi scan log terakhir ${cap.lastEnd ?? "–"}): perubahan baru belum masuk tabel CDC. Periksa SQL Server Agent dan job cdc.<database>_capture.`)
  } else if (cap && !cap.caughtUp && cap.latencySec !== null && cap.latencySec > 30) {
    warnings.push(`Job capture CDC tertinggal ±${cap.latencySec} dtk dari log transaksi`)
  }
  const keys = (ctx.resources.tables as string[] | undefined) ?? []
  if (keys.length) {
    const gone: string[] = []
    for (const key of keys) {
      const [ex] = await c.query<{ X: number | null }>(`SELECT OBJECT_ID(@p0, 'U') AS X`, [{ type: sql.NVarChar(400), value: qualifiedMs(...splitKey(key)) }]).catch(() => [{ X: 0 }])
      if (ex?.X === null) gone.push(key)
    }
    if (gone.length) {
      // a renamed table keeps its capture instance (same source_object_id): find its new name by the instances that
      // capture a table whose old name is gone (the instance names the job read are not known here; the default
      // instance name is schema_table)
      const moved = await c
        .query<{ CI: string; K: string }>(`SELECT ct.capture_instance AS CI, CONCAT(OBJECT_SCHEMA_NAME(ct.source_object_id), '.', OBJECT_NAME(ct.source_object_id)) AS K FROM cdc.change_tables ct`)
        .catch(() => [])
      const renamed = gone.map((k) => ({ k, to: moved.find((m) => m.CI === k.replace(".", "_") || m.CI.startsWith(`${k.replace(".", "_")}_`))?.K })).filter((r) => r.to && r.to !== r.k)
      const dropped = gone.filter((k) => !renamed.some((r) => r.k === k))
      if (renamed.length)
        warnings.push(
          `Tabel sumber diganti nama (sp_rename): ${renamed.map((r) => `${r.k} → ${r.to}`).join(", ")}. CDC tetap membaca perubahannya lewat capture instance yang sama ke tabel target lama; ubah pipeline ke nama baru sebelum snapshot ulang atau validasi.`
        )
      if (dropped.length) warnings.push(`Tabel sumber tidak ada lagi (DROP TABLE atau sp_rename): ${dropped.join(", ")}; tabel yang di-DROP tidak direplikasi lagi, tabel lain tetap berjalan.`)
    }
  }
  if (keys.length) {
    const schemas = await c.introspect({ tables: keys }).catch(() => [])
    const missing = await c.uncapturedColumns(schemas).catch(() => [])
    if (missing.length) {
      warnings.push(
        `Kolom baru tidak ditangkap CDC (capture instance dibuat sebelum kolom ditambahkan): ${missing.map((m) => `${m.table} (${m.columns.join(", ")})`).join("; ")}. Buat capture instance kedua untuk tabel itu (lihat prasyarat).`
      )
    }
  }
  const since = String(ctx.resources.startLsn ?? "")
  if (since && keys.length) {
    const ddl = await c
      .query<{ S: string; T: string; D: string }>(
        `SELECT OBJECT_SCHEMA_NAME(source_object_id) AS S, OBJECT_NAME(source_object_id) AS T, LEFT(ddl_command, 200) AS D
           FROM cdc.ddl_history WHERE ddl_lsn > @p0 ORDER BY ddl_lsn`,
        [{ type: sql.VarBinary(10), value: Buffer.from(since.padStart(20, "0"), "hex") }]
      )
      .catch(() => [])
    const mine = ddl.filter((d) => keys.includes(`${d.S}.${d.T}`))
    if (mine.length) {
      warnings.push(
        `DDL di tabel sumber selama CDC: ${mine.map((d) => `${d.S}.${d.T}: ${d.D.replace(/\s+/g, " ").trim()}`).join("; ")}. ` +
          `Kolom yang dihapus tidak dikirim lagi (nilai lama di target tetap); kolom yang diubah tipenya dibaca dengan tipe baru (target yang lebih sempit menolak nilai ke daftar Baris gagal); kolom baru butuh capture instance kedua.`
      )
    }
  }
  const applied = String(ctx.applied?.lsn ?? "")
  if (applied && applied !== ZERO_LSN) {
    const [m] = await c
      .query<{ T: string | null }>(`SELECT CONVERT(varchar(23), tran_end_time, 121) AS T FROM cdc.lsn_time_mapping WHERE start_lsn = @p0`, [
        { type: sql.VarBinary(10), value: Buffer.from(applied.padStart(20, "0"), "hex") },
      ])
      .catch(() => [{ T: "?" }])
    const [mn] = await c.query<{ M: Buffer | null }>(`SELECT MIN(start_lsn) AS M FROM cdc.lsn_time_mapping`).catch(() => [{ M: null }])
    const minLsn = lsnHex(mn?.M)
    if (!m && minLsn && compareLsn(minLsn, applied.padStart(20, "0")) > 0) {
      warnings.push(`Perubahan sejak ${describeLsn(applied)} sudah dihapus job cleanup CDC (retensi); CDC tidak bisa lanjut, pilih "Ulangi snapshot"`)
    }
  }
  return {
    head: `LSN ${describeLsn(head)}`,
    bytes: null,
    caughtUp: read ? compareLsn(read.padStart(20, "0"), head) >= 0 && (cap === null || cap.caughtUp) : null,
    headPoint: { lsn: head },
    readPoint: read ? { lsn: read.padStart(20, "0") } : null,
    warning: warnings.length ? warnings.join(" ") : null,
  }
}
