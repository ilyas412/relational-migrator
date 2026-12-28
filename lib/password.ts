// Kata yang paling sering ditebak; sama dengan server/src/security/passwords.ts.
const COMMON = new Set([
  "password", "passwort", "qwerty", "qwertyuiop", "asdfgh", "asdfghjkl", "zxcvbn", "admin", "administrator", "root",
  "login", "letmein", "welcome", "iloveyou", "changeme", "monkey", "dragon", "sunshine", "master", "abc", "abcd",
  "abcde", "abcdef", "user", "test", "portage", "migrator", "katasandi", "sandi",
])

/** Mirrors the server password policy so the form can explain problems before submitting. */
export function passwordHint(password: string, who: { email?: string; name?: string } = {}): string | null {
  if (password.length < 10) return "Password minimal 10 karakter"
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password))
    return "Password harus berisi huruf dan angka"
  const lower = password.toLowerCase()
  if (COMMON.has(lower.replace(/^[^a-z]+|[^a-z]+$/g, ""))) return "Password terlalu umum, mudah ditebak"
  const parts = [who.email?.split("@")[0] ?? "", ...(who.name ?? "").split(/\s+/)]
  if (parts.some((p) => p.length >= 4 && lower.includes(p.toLowerCase())))
    return "Password tidak boleh memuat email atau nama"
  return null
}
