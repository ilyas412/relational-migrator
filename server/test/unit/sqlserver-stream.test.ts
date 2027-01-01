import { EventEmitter } from "node:events"
import { describe, expect, it } from "vitest"
import type sql from "mssql"
import { streamRows } from "../../src/connectors/sqlserver/connector.js"

/** Request mssql tiruan: mencatat pause/resume/cancel; baris dan galat dipancarkan oleh tes. */
class FakeRequest extends EventEmitter {
  stream = false
  calls: string[] = []
  pause() {
    this.calls.push("pause")
  }
  resume() {
    this.calls.push("resume")
  }
  cancel() {
    this.calls.push("cancel")
  }
  query() {}
}

describe("streamRows", () => {
  it("tidak resume sesudah koneksi putus saat batch diproses (tedious crash)", async () => {
    const req = new FakeRequest()
    let release!: () => void
    const p = streamRows(req as unknown as sql.Request, "SELECT 1", 1, new AbortController().signal, () => new Promise<void>((r) => (release = r)))
    req.emit("row", { a: 1 })
    expect(req.calls).toEqual(["pause"])
    req.emit("error", Object.assign(new Error("socket hang up"), { code: "ESOCKET" }))
    await expect(p).rejects.toThrow("socket hang up")
    release()
    await new Promise((r) => setTimeout(r, 10))
    expect(req.calls).toEqual(["pause"])
  })

  it("tetap resume sesudah batch bila tidak ada galat", async () => {
    const req = new FakeRequest()
    const p = streamRows(req as unknown as sql.Request, "SELECT 1", 1, new AbortController().signal, async () => {})
    req.emit("row", { a: 1 })
    await new Promise((r) => setTimeout(r, 10))
    req.emit("done")
    await p
    expect(req.calls).toEqual(["pause", "resume"])
  })
})
