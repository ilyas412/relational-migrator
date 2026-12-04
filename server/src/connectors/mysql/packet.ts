/**
 * Keeping MySQL statements under max_allowed_packet.
 *
 * mysql2's query() inlines the parameters into the SQL text on the client, so one multi-row INSERT carries every
 * value of its rows. When the text exceeds the server's max_allowed_packet the server drops the connection and
 * the client sees `write EPIPE` / ECONNRESET, which counts as a temporary network fault: the job retried the same
 * oversized batch until it gave up, without writing a single row (stress test T3c, PG → MySQL with 1 MB rows).
 */

/** Room kept for the protocol header and the estimate's inaccuracy. */
const PACKET_HEADROOM = 0.9
/** MySQL refuses values below 1 KB; it is only a floor against a bogus answer. */
const MIN_PACKET = 1024

/** Characters the driver escapes with a backslash (each becomes two bytes). */
// eslint-disable-next-line no-control-regex
const ESCAPED = /[\0\b\t\n\r\x1a"'\\]/g

/** Upper bound of the bytes a parameter takes once the driver has inlined it into the SQL text. */
export function inlinedParamBytes(v: unknown): number {
  if (v === null || v === undefined) return 4 // NULL
  if (typeof v === "string") {
    const escapes = v.length > 0 ? (v.match(ESCAPED)?.length ?? 0) : 0
    return Buffer.byteLength(v, "utf8") + escapes + 2 // quotes
  }
  if (Buffer.isBuffer(v)) return v.length * 2 + 3 // X'..'
  if (v instanceof Date) return 32
  return String(v).length + 2
}

/** Bytes a statement may take for its values, given the fixed SQL around them. */
export function statementBudget(maxAllowedPacket: number, fixedSqlBytes: number): number {
  return Math.floor(Math.max(MIN_PACKET, maxAllowedPacket) * PACKET_HEADROOM) - fixedSqlBytes
}

export class PacketTooLargeError extends Error {
  constructor(
    readonly rowBytes: number,
    readonly maxAllowedPacket: number
  ) {
    super(
      `Satu baris (±${formatBytes(rowBytes)} setelah dikirim sebagai SQL) melebihi max_allowed_packet MySQL target ` +
        `(${formatBytes(maxAllowedPacket)}). Naikkan max_allowed_packet di server target (mis. SET GLOBAL max_allowed_packet = 1073741824), lalu klik "Lanjutkan" atau ulangi baris ini.`
    )
    this.name = "PacketTooLargeError"
  }
}

/**
 * Splits rows into consecutive groups that each fit in `budget` bytes and hold at most `maxRows` rows (order kept).
 * A row that does not fit even alone raises PacketTooLargeError (never sent: the server would drop the connection).
 */
export function splitByPacket<T>(rows: T[], rowBytes: (r: T) => number, budget: number, maxRows: number, maxAllowedPacket: number): T[][] {
  const groups: T[][] = []
  let cur: T[] = []
  let bytes = 0
  for (const r of rows) {
    const b = rowBytes(r)
    if (b > budget) throw new PacketTooLargeError(b, maxAllowedPacket)
    if (cur.length && (bytes + b > budget || cur.length >= maxRows)) {
      groups.push(cur)
      cur = []
      bytes = 0
    }
    cur.push(r)
    bytes += b
  }
  if (cur.length) groups.push(cur)
  return groups
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} byte`
}
