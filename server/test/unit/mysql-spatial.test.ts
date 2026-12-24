import { describe, expect, it } from "vitest"
import { mysqlGeometryToText, wkbToWkt } from "../../src/connectors/mysql/spatial.js"

const le = (parts: (number | [number, "u8" | "u32" | "f64"])[]) => {
  const bufs = parts.map((p) => {
    const [v, t] = Array.isArray(p) ? p : [p, "f64" as const]
    const b = Buffer.alloc(t === "u8" ? 1 : t === "u32" ? 4 : 8)
    if (t === "u8") b.writeUInt8(v)
    else if (t === "u32") b.writeUInt32LE(v)
    else b.writeDoubleLE(v)
    return b
  })
  return Buffer.concat(bufs)
}
const point = (x: number, y: number) => le([[1, "u8"], [1, "u32"], x, y])

describe("MySQL spatial values as text (QA Q8)", () => {
  it("point with SRID → EWKT; SRID 0 → WKT", () => {
    expect(mysqlGeometryToText(Buffer.concat([le([[4326, "u32"]]), point(106.8, -6.2)]))).toBe("SRID=4326;POINT(106.8 -6.2)")
    expect(mysqlGeometryToText(Buffer.concat([le([[0, "u32"]]), point(1, 2)]))).toBe("POINT(1 2)")
    expect(mysqlGeometryToText(null)).toBeNull()
  })
  it("polygon, multipoint and collection", () => {
    const poly = le([[1, "u8"], [3, "u32"], [1, "u32"], [4, "u32"], 0, 0, 1, 0, 1, 1, 0, 0])
    expect(wkbToWkt(poly)).toBe("POLYGON((0 0, 1 0, 1 1, 0 0))")
    const mp = Buffer.concat([le([[1, "u8"], [4, "u32"], [2, "u32"]]), point(1, 2), point(3, 4)])
    expect(wkbToWkt(mp)).toBe("MULTIPOINT((1 2), (3 4))")
    const gc = Buffer.concat([le([[1, "u8"], [7, "u32"], [2, "u32"]]), point(1, 2), poly])
    expect(wkbToWkt(gc)).toBe("GEOMETRYCOLLECTION(POINT(1 2), POLYGON((0 0, 1 0, 1 1, 0 0)))")
    expect(wkbToWkt(le([[1, "u8"], [7, "u32"], [0, "u32"]]))).toBe("GEOMETRYCOLLECTION EMPTY")
  })
})
