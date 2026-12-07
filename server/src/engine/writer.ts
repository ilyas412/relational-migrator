import type { TargetConnector, WriteOp } from "../connectors/types.js"
import { isTransientError } from "../connectors/registry.js"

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
