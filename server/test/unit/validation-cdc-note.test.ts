// QA panduan: a full validation of a paused CDC job reported "25 tidak ada di target" for orders not applied yet, and
// the old note even advised pausing first. The Validation tab now warns when the job is paused or behind.
import { describe, expect, it } from "vitest"
import { cdcNote } from "../../../lib/format.js"

describe("validation note for CDC jobs", () => {
  it("warns on a paused job and does not advise pausing", () => {
    const n = cdcNote({ status: "paused", lagMs: null })!
    expect(n).toContain("dijeda")
    expect(n).toContain("selisih")
    expect(n).toContain("lag 0")
  })
  it("names the lag while behind", () => {
    expect(cdcNote({ status: "running", lagMs: 12_000 })).toMatch(/^Lag CDC 12 dtk: .*selisih/)
  })
  it("keeps a soft note at lag 0 and stays quiet otherwise", () => {
    for (const lagMs of [0, null]) expect(cdcNote({ status: "running", lagMs })).toMatch(/^CDC sedang berjalan/)
    expect(cdcNote(null)).toBeNull()
    expect(cdcNote({ status: "completed", lagMs: 0 })).toBeNull()
    expect(cdcNote({ status: "failed", lagMs: 5000 })).toBeNull()
  })
  it("never tells the user to pause for an exact result", () => {
    for (const s of ["paused", "running"] as const)
      for (const lagMs of [0, 5000]) expect(cdcNote({ status: s, lagMs }) ?? "").not.toMatch(/jeda job dulu/i)
  })
})
