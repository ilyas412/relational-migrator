/**
 * Peran `viewer` tidak boleh melihat isi baris data nyata (keputusan pemilik, Fase 4): hanya struktur, jumlah, dan
 * status. Ditegakkan di API:
 *
 * - rute yang hanya berisi baris (contoh baris tabel, pratinjau pipeline) menjawab 403;
 * - rute campuran (error records, hasil validasi, log job, detail job) memberi versi tanpa nilai: payload dibuang,
 *   contoh nilai validasi dibuang, dan nilai yang dikutip di pesan galat disamarkan.
 *
 * Operator dan admin tidak berubah.
 */
import { forbidden } from "../http/errors.js"
import { hasRole, type SessionUser } from "../auth/sessions.js"

export const HIDDEN = "[nilai disembunyikan]"
export const VIEWER_ROWS_MESSAGE = "Peran viewer tidak boleh melihat isi baris data (contoh baris, pratinjau, nilai). Minta peran operator bila perlu."

export const canSeeRowValues = (user: SessionUser) => hasRole(user, "operator")

/** Untuk rute yang seluruh isinya baris data. */
export function assertCanSeeRowValues(user: SessionUser) {
  if (!canSeeRowValues(user)) throw forbidden(VIEWER_ROWS_MESSAGE)
}

// Kata sebelum tanda kutip yang menandai NAMA objek (bukan nilai); nama tetap terlihat supaya pesan berguna.
const IDENT_BEFORE = /(?:column|kolom|relation|table|tabel|constraint|index|indeks|key|schema|database|type|tipe|field|collection|koleksi|function|fungsi|sequence|role|user|for key|on table|in table|object|database)\s*$/i

/**
 * Samarkan nilai data yang dikutip di pesan galat dari database atau dari aplikasi sendiri. Upaya terbaik untuk pola
 * yang dikenal; nama tabel/kolom/constraint tetap.
 */
export function maskRowValues(text: string | null | undefined): string | null {
  if (text == null) return text ?? null
  let s = String(text)
  // PostgreSQL: Failing row contains (...). / Key (kolom)=(nilai) ...
  s = s.replace(/(Failing row contains )\((?:[^()]|\([^()]*\))*\)/gi, `$1(${HIDDEN})`)
  s = s.replace(/(Key \([^)]*\)=)\((?:[^()]|\([^()]*\))*\)/g, `$1(${HIDDEN})`)
  // SQL Server: The duplicate key value is (...). / Truncated value: '...'
  s = s.replace(/(duplicate key value is )\((?:[^()]|\([^()]*\))*\)/gi, `$1(${HIDDEN})`)
  // MongoDB: dup key: { ... }
  s = s.replace(/(dup key: )\{[^}]*\}/gi, `$1{ ${HIDDEN} }`)
  // Pesan konversi aplikasi (core/canonical.ts) yang memuat nilai tanpa kutip
  s = s.replace(/\b(Nilai )(?!")\S+( (?:di luar|tidak bisa|melebihi|bukan)\b)/g, `$1${HIDDEN}$2`)
  s = s.replace(/(Bukan bilangan bulat: )(?!")\S+/g, `$1${HIDDEN}`)
  // Nilai dalam kutip: "..." atau '...' (kecuali didahului kata yang menandai nama objek)
  s = s.replace(/(["'])((?:(?!\1)[^\\\n]|\\.)*)\1/g, (m, _q: string, _v: string, offset: number) => {
    const before = s.slice(Math.max(0, offset - 24), offset)
    return IDENT_BEFORE.test(before) ? m : `"${HIDDEN}"`
  })
  return s
}

/** Error record tanpa payload dan dengan pesan tersamar. */
export function redactErrorRecord<T extends { payload?: unknown; error?: string | null }>(r: T): T & { valuesHidden: true } {
  return { ...r, payload: null, error: maskRowValues(r.error ?? null), valuesHidden: true }
}

type ValidationExample = { key?: unknown; column?: string; expected?: unknown; actual?: unknown; problem?: string }
/** Hasil validasi tanpa kunci/nilai di contoh; jumlah, status, dan kolom yang berbeda tetap. */
export function redactValidationResults(results: unknown): unknown {
  if (!Array.isArray(results)) return results
  return results.map((r) => {
    if (!r || typeof r !== "object") return r
    const t = r as { examples?: ValidationExample[]; error?: string | null }
    return {
      ...t,
      error: t.error == null ? t.error : maskRowValues(t.error),
      examples: Array.isArray(t.examples)
        ? t.examples.map((e) => ({ column: e.column, problem: maskRowValues(e.problem ?? null) ?? undefined, key: e.key == null ? e.key : HIDDEN }))
        : t.examples,
      valuesHidden: true,
    }
  })
}

/** Log job: pesan dan detail berupa teks disamarkan; struktur detail lain (posisi CDC, jumlah) tetap. */
export function redactLog<T extends { message?: string; details?: unknown }>(l: T): T {
  return { ...l, message: maskRowValues(l.message ?? null) ?? "", details: redactDeepStrings(l.details) }
}

function redactDeepStrings(v: unknown, depth = 0): unknown {
  if (depth > 6 || v == null) return v
  if (typeof v === "string") return maskRowValues(v)
  if (Array.isArray(v)) return v.map((x) => redactDeepStrings(x, depth + 1))
  if (typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, redactDeepStrings(x, depth + 1)]))
  return v
}
