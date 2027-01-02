// Konversi SQL dengan AI (docs/rancangan/konversi-sql-ai.md): payload deterministik hanya berisi definisi dan skema;
// permintaan ke layanan diuji dengan server tiruan (bukan layanan asli).
import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { TableSchema } from "../../src/core/canonical.js"
import { AiError, buildPayload, callClaude, payloadHash, referencedTables } from "../../src/ai/convert.js"

const KEY = "sk-ant-uji-" + "x".repeat(40)
let mode = "ok"
const seen: { headers: http.IncomingHttpHeaders; body: any; url: string }[] = []
let server: http.Server
let base = ""

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      seen.push({ headers: req.headers, body: JSON.parse(raw || "{}"), url: req.url ?? "" })
      const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers })
        res.end(JSON.stringify(body))
      }
      const msg = (over: Record<string, unknown>) => ({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "### view public.v\n```sql\nCREATE VIEW v AS SELECT 1;\n```\nCatatan: -" }],
        stop_reason: "end_turn",
        stop_details: null,
        usage: { input_tokens: 120, output_tokens: 40 },
        ...over,
      })
      if (mode === "401") return send(401, { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${KEY}` } })
      if (mode === "refusal") return send(200, msg({ content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } }))
      if (mode === "max") return send(200, msg({ stop_reason: "max_tokens" }))
      if (mode === "500") return send(500, { type: "error", error: { type: "api_error", message: "boom" } }, { "retry-after": "0" })
      send(200, msg({}))
    })
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

const tbl: TableSchema = {
  key: "public.pelanggan",
  namespace: "public",
  name: "pelanggan",
  kind: "table",
  columns: [
    { name: "id", type: "int32", sourceType: "integer", nullable: false },
    { name: "email", type: "text", sourceType: "text", nullable: true },
  ],
  primaryKey: ["id"],
  uniqueKeys: [],
  estimatedRows: 10,
} as TableSchema
const items = [{ label: "view public.v", sql: "CREATE VIEW public.v AS SELECT id, email FROM public.pelanggan WHERE id > 5" }]

describe("konversi SQL dengan AI", () => {
  it("payload: dialek, skema (nama+tipe), definisi; deterministik; tanpa isi baris", () => {
    const p = buildPayload("claude-opus-5-5", "postgresql", "sqlserver", items, [tbl])
    expect(p.user).toContain("Source dialect: PostgreSQL")
    expect(p.user).toContain("Target dialect: Microsoft SQL Server (T-SQL)")
    expect(p.user).toContain("public.pelanggan\n  id integer NOT NULL\n  email text\n  PRIMARY KEY (id)")
    expect(p.user).toContain(items[0].sql)
    expect(payloadHash(p)).toBe(payloadHash(buildPayload("claude-opus-5-5", "postgresql", "sqlserver", items, [tbl])))
    expect(payloadHash(p)).not.toBe(payloadHash(buildPayload("claude-opus-5-5", "postgresql", "mysql", items, [tbl])))
    expect(payloadHash(p)).not.toBe(payloadHash(buildPayload("claude-sonnet-5-5", "postgresql", "sqlserver", items, [tbl])))
  })

  it("tabel yang dirujuk: kata utuh, tanpa beda besar-kecil", () => {
    const keys = [
      { key: "public.pelanggan", name: "pelanggan" },
      { key: "public.pelanggan_lama", name: "pelanggan_lama" },
      { key: "public.order", name: "order" },
    ]
    expect(referencedTables(keys, [{ label: "q", sql: "select * from PUBLIC.PELANGGAN p" }])).toEqual(["public.pelanggan"])
    expect(referencedTables(keys, [{ label: "q", sql: "select * from pelanggan_lama" }])).toEqual(["public.pelanggan_lama"])
  })

  it("permintaan ke layanan: model, kunci di header Authorization, fallback + effort, isi hanya payload", async () => {
    mode = "ok"
    seen.length = 0
    const p = buildPayload("claude-opus-5-5", "postgresql", "sqlserver", items, [tbl])
    const r = await callClaude(p, KEY, base)
    expect(r).toMatchObject({ truncated: false, model: "claude-opus-5-5", inputTokens: 120, outputTokens: 40 })
    expect(r.draft).toContain("CREATE VIEW v")
    const req = seen[0]
    expect(req.url).toMatch(/^\/v1\/messages/)
    // SDK 1.x sends the key as a bearer token
    expect(req.headers.authorization).toBe(`Bearer ${KEY}`)
    expect(String(req.headers["anthropic-beta"])).toContain("server-side-fallback-2026-07-01")
    expect(req.body).toMatchObject({ model: "claude-opus-5-5", max_tokens: 16000, fallbacks: "default", output_config: { effort: "high" }, system: p.system })
    expect(req.body.messages).toEqual([{ role: "user", content: p.user }])
    expect(Object.keys(req.body).sort()).toEqual(["fallbacks", "max_tokens", "messages", "model", "output_config", "system"])
  })

  it("model lama: tanpa effort/fallback", async () => {
    mode = "ok"
    seen.length = 0
    await callClaude(buildPayload("claude-haiku-4-5", "mysql", "postgresql", items, []), KEY, base)
    expect(seen[0].body.fallbacks).toBeUndefined()
    expect(seen[0].body.output_config).toBeUndefined()
  })

  it("galat: 401 jelas dan kunci tidak muncul; penolakan; terpotong; 5xx dicoba sekali lagi", async () => {
    const p = buildPayload("claude-opus-5-5", "postgresql", "sqlserver", items, [])
    mode = "401"
    const e1 = await callClaude(p, KEY, base).catch((e) => e)
    expect(e1).toBeInstanceOf(AiError)
    expect(e1.message).toMatch(/Kunci API ditolak/)
    expect(e1.message).not.toContain(KEY)
    mode = "refusal"
    const e2 = await callClaude(p, KEY, base).catch((e) => e)
    expect(e2).toMatchObject({ status: 422 })
    expect(e2.message).toMatch(/kategori cyber/)
    mode = "max"
    expect((await callClaude(p, KEY, base)).truncated).toBe(true)
    mode = "500"
    seen.length = 0
    const e3 = await callClaude(p, KEY, base).catch((e) => e)
    expect(e3).toBeInstanceOf(AiError)
    expect(e3.message).not.toContain(KEY)
    expect(seen.length).toBe(2)
  })

  it("layanan tidak bisa dihubungi", async () => {
    const e = await callClaude(buildPayload("claude-opus-5-5", "postgresql", "mysql", items, []), KEY, "http://127.0.0.1:1").catch((x) => x)
    expect(e).toBeInstanceOf(AiError)
    expect(e.message).toMatch(/tidak bisa dihubungi/)
  }, 20_000)
})
