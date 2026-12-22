// Audit keamanan Fase 3 (laporan/keamanan/LAPORAN.md): blokir tujuan notifikasi internal (SSRF), kredensial di
// connection string, dan kunci pembatas percobaan login.
import { afterEach, describe, expect, it } from "vitest"
import { assertPublicHost, isBlockedAddress } from "../../src/security/destinations.js"
import { liftUriCredentials, redactUri } from "../../src/connections/repo.js"
import { MAX_ACCOUNT_FAILURES, loginBlocked, loginKeys, recordLoginFailure } from "../../src/auth/sessions.js"
import { DUMMY_HASH, verifyPassword } from "../../src/security/passwords.js"
import http from "node:http"
import Fastify from "fastify"
import { TRUST_PROXY } from "../../src/http/server.js"
import { PermanentError, sendToChannel } from "../../src/notifications/channels.js"
import { parseTrustedProxies } from "../../src/security/trusted-proxies.js"
import { execFileSync } from "node:child_process"
import path from "node:path"

describe("tujuan notifikasi internal (SSRF)", () => {
  afterEach(() => {
    delete process.env.RM_NOTIFY_ALLOW_PRIVATE
  })

  it("alamat loopback, privat, link-local, metadata cloud, dan IPv6 lokal diblokir", () => {
    for (const a of ["127.0.0.1", "127.8.9.1", "10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.0.62", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "224.0.0.1"]) {
      expect(isBlockedAddress(a), a).toBe(true)
    }
  })

  it("alamat publik tidak diblokir", () => {
    for (const a of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) expect(isBlockedAddress(a), a).toBe(false)
  })

  it("nama host yang menunjuk ke loopback ditolak, dengan saran variabel lingkungan", async () => {
    await expect(assertPublicHost("localhost")).rejects.toThrow(/RM_NOTIFY_ALLOW_PRIVATE/)
    await expect(assertPublicHost("[::1]")).rejects.toThrow(/internal/)
    await expect(assertPublicHost("169.254.169.254")).rejects.toThrow(/169\.254\.169\.254/)
  })

  it("pengiriman webhook ke 127.0.0.1 gagal permanen dan permintaannya tidak pernah sampai", async () => {
    let hits = 0
    const recv = http.createServer((_req, res) => {
      hits++
      res.end("isi halaman internal")
    })
    await new Promise<void>((r) => recv.listen(0, "127.0.0.1", r))
    const port = (recv.address() as { port: number }).port
    const m = { eventId: null, kind: "job.failed", severity: "error", title: "uji", body: "uji", link: null, jobId: null, createdAt: new Date().toISOString() } as any
    try {
      const err = await sendToChannel({ type: "webhook", config: { url: `http://127.0.0.1:${port}/hook`, format: "json" }, secret: {} }, m).catch((e) => e)
      expect(err).toBeInstanceOf(PermanentError)
      expect(String(err.message)).toMatch(/internal/)
      expect(hits).toBe(0)
    } finally {
      recv.close()
    }
  })

  it("RM_NOTIFY_ALLOW_PRIVATE=1 mematikan blokir untuk instalasi internal", async () => {
    process.env.RM_NOTIFY_ALLOW_PRIVATE = "1"
    await expect(assertPublicHost("127.0.0.1")).resolves.toBeUndefined()
  })
})

describe("kredensial di connection string MongoDB", () => {
  it("user dan password dipindah ke kolom koneksi; connection string tidak lagi memuatnya", () => {
    const out = liftUriCredentials({ username: null, password: null, options: { uri: "mongodb+srv://app:Rah%40sia:1@cluster0.example.net/?retryWrites=true" } })
    expect(out.username).toBe("app")
    expect(out.password).toBe("Rah@sia:1")
    expect(out.options.uri).toBe("mongodb+srv://cluster0.example.net/?retryWrites=true")
  })

  it("isian form username/password yang diisi menang atas isi connection string", () => {
    const out = liftUriCredentials({ username: "form", password: "dariform", options: { uri: "mongodb://uri:darimana@h1:27017,h2:27017/db" } })
    expect(out).toMatchObject({ username: "form", password: "dariform", options: { uri: "mongodb://h1:27017,h2:27017/db" } })
  })

  it("connection string tanpa kredensial tidak berubah", () => {
    const body = { username: "u", password: null, options: { uri: "mongodb://h:27017/?replicaSet=rs0" } }
    expect(liftUriCredentials(body)).toBe(body)
  })

  it("respons API menyamarkan password yang masih tersimpan di connection string", () => {
    expect(redactUri("mongodb://app:PenandaRahasia123@h:27017/db")).toBe("mongodb://app:***@h:27017/db")
    expect(redactUri("mongodb://h:27017/db")).toBe("mongodb://h:27017/db")
  })
})

describe("pembatas percobaan login", () => {
  it("batas per akun berlaku walau IP berganti", () => {
    const email = `brute-${Date.now()}@contoh.id`
    for (let i = 0; i < MAX_ACCOUNT_FAILURES; i++) {
      const k = loginKeys(`203.0.113.${i}`, email)
      expect(loginBlocked(k.pair)).toBe(false)
      recordLoginFailure(k.pair)
      recordLoginFailure(k.account)
    }
    const fresh = loginKeys("198.51.100.7", email)
    expect(loginBlocked(fresh.pair)).toBe(false)
    expect(loginBlocked(fresh.account, MAX_ACCOUNT_FAILURES)).toBe(true)
  })

  it("hash pengganti untuk email tak dikenal tidak pernah cocok", async () => {
    expect(await verifyPassword("", DUMMY_HASH)).toBe(false)
    expect(await verifyPassword("rahasia12345", DUMMY_HASH)).toBe(false)
  })
})

describe("IP klien untuk pembatas login (X-Forwarded-For)", () => {
  const ipOf = async (remoteAddress: string, xff?: string) => {
    const app = Fastify({ trustProxy: TRUST_PROXY })
    app.get("/ip", async (req) => ({ ip: req.ip }))
    const r = await app.inject({ method: "GET", url: "/ip", remoteAddress, headers: xff ? { "x-forwarded-for": xff } : {} })
    await app.close()
    return r.json().ip as string
  }

  it("klien langsung dari luar tidak bisa memilih IP lewat X-Forwarded-For", async () => {
    expect(await ipOf("203.0.113.7", "1.2.3.4")).toBe("203.0.113.7")
  })

  it("lewat proxy lokal (Next.js/Nginx) yang dipakai alamat yang ditambahkan proxy, bukan sisipan klien", async () => {
    // Nginx menambahkan IP asli (203.0.113.7) di belakang header palsu klien; Next.js menambahkan 127.0.0.1
    expect(await ipOf("127.0.0.1", "1.2.3.4, 203.0.113.7, 127.0.0.1")).toBe("203.0.113.7")
  })
})


describe("injeksi lewat nama tabel/kolom", () => {
  it("tiap konektor SQL meng-escape karakter kutipnya sendiri; Oracle menolak kutip ganda", async () => {
    const { quoteIdent } = await import("../../src/connectors/postgres/types.js")
    const { quoteId } = await import("../../src/connectors/mysql/types.js")
    const { quoteMs } = await import("../../src/connectors/sqlserver/types.js")
    const { quoteOra } = await import("../../src/connectors/oracle/types.js")
    expect(quoteIdent(`aneh"; DROP TABLE pelanggan; --`)).toBe(`"aneh""; DROP TABLE pelanggan; --"`)
    expect(quoteId("aneh`; DROP TABLE pelanggan; --")).toBe("`aneh``; DROP TABLE pelanggan; --`")
    expect(quoteMs("aneh]; DROP TABLE pelanggan; --")).toBe("[aneh]]; DROP TABLE pelanggan; --]")
    expect(() => quoteOra(`aneh"; DROP TABLE pelanggan; --`)).toThrow(/kutip ganda/)
    expect(quoteOra("aneh'; DROP TABLE pelanggan; --")).toBe(`"aneh'; DROP TABLE pelanggan; --"`)
  })
})

describe("RM_TRUSTED_PROXIES: proxy di mesin lain", () => {
  const ipVia = async (trust: string[], remoteAddress: string, xff?: string) => {
    const app = Fastify({ trustProxy: trust })
    app.get("/ip", async (req) => ({ ip: req.ip }))
    const r = await app.inject({ method: "GET", url: "/ip", remoteAddress, headers: xff ? { "x-forwarded-for": xff } : {} })
    await app.close()
    return r.json().ip as string
  }

  it("kosong = hanya loopback, seperti sebelumnya", () => {
    expect(parseTrustedProxies(undefined)).toEqual(["loopback"])
    expect(parseTrustedProxies("  ")).toEqual(["loopback"])
  })

  it("IP dan CIDR (IPv4/IPv6) diterima, dipisah koma atau spasi", () => {
    expect(parseTrustedProxies("10.0.0.5, 10.0.1.0/24 2001:db8::/32")).toEqual(["loopback", "10.0.0.5", "10.0.1.0/24", "2001:db8::/32"])
  })

  it("format salah ditolak dengan pesan yang menyebut entrinya", () => {
    for (const bad of ["10.0.0.300", "10.0.0.0/33", "proxy.lokal", "10.0.0.1/24/1", "2001:db8::/129", "10.0.0.0/abc"]) {
      expect(() => parseTrustedProxies(`10.0.0.5,${bad}`), bad).toThrow(new RegExp(`RM_TRUSTED_PROXIES tidak valid: "${bad.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}"`))
    }
  })

  it("peminta di luar daftar tidak bisa memalsukan IP lewat X-Forwarded-For", async () => {
    const trust = parseTrustedProxies("10.0.0.5")
    expect(await ipVia(trust, "10.0.0.6", "1.2.3.4")).toBe("10.0.0.6")
    expect(await ipVia(trust, "203.0.113.7", "1.2.3.4")).toBe("203.0.113.7")
  })

  it("peminta di dalam daftar (IP atau CIDR) dipercaya: IP klien dari header", async () => {
    expect(await ipVia(parseTrustedProxies("10.0.0.5"), "10.0.0.5", "198.51.100.20")).toBe("198.51.100.20")
    expect(await ipVia(parseTrustedProxies("10.0.1.0/24"), "10.0.1.77", "198.51.100.21")).toBe("198.51.100.21")
  })

  it("rantai: klien palsu → proxy jauh tepercaya → rm-web lokal: yang dipakai IP yang ditambahkan proxy jauh", async () => {
    // klien mengaku 1.2.3.4, proxy jauh 10.0.0.5 menambahkan IP asli 198.51.100.30, Next.js lokal meneruskan dari 10.0.0.5
    expect(await ipVia(parseTrustedProxies("10.0.0.5"), "127.0.0.1", "1.2.3.4, 198.51.100.30, 10.0.0.5")).toBe("198.51.100.30")
    // tanpa daftar, alamat proxy jauh yang tercatat (perilaku lama)
    expect(await ipVia(parseTrustedProxies(""), "127.0.0.1", "1.2.3.4, 198.51.100.30, 10.0.0.5")).toBe("10.0.0.5")
  })

  it("API menolak start bila formatnya salah, dengan pesan jelas", () => {
    let out = ""
    let code = 0
    try {
      execFileSync(process.execPath, ["--import", "tsx", "src/index.ts"], {
        cwd: path.resolve(import.meta.dirname, "../.."),
        env: { ...process.env, RM_TRUSTED_PROXIES: "10.0.0.5,bukan-ip", PORT: "4199", DATABASE_URL: "postgres://127.0.0.1:1/tidak_ada" },
        stdio: "pipe",
        timeout: 60_000,
      })
    } catch (e) {
      const err = e as { status: number; stdout: Buffer; stderr: Buffer }
      code = err.status
      out = String(err.stdout) + String(err.stderr)
    }
    expect(code).not.toBe(0)
    expect(out).toContain('RM_TRUSTED_PROXIES tidak valid: "bukan-ip"')
  }, 60_000)
})
