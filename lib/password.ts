/** Mirrors the server password policy so the form can explain problems before submitting. */
export function passwordHint(password: string): string | null {
  if (password.length < 10) return "Password minimal 10 karakter"
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password))
    return "Password harus berisi huruf dan angka"
  return null
}
