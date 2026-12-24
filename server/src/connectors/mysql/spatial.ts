// QA Q8: MySQL spatial values reached the target as "[object Object]" (mysql2 and zongji parse them into JS objects,
// and lose the SRID). They are now read as text: EWKT ("SRID=4326;POINT(106.8 -6.2)", or plain WKT for SRID 0),
// from MySQL's internal format (4-byte SRID + WKB). Coordinates in storage order (x y = longitude latitude).

export const SPATIAL_TYPES = new Set([
  "geometry", "point", "linestring", "polygon", "multipoint", "multilinestring", "multipolygon", "geometrycollection", "geomcollection",
])

const num = (v: number) => (Object.is(v, -0) ? "0" : String(v))

/** WKB (with byte-order marks) → WKT. */
export function wkbToWkt(buf: Buffer): string {
  let off = 0
  const geom = (): string => {
    const le = buf.readUInt8(off) === 1
    off += 1
    const u32 = () => {
      const v = le ? buf.readUInt32LE(off) : buf.readUInt32BE(off)
      off += 4
      return v
    }
    const f64 = () => {
      const v = le ? buf.readDoubleLE(off) : buf.readDoubleBE(off)
      off += 8
      return v
    }
    const pt = () => `${num(f64())} ${num(f64())}`
    const pts = () => {
      const n = u32()
      return Array.from({ length: n }, pt).join(", ")
    }
    const rings = () => {
      const n = u32()
      return Array.from({ length: n }, () => `(${pts()})`).join(", ")
    }
    const type = u32()
    const many = (kind: string, inner: () => string) => {
      const n = u32()
      if (!n) return `${kind} EMPTY`
      return `${kind}(${Array.from({ length: n }, inner).join(", ")})`
    }
    // the elements of a MULTI* carry their own header
    const strip = (prefix: string) => () => geom().slice(prefix.length)
    switch (type) {
      case 1:
        return `POINT(${pt()})`
      case 2: {
        const p = pts()
        return p ? `LINESTRING(${p})` : "LINESTRING EMPTY"
      }
      case 3: {
        const r = rings()
        return r ? `POLYGON(${r})` : "POLYGON EMPTY"
      }
      case 4:
        return many("MULTIPOINT", strip("POINT"))
      case 5:
        return many("MULTILINESTRING", strip("LINESTRING"))
      case 6:
        return many("MULTIPOLYGON", strip("POLYGON"))
      case 7:
        return many("GEOMETRYCOLLECTION", geom)
      default:
        throw new Error(`Tipe WKB ${type} tidak dikenal`)
    }
  }
  return geom()
}

/** MySQL internal geometry value (SRID + WKB) → EWKT text. */
export function mysqlGeometryToText(buf: Buffer | null): string | null {
  if (!buf || buf.length < 5) return null
  const srid = buf.readUInt32LE(0)
  const wkt = wkbToWkt(buf.subarray(4))
  return srid ? `SRID=${srid};${wkt}` : wkt
}
