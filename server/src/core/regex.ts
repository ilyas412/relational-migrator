import { createRequire } from "node:module"
import safe from "safe-regex2"

type RegexCtor = new (pattern: string, flags?: string) => RegExp

const require = createRequire(import.meta.url)
let RE2: RegexCtor | null = null
try {
  // RE2 matches in linear time, so no pattern (even a hostile one) can freeze the process.
  RE2 = require("re2") as RegexCtor
} catch {
  RE2 = null
}

/** True when the linear-time engine (RE2) is in use. */
export const REGEX_LINEAR = RE2 !== null

/** Longest input a fallback (backtracking) regex may run on; unlimited under RE2. */
const FALLBACK_INPUT_LIMIT = 2_000

/**
 * Compiles a user supplied regex. Throws a plain Error with a readable message when the pattern is invalid,
 * unsupported (RE2 has no backreferences or lookaround) or, without RE2, looks prone to catastrophic backtracking.
 */
export function compileRegex(pattern: string, flags: string): RegExp {
  if (RE2) {
    try {
      return new RE2(pattern, flags)
    } catch (err) {
      throw new Error(`${(err as Error).message} (backreference dan lookaround tidak didukung)`)
    }
  }
  const re = new RegExp(pattern, flags)
  if (!safe(re)) throw new Error("pola berisiko sangat lambat (backtracking berlebihan)")
  return re
}

/** Guards the fallback engine against long inputs. */
export function checkRegexInput(input: string): void {
  if (!RE2 && input.length > FALLBACK_INPUT_LIMIT) {
    throw new Error(`teks terlalu panjang untuk regex tanpa mesin RE2 (maks ${FALLBACK_INPUT_LIMIT} karakter)`)
  }
}
