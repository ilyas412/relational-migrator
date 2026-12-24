// QA Q20: a job that completed with error rows showed a plain "Selesai" at 100%, and the note blamed the gap on
// statistics estimates.
import { describe, expect, it } from "vitest"
import { jobStatusText, snapshotDoneNote } from "../../../lib/format.js"

describe("job status text", () => {
  it("a completed job with open error rows says how many", () => {
    expect(jobStatusText("completed", 3000)).toBe("Selesai dengan 3.000 baris gagal")
    expect(jobStatusText("completed", 0)).toBe("Selesai")
    expect(jobStatusText("running", 5)).toBe("Berjalan")
  })
  it("the snapshot note names the error rows, not the statistics estimate", () => {
    expect(snapshotDoneNote(12)).toContain("12 baris gagal")
    expect(snapshotDoneNote(12)).toContain("bukan karena perkiraan statistik")
    expect(snapshotDoneNote(0)).toContain("perkiraan statistik")
  })
})
