import { describe, expect, it } from "vitest"
import { threadsMissingStart } from "../../src/connectors/oracle/cdc.js"

const f = (thread: string, seq: number, first: number) => ({ thread, seq: BigInt(seq), first: BigInt(first) })

describe("Oracle: cakupan log per thread redo (RAC)", () => {
  it("satu instance: log yang mencakup titik awal = tidak ada celah", () => {
    expect(threadsMissingStart([f("1", 10, 900), f("1", 11, 1200)], 1000n)).toEqual([])
  })

  it("thread lain (instance kedua) kehilangan log awal: dilaporkan walaupun thread 1 utuh", () => {
    expect(threadsMissingStart([f("1", 10, 900), f("2", 7, 1100), f("2", 8, 1300)], 1000n)).toEqual(["2"])
  })

  it("thread yang baru mulai setelah titik awal (urutan 1, instance ditambahkan) bukan celah", () => {
    expect(threadsMissingStart([f("1", 10, 900), f("2", 1, 1500)], 1000n)).toEqual([])
  })

  it("log tepat mulai di titik awal sudah cukup", () => {
    expect(threadsMissingStart([f("1", 5, 1000), f("2", 3, 1000)], 1000n)).toEqual([])
  })
})
