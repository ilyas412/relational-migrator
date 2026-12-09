import { describe, expect, it } from "vitest"
import { freeCapacity, streamingSql, streamsFromStart } from "../../src/scheduler/scheduler.js"

describe("streamsFromStart", () => {
  it("CDC-only jobs and snapshot+CDC jobs whose snapshot is done stream from the start", () => {
    expect(streamsFromStart({ mode: "cdc", snapshot_completed_at: null, restart_snapshot: false })).toBe(true)
    expect(streamsFromStart({ mode: "snapshot_cdc", snapshot_completed_at: "2026-12-01", restart_snapshot: false })).toBe(true)
    expect(streamsFromStart({ mode: "snapshot_cdc", snapshot_completed_at: null, restart_snapshot: false })).toBe(false)
    // a restarted snapshot takes a snapshot slot again
    expect(streamsFromStart({ mode: "snapshot_cdc", snapshot_completed_at: "2026-12-01", restart_snapshot: true })).toBe(false)
    expect(streamsFromStart({ mode: "snapshot", snapshot_completed_at: "2026-12-01", restart_snapshot: false })).toBe(false)
  })

  it("has a SQL twin with and without a table alias", () => {
    expect(streamingSql("j")).toContain("j.mode = 'cdc'")
    expect(streamingSql("")).not.toContain(".mode")
  })
})

describe("freeCapacity", () => {
  it("streaming CDC jobs do not use the snapshot slots (the queue keeps moving)", () => {
    // 8 CDC jobs used to fill WORKER_SLOTS=8 forever
    expect(freeCapacity(0, 8, 8, 16)).toEqual({ snapshot: true, cdc: true })
    expect(freeCapacity(8, 3, 8, 16)).toEqual({ snapshot: false, cdc: true })
    expect(freeCapacity(2, 16, 8, 16)).toEqual({ snapshot: true, cdc: false })
  })

  it("caps the total, also when jobs that finished their snapshot overflow the CDC side", () => {
    expect(freeCapacity(1, 2, 1, 2)).toEqual({ snapshot: false, cdc: false })
    expect(freeCapacity(0, 3, 1, 2)).toEqual({ snapshot: false, cdc: false })
    expect(freeCapacity(0, 2, 1, 2)).toEqual({ snapshot: true, cdc: false })
  })
})
