import { describe, expect, it } from "vitest"
import { commonTargetNamespace, matchesNewTablePatterns, pickNewTables } from "../../src/engine/new-tables.js"

describe("tabel baru saat CDC: kandidat", () => {
  const ns = new Set(["public"])
  it("tanpa pola: semua tabel di skema yang dipakai job", () => {
    expect(matchesNewTablePatterns("public.baru", [], ns)).toBe(true)
    expect(matchesNewTablePatterns("lain.baru", [], ns)).toBe(false)
  })
  it("pola tanpa titik hanya di skema job; dengan titik mencocokkan kunci penuh; tanpa beda huruf", () => {
    expect(matchesNewTablePatterns("public.order_2027", ["order_*"], ns)).toBe(true)
    expect(matchesNewTablePatterns("lain.order_2027", ["order_*"], ns)).toBe(false)
    expect(matchesNewTablePatterns("lain.order_2027", ["lain.order_*"], ns)).toBe(true)
    expect(matchesNewTablePatterns("PUBLIC.Order_1", ["public.order_?"], ns)).toBe(true)
    expect(matchesNewTablePatterns("public.orderx1", ["order_?"], ns)).toBe(false)
    // karakter regex di nama dianggap biasa
    expect(matchesNewTablePatterns("public.a+b", ["a+b"], ns)).toBe(true)
    expect(matchesNewTablePatterns("public.aab", ["a+b"], ns)).toBe(false)
  })
  it("baru = tidak di job, belum dilihat, cocok pola; namespace dengan titik (MongoDB db.koleksi)", () => {
    expect(pickNewTables({ listed: ["public.a", "public.b", "public.c", "public.c", "x.d"], inJob: ["public.a"], seen: ["public.b"], patterns: [] })).toEqual(["public.c"])
    expect(pickNewTables({ listed: ["shop.orders", "shop.v1.items"], inJob: ["shop.users"], seen: [], patterns: ["ord*"] })).toEqual(["shop.orders"])
    expect(pickNewTables({ listed: ["shop.orders", "shop.v1.items", "lain.x"], inJob: ["shop.users"], seen: [], patterns: [] })).toEqual(["shop.orders", "shop.v1.items"])
  })
  it("skema target terbanyak", () => {
    expect(commonTargetNamespace(["a", undefined, "b", "b"])).toBe("b")
    expect(commonTargetNamespace([undefined])).toBeUndefined()
  })
})
