import { describe, expect, it } from "vitest"
import { PacketTooLargeError, inlinedParamBytes, splitByPacket, statementBudget } from "../../src/connectors/mysql/packet.js"
import { isTransientError } from "../../src/connectors/registry.js"

const MB = 1024 * 1024

describe("inlinedParamBytes", () => {
  it("counts UTF-8 bytes, escapes and quotes of strings", () => {
    expect(inlinedParamBytes("abc")).toBe(5)
    expect(inlinedParamBytes("é")).toBe(4) // 2 UTF-8 bytes + quotes
    expect(inlinedParamBytes("a'b\\c\n")).toBe(6 + 3 + 2)
    expect(inlinedParamBytes("")).toBe(2)
  })

  it("counts buffers as hex literals and small values cheaply", () => {
    expect(inlinedParamBytes(Buffer.alloc(10))).toBe(23)
    expect(inlinedParamBytes(null)).toBe(4)
    expect(inlinedParamBytes(undefined)).toBe(4)
    expect(inlinedParamBytes(12345)).toBe(7)
    expect(inlinedParamBytes(new Date())).toBe(32)
  })

  it("is an upper bound of what mysql2 actually sends", async () => {
    const { format } = await import("mysql2")
    for (const v of ["x".repeat(1000), "a'b\"c\\d\0e\n\r\t\x1a", "ünïcödé €", Buffer.from([0, 1, 255]), 42, null]) {
      expect(inlinedParamBytes(v)).toBeGreaterThanOrEqual(Buffer.byteLength(format("?", [v])))
    }
  })
})

describe("statementBudget", () => {
  it("keeps headroom below max_allowed_packet and subtracts the fixed SQL", () => {
    expect(statementBudget(64 * MB, 100)).toBe(Math.floor(64 * MB * 0.9) - 100)
    expect(statementBudget(0, 0)).toBeGreaterThan(0)
  })
})

describe("splitByPacket", () => {
  const size = (n: number) => n

  it("keeps everything in one statement when it fits", () => {
    expect(splitByPacket([1, 2, 3], size, 100, 1000, 200)).toEqual([[1, 2, 3]])
  })

  it("splits by bytes, keeping order", () => {
    expect(splitByPacket([40, 40, 40, 10, 50], size, 100, 1000, 200)).toEqual([[40, 40], [40, 10, 50]])
  })

  it("still splits by row count", () => {
    expect(splitByPacket([1, 1, 1, 1, 1], size, 100, 2, 200)).toEqual([[1, 1], [1, 1], [1]])
  })

  it("puts a row that fills the budget alone", () => {
    expect(splitByPacket([10, 100, 10], size, 100, 1000, 200)).toEqual([[10], [100], [10]])
  })

  it("refuses a row larger than the packet with a permanent, explanatory error", () => {
    let err: unknown
    try {
      splitByPacket([10, 150, 10], size, 100, 1000, 64 * MB)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(PacketTooLargeError)
    expect((err as Error).message).toMatch(/max_allowed_packet/)
    expect((err as Error).message).toMatch(/64\.0 MB/)
    // must not look like a network fault, otherwise the job retries the same row forever
    expect(isTransientError(err)).toBe(false)
  })

  it("handles an empty list", () => {
    expect(splitByPacket([], size, 100, 1000, 200)).toEqual([])
  })
})
