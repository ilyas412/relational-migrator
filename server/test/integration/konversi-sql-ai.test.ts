// Konversi SQL dengan AI (docs/rancangan/konversi-sql-ai.md) lewat API, sumber PostgreSQL, layanan = server tiruan
// (RM_AI_BASE_URL). Bawaannya mati; kunci terenkripsi dan tidak pernah keluar; yang dikirim = yang dipratinjau, tanpa
// isi baris; hash berbeda ditolak; viewer tidak bisa memakai; Portage tidak menjalankan hasilnya.
import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, PG, pgAdmin, recreatePgDb, slow, startServer, type Server } from "./helpers.js"

const SRC = "rm_ai_src"
const META = "rm_meta_ai"
const PASSWORD = "rahasia12345"
const KEY = "sk-ant-tiruan-" + "k".repeat(48)
let server: Server
let api: Api
let viewer: Api
let mock: http.Server
const received: { auth?: string; body: any }[] = []

const sql = (db: string, q: string) => pgAdmin((c) => c.query(q), db) as Promise<{ rows: Record<string, any>[] }>
const conn = (name: string, database: string) => ({ name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 })

beforeAll(async () => {
  mock = http.createServer((req, res) => {
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      received.push({ auth: req.headers.authorization, body: JSON.parse(raw) })
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          id: "msg_t",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "### view public.ringkasan\n```sql\nCREATE VIEW dbo.ringkasan AS SELECT 1 AS x;\n```\nCatatan: -" }],
          stop_reason: "end_turn",
          stop_details: null,
          usage: { input_tokens: 300, output_tokens: 50 },
        })
      )
    })
  })
  await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r))
  await recreatePgDb(SRC)
  await sql(
    SRC,
    `CREATE TABLE pelanggan (id int PRIMARY KEY, email text NOT NULL, saldo numeric(12,2));
     INSERT INTO pelanggan VALUES (1, 'nilai-baris-rahasia@contoh.id', 777.77);
     CREATE VIEW ringkasan AS SELECT count(*) AS n, sum(saldo) AS total FROM pelanggan;
     CREATE FUNCTION saldo_dari(p int) RETURNS numeric LANGUAGE sql AS $$ SELECT saldo FROM pelanggan WHERE id = p $$;`
  )
  server = await startServer(META, 4161, { RM_AI_BASE_URL: `http://127.0.0.1:${(mock.address() as AddressInfo).port}` })
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: PASSWORD })
  await api.post("/api/users", { name: "v", email: "viewer@test.id", role: "viewer", password: PASSWORD, scope: "all", connectionIds: [] })
  viewer = new Api(server.base)
  await viewer.post("/api/auth/login", { email: "viewer@test.id", password: PASSWORD })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
  await new Promise<void>((r) => mock.close(() => r()))
})

describe("Konversi SQL dengan AI (server tiruan)", () => {
  it("mati bawaan; kunci terenkripsi; pratinjau = yang dikirim; hash; viewer", async () => {
    const src = (await api.post("/api/connections", conn("s", SRC))).connection.id
    expect(await api.get("/api/ai/status")).toEqual({ enabled: false, keySet: false, model: "claude-opus-5-5" })
    const { objects } = await api.get(`/api/ai/objects?connectionId=${src}`)
    const names = objects.map((o: any) => `${o.kind}:${o.namespace}.${o.name}`)
    expect(names).toEqual(expect.arrayContaining(["view:public.ringkasan", "function:public.saldo_dari(p integer)"]))
    const ids = objects.map((o: any) => o.id)
    const req = { sourceConnectionId: src, targetType: "sqlserver", objectIds: ids, query: "SELECT email FROM pelanggan LIMIT 5" }
    await api.post("/api/ai/preview", req, 400)

    await viewer.put("/api/settings/ai", { enabled: true, apiKey: KEY }, 403)
    const saved = await api.put("/api/settings/ai", { enabled: true, model: "claude-opus-5-5", apiKey: KEY })
    expect(saved.settings).toEqual({ enabled: true, model: "claude-opus-5-5", keySet: true })
    expect(JSON.stringify(await api.get("/api/settings/ai"))).not.toContain(KEY)
    const stored = await sql(META, "SELECT value::text AS v, value->>'keySealed' AS sealed FROM app_settings WHERE key = 'ai'")
    expect(stored.rows[0].v).not.toContain(KEY)
    expect(stored.rows[0].sealed).toMatch(/^v1:/)

    const pv = await api.post("/api/ai/preview", req)
    expect(pv.objects).toBe(3)
    expect(pv.tables).toEqual(["public.pelanggan"])
    expect(pv.payload.user).toContain('CREATE VIEW "public"."ringkasan" AS')
    expect(pv.payload.user).toContain("saldo_dari")
    expect(pv.payload.user).toContain("email text NOT NULL")
    expect(pv.payload.user).not.toContain("nilai-baris-rahasia")
    expect(pv.payload.user).not.toContain("777.77")
    expect(received.length).toBe(0)

    await viewer.post("/api/ai/preview", req, 403)
    await viewer.post("/api/ai/convert", { ...req, approvedHash: pv.hash }, 403)
    await api.post("/api/ai/convert", { ...req, approvedHash: "0".repeat(64) }, 409)
    expect(received.length).toBe(0)

    const r = await api.post("/api/ai/convert", { ...req, approvedHash: pv.hash })
    expect(r.draft).toContain("CREATE VIEW dbo.ringkasan")
    expect(r).toMatchObject({ truncated: false, inputTokens: 300, outputTokens: 50, hash: pv.hash })
    expect(received.length).toBe(1)
    expect(received[0].auth).toBe(`Bearer ${KEY}`)
    expect(received[0].body.system).toBe(pv.payload.system)
    expect(received[0].body.messages).toEqual([{ role: "user", content: pv.payload.user }])
    expect(JSON.stringify(received[0].body)).not.toContain("nilai-baris-rahasia")

    // the draft is not executed anywhere: the source has no dbo schema or new objects
    expect((await sql(SRC, "SELECT count(*)::int AS n FROM pg_views WHERE viewname = 'ringkasan'")).rows[0].n).toBe(1)
    // the key never reaches the audit log or the server log
    const auditText = (await sql(META, "SELECT coalesce(string_agg(action || ' ' || coalesce(details::text, ''), ' '), '') AS t FROM audit_log")).rows[0].t
    expect(auditText).toContain("ai_convert")
    expect(auditText).not.toContain(KEY)
    expect(server.logs()).not.toContain(KEY)

    // changing the model after the preview changes the payload: the old approval is refused
    await api.put("/api/settings/ai", { enabled: true, model: "claude-sonnet-5-5" })
    await api.post("/api/ai/convert", { ...req, approvedHash: pv.hash }, 409)
    // key kept when not sent; cleared on request
    expect((await api.get("/api/settings/ai")).settings.keySet).toBe(true)
    await api.put("/api/settings/ai", { enabled: true, model: "claude-opus-5-5", clearKey: true })
    const pv2 = await api.post("/api/ai/preview", req)
    await api.post("/api/ai/convert", { ...req, approvedHash: pv2.hash }, 400)
    expect(received.length).toBe(1)
  }, slow(180_000))
})
