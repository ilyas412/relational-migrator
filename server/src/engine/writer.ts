import type { TargetConnector, WriteOp } from "../connectors/types.js"
import { isPermissionError, isTransientError } from "../connectors/registry.js"

/**
 * Writes ops in order. When the batch fails because of bad data (not a connection problem),
 * the batch is split until the failing events are isolated; every other event is still written.
 * `onFailed` receives the event indexes whose ops could not be written.
 */
export async function writeWithIsolation(
  target: TargetConnector,
  ops: { op: WriteOp; eventIndex: number }[],
  onFailed: (eventIndexes: number[], err: Error) => void,
  signal?: AbortSignal
): Promise<void> {
  if (!ops.length) return
  try {
    await target.write(ops.map((o) => o.op))
    return
  } catch (err) {
    // a write cancelled with the job (B4) is not a bad row: no isolation, no error record, no retry
    if (isTransientError(err) || signal?.aborted) throw err
    if (isPermissionError(err)) throw new TargetPermissionError(err as Error)
    // QA Rendah (F2): values of a unique column swapped inside one source transaction (allowed there by a deferrable
    // constraint) collide at the first row on a target whose unique index checks each statement. Removing the rows
    // first and writing them again leaves no intermediate state to collide.
    const swapped = isUniqueViolation(err) ? deleteFirst(ops.map((o) => o.op)) : null
    if (swapped) {
      try {
        await target.write(swapped)
        return
      } catch (again) {
        if (isTransientError(again) || signal?.aborted) throw again
      }
    }
    // group ops by event, keeping order
    const groups: { eventIndex: number; ops: WriteOp[] }[] = []
    for (const o of ops) {
      const last = groups[groups.length - 1]
      if (last && last.eventIndex === o.eventIndex) last.ops.push(o.op)
      else groups.push({ eventIndex: o.eventIndex, ops: [o.op] })
    }
    if (groups.length === 1) {
      onFailed([groups[0].eventIndex], err as Error)
      return
    }
    const mid = Math.ceil(groups.length / 2)
    const left = groups.slice(0, mid).flatMap((g) => g.ops.map((op) => ({ op, eventIndex: g.eventIndex })))
    const right = groups.slice(mid).flatMap((g) => g.ops.map((op) => ({ op, eventIndex: g.eventIndex })))
    await writeWithIsolation(target, left, onFailed, signal)
    await writeWithIsolation(target, right, onFailed, signal)
  }
}

/** QA Q17: the target refused the write for lack of privileges; the job stops instead of filing every row. */
export class TargetPermissionError extends Error {
  constructor(override readonly cause: Error) {
    super(
      `Izin ditolak di database target: ${cause.message}. Job dihentikan agar tidak semua baris masuk daftar Baris gagal. Beri akun target hak tulis (INSERT, UPDATE, DELETE) pada tabel itu, lalu klik "Lanjutkan dari checkpoint".`
    )
  }
}

/** Unique constraint violated: PostgreSQL 23505, MySQL 1062, SQL Server 2601/2627, Oracle ORA-00001, MongoDB 11000. */
export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string | number; errno?: number; number?: number; message?: string }
  return (
    e?.code === "23505" ||
    e?.code === "ER_DUP_ENTRY" ||
    e?.errno === 1062 ||
    e?.number === 2601 ||
    e?.number === 2627 ||
    e?.code === 11000 ||
    /\bORA-00001\b/.test(String(e?.message ?? ""))
  )
}

/**
 * The batch with a delete of every upserted key in front, or null when that would change the result: an upsert that
 * carries only some columns relies on the existing row for the others.
 */
export function deleteFirst(ops: WriteOp[]): WriteOp[] | null {
  const upserts = ops.filter((o): o is Extract<WriteOp, { kind: "upsert" }> => o.kind === "upsert")
  if (upserts.length < 2 || upserts.length !== ops.filter((o) => o.kind === "upsert" || o.kind === "delete").length) return null
  if (upserts.some((o) => Object.values(o.row).some((v) => v === undefined))) return null
  const width = new Map<string, number>()
  for (const o of upserts) {
    const n = Object.keys(o.row).length
    if ((width.get(o.table) ?? n) !== n) return null
    width.set(o.table, n)
  }
  const deletes: WriteOp[] = upserts.map((o) => ({ kind: "delete", table: o.table, key: Object.fromEntries(o.keyColumns.map((k) => [k, o.row[k]])) }))
  return [...deletes, ...ops]
}
