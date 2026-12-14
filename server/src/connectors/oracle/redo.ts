/**
 * Minimal reader for LogMiner SQL_REDO statements. CDC re-reads changed rows from the table (AS OF SCN of the
 * commit), so only the WHERE clause of UPDATE/DELETE redo is parsed: it holds the key (supplemental logging of the
 * primary key) or, for tables without a key (supplemental logging ALL), the whole row before the change.
 *
 * Literal forms LogMiner writes:  'text' (quotes doubled), unquoted numbers, NULL ("COL" IS NULL),
 * HEXTORAW('0a1b'), TO_DATE('…', '…'), TO_TIMESTAMP('…'), TO_TIMESTAMP_TZ('…'), TO_YMINTERVAL('…'),
 * TO_DSINTERVAL('…'), UNISTR('\00e9…'), TO_BINARY_FLOAT/DOUBLE(…). Date/time texts follow the mining session's NLS
 * formats, which the connector sets to the canonical formats.
 */

export type RedoValue = string | null

export class RedoParseError extends Error {}

interface Cursor {
  s: string
  i: number
}

const isSpace = (ch: string) => ch === " " || ch === "\n" || ch === "\t" || ch === "\r"

function skipSpace(c: Cursor) {
  while (c.i < c.s.length && isSpace(c.s[c.i])) c.i++
}

function readQuoted(c: Cursor, q: "'" | '"'): string {
  if (c.s[c.i] !== q) throw new RedoParseError(`diharapkan ${q} di posisi ${c.i}`)
  c.i++
  let out = ""
  for (;;) {
    if (c.i >= c.s.length) throw new RedoParseError("teks tidak ditutup")
    const ch = c.s[c.i]
    if (ch === q) {
      if (c.s[c.i + 1] === q) {
        out += q
        c.i += 2
        continue
      }
      c.i++
      return out
    }
    out += ch
    c.i++
  }
}

function readWord(c: Cursor): string {
  const start = c.i
  while (c.i < c.s.length && /[A-Za-z0-9_$#.+\-]/.test(c.s[c.i])) c.i++
  return c.s.slice(start, c.i)
}

function decodeUnistr(s: string): string {
  return s.replace(/\\([0-9a-fA-F]{4})|\\\\/g, (m, hex: string | undefined) => (hex ? String.fromCharCode(parseInt(hex, 16)) : "\\"))
}

/** Reads one literal at the cursor; returns its text (null for NULL). */
function readValue(c: Cursor): RedoValue {
  skipSpace(c)
  const ch = c.s[c.i]
  if (ch === "'") return readQuoted(c, "'")
  const word = readWord(c)
  if (!word) throw new RedoParseError(`nilai tidak dikenal di posisi ${c.i}: ${c.s.slice(c.i, c.i + 20)}`)
  const upper = word.toUpperCase()
  if (upper === "NULL") return null
  skipSpace(c)
  if (c.s[c.i] !== "(") return word // bare number
  // function call: FN(arg1[, arg2 …]) — the first argument is the value
  c.i++
  const args: RedoValue[] = []
  for (;;) {
    skipSpace(c)
    if (c.s[c.i] === ")") {
      c.i++
      break
    }
    args.push(readValue(c))
    skipSpace(c)
    if (c.s[c.i] === ",") c.i++
  }
  const first = args[0] ?? null
  switch (upper) {
    case "HEXTORAW":
      return first === null ? null : first.toLowerCase()
    case "UNISTR":
      return first === null ? null : decodeUnistr(first)
    case "EMPTY_CLOB":
    case "EMPTY_BLOB":
      return ""
    default:
      // TO_DATE, TO_TIMESTAMP, TO_TIMESTAMP_TZ, TO_YMINTERVAL, TO_DSINTERVAL, TO_BINARY_FLOAT/DOUBLE, TO_NUMBER …
      return first
  }
}

/** Index of the keyword (outside quotes and quoted identifiers), case-insensitive, or -1. */
function findKeyword(s: string, keyword: string, from = 0): number {
  const kw = keyword.toLowerCase()
  let i = from
  while (i < s.length) {
    const ch = s[i]
    if (ch === "'" || ch === '"') {
      const c = { s, i }
      readQuoted(c, ch)
      i = c.i
      continue
    }
    if (
      s.slice(i, i + kw.length).toLowerCase() === kw &&
      (i === 0 || isSpace(s[i - 1]) || s[i - 1] === ")") &&
      (i + kw.length >= s.length || isSpace(s[i + kw.length]))
    ) {
      return i
    }
    i++
  }
  return -1
}

/**
 * Column values of the WHERE clause of an UPDATE/DELETE SQL_REDO: `"COL" = <literal>` and `"COL" IS NULL`,
 * joined by AND. ROWID is returned as the key "ROWID".
 */
export function parseRedoWhere(sql: string): Map<string, RedoValue> {
  const out = new Map<string, RedoValue>()
  const w = findKeyword(sql, "where")
  if (w < 0) return out
  const c: Cursor = { s: sql, i: w + 5 }
  for (;;) {
    skipSpace(c)
    if (c.i >= c.s.length || c.s[c.i] === ";") break
    let name: string
    if (c.s[c.i] === '"') name = readQuoted(c, '"')
    else name = readWord(c)
    if (!name) throw new RedoParseError(`nama kolom diharapkan di posisi ${c.i}`)
    skipSpace(c)
    if (c.s.slice(c.i, c.i + 2).toUpperCase() === "IS") {
      c.i += 2
      skipSpace(c)
      const nul = readWord(c)
      if (nul.toUpperCase() !== "NULL") throw new RedoParseError(`IS ${nul} tidak dikenal`)
      out.set(name, null)
    } else if (c.s[c.i] === "=") {
      c.i++
      out.set(name, readValue(c))
    } else {
      throw new RedoParseError(`operator tidak dikenal setelah ${name}: ${c.s.slice(c.i, c.i + 20)}`)
    }
    skipSpace(c)
    if (c.s.slice(c.i, c.i + 3).toLowerCase() === "and" && (c.i + 3 >= c.s.length || isSpace(c.s[c.i + 3]))) {
      c.i += 3
      continue
    }
    break
  }
  return out
}

/** Column values of an INSERT SQL_REDO: insert into "S"."T"("A","B") values ('1', NULL, …). */
export function parseRedoInsert(sql: string): Map<string, RedoValue> {
  const out = new Map<string, RedoValue>()
  const open = sql.indexOf("(", findKeyword(sql, "into") + 4)
  if (open < 0) return out
  const c: Cursor = { s: sql, i: open + 1 }
  const names: string[] = []
  for (;;) {
    skipSpace(c)
    if (c.s[c.i] === ")") {
      c.i++
      break
    }
    names.push(c.s[c.i] === '"' ? readQuoted(c, '"') : readWord(c))
    skipSpace(c)
    if (c.s[c.i] === ",") c.i++
  }
  const v = findKeyword(sql, "values", c.i)
  if (v < 0) return out
  c.i = sql.indexOf("(", v) + 1
  for (const name of names) {
    out.set(name, readValue(c))
    skipSpace(c)
    if (c.s[c.i] === ",") c.i++
  }
  return out
}

/** "truncate table "S"."T"" → { schema, table } (DDL redo), or null. */
export function parseTruncate(sql: string): { schema: string | null; table: string } | null {
  const m = /^\s*truncate\s+table\s+(?:"([^"]+)"|([A-Za-z0-9_$#]+))(?:\s*\.\s*(?:"([^"]+)"|([A-Za-z0-9_$#]+)))?/i.exec(sql)
  if (!m) return null
  const first = m[1] ?? m[2].toUpperCase()
  const second = m[3] ?? (m[4] ? m[4].toUpperCase() : undefined)
  return second ? { schema: first, table: second } : { schema: null, table: first }
}

/**
 * Decodes a column value in Oracle's internal format (LogMiner writes `"COL n" = HEXTORAW('…')` when the redo was
 * generated with an older table definition than the online catalog, e.g. rows changed just before an ALTER TABLE).
 * Returns text in the same form the session NLS formats produce, or undefined when the type is not decodable.
 */
export function decodeOracleInternal(hex: string, baseType: string): string | null | undefined {
  const b = Buffer.from(hex, "hex")
  if (!b.length) return null
  switch (baseType) {
    case "NUMBER":
    case "FLOAT":
      return decodeNumber(b)
    case "VARCHAR2":
    case "CHAR":
    case "VARCHAR":
    case "LONG":
      return b.toString("utf8")
    case "NVARCHAR2":
    case "NCHAR":
      return decodeUtf16be(b)
    case "RAW":
      return hex.toLowerCase()
    case "DATE":
      return decodeDate(b, false)
    case "TIMESTAMP":
      return decodeDate(b, true)
    case "TIMESTAMP WITH TIME ZONE":
      // stored in UTC (bytes 0-10), zone in bytes 11-12: the UTC instant is what matters
      return decodeDate(b.subarray(0, 11), true) + "+00:00"
    case "BINARY_DOUBLE":
      return String(decodeBinaryFloat(b, 8))
    case "BINARY_FLOAT":
      return String(decodeBinaryFloat(b, 4))
    default:
      return undefined
  }
}

function decodeUtf16be(b: Buffer): string {
  const swapped = Buffer.from(b)
  swapped.swap16()
  return swapped.toString("utf16le")
}

/** Oracle NUMBER: exponent byte + base-100 digits (negative numbers complemented, terminated by 102). */
export function decodeNumber(b: Buffer): string {
  if (b.length === 1 && b[0] === 0x80) return "0"
  const positive = (b[0] & 0x80) !== 0
  const exp = positive ? (b[0] & 0x7f) - 65 : (~b[0] & 0x7f) - 65
  const digits: number[] = []
  for (let i = 1; i < b.length; i++) {
    if (!positive && b[i] === 102) break
    digits.push(positive ? b[i] - 1 : 101 - b[i])
  }
  // value = sum d_i * 100^(exp - i)
  let intPart = ""
  let frac = ""
  for (let i = 0; i < digits.length; i++) {
    const pair = String(digits[i]).padStart(2, "0")
    const power = exp - i
    if (power >= 0) intPart += pair
    else frac += pair
  }
  if (exp - (digits.length - 1) > 0) intPart += "00".repeat(exp - (digits.length - 1))
  if (exp < -1) frac = "00".repeat(-exp - 1) + frac
  intPart = intPart.replace(/^0+(?=\d)/, "") || "0"
  frac = frac.replace(/0+$/, "")
  const body = frac ? `${intPart}.${frac}` : intPart
  return positive || body === "0" ? body : `-${body}`
}

function decodeDate(b: Buffer, fraction: boolean): string {
  const year = (b[0] - 100) * 100 + (b[1] - 100)
  const p = (n: number, w = 2) => String(n).padStart(w, "0")
  const base = `${p(year, 4)}-${p(b[2])}-${p(b[3])}T${p(b[4] - 1)}:${p(b[5] - 1)}:${p(b[6] - 1)}`
  if (!fraction) return base
  const nanos = b.length >= 11 ? b.readUInt32BE(7) : 0
  return `${base}.${p(Math.floor(nanos / 1000), 6)}`
}

function decodeBinaryFloat(b: Buffer, size: 4 | 8): number {
  const x = Buffer.from(b.subarray(0, size))
  if (x[0] & 0x80) x[0] &= 0x7f
  else for (let i = 0; i < size; i++) x[i] = ~x[i] & 0xff
  return size === 8 ? x.readDoubleBE(0) : x.readFloatBE(0)
}

/**
 * Maps positional redo (`"COL n"` with internal-format hex values, written by LogMiner for redo older than the
 * table's current definition) to column names and text values. `columns` are the table's columns in COLUMN_ID order;
 * this is exact as long as columns were only added since (positions of existing columns unchanged). Values of types
 * that cannot be decoded are left out, as if the column were absent from the redo.
 */
export function resolvePositional(values: Map<string, RedoValue>, columns: { name: string; sourceType?: string }[]): Map<string, RedoValue> {
  let positional = false
  for (const k of values.keys()) if (/^COL \d+$/.test(k)) positional = true
  if (!positional) return values
  const out = new Map<string, RedoValue>()
  for (const [k, v] of values) {
    const m = /^COL (\d+)$/.exec(k)
    if (!m) {
      out.set(k, v)
      continue
    }
    const col = columns[Number(m[1]) - 1]
    if (!col) continue
    if (v === null) {
      out.set(col.name, null)
      continue
    }
    const base = (col.sourceType ?? "").toUpperCase().replace(/\([^)]*\)/g, "").replace(/\s+/g, " ").trim()
    const decoded = /^[0-9a-f]*$/i.test(v) ? decodeOracleInternal(v, base) : v
    if (decoded !== undefined) out.set(col.name, decoded)
  }
  return out
}
