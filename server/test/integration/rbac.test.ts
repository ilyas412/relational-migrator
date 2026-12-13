// Fase 2, hak akses per pengguna: a "limited" user sees and uses only the connections granted to them, and the
// pipelines/jobs whose source AND target are among them. Anything else answers 404, as if it did not exist.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, pgAdmin, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

let server: Server
const admin = () => new Api(server.base)
let root: Api
const ids: Record<string, string> = {}
const pgConn = (name: string, database: string) => ({ name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {} })
const PASSWORD = "rahasia12345"

async function loginAs(email: string) {
  const api = admin()
  await api.post("/api/auth/login", { email, password: PASSWORD })
  return api
}

/** DELETE without a JSON content type (the shared helper sends one with an empty body, which Fastify refuses). */
async function del(api: Api, url: string, status = 200) {
  const res = await fetch(`${server.base}${url}`, { method: "DELETE", headers: { cookie: (api as any).cookie } })
  expect(res.status, `${url}: ${await res.clone().text()}`).toBe(status)
  return res.json()
}

async function pipeline(name: string, src: string, tgt: string, ns: string) {
  const draft = await root.post("/api/pipelines/draft", { sourceConnectionId: ids[src], targetConnectionId: ids[tgt], tables: ["public.t"], targetNamespace: ns })
  const { pipeline } = await root.post("/api/pipelines", { name, sourceConnectionId: ids[src], targetConnectionId: ids[tgt], definition: draft.definition })
  return pipeline.id as string
}

beforeAll(async () => {
  await Promise.all(["st_rbac_a", "st_rbac_b", "st_rbac_c"].map(recreatePgDb))
  for (const db of ["st_rbac_a", "st_rbac_c"]) await pgAdmin((c) => c.query("CREATE TABLE t (id int PRIMARY KEY, v text)"), db)
  server = await startServer("rm_meta_rbac", 4023)
  root = admin()
  await root.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: PASSWORD })
  ids.A = (await root.post("/api/connections", pgConn("A", "st_rbac_a"))).connection.id
  ids.B = (await root.post("/api/connections", pgConn("B", "st_rbac_b"))).connection.id
  ids.C = (await root.post("/api/connections", pgConn("C", "st_rbac_c"))).connection.id
  ids.pAB = await pipeline("A ke B", "A", "B", "ab")
  ids.pCB = await pipeline("C ke B", "C", "B", "cb")
  ids.jAB = (await root.post("/api/jobs", { name: "job A-B", pipelineId: ids.pAB, mode: "snapshot", start: false })).job.id
  ids.jCB = (await root.post("/api/jobs", { name: "job C-B", pipelineId: ids.pCB, mode: "snapshot", start: false })).job.id

  const mk = (email: string, role: string, scope: string, conns: string[]) =>
    root.post("/api/users", { name: email, email, role, password: PASSWORD, scope, connectionIds: conns.map((k) => ids[k]) })
  ids.opLimited = (await mk("op@test.id", "operator", "limited", ["A", "B"])).user.id
  ids.viewerLimited = (await mk("viewer@test.id", "viewer", "limited", ["A"])).user.id
  await mk("op-all@test.id", "operator", "all", [])
}, slow(120_000))

afterAll(async () => {
  await server?.stop()
})

describe("limited operator (A, B)", () => {
  let op: Api
  beforeAll(async () => {
    op = await loginAs("op@test.id")
  })

  it("/api/auth/me says the scope", async () => {
    expect((await op.get("/api/auth/me")).user).toMatchObject({ role: "operator", scope: "limited" })
  })

  it("lists only granted connections, and pipelines/jobs whose both ends are granted", async () => {
    expect((await op.get("/api/connections")).connections.map((c: any) => c.name).sort()).toEqual(["A", "B"])
    expect((await op.get("/api/pipelines")).pipelines.map((p: any) => p.name)).toEqual(["A ke B"])
    expect((await op.get("/api/jobs")).jobs.map((j: any) => j.name)).toEqual(["job A-B"])
    const d = await op.get("/api/dashboard")
    expect(d.counts).toMatchObject({ connections: 2, pipelines: 1, jobs: 1 })
  })

  it("everything outside the scope answers 404, through every route kind", async () => {
    await op.get(`/api/connections/${ids.C}`, 404)
    await op.get(`/api/connections/${ids.C}/schema`, 404)
    await op.post(`/api/connections/${ids.C}/test`, {}, 404)
    await op.get(`/api/connections/${ids.C}/tables/public.t/sample`, 404)
    await op.put(`/api/connections/${ids.C}`, pgConn("C2", "st_rbac_c"), 404)
    await del(op, `/api/connections/${ids.C}`, 404)
    await op.get(`/api/pipelines/${ids.pCB}`, 404)
    await op.get(`/api/pipelines/${ids.pCB}/versions`, 404)
    await del(op, `/api/pipelines/${ids.pCB}`, 404)
    await op.get(`/api/jobs/${ids.jCB}`, 404)
    await op.get(`/api/jobs/${ids.jCB}/logs`, 404)
    await op.get(`/api/jobs/${ids.jCB}/errors`, 404)
    await op.post(`/api/jobs/${ids.jCB}/start`, {}, 404)
    await op.patch(`/api/jobs/${ids.jCB}`, { name: "x" }, 404)
    await del(op, `/api/jobs/${ids.jCB}`, 404)
    await op.get(`/api/validations/00000000-0000-4000-8000-000000000000`, 404)
    // and what is outside is reported as not existing, not as forbidden
    const r = await fetch(`${server.base}/api/jobs/${ids.jCB}`, { headers: { cookie: (op as any).cookie } })
    expect(await r.json()).toMatchObject({ error: "Job tidak ditemukan" })
  })

  it("ids in a request body are checked too", async () => {
    // the stored password of C must not be usable through "test this connection"
    await op.post("/api/connections/test", { ...pgConn("x", "st_rbac_c"), password: undefined, id: ids.C }, 404)
    await op.post("/api/pipelines/draft", { sourceConnectionId: ids.C, targetConnectionId: ids.B, tables: ["public.t"] }, 404)
    const def = (await op.post("/api/pipelines/draft", { sourceConnectionId: ids.A, targetConnectionId: ids.B, tables: ["public.t"] })).definition
    await op.post("/api/pipelines/plan", { sourceConnectionId: ids.C, targetConnectionId: ids.B, definition: def }, 404)
    await op.post("/api/pipelines/preview", { sourceConnectionId: ids.C, targetConnectionId: ids.B, definition: def, table: "public.t" }, 404)
    await op.post("/api/pipelines", { name: "curang", sourceConnectionId: ids.C, targetConnectionId: ids.B, definition: def }, 404)
    await op.put(`/api/pipelines/${ids.pAB}`, { name: "A ke B", sourceConnectionId: ids.C, targetConnectionId: ids.B, definition: def }, 404)
    await op.post("/api/jobs", { name: "curang", pipelineId: ids.pCB, mode: "snapshot", start: false }, 404)
    await op.post("/api/jobs", { name: "curang", pipelineId: ids.pAB, mode: "snapshot", start: false, dependsOn: [ids.jCB] }, 404)
    await op.patch(`/api/jobs/${ids.jAB}`, { dependsOn: [ids.jCB] }, 404)
  })

  it("a job that does not exist and a job outside the scope get the same answer as a dependency", async () => {
    const missing = "00000000-0000-4000-8000-0000000000aa"
    const create = (dep: string) => op.post("/api/jobs", { name: "x", pipelineId: ids.pAB, mode: "snapshot", start: false, dependsOn: [dep] }, 404)
    expect(await create(missing)).toEqual(await create(ids.jCB))
    const patch = (dep: string) => op.patch(`/api/jobs/${ids.jAB}`, { dependsOn: [dep] }, 404)
    expect(await patch(missing)).toEqual(await patch(ids.jCB))
    expect(await patch(missing)).toMatchObject({ error: "Job tidak ditemukan" })
  })

  it("works normally inside the scope, and keeps access to a connection it creates", async () => {
    expect((await op.get(`/api/connections/${ids.A}`)).connection.name).toBe("A")
    const def = (await op.post("/api/pipelines/draft", { sourceConnectionId: ids.A, targetConnectionId: ids.B, tables: ["public.t"], targetNamespace: "op" })).definition
    const p = (await op.post("/api/pipelines", { name: "milik op", sourceConnectionId: ids.A, targetConnectionId: ids.B, definition: def })).pipeline
    const j = (await op.post("/api/jobs", { name: "job op", pipelineId: p.id, mode: "snapshot", start: false })).job
    expect((await op.get(`/api/jobs/${j.id}`)).job.name).toBe("job op")
    const d = (await op.post("/api/connections", pgConn("D", "st_rbac_c"))).connection
    expect((await op.get("/api/connections")).connections.map((c: any) => c.name).sort()).toEqual(["A", "B", "D"])
    expect((await root.get("/api/users")).users.find((u: any) => u.id === ids.opLimited).connectionIds).toContain(d.id)
  })

  it("never names a job outside the scope: dependencies, waiting reason, delete refusals", async () => {
    // an admin makes a job inside the operator's scope wait for job C-B (outside it)
    const waiting = (await root.post("/api/jobs", { name: "job A-B tunggu", pipelineId: ids.pAB, mode: "snapshot", start: true, dependsOn: [ids.jCB] })).job
    // and a job outside the scope depend on job A-B
    const outside = (await root.post("/api/jobs", { name: "job C-B tunggu", pipelineId: ids.pCB, mode: "snapshot", start: false, dependsOn: [ids.jAB] })).job
    try {
      const detail = await op.get(`/api/jobs/${waiting.id}`)
      expect(detail.job).toMatchObject({ dependsOn: [], hiddenDependencies: 1 })
      expect(detail.job.waitingReason).toBe("Menunggu job: 1 job lain di luar akses Anda")
      const list = await op.get("/api/jobs")
      for (const body of [detail, list]) {
        expect(JSON.stringify(body)).not.toContain("job C-B")
        expect(JSON.stringify(body)).not.toContain(ids.jCB)
      }
      // the admin still sees the name
      expect((await root.get(`/api/jobs/${waiting.id}`)).job.dependsOn).toEqual([{ id: ids.jCB, name: "job C-B (Draft)" }])

      // the settings form sends back the dependencies it shows: the hidden one stays
      await op.patch(`/api/jobs/${waiting.id}`, { name: "job A-B tunggu", dependsOn: [] })
      expect((await root.get(`/api/jobs/${waiting.id}`)).job.dependsOn.map((d: any) => d.id)).toEqual([ids.jCB])

      // refusals to delete name only what the operator may see
      const job = await del(op, `/api/jobs/${ids.jAB}`, 409)
      expect(job.error).toBe("Job lain bergantung pada job ini: 1 job lain di luar akses Anda")
      const conn = await del(op, `/api/connections/${ids.B}`, 409)
      expect(conn.error).toContain("A ke B")
      expect(conn.error).toContain("di luar akses Anda")
      expect(conn.error).not.toMatch(/C ke B|job C-B/)
    } finally {
      await root.post(`/api/jobs/${waiting.id}/cancel`, {})
      await del(root, `/api/jobs/${waiting.id}`)
      await del(root, `/api/jobs/${outside.id}`)
    }
  })

  it("cannot manage users or notifications (admin only, unchanged)", async () => {
    await op.get("/api/users", 403)
    await op.post("/api/users", { name: "x", email: "x@test.id", role: "admin", password: PASSWORD }, 403)
    await op.get("/api/notifications/channels", 403)
  })
})

describe("limited viewer (A only)", () => {
  it("sees the granted connection, but no pipeline whose other end is not granted", async () => {
    const v = await loginAs("viewer@test.id")
    expect((await v.get("/api/connections")).connections.map((c: any) => c.name)).toEqual(["A"])
    expect((await v.get("/api/pipelines")).pipelines).toEqual([])
    expect((await v.get("/api/jobs")).jobs).toEqual([])
    await v.get(`/api/pipelines/${ids.pAB}`, 404)
    // role still applies inside the scope
    await v.post("/api/pipelines/draft", { sourceConnectionId: ids.A, targetConnectionId: ids.A, tables: ["public.t"] }, 403)
  })
})

describe("operator with full scope, and admin changes", () => {
  it("an operator with scope 'all' sees everything", async () => {
    const all = await loginAs("op-all@test.id")
    expect((await all.get("/api/connections")).connections.length).toBe(4)
    expect((await all.get(`/api/jobs/${ids.jCB}`)).job.name).toBe("job C-B")
  })

  it("grants take effect at once, without logging in again", async () => {
    const v = await loginAs("viewer@test.id")
    await v.get(`/api/pipelines/${ids.pAB}`, 404)
    await root.patch(`/api/users/${ids.viewerLimited}`, { connectionIds: [ids.A, ids.B] })
    expect((await v.get(`/api/pipelines/${ids.pAB}`)).pipeline.name).toBe("A ke B")
    await root.patch(`/api/users/${ids.viewerLimited}`, { scope: "all" })
    expect((await v.get(`/api/jobs/${ids.jCB}`)).job.name).toBe("job C-B")
    const u = (await root.get("/api/users")).users.find((x: any) => x.id === ids.viewerLimited)
    expect(u).toMatchObject({ scope: "all", connectionIds: [] })
  })

  it("an admin is never limited, and unknown connections are refused", async () => {
    const u = (await root.post("/api/users", { name: "a2", email: "a2@test.id", role: "admin", password: PASSWORD, scope: "limited", connectionIds: [ids.A] })).user
    expect(u).toMatchObject({ scope: "all", connectionIds: [] })
    await root.patch(`/api/users/${ids.opLimited}`, { connectionIds: ["00000000-0000-4000-8000-000000000000"] }, 400)
    // promoting a limited user to admin lifts the limit
    await root.patch(`/api/users/${ids.opLimited}`, { role: "admin" })
    expect((await root.get("/api/users")).users.find((x: any) => x.id === ids.opLimited)).toMatchObject({ role: "admin", scope: "all", connectionIds: [] })
  })

  it("a deleted connection disappears from every grant", async () => {
    const e = (await root.post("/api/connections", pgConn("E", "st_rbac_b"))).connection
    const u = (await root.post("/api/users", { name: "e", email: "e@test.id", role: "viewer", password: PASSWORD, scope: "limited", connectionIds: [e.id] })).user
    await del(root, `/api/connections/${e.id}`)
    expect((await root.get("/api/users")).users.find((x: any) => x.id === u.id).connectionIds).toEqual([])
  })
})

describe("job dependencies that do not exist (any user)", () => {
  const META = "rm_meta_rbac"
  const job = async (name: string, extra: Record<string, unknown> = {}) =>
    (await root.post("/api/jobs", { name, pipelineId: ids.pAB, mode: "snapshot", start: false, ...extra })).job.id as string

  it("an admin cannot set a dependency on a job that does not exist, also not by PATCH", async () => {
    const missing = "00000000-0000-4000-8000-0000000000bb"
    await root.post("/api/jobs", { name: "y", pipelineId: ids.pAB, mode: "snapshot", start: false, dependsOn: [missing] }, 400)
    const x = await job("dep x")
    await root.patch(`/api/jobs/${x}`, { dependsOn: [missing] }, 400)
    // a dependency given twice is stored once
    const y = await job("dep y", { dependsOn: [ids.jAB, ids.jAB] })
    expect((await root.get(`/api/jobs/${y}`)).job.dependsOn.map((d: any) => d.id)).toEqual([ids.jAB])
    await del(root, `/api/jobs/${y}`)
    await del(root, `/api/jobs/${x}`)
  })

  it("deleting a job removes it from the dependencies of finished jobs that waited for it", async () => {
    const dep = await job("dep selesai")
    const waiter = await job("penunggu", { dependsOn: [dep] })
    // the waiter ran earlier and finished: deleting its dependency is allowed
    await pgAdmin((c) => c.query("UPDATE jobs SET status = 'completed' WHERE id = $1", [waiter]), META)
    await del(root, `/api/jobs/${dep}`)
    expect((await root.get(`/api/jobs/${waiter}`)).job.dependsOn).toEqual([])
    await del(root, `/api/jobs/${waiter}`)
  })

  it("a queued job whose dependency is gone stops with a clear error instead of waiting forever", async () => {
    const waiter = await job("yatim")
    // data from before the cleanup above: the dependency id points nowhere
    await pgAdmin(
      (c) => c.query("UPDATE jobs SET status = 'queued', queued_at = now(), depends_on = ARRAY['00000000-0000-4000-8000-0000000000cc']::uuid[] WHERE id = $1", [waiter]),
      META
    )
    const d = await waitFor(async () => {
      const d = await root.get(`/api/jobs/${waiter}`)
      return d.job.status === "failed" ? d : null
    }, 30_000, "job gagal karena dependensi hilang")
    expect(d.job.error).toContain("job dependensi sudah dihapus")
    await del(root, `/api/jobs/${waiter}`)
  })
})
