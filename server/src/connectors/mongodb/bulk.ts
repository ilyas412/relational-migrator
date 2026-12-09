import type { Row } from "../../core/canonical.js"
import type { WriteOp } from "../types.js"

/**
 * Applying CDC to a MongoDB target faster (stress test B10: ±650 events/s with the CPU idle).
 *
 * Every server command waits for the cluster's default write concern (w:majority, ±65 ms on the test cluster), and
 * one command applies its operations one after another (±0.4 ms each). A CDC flush of 1,000 events was therefore
 * bounded by one or a few sequential commands, and hot keys (the same document updated, deleted and inserted again)
 * split it into more commands. Two things help, both only for collections whose only unique index is `_id`
 * (operations on different documents then commute):
 * - compaction: several operations on the same document within one flush become one (last state wins);
 * - partitions: the documents are spread over a few groups by key, each group sent as its own bulkWrite in parallel.
 *   All operations on one document stay in one group, in their original order.
 */

type DocOp = Extract<WriteOp, { kind: "replaceDoc" | "setFields" | "insertDoc" | "deleteDoc" }>

const DOC_KINDS = new Set(["replaceDoc", "setFields", "insertDoc", "deleteDoc"])

/** An operation on exactly one document (by `_id`). */
export function isDocOp(op: WriteOp): op is DocOp {
  return DOC_KINDS.has(op.kind) && (op.kind !== "insertDoc" || (op as { doc: Row }).doc._id !== undefined)
}

/** Field names that $set/$unset would read as paths or operators: merging those is not done. */
const plain = (names: Iterable<string>) => {
  for (const n of names) if (n.includes(".") || n.startsWith("$")) return false
  return true
}

const without = (row: Row, names: Iterable<string>): Row => {
  const out = { ...row }
  for (const n of names) delete out[n]
  return out
}

const docId = (op: DocOp): unknown => (op.kind === "insertDoc" ? op.doc._id : op.id)

/**
 * The single operation equivalent to `prev` followed by `next` on the same document, or null when there is none
 * that is certainly equivalent (both are then kept, in order).
 */
export function mergeDocOps(prev: DocOp, next: DocOp): DocOp | null {
  const table = next.table
  const id = docId(next)
  // an insert reports a duplicate key when the document exists: keep it as it is unless the document was just deleted
  if (prev.kind === "insertDoc") return null
  if (next.kind === "deleteDoc") return next
  if (next.kind === "replaceDoc") return next
  if (next.kind === "insertDoc") {
    if (prev.kind !== "deleteDoc") return null
    const { _id, ...doc } = next.doc
    void _id
    return { kind: "replaceDoc", table, id, doc }
  }
  // next is setFields
  const fields = next.fields
  const unset = next.unset ?? []
  if (!plain(Object.keys(fields)) || !plain(unset)) return null
  if (prev.kind === "deleteDoc") return { kind: "replaceDoc", table, id, doc: without(fields, ["_id"]) }
  if (prev.kind === "replaceDoc") return { kind: "replaceDoc", table, id, doc: without({ ...prev.doc, ...without(fields, ["_id"]) }, unset) }
  // setFields after setFields
  const prevUnset = prev.unset ?? []
  if (!plain(Object.keys(prev.fields)) || !plain(prevUnset)) return null
  const mergedUnset = [...new Set([...prevUnset.filter((f) => !(f in fields)), ...unset])]
  const merged: DocOp = { kind: "setFields", table, id, fields: { ...without(prev.fields, unset), ...fields } }
  if (mergedUnset.length) merged.unset = mergedUnset
  return merged
}

/**
 * Compacts operations on single documents: consecutive operations on the same document (other documents in
 * between do not matter, they commute) become one where that is certainly equivalent. Order per document is kept.
 */
export function compactDocOps(ops: DocOp[], keyOf: (op: DocOp) => string): DocOp[] {
  const out: (DocOp | null)[] = []
  const last = new Map<string, number>()
  for (const op of ops) {
    const key = keyOf(op)
    const at = last.get(key)
    if (at !== undefined) {
      const merged = mergeDocOps(out[at]!, op)
      if (merged) {
        out[at] = merged
        continue
      }
    }
    last.set(key, out.length)
    out.push(op)
  }
  return out.filter((x): x is DocOp => x !== null)
}

/** Groups for parallel bulkWrites: at most `parts`, roughly `minPerPart` operations each, one key in one group. */
export function partitionByKey<T>(ops: T[], keyOf: (op: T) => string, parts: number, minPerPart = 250): T[][] {
  const n = Math.max(1, Math.min(parts, Math.ceil(ops.length / minPerPart)))
  if (n === 1) return ops.length ? [ops] : []
  const groups: T[][] = Array.from({ length: n }, () => [])
  for (const op of ops) groups[hash(keyOf(op)) % n].push(op)
  return groups.filter((g) => g.length)
}

function hash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** Parallel bulkWrites per collection flush (RM_MONGO_WRITE_PARALLEL, 1 turns partitions off). */
export function mongoWriteParallel(): number {
  const n = Number(process.env.RM_MONGO_WRITE_PARALLEL)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 4
}
