import type { TargetTablePlan } from "../types.js"

/**
 * Keeping a MySQL target table under the two row-size limits, so CREATE TABLE does not fail.
 *
 * Columns are mapped one by one (a PostgreSQL varchar(50) becomes VARCHAR(50)), but the limits apply to the
 * whole row, and utf8mb4 counts 4 bytes per character:
 * - InnoDB (strict mode, DYNAMIC rows, 16 KB pages): "Row size too large (> 8126)". A variable-length column of at
 *   most 255 bytes is always stored in the row, so 50 × VARCHAR(50) (200 bytes each) already exceeds it. Longer
 *   columns and TEXT/BLOB/JSON can move off-page and count about 40 bytes.
 * - the server: 65,535 bytes for all columns except TEXT/BLOB/JSON (2 × VARCHAR(10000) exceeds it).
 * Stress test T3c (200 columns, 50 × varchar(50), PG → MySQL) failed with the first one.
 *
 * The fix turns the widest VARCHAR/VARBINARY columns that are not part of the key or an index into TEXT/BLOB until
 * the row fits. The values stay the same (TEXT holds what VARCHAR held); only the length check moves to the source.
 */

/** InnoDB limit for 16 KB pages; kept with a margin because the accounting below is an estimate. */
export const INNODB_ROW_LIMIT = 8126
const INNODB_TARGET = 7900
export const SERVER_ROW_LIMIT = 65535
const SERVER_TARGET = 65000

/** Bytes of a variable-length column that may move off-page but always keeps this much in the row (DYNAMIC). */
const OFF_PAGE_LOCAL = 40
const BYTES_PER_CHAR = 4 // utf8mb4 (createSql uses DEFAULT CHARSET=utf8mb4)

interface ColumnSize {
  /** Worst-case bytes in the InnoDB record. */
  innodb: number
  /** Bytes counted against the server's 65,535 limit. */
  server: number
}

const DEC_LEFTOVER = [0, 1, 1, 2, 2, 3, 3, 4, 4, 4]
function decimalBytes(digits: number): number {
  return Math.floor(digits / 9) * 4 + DEC_LEFTOVER[digits % 9]
}

function fsp(nt: string): number {
  const m = /\((\d+)\)/.exec(nt)
  return m ? Math.ceil(Number(m[1]) / 2) : 0
}

/** Variable-length column of at most `max` bytes. */
function variable(max: number): ColumnSize {
  const lenBytes = max > 255 ? 2 : 1
  return { innodb: (max > 255 ? Math.min(max, OFF_PAGE_LOCAL) : max) + lenBytes, server: max + lenBytes }
}

/** Size of one column, from its MySQL native type. */
export function mysqlColumnSize(nativeType: string): ColumnSize {
  const nt = nativeType.trim().toUpperCase()
  const n = Number(/\((\d+)/.exec(nt)?.[1] ?? 0)
  if (/^(TINY|MEDIUM|LONG)?(TEXT|BLOB)\b|^JSON\b|^GEOMETRY\b/.test(nt)) return { innodb: OFF_PAGE_LOCAL + 2, server: 12 }
  if (/^VARCHAR\b/.test(nt)) return variable(n * BYTES_PER_CHAR)
  if (/^VARBINARY\b/.test(nt)) return variable(n)
  // CHAR with a multi-byte charset is stored with a variable length in InnoDB
  if (/^CHAR\b/.test(nt)) return variable(Math.max(1, n) * BYTES_PER_CHAR)
  if (/^BINARY\b/.test(nt)) return { innodb: Math.max(1, n), server: Math.max(1, n) }
  const fixed = (b: number): ColumnSize => ({ innodb: b, server: b })
  if (/^TINYINT\b|^BOOL/.test(nt)) return fixed(1)
  if (/^SMALLINT\b|^YEAR\b/.test(nt)) return fixed(2)
  if (/^MEDIUMINT\b/.test(nt)) return fixed(3)
  if (/^INT(EGER)?\b/.test(nt)) return fixed(4)
  if (/^BIGINT\b/.test(nt)) return fixed(8)
  if (/^FLOAT\b/.test(nt)) return fixed(4)
  if (/^(DOUBLE|REAL)\b/.test(nt)) return fixed(8)
  if (/^(DECIMAL|NUMERIC)\b/.test(nt)) {
    const m = /\((\d+)\s*(?:,\s*(\d+))?\)/.exec(nt)
    const p = m ? Number(m[1]) : 10
    const s = m?.[2] ? Number(m[2]) : 0
    return fixed(decimalBytes(p - s) + decimalBytes(s))
  }
  if (/^DATE\b/.test(nt)) return fixed(3)
  if (/^TIME\b/.test(nt)) return fixed(3 + fsp(nt))
  if (/^DATETIME\b/.test(nt)) return fixed(5 + fsp(nt))
  if (/^TIMESTAMP\b/.test(nt)) return fixed(4 + fsp(nt))
  if (/^BIT\b/.test(nt)) return fixed(Math.ceil(Math.max(1, n) / 8))
  return fixed(8)
}

/** Estimated row size of a table under both limits. */
export function mysqlRowSize(plan: Pick<TargetTablePlan, "columns" | "primaryKey">): ColumnSize {
  const nullable = plan.columns.filter((c) => c.nullable).length
  // record header, null bitmap, hidden DB_TRX_ID + DB_ROLL_PTR (+ DB_ROW_ID without a primary key)
  let innodb = 5 + Math.ceil(nullable / 8) + 13 + (plan.primaryKey.length ? 0 : 6)
  let server = Math.ceil(nullable / 8)
  for (const c of plan.columns) {
    const s = mysqlColumnSize(c.nativeType)
    innodb += s.innodb
    server += s.server
  }
  return { innodb, server }
}

/** TEXT/BLOB type that holds every value of a VARCHAR/VARBINARY column. */
function offPageType(nativeType: string): string | null {
  const nt = nativeType.trim().toUpperCase()
  const n = Number(/\((\d+)/.exec(nt)?.[1] ?? 0)
  if (/^VARCHAR\b/.test(nt)) return n * BYTES_PER_CHAR <= 65535 ? "TEXT" : "MEDIUMTEXT"
  if (/^VARBINARY\b/.test(nt)) return n <= 65535 ? "BLOB" : "MEDIUMBLOB"
  return null
}

/**
 * Changes VARCHAR/VARBINARY columns into TEXT/BLOB (widest first) until the row fits both limits. Columns in
 * `keep` (primary key, indexed fields, types chosen by the user) are never changed: TEXT cannot be a key without a
 * prefix. Returns the warnings to show on the plan (empty when nothing had to change).
 */
export function fitMysqlRow(plan: TargetTablePlan, keep: Set<string>): string[] {
  const warnings: string[] = []
  const locked = new Set([...keep, ...plan.primaryKey, ...plan.indexes.flatMap((i) => i.fields)])
  const changed: string[] = []
  for (;;) {
    const size = mysqlRowSize(plan)
    const overInnodb = size.innodb > INNODB_TARGET
    const overServer = size.server > SERVER_TARGET
    if (!overInnodb && !overServer) break
    // the candidate that frees the most bytes for the limit that is exceeded
    let best: { i: number; gain: number; to: string } | null = null
    plan.columns.forEach((c, i) => {
      if (locked.has(c.name)) return
      const to = offPageType(c.nativeType)
      if (!to) return
      const before = mysqlColumnSize(c.nativeType)
      const after = mysqlColumnSize(to)
      const gain = overInnodb ? before.innodb - after.innodb : before.server - after.server
      if (gain > 0 && (!best || gain > best.gain)) best = { i, gain, to }
    })
    if (!best) {
      warnings.push(
        `Perkiraan ukuran baris di MySQL (±${size.innodb.toLocaleString("id-ID")} byte InnoDB, ` +
          `±${size.server.toLocaleString("id-ID")} byte di luar TEXT/BLOB) masih melewati batas ` +
          `(${INNODB_ROW_LIMIT.toLocaleString("id-ID")} / ${SERVER_ROW_LIMIT.toLocaleString("id-ID")} byte) dan tidak ada kolom yang bisa dipindah ke TEXT. ` +
          `Pembuatan tabel kemungkinan gagal dengan "Row size too large"; kurangi kolom atau pilih tipe target secara manual.`
      )
      break
    }
    const { i, to } = best as { i: number; gain: number; to: string }
    const col = plan.columns[i]
    changed.push(`${col.name} (${col.nativeType} → ${to})`)
    plan.columns[i] = { ...col, nativeType: to }
  }
  if (changed.length) {
    warnings.unshift(
      `Baris tabel ini terlalu besar untuk MySQL (batas ${INNODB_ROW_LIMIT.toLocaleString("id-ID")} byte InnoDB / ` +
        `${SERVER_ROW_LIMIT.toLocaleString("id-ID")} byte, utf8mb4 = 4 byte per karakter). ` +
        `${changed.length} kolom dibuat sebagai TEXT/BLOB agar tabel bisa dibuat; nilainya tidak berubah, ` +
        `tetapi panjang maksimum tidak lagi dibatasi di target: ${changed.join(", ")}.`
    )
  }
  return warnings
}
