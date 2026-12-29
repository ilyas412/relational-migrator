// Limiter login/tes koneksi: entri kedaluwarsa disapu dan ukuran map dibatasi (kunci memuat nilai dari peminta).
import { afterEach, describe, expect, it, vi } from "vitest"
import { MAX_LIMITER_ENTRIES, limiterSize, loginBlocked, recordLoginFailure } from "../../src/auth/sessions.js"

afterEach(() => vi.useRealTimers())

describe("sapu limiter", () => {
  it("entri lebih dari 15 menit disapu saat kunci baru dicatat", () => {
    vi.useFakeTimers()
    const before = limiterSize()
    for (let i = 0; i < 50; i++) recordLoginFailure(`sapu-lama|${i}`)
    expect(limiterSize()).toBe(before + 50)
    vi.advanceTimersByTime(16 * 60_000)
    recordLoginFailure("sapu-baru")
    expect(limiterSize()).toBe(1)
  })

  it("ukuran tidak melebihi batas; kunci terbaru tetap dihitung", () => {
    for (let i = 0; i < MAX_LIMITER_ENTRIES + 500; i++) recordLoginFailure(`sapu-banjir|${i}`)
    expect(limiterSize()).toBeLessThanOrEqual(MAX_LIMITER_ENTRIES)
    const key = "sapu-terbaru"
    for (let i = 0; i < 5; i++) recordLoginFailure(key)
    expect(loginBlocked(key)).toBe(true)
  })
})
