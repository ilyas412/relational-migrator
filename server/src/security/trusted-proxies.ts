import net from "node:net"

/**
 * RM_TRUSTED_PROXIES: daftar IP/CIDR proxy di mesin lain yang X-Forwarded-For-nya dipercaya, dipisah koma atau
 * spasi (mis. "10.0.0.5, 10.0.1.0/24, 2001:db8::/32"). Loopback (rm-web dan Nginx di mesin yang sama) selalu
 * dipercaya; kosong = hanya loopback. Format salah melempar galat (API menolak start) dengan pesan yang menyebut
 * entri yang salah.
 */
export function parseTrustedProxies(raw: string | undefined): string[] {
  const entries = (raw ?? "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
  const bad: string[] = []
  for (const e of entries) if (!validEntry(e)) bad.push(e)
  if (bad.length) {
    throw new Error(
      `RM_TRUSTED_PROXIES tidak valid: ${bad.map((b) => `"${b}"`).join(", ")}. Isi dengan alamat IP atau CIDR dipisah koma, mis. "10.0.0.5, 10.0.1.0/24"; kosongkan bila hanya proxy di mesin ini.`
    )
  }
  return ["loopback", ...entries]
}

function validEntry(e: string): boolean {
  const [addr, prefix, ...rest] = e.split("/")
  if (rest.length) return false
  const fam = net.isIP(addr)
  if (!fam) return false
  if (prefix === undefined) return true
  if (!/^\d{1,3}$/.test(prefix)) return false
  const p = Number(prefix)
  return p >= 0 && p <= (fam === 4 ? 32 : 128)
}
