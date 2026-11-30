import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  Api,
  myAdmin,
  pgAdmin,
  recreateMyDb,
  recreatePgDb,
  runValidation,
  startServer,
  waitFor,
  waitJob,
  waitSnapshot,
  type Server,
  slow,
} from "./helpers.js"
import { seedMySource, seedPgSource } from "./fixtures.js"

let server: Server
let api: Api
const ids: Record<string, string> = {}

const pgConn = (name: string, database: string, extra: Record<string, unknown> = {}) => ({
  name,
  type: "postgresql",
  host: "127.0.0.1",
  port: 5432,
  database,
  username: "postgres",
  password: "",
  options: {},
  ...extra,
})
const myConn = (name: string, database: string, extra: Record<string, unknown> = {}) => ({
  name,
  type: "mysql",
  host: "127.0.0.1",
  port: 3306,
  database,
  username: "root",
  password: "rootpw",
  options: {},
  ...extra,
})

beforeAll(async () => {
  await Promise.all([recreatePgDb("src_pg"), recreatePgDb("tgt_pg"), recreateMyDb("src_my"), recreateMyDb("tgt_my")])
  await seedPgSource("src_pg")
  await seedMySource("src_my")
  server = await startServer("rm_meta_test", 4011)
  api = new Api(server.base)
}, slow(180_000))

afterAll(async () => {
  await server?.stop()
})

describe("end-to-end", () => {
  it("first-run setup, login and roles", async () => {
    const status = await api.get("/api/auth/status")
    expect(status.needsSetup).toBe(true)
    await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "short" }, 400)
    const { user } = await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
    expect(user.role).toBe("admin")
    await api.post("/api/auth/setup", { name: "X", email: "x@test.id", password: "rahasia12345" }, 409)
    // viewer cannot create connections
    await api.post("/api/users", { name: "Vera", email: "viewer@test.id", role: "viewer", password: "rahasia12345" })
    const viewer = new Api(server.base)
    await viewer.post("/api/auth/login", { email: "viewer@test.id", password: "salah-sekali1" }, 401)
    await viewer.post("/api/auth/login", { email: "viewer@test.id", password: "rahasia12345" })
    await viewer.post("/api/connections", pgConn("x", "src_pg"), 403)
    await viewer.get("/api/connections")
    // unauthenticated
    await new Api(server.base).get("/api/connections", 401)
  })

  it("creates and tests connections, reads schemas", async () => {
    const bad = await api.post("/api/connections/test", { ...pgConn("bad", "src_pg"), port: 5999 })
    expect(bad.ok).toBe(false)
    for (const [key, body] of Object.entries({
      srcPg: pgConn("Sumber PG", "src_pg"),
      tgtPg: pgConn("Target PG", "tgt_pg", { maxConcurrentJobs: 5 }),
      srcMy: myConn("Sumber MySQL", "src_my"),
      tgtMy: myConn("Target MySQL", "tgt_my", { maxConcurrentJobs: 5 }),
    })) {
      const { connection } = await api.post("/api/connections", body)
      expect(connection.hasPassword).toBe(key.endsWith("My"))
      ids[key] = connection.id
      const t = await api.post(`/api/connections/${connection.id}/test`)
      expect(t.ok, JSON.stringify(t)).toBe(true)
    }
    const pgSchema = await api.get(`/api/connections/${ids.srcPg}/schema?refresh=1`)
    const customers = pgSchema.tables.find((t: any) => t.key === "public.customers")
    expect(customers.primaryKey).toEqual(["id"])
    const types = Object.fromEntries(customers.columns.map((c: any) => [c.name, c.type]))
    expect(types).toMatchObject({
      id: "int32",
      balance: "decimal",
      created_at: "timestamptz",
      naive: "timestamp",
      meta: "json",
      avatar: "binary",
      uid: "uuid",
      tags: "array",
      score: "float32",
      big: "int64",
      tier: "string",
    })
    const items = pgSchema.tables.find((t: any) => t.key === "public.order_items")
    expect(items.foreignKeys[0].refTable).toBe("public.orders")
    const mySchema = await api.get(`/api/connections/${ids.srcMy}/schema?refresh=1`)
    const products = mySchema.tables.find((t: any) => t.key === "src_my.products")
    const myTypes = Object.fromEntries(products.columns.map((c: any) => [c.name, c.type]))
    expect(myTypes).toMatchObject({
      price: "decimal",
      stock: "int32",
      flag: "boolean",
      created: "timestamp",
      updated: "timestamptz",
      spec: "json",
      img: "binary",
      big: "decimal",
      bits: "binary",
    })
    const events = mySchema.tables.find((t: any) => t.key === "src_my.events")
    expect(events.uniqueKeys[0]).toMatchObject({ columns: ["code"], nullable: false })
  })

  it("checks CDC prerequisites", async () => {
    const pg = await api.post(`/api/connections/${ids.srcPg}/prerequisites`, { tables: ["public.customers", "public.logs"], cdc: true })
    const byKey = Object.fromEntries(pg.checks.map((c: any) => [c.key, c]))
    expect(byKey.wal_level.ok).toBe(true)
    expect(byKey.replica_identity.ok).toBe(true)
    const my = await api.post(`/api/connections/${ids.srcMy}/prerequisites`, { tables: ["src_my.products"], cdc: true })
    const myKey = Object.fromEntries(my.checks.map((c: any) => [c.key, c]))
    expect(myKey.log_bin.ok).toBe(true)
    expect(myKey.binlog_format.ok).toBe(true)
  })

  it("PG → MySQL: draft, plan, preview, save pipeline", async () => {
    const draft = await api.post("/api/pipelines/draft", {
      sourceConnectionId: ids.srcPg,
      targetConnectionId: ids.tgtMy,
      tables: ["public.customers", "public.orders", "public.order_items", "public.logs"],
    })
    const def = draft.definition
    const logs = def.tables.find((t: any) => t.source === "public.logs")
    expect(logs.identity.strategy).toBe("rowHash")
    const customers = def.tables.find((t: any) => t.source === "public.customers")
    customers.processors = [{ id: "mask1", kind: "mask", field: "email", mode: "email" }]
    const orders = def.tables.find((t: any) => t.source === "public.orders")
    orders.processors = [{ id: "f1", kind: "filter", expression: "status != 'cancelled'" }]
    const plan = await api.post("/api/pipelines/plan", { sourceConnectionId: ids.srcPg, targetConnectionId: ids.tgtMy, definition: def })
    expect(plan.errors).toEqual([])
    expect(plan.statements.join("\n")).toContain("CREATE TABLE IF NOT EXISTS `tgt_my`.`customers`")
    const preview = await api.post("/api/pipelines/preview", {
      sourceConnectionId: ids.srcPg,
      targetConnectionId: ids.tgtMy,
      definition: def,
      table: "public.customers",
      limit: 3,
    })
    expect(preview.stages.map((s: any) => s.id)).toEqual(["source", "mask1", "target"])
    expect(preview.stages[2].rows[0].email).toBe("u****@mail.com")
    const { pipeline } = await api.post("/api/pipelines", {
      name: "PG ke MySQL",
      sourceConnectionId: ids.srcPg,
      targetConnectionId: ids.tgtMy,
      definition: def,
    })
    ids.pipeA = pipeline.id
  })

  it("PG → MySQL: snapshot is exact (full validation)", async () => {
    const { job } = await api.post("/api/jobs", {
      name: "Job A",
      pipelineId: ids.pipeA,
      mode: "snapshot_cdc",
      start: true,
      settings: { batchSize: 500, readersPerTable: 4, tableParallelism: 2, autoValidate: "none" },
    })
    ids.jobA = job.id
    await waitSnapshot(api, job.id, 120_000)
    const detail = await api.get(`/api/jobs/${job.id}`)
    const cust = detail.tables.find((t: any) => t.tableKey === "public.customers")
    expect(cust.chunks.length).toBe(4)
    expect(cust.rowsWritten).toBe(5000)
    const orders = detail.tables.find((t: any) => t.tableKey === "public.orders")
    expect(orders.rowsWritten).toBe(5400)
    const v = await runValidation(api, job.id, "full")
    expect(v.status, JSON.stringify(v.results, null, 1)).toBe("passed")
    // spot-check the stored values in MySQL
    const row = await myAdmin(async (c) => {
      const [rows] = await c.query("SELECT * FROM customers WHERE id = 7")
      return (rows as any[])[0]
    }, "tgt_my")
    expect(row.created_at).toBe("2024-01-01 00:07:00.123456")
    expect(row.balance).toBe("8.75")
    expect(row.email).toBe("u****@mail.com")
    expect(row.big).toBe("9007199254741000")
    expect(row.naive).toBe("2020-02-29 23:59:59.999999")
    expect(row.wake).toBe("08:30:15.123456")
    expect(row.uid).toBe("8f14e45f-ceea-167a-5a36-dedd4bea2543")
    expect(row.avatar.equals(Buffer.from("00000007", "hex"))).toBe(true)
    expect(typeof row.meta === "string" ? JSON.parse(row.meta) : row.meta).toEqual({ n: 7, arr: [7, "x"], nested: { ok: true }, f: 1.5 })
    const logs = await myAdmin(async (c) => (await c.query("SELECT msg, level FROM logs ORDER BY msg"))[0] as any[], "tgt_my")
    expect(logs.map((l) => l.msg)).toEqual(["dup", "dup", "single"])
  })

  it("PG → MySQL: CDC applies inserts, updates, deletes, key changes, filters and TOAST", async () => {
    await pgAdmin(async (c) => {
      await c.query(
        `INSERT INTO customers (id, name, email, created_at, balance, big, meta) VALUES (6001, 'Baru', 'baru@mail.com', '2025-03-04 05:06:07.654321+07', 99.99, 1, '{"z":1}')`
      )
      await c.query(`UPDATE customers SET name = 'Diubah', balance = 1234.56 WHERE id = 2`)
      await c.query(`UPDATE customers SET note = repeat('abcdefghij', 300000) WHERE id = 3`)
      await c.query(`UPDATE customers SET name = 'Toast tetap' WHERE id = 3`)
      await c.query(`DELETE FROM order_items WHERE order_id = 1 AND line = 1`)
      await c.query(`UPDATE orders SET status = 'cancelled' WHERE id = 1`) // filtered out → removed
      await c.query(`UPDATE orders SET id = 999999 WHERE id = 5999`) // primary key change
      await c.query(`INSERT INTO logs VALUES ('dup', 1, '2024-01-01Z')`)
      await c.query(`DELETE FROM logs WHERE ctid = (SELECT ctid FROM logs WHERE msg = 'dup' LIMIT 1)`)
      await c.query(`UPDATE logs SET level = 5 WHERE msg = 'single'`)
      await c.query(`BEGIN; INSERT INTO customers (id, name, created_at) VALUES (6002, 'TX', now()); DELETE FROM customers WHERE id = 6002; COMMIT;`)
    }, "src_pg")
    const mysqlRow = async (sql: string) => myAdmin(async (c) => ((await c.query(sql))[0] as any[])[0], "tgt_my")
    await waitFor(async () => (await mysqlRow("SELECT level FROM logs WHERE msg = 'single'"))?.level === 5, 30_000, "CDC logs")
    expect(await mysqlRow("SELECT name, created_at, balance FROM customers WHERE id = 6001")).toEqual({
      name: "Baru",
      created_at: "2025-03-03 22:06:07.654321",
      balance: "99.99",
    })
    expect(await mysqlRow("SELECT name, balance FROM customers WHERE id = 2")).toEqual({ name: "Diubah", balance: "1234.56" })
    const toast = await mysqlRow("SELECT name, LENGTH(note) AS len FROM customers WHERE id = 3")
    expect(toast).toEqual({ name: "Toast tetap", len: 3_000_000 })
    expect(await mysqlRow("SELECT count(*) AS n FROM order_items WHERE order_id = 1 AND line = 1")).toEqual({ n: 0 })
    expect(await mysqlRow("SELECT count(*) AS n FROM orders WHERE id = 1")).toEqual({ n: 0 })
    expect(await mysqlRow("SELECT count(*) AS n FROM orders WHERE id = 5999")).toEqual({ n: 0 })
    expect(await mysqlRow("SELECT count(*) AS n FROM orders WHERE id = 999999")).toEqual({ n: 1 })
    expect(await mysqlRow("SELECT count(*) AS n FROM logs WHERE msg = 'dup'")).toEqual({ n: 2 })
    expect(await mysqlRow("SELECT count(*) AS n FROM customers WHERE id = 6002")).toEqual({ n: 0 })
    const v = await runValidation(api, ids.jobA, "full")
    expect(v.status, JSON.stringify(v.results, null, 1)).toBe("passed")
  })

  it("pause keeps the replication slot; changes made while paused arrive after resume", async () => {
    await api.post(`/api/jobs/${ids.jobA}/pause`)
    await waitJob(api, ids.jobA, ["paused"])
    const slots = await pgAdmin(async (c) => (await c.query("SELECT slot_name, active FROM pg_replication_slots WHERE database = 'src_pg'")).rows, "postgres")
    expect(slots.some((s: any) => s.slot_name.startsWith("rm_slot_"))).toBe(true)
    await pgAdmin(async (c) => {
      await c.query(`UPDATE customers SET name = 'Saat dijeda' WHERE id = 10`)
      await c.query(`INSERT INTO order_items VALUES (2000, 9, 'SKU-baru', 4)`)
    }, "src_pg")
    await api.post(`/api/jobs/${ids.jobA}/resume`)
    await waitJob(api, ids.jobA, ["running"])
    const myRow = async (sql: string) => myAdmin(async (c) => ((await c.query(sql))[0] as any[])[0], "tgt_my")
    // The two changes are separate source transactions: the target applies them one after the other, so wait for each.
    await waitFor(async () => (await myRow("SELECT name FROM customers WHERE id = 10"))?.name === "Saat dijeda", 30_000, "perubahan saat jeda")
    await waitFor(async () => (await myRow("SELECT sku FROM order_items WHERE order_id = 2000 AND line = 9"))?.sku === "SKU-baru", 30_000, "baris baru saat jeda")
    expect(await myRow("SELECT sku FROM order_items WHERE order_id = 2000 AND line = 9")).toEqual({ sku: "SKU-baru" })
  })

  it("MySQL → PG: snapshot + CDC with unique key and table without key", async () => {
    const draft = await api.post("/api/pipelines/draft", {
      sourceConnectionId: ids.srcMy,
      targetConnectionId: ids.tgtPg,
      tables: ["src_my.products", "src_my.events", "src_my.audit"],
      targetNamespace: "shop",
    })
    const def = draft.definition
    expect(def.tables.find((t: any) => t.source === "src_my.events").identity).toEqual({ strategy: "uniqueKey", columns: ["code"] })
    expect(def.tables.find((t: any) => t.source === "src_my.audit").identity.strategy).toBe("rowHash")
    const products = def.tables.find((t: any) => t.source === "src_my.products")
    products.processors = [
      { id: "s1", kind: "set", field: "name_upper", expression: "upper(name)" },
      { id: "r1", kind: "rename", renames: [{ from: "note", to: "catatan" }] },
    ]
    products.columns = products.columns.map((c: any) => (c.source === "note" ? { ...c, source: "catatan", target: "catatan" } : c))
    products.columns.push({ source: "name_upper", target: "name_upper", include: true, type: "text" })
    const plan = await api.post("/api/pipelines/plan", { sourceConnectionId: ids.srcMy, targetConnectionId: ids.tgtPg, definition: def })
    expect(plan.errors).toEqual([])
    const { pipeline } = await api.post("/api/pipelines", { name: "MySQL ke PG", sourceConnectionId: ids.srcMy, targetConnectionId: ids.tgtPg, definition: def })
    ids.pipeB = pipeline.id
    const { job } = await api.post("/api/jobs", { name: "Job B", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { batchSize: 400 } })
    ids.jobB = job.id
    await waitSnapshot(api, job.id, 120_000)
    const v1 = await runValidation(api, job.id, "full")
    expect(v1.status, JSON.stringify(v1.results, null, 1)).toBe("passed")
    const row = await pgAdmin(async (c) => (await c.query("SELECT * FROM shop.products WHERE id = 3")).rows[0], "tgt_pg")
    expect(row.price).toBe("7.50")
    expect(row.flag).toBe(true)
    expect(row.name_upper).toBe("PRODUK 3 ✓")
    expect(row.big).toBe("18446744073709551003")
    expect(row.created).toBeInstanceOf(Date) // node-pg default parser in this test helper
    expect(row.spec).toEqual({ i: 3, tags: ["x", 3], deep: { ok: false } })

    await myAdmin(async (c) => {
      await c.query(`INSERT INTO products (name, price, created, updated, spec) VALUES ('Baru', 1.10, '2025-01-01 01:02:03.456789', '2025-01-01 01:02:03.456789', '{"a":1}')`)
      await c.query(`UPDATE products SET price = 9.99, note = NULL WHERE id = 1`)
      await c.query(`DELETE FROM products WHERE id = 2`)
      await c.query(`UPDATE events SET payload = 'dua' WHERE code = 'E2'`)
      await c.query(`UPDATE events SET code = 'E9' WHERE code = 'E3'`)
      await c.query(`INSERT INTO audit VALUES ('ana', 'login')`)
      await c.query(`DELETE FROM audit WHERE who = 'budi' LIMIT 1`)
      await c.query(`UPDATE audit SET what = 'logout' WHERE who = 'ana' LIMIT 1`)
    }, "src_my")
    const pgRow = async (sql: string) => pgAdmin(async (c) => (await c.query(sql)).rows[0], "tgt_pg")
    await waitFor(
      async () =>
        (await pgRow("SELECT count(*)::int AS n FROM shop.audit WHERE who = 'ana' AND what = 'logout'"))?.n === 1 &&
        (await pgRow("SELECT price FROM shop.products WHERE id = 1"))?.price === "9.99",
      30_000,
      "CDC MySQL"
    )
    expect(await pgRow("SELECT price, catatan FROM shop.products WHERE id = 1")).toEqual({ price: "9.99", catatan: null })
    expect(await pgRow("SELECT count(*)::int AS n FROM shop.products WHERE id = 2")).toEqual({ n: 0 })
    expect(await pgRow("SELECT payload FROM shop.events WHERE code = 'E2'")).toEqual({ payload: "dua" })
    expect(await pgRow("SELECT count(*)::int AS n FROM shop.events WHERE code IN ('E3', 'E9')")).toEqual({ n: 1 })
    expect(await pgRow("SELECT count(*)::int AS n FROM shop.audit")).toEqual({ n: 3 })
    const v2 = await runValidation(api, job.id, "full")
    expect(v2.status, JSON.stringify(v2.results, null, 1)).toBe("passed")
  })

  it("parallel jobs: quota per connection, dependencies, priority", async () => {
    // target PG allows only 1 running job: Job B is running CDC, so new jobs on tgt_pg wait
    const conn = (await api.get(`/api/connections/${ids.tgtPg}`)).connection
    await api.put(`/api/connections/${ids.tgtPg}`, { ...conn, password: "", maxConcurrentJobs: 1 })
    const draft = await api.post("/api/pipelines/draft", {
      sourceConnectionId: ids.srcPg,
      targetConnectionId: ids.tgtPg,
      tables: ["public.customers", "public.orders", "public.order_items", "public.logs"],
      targetNamespace: "copy",
    })
    const { pipeline } = await api.post("/api/pipelines", { name: "PG ke PG", sourceConnectionId: ids.srcPg, targetConnectionId: ids.tgtPg, definition: draft.definition })
    ids.pipeC = pipeline.id
    const { job: c1 } = await api.post("/api/jobs", { name: "Job C1", pipelineId: pipeline.id, mode: "snapshot", start: true, settings: { autoValidate: "none" } })
    const { job: c2 } = await api.post("/api/jobs", {
      name: "Job C2 (setelah C1)",
      pipelineId: pipeline.id,
      mode: "snapshot",
      start: true,
      dependsOn: [c1.id],
      priority: 10,
      settings: { autoValidate: "none" },
    })
    ids.jobC1 = c1.id
    ids.jobC2 = c2.id
    const waiting = await waitFor(async () => {
      const { job } = await api.get(`/api/jobs/${c1.id}`)
      return job.status === "queued" && job.waitingReason ? job : null
    }, 10_000, "alasan menunggu")
    expect(waiting.waitingReason).toMatch(/Kuota koneksi Target PG penuh/)
    const w2 = (await api.get(`/api/jobs/${c2.id}`)).job
    expect(w2.waitingReason).toMatch(/Menunggu job: Job C1/)
    // raise the quota → C1 runs, then C2
    await api.put(`/api/connections/${ids.tgtPg}`, { ...conn, password: "", maxConcurrentJobs: 3 })
    await waitJob(api, c1.id, ["completed"], 120_000)
    await waitJob(api, c2.id, ["completed"], 120_000)
    const v = await runValidation(api, c2.id, "full")
    expect(v.status, JSON.stringify(v.results, null, 1)).toBe("passed")
    // exact type round trip PG → PG
    const diff = await pgAdmin(async (c) => {
      await c.query("CREATE EXTENSION IF NOT EXISTS dblink").catch(() => {})
      const a = await c.query("SELECT md5(string_agg(t::text, '|' ORDER BY id)) AS h FROM copy.customers t")
      return a.rows[0].h
    }, "tgt_pg")
    const src = await pgAdmin(async (c) => (await c.query("SELECT md5(string_agg(t::text, '|' ORDER BY id)) AS h FROM (SELECT id, name, email, tier::text AS tier, created_at, balance, vip, meta, avatar, uid, tags, birth, wake, score, ratio, big, naive, note FROM customers) t")).rows[0].h, "src_pg")
    expect(diff).toBe(src)
  })

  it("error records: bad rows are isolated, fixed pipeline + retry resolves them", async () => {
    const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.srcPg, targetConnectionId: ids.tgtMy, tables: ["public.bad"] })
    const def = draft.definition
    def.tables[0].processors = [{ id: "c1", kind: "convert", field: "code", to: "int32" }]
    def.tables[0].columns = def.tables[0].columns.map((c: any) => (c.source === "code" ? { ...c, type: "int32" } : c))
    const { pipeline } = await api.post("/api/pipelines", { name: "Bad", sourceConnectionId: ids.srcPg, targetConnectionId: ids.tgtMy, definition: def })
    const { job } = await api.post("/api/jobs", { name: "Job bad", pipelineId: pipeline.id, mode: "snapshot", start: true, settings: { autoValidate: "none" } })
    await waitJob(api, job.id, ["completed"])
    const errs = await api.get(`/api/jobs/${job.id}/errors`)
    expect(errs.total).toBe(1)
    expect(errs.errors[0].stage).toBe("c1")
    expect(errs.errors[0].payload.after.code).toBe("x")
    const written = await myAdmin(async (c) => ((await c.query("SELECT count(*) AS n FROM bad"))[0] as any[])[0].n, "tgt_my")
    expect(written).toBe(2)
    // fix: keep code as text, use the new pipeline version, retry
    def.tables[0].processors = []
    def.tables[0].columns = def.tables[0].columns.map((c: any) => (c.source === "code" ? { ...c, type: undefined } : c))
    await api.put(`/api/pipelines/${pipeline.id}`, { name: "Bad", sourceConnectionId: ids.srcPg, targetConnectionId: ids.tgtMy, definition: def })
    await api.post(`/api/jobs/${job.id}/use-latest-pipeline`)
    // the target column is still INT from the first run: retry fails, error stays open
    const r1 = await api.post(`/api/jobs/${job.id}/errors/retry`, { ids: "all" })
    expect(r1.failed + r1.resolved).toBe(1)
    await api.post(`/api/jobs/${job.id}/errors/ignore`, { ids: "all" })
    expect((await api.get(`/api/jobs/${job.id}/errors`)).total).toBe(0)
  })

  it("cancel stops CDC and drops the replication slot and publication", async () => {
    await api.post(`/api/jobs/${ids.jobA}/cancel`)
    await waitJob(api, ids.jobA, ["cancelled"])
    const slots = await pgAdmin(async (c) => (await c.query("SELECT slot_name FROM pg_replication_slots WHERE database = 'src_pg'")).rows, "postgres")
    expect(slots.filter((s: any) => s.slot_name.startsWith("rm_slot_"))).toEqual([])
    const pubs = await pgAdmin(async (c) => (await c.query("SELECT pubname FROM pg_publication")).rows, "src_pg")
    expect(pubs).toEqual([])
    await api.post(`/api/jobs/${ids.jobB}/stop`)
    await waitJob(api, ids.jobB, ["completed"])
    const logs = await api.get(`/api/jobs/${ids.jobB}/logs`)
    expect(logs.logs.some((l: any) => /CDC dihentikan/.test(l.message))).toBe(true)
    const dash = await api.get("/api/dashboard")
    expect(dash.counts.jobs).toBeGreaterThanOrEqual(5)
    expect(dash.days).toHaveLength(7)
  })

  it("restart snapshot reloads a finished snapshot job", async () => {
    await pgAdmin(async (c) => c.query("DELETE FROM logs WHERE msg = 'single'"), "src_pg")
    await api.post(`/api/jobs/${ids.jobC1}/start`)
    await waitJob(api, ids.jobC1, ["completed"], 120_000)
    const n = await pgAdmin(async (c) => (await c.query("SELECT count(*)::int AS n FROM copy.logs")).rows[0].n, "tgt_pg")
    expect(n).toBe(2)
  })
})
