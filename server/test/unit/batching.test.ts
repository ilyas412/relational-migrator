import { afterEach, describe, expect, it } from "vitest"
import { Binary, Decimal128, ObjectId } from "bson"
import {
  DEFAULT_BATCH_MAX_BYTES,
  PROBE_ROWS,
  RowAccumulator,
  RowBudget,
  approxRowBytes,
  approxValueBytes,
  averageRowBytes,
  batchMaxBytes,
} from "../../src/connectors/batching.js"

const MB = 1024 * 1024
const bigRow = (i: number, size = MB) => ({ id: i, body: "x".repeat(size) })

afterEach(() => {
  delete process.env.RM_BATCH_MAX_BYTES
})

describe("approxRowBytes", () => {
  it("counts the payload of strings, buffers and nested documents", () => {
    expect(approxValueBytes("x".repeat(1000))).toBeGreaterThanOrEqual(1000)
    expect(approxValueBytes(Buffer.alloc(5000))).toBeGreaterThanOrEqual(5000)
    expect(approxValueBytes(new Binary(Buffer.alloc(7000)))).toBeGreaterThanOrEqual(7000)
    expect(approxValueBytes({ a: { b: ["y".repeat(3000)] } })).toBeGreaterThanOrEqual(3000)
    expect(approxRowBytes(bigRow(1))).toBeGreaterThanOrEqual(MB)
  })

  it("keeps small values small and survives odd values", () => {
    expect(approxRowBytes({ id: 1, n: 2.5, ok: true, at: new Date(), d: Decimal128.fromString("1.5"), o: new ObjectId(), z: null })).toBeLessThan(300)
    const cyclic: Record<string, unknown> = {}
    let cur = cyclic
    for (let i = 0; i < 100; i++) cur = (cur.next = {}) as Record<string, unknown>
    expect(Number.isFinite(approxValueBytes(cyclic))).toBe(true)
  })

  it("averages on a sample", () => {
    const rows = Array.from({ length: 1000 }, (_, i) => bigRow(i, 1000))
    expect(averageRowBytes(rows)).toBeGreaterThanOrEqual(1000)
    expect(averageRowBytes(rows)).toBeLessThan(1200)
    expect(averageRowBytes([])).toBe(0)
  })
})

describe("batchMaxBytes", () => {
  it("defaults to 16 MiB and honours RM_BATCH_MAX_BYTES (minimum 1 MiB)", () => {
    expect(batchMaxBytes()).toBe(DEFAULT_BATCH_MAX_BYTES)
    process.env.RM_BATCH_MAX_BYTES = String(4 * MB)
    expect(batchMaxBytes()).toBe(4 * MB)
    process.env.RM_BATCH_MAX_BYTES = "10"
    expect(batchMaxBytes()).toBe(DEFAULT_BATCH_MAX_BYTES)
    process.env.RM_BATCH_MAX_BYTES = "abc"
    expect(batchMaxBytes()).toBe(DEFAULT_BATCH_MAX_BYTES)
  })
})

describe("RowBudget", () => {
  it("probes with a few rows, then keeps 1 MB rows within the byte budget", () => {
    const b = new RowBudget(1000, 16 * MB)
    expect(b.next).toBe(PROBE_ROWS)
    b.observe(Array.from({ length: b.next }, (_, i) => bigRow(i)))
    expect(b.next).toBeGreaterThanOrEqual(1)
    expect(b.next * MB).toBeLessThanOrEqual(16 * MB)
  })

  it("goes up to batchSize for small rows", () => {
    const b = new RowBudget(1000, 16 * MB)
    b.observe(Array.from({ length: b.next }, (_, i) => ({ id: i, v: `r${i}` })))
    expect(b.next).toBe(1000)
  })

  it("never fetches less than one row, even when one row exceeds the budget", () => {
    const b = new RowBudget(1000, MB)
    b.observe([bigRow(1, 5 * MB)])
    expect(b.next).toBe(1)
  })

  it("never probes more than batchSize", () => {
    expect(new RowBudget(5).next).toBe(5)
  })

  it("adapts when rows grow later in the table", () => {
    const b = new RowBudget(1000, 16 * MB)
    b.observe(Array.from({ length: 16 }, (_, i) => ({ id: i })))
    expect(b.next).toBe(1000)
    b.observe(Array.from({ length: 1000 }, (_, i) => bigRow(i)))
    expect(b.next * MB).toBeLessThanOrEqual(16 * MB * 1.05)
  })
})

describe("RowAccumulator", () => {
  it("flushes at the byte budget before reaching batchSize", () => {
    const acc = new RowAccumulator(1000, 4 * MB)
    let flushes = 0
    let rows = 0
    for (let i = 0; i < 20; i++) {
      if (acc.push(bigRow(i))) {
        const batch = acc.take()
        expect(batch.length).toBeLessThanOrEqual(4)
        rows += batch.length
        flushes++
      }
    }
    rows += acc.take().length
    expect(rows).toBe(20)
    expect(flushes).toBe(5)
    expect(acc.bytes).toBe(0)
  })

  it("flushes at batchSize for small rows", () => {
    const acc = new RowAccumulator(3)
    expect(acc.push({ id: 1 })).toBe(false)
    expect(acc.push({ id: 2 })).toBe(false)
    expect(acc.push({ id: 3 })).toBe(true)
    expect(acc.take()).toHaveLength(3)
  })
})
