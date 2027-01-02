// getSchemaFor menandai hanya galat introspect dari konektor sumber. Galat DB metadata, dekripsi, atau pembuatan
// konektor (konfigurasi) tidak ditandai, supaya rute draf tetap memberi 500 yang tercatat di log untuk itu.
import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  introspect: (async () => []) as () => Promise<unknown>,
  create: () => undefined as void,
  metaFail: false,
  connRow: { id: "c1", name: "s", type: "postgresql", host: "h", port: 1, database: "d", username: "u", password_enc: null, options: {} } as Record<string, unknown>,
}))

vi.mock("../../src/db/pool.js", () => ({
  pool: {
    query: async (sql: string) => {
      if (state.metaFail) throw new Error("connect ECONNREFUSED 127.0.0.1:5432")
      if (/FROM connections/.test(sql)) return { rows: [state.connRow] }
      if (/FROM schema_cache/.test(sql)) return { rows: [{ schema: [], refreshed_at: "t" }] }
      return { rows: [] }
    },
  },
}))
vi.mock("../../src/connectors/registry.js", async (orig) => {
  const actual = await orig<typeof import("../../src/connectors/registry.js")>()
  return {
    ...actual,
    createConnector: () => {
      state.create()
      return { introspect: () => state.introspect(), close: async () => {} }
    },
    withConnector: async (_cfg: unknown, fn: (c: unknown) => Promise<unknown>) => {
      state.create()
      return fn({ introspect: () => state.introspect(), close: async () => {} })
    },
  }
})

const { getSchemaFor } = await import("../../src/connections/repo.js")
const { isSourceReadError } = await import("../../src/connections/source-error.js")

const caught = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e)

describe("getSchemaFor: tanda galat sumber", () => {
  beforeEach(() => {
    state.introspect = async () => []
    state.create = () => {}
    state.metaFail = false
  })
  it("introspect gagal → ditandai", async () => {
    state.introspect = async () => { throw new Error("Cannot continue the execution because the session is in the kill state.") }
    expect(isSourceReadError(await caught(getSchemaFor("c1", ["dbo.t"])))).toBe(true)
  })
  it("DB metadata mati → tidak ditandai", async () => {
    state.metaFail = true
    const e = await caught(getSchemaFor("c1", ["dbo.t"]))
    expect(e).toBeInstanceOf(Error)
    expect(isSourceReadError(e)).toBe(false)
  })
  it("pembuatan konektor gagal (konfigurasi) → tidak ditandai", async () => {
    state.create = () => { throw new Error("Tipe database tidak dikenal") }
    const e = await caught(getSchemaFor("c1", ["dbo.t"]))
    expect(e).toBeInstanceOf(Error)
    expect(isSourceReadError(e)).toBe(false)
  })
})
