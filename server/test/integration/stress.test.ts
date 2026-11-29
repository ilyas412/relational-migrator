// Adversarial stress tests (stress-test method): each test targets a claim that the happy-path suites do not prove.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, runValidation, startServer, waitSnapshot, waitJob, type Server, slow } from "./helpers.js"

let server: Server
let api: Api
const ids: Record<string, string> = {}
const pgConn = (name: string, database: string) => ({ name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {} })
const myConn = (name: string, database: string) => ({ name, type: "mysql", host: "127.0.0.1", port: 3306, database, username: "root", password: "rootpw", options: {} })

beforeAll(async () => {
  await Promise.all([recreatePgDb("st_src"), recreatePgDb("st_tgt"), recreateMyDb("st_my")])
  server = await startServer("rm_meta_stress", 4012, { WORKER_SLOTS: "8" })
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  for (const [k, b] of Object.entries({ src: pgConn("src", "st_src"), tgt: pgConn("tgt", "st_tgt"), my: myConn("my", "st_my") })) {
    ids[k] = (await api.post("/api/connections", b)).connection.id
  }
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
})

async function runPipeline(source: string, target: string, tables: string[], tweak?: (def: any) => void, mode = "snapshot") {
  const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids[source], targetConnectionId: ids[target], tables })
  tweak?.(draft.definition)
  const plan = await api.post("/api/pipelines/plan", { sourceConnectionId: ids[source], targetConnectionId: ids[target], definition: draft.definition })
  expect(plan.errors, JSON.stringify(plan.errors)).toEqual([])
  const { pipeline } = await api.post("/api/pipelines", { name: `p${Math.random()}`, sourceConnectionId: ids[source], targetConnectionId: ids[target], definition: draft.definition })
  const { job } = await api.post("/api/jobs", { name: `j${Math.random()}`, pipelineId: pipeline.id, mode, start: true, settings: { batchSize: 200, autoValidate: "none" } })
  const done = await waitJob(api, job.id, ["completed", "failed"], 120_000)
  return { job: done, id: job.id }
}

describe("hostile identifiers", () => {
  it("PG → PG and PG → MySQL with quotes, spaces, reserved words, unicode and injection-looking names", async () => {
    await api.get(`/api/connections/${ids.src}/schema?refresh=1`)
    await pgAdmin(async (c) => {
      await c.query(`
        CREATE SCHEMA "Sch ema";
        CREATE TABLE "Sch ema"."Order ""Items" ("select" integer PRIMARY KEY, "na me" text, "x;DROP TABLE y;--" text, "back\`tick" text, "日本語" text, "Mixed Case" text);
        INSERT INTO "Sch ema"."Order ""Items" SELECT g, 'n' || g, 'a''b', 'c\`d', 'é😀', 'M' FROM generate_series(1, 700) g;
        CREATE TABLE "user" (id integer PRIMARY KEY, "order" text, "group" text);
        INSERT INTO "user" VALUES (1, 'o', 'g');
      `)
    }, "st_src")
    await api.get(`/api/connections/${ids.src}/schema?refresh=1`)
    for (const target of ["tgt", "my"]) {
      const r = await runPipeline("src", target, ['Sch ema.Order "Items', "public.user"])
      expect(r.job.status, r.job.error).toBe("completed")
      const v = await runValidation(api, r.id, "full")
      expect(v.status, JSON.stringify(v.results)).toBe("passed")
    }
    // the injection payload must have stayed a plain column name
    const cols = await pgAdmin(async (c) => (await c.query(`SELECT column_name FROM information_schema.columns WHERE table_name ILIKE '%items%'`)).rows, "st_tgt")
    expect(cols.length).toBeGreaterThan(0)
  }, slow(240_000))
})

describe("API security", () => {
  it("every mutating route refuses a viewer, an operator cannot manage users, anonymous gets 401", async () => {
    await api.post("/api/users", { name: "V", email: "v@test.id", role: "viewer", password: "rahasia12345" })
    await api.post("/api/users", { name: "O", email: "o@test.id", role: "operator", password: "rahasia12345" })
    const viewer = new Api(server.base)
    await viewer.post("/api/auth/login", { email: "v@test.id", password: "rahasia12345" })
    const op = new Api(server.base)
    await op.post("/api/auth/login", { email: "o@test.id", password: "rahasia12345" })
    const anon = new Api(server.base)
    const fake = "00000000-0000-0000-0000-000000000000"
    const mutating: [string, string][] = [
      ["POST", "/api/connections"], ["PUT", `/api/connections/${ids.src}`], ["DELETE", `/api/connections/${ids.src}`],
      ["POST", "/api/connections/test"],       ["POST", "/api/pipelines"], ["PUT", `/api/pipelines/${fake}`], ["DELETE", `/api/pipelines/${fake}`],
      ["POST", "/api/pipelines/draft"],
      ["POST", "/api/jobs"], ["PATCH", `/api/jobs/${fake}`], ["DELETE", `/api/jobs/${fake}`],
      ["POST", `/api/jobs/${fake}/start`], ["POST", `/api/jobs/${fake}/cancel`], ["POST", `/api/jobs/${fake}/errors/retry`],
      ["POST", `/api/jobs/${fake}/validations`], ["POST", "/api/users"], ["PATCH", `/api/users/${fake}`],
    ]
    const bad: string[] = []
    for (const [m, u] of mutating) {
      const rv = await fetch(server.base + u, { method: m, headers: { "content-type": "application/json", cookie: (viewer as any).cookie }, body: "{}" })
      if (rv.status !== 403) bad.push(`viewer ${m} ${u} → ${rv.status}`)
      const ra = await fetch(server.base + u, { method: m, headers: { "content-type": "application/json" }, body: "{}" })
      if (ra.status !== 401) bad.push(`anon ${m} ${u} → ${ra.status}`)
    }
    for (const [m, u] of [["POST", "/api/users"], ["PATCH", `/api/users/${fake}`]] as const) {
      const ro = await fetch(server.base + u, { method: m, headers: { "content-type": "application/json", cookie: (op as any).cookie }, body: "{}" })
      if (ro.status !== 403) bad.push(`operator ${m} ${u} → ${ro.status}`)
    }
    for (const u of ["/api/users", "/api/audit"]) {
      const rv = await fetch(server.base + u, { headers: { cookie: (viewer as any).cookie } })
      if (rv.status !== 403) bad.push(`viewer GET ${u} → ${rv.status}`)
    }
    expect(bad).toEqual([])
  })

  it("never leaks passwords, and refuses cross-site writes", async () => {
    const list = JSON.stringify(await api.get("/api/connections"))
    const one = JSON.stringify(await api.get(`/api/connections/${ids.my}`))
    expect(list + one).not.toContain("rootpw")
    const cookie = (api as any).cookie
    const r = await fetch(server.base + "/api/connections/test", { method: "POST", headers: { "content-type": "application/json", cookie, origin: "http://evil.example" }, body: JSON.stringify(myConn("x", "st_my")) })
    expect(r.status).toBe(403)
    // form-encoded / text bodies must not be accepted as JSON writes
    const r2 = await fetch(server.base + "/api/auth/password", { method: "POST", headers: { "content-type": "text/plain", cookie }, body: JSON.stringify({ current: "rahasia12345", next: "baru-baru-12345" }) })
    expect([400, 415]).toContain(r2.status)
  })

  it("login: same error for unknown user and wrong password; brute force is throttled", async () => {
    const a = await fetch(server.base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "nobody@test.id", password: "whatever12345" }) })
    const b = await fetch(server.base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "admin@test.id", password: "whatever12345" }) })
    expect(a.status).toBe(b.status)
    expect(await a.text()).toBe(await b.text())
    const codes: number[] = []
    for (let i = 0; i < 25; i++) {
      const r = await fetch(server.base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "admin@test.id", password: `salah-salah-${i}` }) })
      codes.push(r.status)
    }
    expect(codes.includes(429), `no throttling after 25 bad logins: ${[...new Set(codes)]}`).toBe(true)
  })

  it("malformed input never produces a 500", async () => {
    const cookie = (api as any).cookie
    const bodies = ["", "null", "[]", "123", '{"a":', '{"name":"' + "x".repeat(100000) + '"}', '{"__proto__":{"polluted":1}}']
    const bad: string[] = []
    for (const u of ["/api/connections", "/api/pipelines", "/api/jobs", "/api/users", "/api/pipelines/preview", "/api/pipelines/plan"]) {
      for (const b of bodies) {
        const r = await fetch(server.base + u, { method: "POST", headers: { "content-type": "application/json", cookie }, body: b })
        if (r.status >= 500) bad.push(`${u} ${b.slice(0, 20)} → ${r.status}`)
      }
    }
    for (const u of ["/api/jobs/not-a-uuid", "/api/pipelines/xx", "/api/connections/xx/schema", "/api/jobs/xx/logs?limit=abc", "/api/jobs/xx/errors?offset=-1"]) {
      const r = await fetch(server.base + u, { headers: { cookie } })
      if (r.status >= 500) bad.push(`GET ${u} → ${r.status}`)
    }
    expect(bad).toEqual([])
  })
})

describe("expression language", () => {
  it("is sandboxed and bounded", async () => {
    await pgAdmin((c) => c.query(`CREATE TABLE IF NOT EXISTS ex (id integer PRIMARY KEY, s text); INSERT INTO ex VALUES (1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!') ON CONFLICT DO NOTHING`), "st_src")
    await api.get(`/api/connections/${ids.src}/schema?refresh=1`)
    const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.src, targetConnectionId: ids.tgt, tables: ["public.ex"] })
    const attempt = async (expression: string) => {
      const def = structuredClone(draft.definition)
      def.tables[0].processors = [{ id: "p1", kind: "set", field: "r", expression }]
      const t0 = Date.now()
      const res = await fetch(server.base + "/api/pipelines/preview", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: (api as any).cookie },
        body: JSON.stringify({ sourceConnectionId: ids.src, targetConnectionId: ids.tgt, definition: def, table: "public.ex", limit: 1 }),
      })
      return { status: res.status, ms: Date.now() - t0, text: (await res.text()).slice(0, 300) }
    }
    const probes: Record<string, string> = {
      ctor: "constructor.constructor('return process')()",
      proto: "s.__proto__",
      protoField: "__proto__.polluted",
      thisKw: "this",
      process: "process.env",
      hugePad: "lpad(s, 2000000000, 'x')",
      hugePad2: "rpad(s, 536870888, 'x')",
      redos: "regexMatch(s, '^(a+)+$')",
      redos2: "regexReplace(s, '(a|aa)+$', 'x')",
      deep: "(".repeat(5000) + "1" + ")".repeat(5000),
      longChain: Array.from({ length: 20000 }, () => "1").join("+"),
      nan: "0/0",
      bigNum: "9999999999999999999 * 9999999999999999999",
    }
    const out: Record<string, unknown> = {}
    for (const [k, e] of Object.entries(probes)) out[k] = await attempt(e)
    console.log(JSON.stringify(out, null, 1))
    // must not crash the server, must not leak, must not take long
    const health = await fetch(server.base + "/api/health")
    expect(health.ok).toBe(true)
    for (const [k, v] of Object.entries(out) as [string, any][]) {
      expect(v.status, `${k}: ${v.text}`).toBeLessThan(500)
      expect(v.ms, `${k} took ${v.ms}ms`).toBeLessThan(3000)
      expect(v.text).not.toMatch(/PATH=|\/home\/|node_modules/)
    }
  }, slow(120_000))
})

describe("extreme values", () => {
  it("PG → PG and PG → MySQL keep awkward values intact", async () => {
    await pgAdmin(async (c) => {
      await c.query(`
        CREATE TABLE ext (id integer PRIMARY KEY, f8 double precision, f4 real, n numeric(40,10), i8 bigint, t text, ts timestamptz, d date, b bytea, j jsonb, bl boolean);
        INSERT INTO ext VALUES
          (1, 'NaN', 'Infinity', 12345678901234567890123456789.1234567890, 9223372036854775807, E'back\\\\slash \\n\\r\\n tab\\t "q" ''s'' 😀 é', '1969-12-31 23:59:59.999999+00', '0001-01-01', '\\x00ff00', '{"a":[1,2,{"b":null}],"e":""}', true),
          (2, '-Infinity', '-0', -99999999999999999999999999999.9999999999, -9223372036854775808, '', '2038-01-19 03:14:08+00', '9999-12-31', '\\x', '[]', false),
          (3, 1e308, 1e-38, 0, 0, NULL, NULL, NULL, NULL, 'null', NULL),
          (4, 5e-324, 3.4028235e38, 0.0000000001, 1, repeat('x', 5000000), '2024-02-29 12:00:00+00', '2024-02-29', decode(repeat('ab', 1000000), 'hex'), jsonb_build_object('k', repeat('y', 100000)), NULL);
      `)
    }, "st_src")
    await api.get(`/api/connections/${ids.src}/schema?refresh=1`)
    for (const target of ["tgt", "my"]) {
      const r = await runPipeline("src", target, ["public.ext"])
      expect(r.job.status, `${target}: ${r.job.error}`).toBe("completed")
      const v = await runValidation(api, r.id, "full")
      if (target === "tgt") expect(v.status, JSON.stringify(v.results).slice(0, 800)).toBe("passed")
      else {
        // MySQL cannot store NaN/Infinity: those rows must be reported as error records, never lost silently
        const errs = await api.get(`/api/jobs/${r.id}/errors`)
        console.log("MYSQL ERRORS", JSON.stringify(errs).slice(0, 1500), "validation", JSON.stringify(v.results).slice(0, 400))
        const missing = v.results.reduce((n: number, x: any) => n + (x.missing ?? 0), 0)
        const open = (errs.errors ?? errs.items ?? []).length
        expect(open, "rows missing in target without an error record").toBeGreaterThanOrEqual(missing)
      }
    }
    const t = await pgAdmin(async (c) => (await c.query("SELECT id, f8::text, f4::text, n::text, i8::text, length(t) lt, ts::text, d::text FROM ext ORDER BY id")).rows, "st_tgt")
    console.log(JSON.stringify(t))
  }, slow(300_000))
})

describe("load", () => {
  it("6 parallel jobs of 300k rows: all finish exactly, API stays responsive", async () => {
    await pgAdmin(async (c) => {
      for (let i = 1; i <= 6; i++) {
        await c.query(`CREATE TABLE ld${i} (id bigint PRIMARY KEY, a text, b numeric(12,2), c timestamptz, j jsonb);
          INSERT INTO ld${i} SELECT g, md5(g::text), g / 7.0, now() - (g || ' seconds')::interval, jsonb_build_object('g', g) FROM generate_series(1, 300000) g`)
      }
    }, "st_src")
    await api.get(`/api/connections/${ids.src}/schema?refresh=1`)
    const jobIds: string[] = []
    for (let i = 1; i <= 6; i++) {
      const target = i % 2 ? "tgt" : "my"
      const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.src, targetConnectionId: ids[target], tables: [`public.ld${i}`] })
      const { pipeline } = await api.post("/api/pipelines", { name: `ld${i}`, sourceConnectionId: ids.src, targetConnectionId: ids[target], definition: draft.definition })
      const { job } = await api.post("/api/jobs", { name: `load${i}`, pipelineId: pipeline.id, mode: "snapshot", start: true, settings: { batchSize: 1000, readersPerTable: 2, autoValidate: "none" } })
      jobIds.push(job.id)
    }
    let maxHealth = 0
    let running = true
    const probe = (async () => {
      while (running) {
        const t = Date.now()
        await fetch(server.base + "/api/health")
        maxHealth = Math.max(maxHealth, Date.now() - t)
        await new Promise((r) => setTimeout(r, 200))
      }
    })()
    const t0 = Date.now()
    await Promise.all(jobIds.map((id) => waitJob(api, id, ["completed"], 280_000)))
    running = false
    await probe
    console.log(`LOAD 1.8M rows in ${((Date.now() - t0) / 1000).toFixed(1)}s, max health latency ${maxHealth}ms`)
    for (const id of jobIds) {
      const v = await runValidation(api, id, "count")
      expect(v.status, JSON.stringify(v.results)).toBe("passed")
    }
    expect(maxHealth).toBeLessThan(2000)
  }, slow(600_000))
})
