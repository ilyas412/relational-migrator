import { describe, expect, it } from "vitest"
import { referencingTables } from "../../src/connectors/fk.js"
import type { TargetTablePlan } from "../../src/connectors/types.js"

const plan = (id: string, name: string, namespace?: string) => ({ id, name, namespace }) as TargetTablePlan

describe("referencingTables", () => {
  it("menemukan FK dari tabel di luar job, mengabaikan FK ke diri sendiri dan ke tabel lain", () => {
    const plans = [plan("b", "b"), plan("c", "C", "lain")]
    const rows = [
      { cs: "public", ct: "anak", ps: "public", pt: "b" }, // outside the job
      { cs: "public", ct: "b", ps: "public", pt: "b" }, // self reference
      { cs: "public", ct: "x", ps: "public", pt: "a" }, // another parent
      { cs: "LAIN", ct: "D", ps: "LAIN", pt: "c" }, // case differs
      { cs: "skema2", ct: "anak", ps: "skema2", pt: "b" }, // same name, other schema
    ]
    expect(referencingTables(rows, plans, "public")).toEqual([
      { parent: "b", child: "public.anak" },
      { parent: "c", child: "LAIN.D" },
    ])
  })
})
