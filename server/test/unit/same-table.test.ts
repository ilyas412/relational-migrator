// QA Q1: sameTableConflicts compares table identities (server + database + table), never host names.
import { describe, expect, it } from "vitest"
import { sameTableConflicts, sameTableMessage } from "../../src/engine/same-table.js"
import type { Connector } from "../../src/connectors/registry.js"

const fake = (type: string, ids: Record<string, string | null>) =>
  ({ type, tableIdentity: async (r: { namespace?: string; name: string }) => ids[`${r.namespace ?? "-"}.${r.name}`] ?? null }) as unknown as Connector

describe("sameTableConflicts", () => {
  it("finds a target plan that is a source table (also another table of the same pipeline)", async () => {
    const src = fake("postgresql", { "public.a": "pg:S:1:10", "public.b": "pg:S:1:11" })
    const tgt = fake("postgresql", { "public.a": "pg:S:1:10", "-.b": "pg:S:1:11", "-.c": null })
    const out = await sameTableConflicts(
      src,
      tgt,
      [{ key: "public.a", namespace: "public", name: "a" }, { key: "public.b", namespace: "public", name: "b" }],
      [{ id: "public.a", namespace: "public", name: "a" }, { id: "b", name: "b" }, { id: "c", name: "c" }]
    )
    expect(out).toEqual([{ source: "public.a", target: "public.a" }, { source: "public.b", target: "b" }])
    expect(sameTableMessage(out)).toMatch(/public\.a, public\.b\./)
  })

  it("same names on another server or database are fine", async () => {
    const src = fake("mysql", { "shop.t": "my:uuid-1:shop.t" })
    const tgt = fake("mysql", { "shop.t": "my:uuid-2:shop.t" })
    expect(await sameTableConflicts(src, tgt, [{ key: "shop.t", namespace: "shop", name: "t" }], [{ id: "shop.t", namespace: "shop", name: "t" }])).toEqual([])
  })

  it("different database types or connectors without identity are not compared", async () => {
    const pg = fake("postgresql", { "public.t": "x" })
    const my = fake("mysql", { "public.t": "x" })
    expect(await sameTableConflicts(pg, my, [{ key: "public.t", namespace: "public", name: "t" }], [{ id: "t", namespace: "public", name: "t" }])).toEqual([])
    const none = { type: "postgresql" } as unknown as Connector
    expect(await sameTableConflicts(pg, none, [{ key: "public.t", namespace: "public", name: "t" }], [{ id: "t", namespace: "public", name: "t" }])).toEqual([])
  })
})
