import crypto from "node:crypto"
import { promisify } from "node:util"

const scrypt = promisify(crypto.scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions
) => Promise<Buffer>

const PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const KEYLEN = 64

/**
 * A valid scrypt hash of a random secret nobody knows: verifying against it when an email does not exist takes the
 * same time as a wrong password (no account enumeration by timing) and never succeeds.
 */
export const DUMMY_HASH = [
  "scrypt", 16384, 8, 1,
  crypto.randomBytes(16).toString("base64"),
  crypto.scryptSync(crypto.randomBytes(32), crypto.randomBytes(16), 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString("base64"),
].join("$")

/** Hash format: scrypt$N$r$p$salt$hash (base64). */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16)
  const hash = await scrypt(password, salt, KEYLEN, PARAMS)
  return ["scrypt", PARAMS.N, PARAMS.r, PARAMS.p, salt.toString("base64"), hash.toString("base64")].join("$")
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$")
  if (parts.length !== 6 || parts[0] !== "scrypt") return false
  const [, n, r, p, saltB64, hashB64] = parts
  const expected = Buffer.from(hashB64, "base64")
  const actual = await scrypt(password, Buffer.from(saltB64, "base64"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: PARAMS.maxmem,
  })
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

// Kata yang paling sering ditebak; dicocokkan setelah angka/simbol di depan dan belakang dibuang ("Password2026!" → "password").
const COMMON = new Set([
  "password", "passwort", "qwerty", "qwertyuiop", "asdfgh", "asdfghjkl", "zxcvbn", "admin", "administrator", "root",
  "login", "letmein", "welcome", "iloveyou", "changeme", "monkey", "dragon", "sunshine", "master", "abc", "abcd",
  "abcde", "abcdef", "user", "test", "portage", "migrator", "katasandi", "sandi",
])

/**
 * Password policy used for user accounts (mirrored in lib/password.ts). `who` is the account the password is for:
 * a password containing its email name or a word of its name is refused. Returns an error message or null.
 */
export function passwordProblem(password: string, who: { email?: string; name?: string } = {}): string | null {
  if (password.length < 10) return "Password minimal 10 karakter"
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) return "Password harus berisi huruf dan angka"
  const lower = password.toLowerCase()
  if (COMMON.has(lower.replace(/^[^a-z]+|[^a-z]+$/g, ""))) return "Password terlalu umum, mudah ditebak"
  const parts = [who.email?.split("@")[0] ?? "", ...(who.name ?? "").split(/\s+/)]
  if (parts.some((p) => p.length >= 4 && lower.includes(p.toLowerCase()))) return "Password tidak boleh memuat email atau nama"
  return null
}
