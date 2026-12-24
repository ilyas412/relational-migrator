import { describe, expect, it } from "vitest"
import { foreignKeyLevels } from "../../src/engine/fk-order.js"

describe("foreign key levels (QA Q16)", () => {
  it("parents before children, independent tables together", () => {
    const r = foreignKeyLevels(["item", "order", "customer", "log"], [
      { child: "item", parent: "order" },
      { child: "order", parent: "customer" },
    ])
    expect(r.levels).toEqual([["customer", "log"], ["order"], ["item"]])
    expect(r.cycle).toEqual([])
  })
  it("a cycle is left over, the rest still ordered; self references and outside tables are ignored", () => {
    const r = foreignKeyLevels(["a", "b", "c", "d"], [
      { child: "a", parent: "b" },
      { child: "b", parent: "a" },
      { child: "c", parent: "c" },
      { child: "d", parent: "elsewhere" },
      { child: "c", parent: "d" },
    ])
    expect(r.levels).toEqual([["d"], ["c"]])
    expect(r.cycle).toEqual(["a", "b"])
  })
})
