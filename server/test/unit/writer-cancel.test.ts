import { describe, expect, it } from "vitest"
import type { TargetConnector, WriteOp } from "../../src/connectors/types.js"
import { writeWithIsolation } from "../../src/engine/writer.js"

const op = (i: number): { op: WriteOp; eventIndex: number } => ({ op: { kind: "delete", table: "t", key: { id: i } } as WriteOp, eventIndex: i })

describe("writeWithIsolation and a cancelled job (B4)", () => {
  it("a write that fails because the job is cancelled is not isolated row by row nor recorded as a bad row", async () => {
    let writes = 0
    const target = { write: async () => { writes++; throw new Error("canceling statement due to user request") } } as unknown as TargetConnector
    const failed: number[] = []
    const ctl = new AbortController()
    ctl.abort()
    await expect(writeWithIsolation(target, [op(1), op(2), op(3), op(4)], (idx) => failed.push(...idx), ctl.signal)).rejects.toThrow(/canceling statement/)
    expect(writes).toBe(1)
    expect(failed).toEqual([])
  })

  it("without a cancel a bad row is still isolated and the others written", async () => {
    const written: number[] = []
    const target = {
      write: async (ops: WriteOp[]) => {
        const ids = ops.map((o) => (o as { key: { id: number } }).key.id)
        if (ids.includes(3)) throw new Error("bad value")
        written.push(...ids)
      },
    } as unknown as TargetConnector
    const failed: number[] = []
    await writeWithIsolation(target, [op(1), op(2), op(3), op(4)], (idx) => failed.push(...idx), new AbortController().signal)
    expect(failed).toEqual([3])
    expect(written.sort()).toEqual([1, 2, 4])
  })
})
