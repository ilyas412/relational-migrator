import { describe, expect, it } from "vitest"
import { compactDocOps, isDocOp, mergeDocOps, partitionByKey } from "../../src/connectors/mongodb/bulk.js"
import type { WriteOp } from "../../src/connectors/types.js"

type DocOp = Parameters<typeof mergeDocOps>[0]
const T = "db.t"
const set = (id: number, fields: Record<string, unknown>, unset?: string[]): DocOp => ({ kind: "setFields", table: T, id, fields, ...(unset ? { unset } : {}) })
const del = (id: number): DocOp => ({ kind: "deleteDoc", table: T, id })
const rep = (id: number, doc: Record<string, unknown>): DocOp => ({ kind: "replaceDoc", table: T, id, doc })
const ins = (id: number, doc: Record<string, unknown>): DocOp => ({ kind: "insertDoc", table: T, doc: { _id: id, ...doc } })
const keyOf = (op: DocOp) => String(op.kind === "insertDoc" ? op.doc._id : op.id)

/** Applies doc ops to an in-memory collection the way MongoDB does (upserts, $set/$unset, duplicate key). */
function apply(ops: DocOp[], start: Record<string, Record<string, unknown>> = {}) {
  const c: Record<string, Record<string, unknown>> = structuredClone(start)
  for (const op of ops) {
    const id = keyOf(op)
    if (op.kind === "deleteDoc") delete c[id]
    else if (op.kind === "replaceDoc") c[id] = { ...op.doc }
    else if (op.kind === "insertDoc") {
      if (c[id]) throw new Error("duplicate key")
      const { _id, ...doc } = op.doc
      void _id
      c[id] = doc
    } else {
      const d = c[id] ?? {}
      Object.assign(d, op.fields)
      for (const f of op.unset ?? []) delete d[f]
      c[id] = d
    }
  }
  return c
}

describe("mergeDocOps / compactDocOps", () => {
  it("keeps the final state of every document (random sequences)", () => {
    let seed = 7
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n)
    for (let round = 0; round < 300; round++) {
      const start = { "1": { a: 1, b: 1 }, "2": { a: 2 } }
      const ops: DocOp[] = []
      for (let i = 0; i < 12; i++) {
        const id = rnd(4)
        const r = rnd(4)
        if (r === 0) ops.push(del(id))
        else if (r === 1) ops.push(rep(id, { a: rnd(9), c: rnd(9) }))
        else if (r === 2) ops.push(set(id, { [["a", "b", "c"][rnd(3)]]: rnd(9) }, rnd(3) === 0 ? [["a", "b", "c"][rnd(3)]] : undefined))
        else ops.push(del(id), set(id, { a: rnd(9) }))
      }
      const compact = compactDocOps(ops, keyOf)
      expect(apply(compact, start)).toEqual(apply(ops, start))
      // every document ends with one operation when there is no insert in the sequence
      expect(new Set(compact.map(keyOf)).size).toBe(compact.length)
    }
  })

  it("delete followed by an upsert becomes a replacement; anything followed by a delete is a delete", () => {
    expect(mergeDocOps(del(1), set(1, { a: 1 }))).toEqual(rep(1, { a: 1 }))
    expect(mergeDocOps(del(1), ins(1, { a: 1 }))).toEqual(rep(1, { a: 1 }))
    expect(mergeDocOps(set(1, { a: 1 }), del(1))).toEqual(del(1))
    expect(mergeDocOps(rep(1, { a: 1 }), set(1, { b: 2 }, ["a"]))).toEqual(rep(1, { b: 2 }))
    expect(mergeDocOps(set(1, { a: 1 }, ["b"]), set(1, { b: 2 }))).toEqual(set(1, { a: 1, b: 2 }))
  })

  it("does not merge what is not certainly equivalent: inserts on an existing document, dotted or $ fields", () => {
    expect(mergeDocOps(set(1, { a: 1 }), ins(1, { a: 2 }))).toBeNull() // the insert must still fail (duplicate key)
    expect(mergeDocOps(ins(1, { a: 1 }), del(1))).toBeNull()
    expect(mergeDocOps(set(1, { "x.y": 1 }), set(1, { x: 2 }))).toBeNull()
    expect(mergeDocOps(del(1), set(1, { $x: 1 }))).toBeNull()
    const ops = [set(1, { a: 1 }), ins(1, { a: 2 })]
    expect(compactDocOps(ops, keyOf)).toEqual(ops)
  })

  it("keeps the order of the remaining operations per document", () => {
    const ops = [set(1, { "x.y": 1 }), set(2, { a: 1 }), set(1, { x: 2 }), del(2), set(1, { "x.z": 3 })]
    const out = compactDocOps(ops, keyOf)
    expect(out.filter((o) => keyOf(o) === "1")).toEqual([ops[0], ops[2], ops[4]])
    expect(out.filter((o) => keyOf(o) === "2")).toEqual([del(2)])
  })

  it("isDocOp: single-document operations only (an insert without _id is not)", () => {
    const embed = { kind: "embedArrayPull", table: T, field: "f", elementKey: { id: 1 } } as WriteOp
    expect(isDocOp(set(1, {}))).toBe(true)
    expect(isDocOp({ kind: "insertDoc", table: T, doc: { a: 1 } })).toBe(false)
    expect(isDocOp(embed)).toBe(false)
  })
})

describe("partitionByKey", () => {
  it("puts every operation of one key in the same group, in order, and does not split small batches", () => {
    const ops = Array.from({ length: 2000 }, (_, i) => ({ key: String(i % 300), seq: i }))
    const groups = partitionByKey(ops, (o) => o.key, 4)
    expect(groups.length).toBe(4)
    expect(groups.flat().length).toBe(2000)
    const groupOf = new Map<string, number>()
    groups.forEach((g, gi) => {
      for (const o of g) {
        expect(groupOf.get(o.key) ?? gi).toBe(gi)
        groupOf.set(o.key, gi)
      }
      for (let k = 1; k < g.length; k++) if (g[k].key === g[k - 1].key) expect(g[k].seq).toBeGreaterThan(g[k - 1].seq)
    })
    expect(partitionByKey(ops.slice(0, 100), (o) => o.key, 4)).toHaveLength(1)
    expect(partitionByKey([], (o: { key: string }) => o.key, 4)).toEqual([])
  })
})
