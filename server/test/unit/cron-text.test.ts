// QA panduan #17: the job list showed the raw cron `0 2 * * *`; it now says the schedule in plain words.
import { describe, expect, it } from "vitest"
import { describeCron, scheduleText } from "../../../lib/format.js"

describe("cron in plain words", () => {
  it("names the common shapes", () => {
    expect(describeCron("0 2 * * *")).toBe("Setiap hari 02.00")
    expect(describeCron("0 6 * * 1-5")).toBe("Senin–Jumat 06.00")
    expect(describeCron("0 3 * * 0")).toBe("Setiap Minggu 03.00")
    expect(describeCron("0 3 * * 7")).toBe("Setiap Minggu 03.00")
    expect(describeCron("30 22 * * 1,3,5")).toBe("Setiap Senin, Rabu dan Jumat 22.30")
    expect(describeCron("0 8 * * 0,6")).toBe("Sabtu dan Minggu 08.00")
    expect(describeCron("0 8 * * 0-6")).toBe("Setiap hari 08.00")
    expect(describeCron("15 1 1 * *")).toBe("Setiap tanggal 1 01.15")
    expect(describeCron("0 * * * *")).toBe("Setiap jam")
    expect(describeCron("5 * * * *")).toBe("Setiap jam, menit ke-5")
    expect(describeCron("*/15 * * * *")).toBe("Setiap 15 menit")
    expect(describeCron("0 */6 * * *")).toBe("Setiap 6 jam")
    expect(describeCron("  0   2 * * *  ")).toBe("Setiap hari 02.00")
  })
  it("gives up on anything else, so the caller shows the expression", () => {
    for (const e of ["0 2 * 1 *", "0 2,14 * * *", "0 2 1 * 1", "0 2 * * MON", "0 25 * * *", "0 2 * * 5-1", "0 2 0 * *", "0 2 * *", "@daily"])
      expect(describeCron(e), e).toBeNull()
  })
  it("adds the next run in the schedule's zone, and falls back to the raw expression", () => {
    const next = "2026-12-23T19:00:00.000Z" // 02.00 Thursday in Asia/Jakarta
    expect(scheduleText("0 2 * * *", next, "Asia/Jakarta")).toMatch(/^Setiap hari 02\.00 · berikutnya Kam.*24 Des.*02\.00$/)
    expect(scheduleText("0 2,14 * * *", null, "Asia/Jakarta")).toBe("0 2,14 * * *")
  })
})
