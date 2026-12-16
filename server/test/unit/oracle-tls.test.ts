import { describe, expect, it } from "vitest"
import { connectString, explainTlsError, oracleConnectOptions } from "../../src/connectors/oracle/connector.js"

const cfg = (ssl?: "disable" | "require" | "verify") => ({ type: "oracle", host: "db.contoh", port: 2484, database: "PDB1", username: "U", password: "p", options: { ssl } }) as any

describe("Oracle TLS", () => {
  it("TCPS dipakai untuk require dan verify; require tidak mencocokkan nama host", () => {
    expect(connectString("h", 2484, "S", "verify")).toBe("tcps://h:2484/S")
    expect(connectString("h", 1521, "S", "disable")).toBe("h:1521/S")
    expect((oracleConnectOptions(cfg("require")) as any).sslServerDNMatch).toBe(false)
    expect((oracleConnectOptions(cfg("verify")) as any).sslServerDNMatch).toBeUndefined()
  })

  it("handshake TLS gagal dijelaskan (CA tepercaya, NODE_EXTRA_CA_CERTS), kode asli tetap di depan", () => {
    const raw = Object.assign(new Error("NJS-506: connection to host db.contoh port 2484 encountered TLS handshake failure."), { code: "NJS-506" })
    const e = explainTlsError(raw, cfg("require")) as Error & { code?: string }
    expect(e.message.startsWith("NJS-506")).toBe(true)
    expect(e.message).toContain("NODE_EXTRA_CA_CERTS")
    expect(e.message).not.toContain("mode verifikasi juga")
    expect(e.code).toBe("NJS-506")
    expect((explainTlsError(raw, cfg("verify")) as Error).message).toContain("nama host sama")
  })

  it("kesalahan lain dan koneksi tanpa TLS tidak diubah", () => {
    const other = new Error("ORA-01017: invalid credential")
    expect(explainTlsError(other, cfg("verify"))).toBe(other)
    const tls = new Error("NJS-505: unable to initiate TLS connection")
    expect(explainTlsError(tls, cfg("disable"))).toBe(tls)
  })
})
