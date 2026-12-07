import { describe, expect, it } from "vitest"
import { SourceProgress } from "../../src/engine/source-lag.js"

const cmp = (a: Record<string, unknown>, b: Record<string, unknown>) => Number(a.n) - Number(b.n)
const p = (n: number) => ({ n })

describe("SourceProgress: lag from the source log position (B2)", () => {
  it("a head the reader has not reached for more than one probe gives the time it waits since", () => {
    const sp = new SourceProgress(cmp)
    sp.record(0, p(100), p(100))
    expect(sp.unreadSince()).toBeNull()
    // big commit: the head jumps, the reader (walsender still decoding) stays behind
    sp.record(5_000, p(900), p(150))
    expect(sp.unreadSince()).toBeNull() // only the latest probe: could be the normal few bytes
    sp.record(10_000, p(950), p(400))
    expect(sp.unreadSince()).toBe(5_000)
    sp.record(15_000, p(960), p(920))
    expect(sp.unreadSince()).toBe(10_000)
    sp.record(20_000, p(960), p(960))
    expect(sp.unreadSince()).toBeNull()
  })

  it("a busy server (head always slightly ahead, reader reaching each older head) is not behind", () => {
    const sp = new SourceProgress(cmp)
    for (let i = 0; i < 20; i++) sp.record(i * 5_000, p(i * 100 + 10), p(i * 100))
    expect(sp.unreadSince()).toBeNull()
  })

  it("tracks when the reader last moved, ignores probes without positions", () => {
    const sp = new SourceProgress(cmp)
    sp.record(1_000, p(500), p(100))
    sp.record(6_000, p(500), p(100))
    expect(sp.readMovedAt).toBe(1_000)
    sp.record(11_000, null, p(200))
    expect(sp.readMovedAt).toBe(1_000)
    sp.record(16_000, p(500), p(200))
    expect(sp.readMovedAt).toBe(16_000)
    expect(sp.unreadSince()).toBe(1_000)
  })
})

describe("SourceProgress: far behind", () => {
  it("a probe that finds the reader far behind counts on its own", () => {
    const sp = new SourceProgress(cmp)
    sp.record(0, p(100), p(100))
    sp.record(5_000, p(9_000_000), p(150), true)
    expect(sp.unreadSince()).toBe(5_000)
    sp.record(10_000, p(9_000_000), p(9_000_000), false)
    expect(sp.unreadSince()).toBeNull()
  })
})
