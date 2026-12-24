// QA Q12: the write watchdog cuts only writes whose server session waits for us, twice, with no reply in between.
import { describe, expect, it } from "vitest"
import type { Socket } from "node:net"
import { WriteWatchdog, type SessionState } from "../../src/connectors/write-watchdog.js"

function fakeSocket() {
  const s = { bytesRead: 0, destroyed: null as Error | null, destroy(e: Error) { s.destroyed = e } }
  return s
}
const old = () => {
  const realNow = Date.now
  Date.now = () => realNow() + 10 * 60_000 // every registered write is 10 minutes old
  return () => (Date.now = realNow)
}

describe("write watchdog", () => {
  it("cuts a write whose session waits for the client on two checks with no byte received", async () => {
    const w = new WriteWatchdog(async (ids) => new Map(ids.map((i) => [i, "waiting" as SessionState])))
    const s = fakeSocket()
    const end = w.begin(7, s as unknown as Socket)
    const restore = old()
    try {
      await w.check()
      expect(s.destroyed).toBeNull()
      await w.check()
      expect(s.destroyed?.message).toMatch(/Koneksi tulis ke target macet/)
      expect((s.destroyed as Error & { code?: string }).code).toBe("ETIMEDOUT")
    } finally {
      restore()
      end()
    }
  })

  it("leaves a session the server reports as executing, however long it runs", async () => {
    const w = new WriteWatchdog(async (ids) => new Map(ids.map((i) => [i, "busy" as SessionState])))
    const s = fakeSocket()
    const end = w.begin(7, s as unknown as Socket)
    const restore = old()
    try {
      for (let i = 0; i < 5; i++) await w.check()
      expect(s.destroyed).toBeNull()
    } finally {
      restore()
      end()
    }
  })

  it("a reply between checks (client between statements) starts the count again", async () => {
    const w = new WriteWatchdog(async (ids) => new Map(ids.map((i) => [i, "waiting" as SessionState])))
    const s = fakeSocket()
    const end = w.begin(7, s as unknown as Socket)
    const restore = old()
    try {
      await w.check()
      s.bytesRead += 100
      await w.check()
      expect(s.destroyed).toBeNull()
      await w.check()
      expect(s.destroyed).not.toBeNull()
    } finally {
      restore()
      end()
    }
  })

  it("does nothing for young writes or when the probe itself fails", async () => {
    let probed = 0
    const young = new WriteWatchdog(async () => (probed++, new Map()))
    const s = fakeSocket()
    const end = young.begin(7, s as unknown as Socket)
    await young.check()
    expect(probed).toBe(0)
    end()
    const failing = new WriteWatchdog(async () => Promise.reject(new Error("tidak terjangkau")))
    const s2 = fakeSocket()
    const end2 = failing.begin(8, s2 as unknown as Socket)
    const restore = old()
    try {
      await failing.check()
      await failing.check()
      expect(s2.destroyed).toBeNull()
    } finally {
      restore()
      end2()
    }
  })
})
