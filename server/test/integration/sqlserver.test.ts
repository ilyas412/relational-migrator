import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest"
import { Api, pgAdmin, recreatePgDb, runValidation, slow, startServer, waitFor, waitJob, waitSnapshot, type Server } from "./helpers.js"
import { dropMsDb, enableTableCdc, hasSqlServer, msAdmin, msExec, msQuery, msSessions, parseSqlServerUrl, recreateMsDb, sqlServerConfig, SQLSERVER_TEST_URL } from "./sqlserver-helpers.js"
import type { ConnectionConfig } from "../../src/connectors/types.js"

/**
 * SQL Server end to end through the API (SQL Server → PG and PG → SQL Server): snapshot in SNAPSHOT isolation with a
 * commit-time point, full validation, CDC from SQL Server's Change Data Capture (insert/update/delete, key change, key
 * swap in one transaction, LOB update, '' ≠ NULL), a table without a key, a transaction open when the job starts,
 * ADD COLUMN while CDC runs (second capture instance), TRUNCATE refused, pause/resume, "Selesaikan CDC" without
 * sessions left. Needs SQLSERVER_TEST_URL/SQLSERVER_ADMIN_URL (server/scripts/sqlserver-uji.sh url); skipped otherwise.
 */
const MS_SRC = "rm_it_src"
const MS_TGT = "rm_it_tgt"
const TGT_LOGIN = "rm_it_app"
const PG_SRC = "st_ms_src"
const PG_TGT = "st_ms_tgt"

let server: Server
let api: Api
let msTgt: ConnectionConfig
const ids: Record<string, string> = {}

const pgConn = (name: string, database: string) => ({ name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {} })
const msConn = (name: string, cfg: ConnectionConfig, options: Record<string, unknown> = {}) => ({
  name,
  type: "sqlserver",
  host: cfg.host,
  port: cfg.port,
  database: cfg.database,
  username: cfg.username,
  password: cfg.password,
  options: { ssl: "require", ...options },
})
const reader = () => parseSqlServerUrl(SQLSERVER_TEST_URL!).user

describe.skipIf(!hasSqlServer)("SQL Server (CDC bawaan)", () => {
  beforeAll(async () => {
    await Promise.all([recreatePgDb(PG_SRC), recreatePgDb(PG_TGT)])
    await recreateMsDb(MS_SRC)
    msTgt = (await recreateMsDb(MS_TGT, { cdc: false, targetLogin: TGT_LOGIN }))!
    await msExec(MS_SRC, [
      `CREATE TABLE dbo.items (id int NOT NULL PRIMARY KEY, name nvarchar(100) NOT NULL, note nvarchar(200) NULL, price decimal(12,2) NULL,
         qty tinyint NULL, ratio float NULL, active bit NULL, born date NULL, created datetime2(6) NULL, legacy datetime NULL,
         body nvarchar(max) NULL, pic varbinary(max) NULL, uid uniqueidentifier NULL, total AS (price * 2))`,
      `WITH n AS (SELECT TOP (3000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS i FROM sys.all_objects a CROSS JOIN sys.all_objects b)
       INSERT dbo.items (id, name, note, price, qty, ratio, active, born, created, legacy, body, pic, uid)
       SELECT i, CONCAT(N'barang ', i), CASE WHEN i % 10 = 0 THEN NULL WHEN i % 10 = 1 THEN N'' ELSE CONCAT(N'catatan ', i) END,
              i * 1.25, i % 256, i / 3.0, i % 2, DATEADD(day, i, '2000-01-01'), DATEADD(second, i, CAST('2024-01-01 00:00:00.123456' AS datetime2(6))),
              DATEADD(second, i, CAST('2024-01-01 00:00:00.003' AS datetime)),
              CASE WHEN i = 7 THEN REPLICATE(CAST(N'y' AS nvarchar(max)), 20000) END, CASE WHEN i = 8 THEN 0x00FF10 END,
              CASE WHEN i = 9 THEN 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11' END
         FROM n`,
      `INSERT dbo.items (id, name, note, price, qty) VALUES (-2147483648, N'ꦲꦏ꧀ꦱꦫ 😀 O''Brien', N'baris1' + NCHAR(10) + N'baris2', 9999999999.99, 255)`,
      `CREATE TABLE dbo.logs (at datetime2(3) NOT NULL, msg nvarchar(200) NULL)`,
      `INSERT dbo.logs VALUES ('2024-01-01 00:00:00', N'satu'), ('2024-01-01 00:00:00', N'satu'), ('2024-01-02 00:00:00', NULL)`,
    ])
    await enableTableCdc(MS_SRC, "dbo", "items", { net: true })
    await enableTableCdc(MS_SRC, "dbo", "logs")
    await pgAdmin(async (c) => {
      await c.query(`CREATE TABLE products (id integer PRIMARY KEY, name text NOT NULL, note text, price numeric(12,2), active boolean,
        born date, created timestamp(6), payload jsonb, raw bytea, tz timestamptz, code varchar(20))`)
      await c.query(`INSERT INTO products SELECT g, 'produk ' || g, CASE WHEN g % 10 = 0 THEN NULL WHEN g % 10 = 1 THEN '' ELSE 'n' || g END,
        g * 0.5, g % 2 = 0, DATE '1999-12-31' + g, TIMESTAMP '2024-02-29 23:59:59.999999' - g * INTERVAL '1 minute',
        jsonb_build_object('g', g, 'arr', jsonb_build_array(1, 'dua')), CASE WHEN g = 5 THEN '\\x00ff'::bytea END, TIMESTAMPTZ '2024-01-01 07:00:00+07' + g * INTERVAL '1 hour',
        CASE WHEN g = 3 THEN 'Aa' WHEN g = 4 THEN 'aA' END
        FROM generate_series(1, 2000) g`)
    }, PG_SRC)
    server = await startServer("st_ms_meta", 4032)
    api = new Api(server.base)
    await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  }, slow(300_000))

  afterAll(async () => {
    await server?.stop()
    await dropMsDb(MS_SRC).catch(() => {})
    await dropMsDb(MS_TGT, [TGT_LOGIN]).catch(() => {})
  }, slow(120_000))

  it("connections: test, schema, prerequisites with fix commands", async () => {
    const src = sqlServerConfig(MS_SRC)
    const bad = await api.post("/api/connections/test", { ...msConn("salah", src), password: "salah-sekali" })
    expect(bad.ok).toBe(false)
    expect(bad.error).toMatch(/Login failed/i)
    for (const [key, body] of Object.entries({
      msSrc: msConn("SQL Server sumber", src, { schemas: ["dbo"] }),
      msTgt: msConn("SQL Server target", msTgt),
      pgSrc: pgConn("PG sumber", PG_SRC),
      pgTgt: pgConn("PG target", PG_TGT),
    })) {
      const { connection } = await api.post("/api/connections", body)
      ids[key] = connection.id
      const t = await api.post(`/api/connections/${connection.id}/test`)
      expect(t.ok, `${key}: ${t.error}`).toBe(true)
    }
    const schema = await api.get(`/api/connections/${ids.msSrc}/schema?tables=dbo.items,dbo.logs&refresh=1`)
    const items = schema.tables.find((t: any) => t.key === "dbo.items")
    expect(items.primaryKey).toEqual(["id"])
    expect(Object.fromEntries(items.columns.map((c: any) => [c.name, c.type]))).toEqual({
      id: "int32", name: "string", note: "string", price: "decimal", qty: "int16", ratio: "float64", active: "boolean", born: "date",
      created: "timestamp", legacy: "timestamp", body: "text", pic: "binary", uid: "uuid",
    })
    // a database with CDC just enabled has no log scan session for a few seconds: the check says so, then turns ok
    const byKey = await waitFor(async () => {
      const pre = await api.post(`/api/connections/${ids.msSrc}/prerequisites`, { tables: ["dbo.items", "dbo.logs"], cdc: true })
      const m = Object.fromEntries(pre.checks.map((c: any) => [c.key, c]))
      return m.capture_job.ok ? m : null
    }, slow(60_000), "job capture berjalan")
    expect(byKey.cdc_database.ok).toBe(true)
    expect(byKey.cdc_tables.ok).toBe(true)
    expect(byKey.snapshot_isolation.ok).toBe(true)
    expect(byKey.capture_job.ok, byKey.capture_job.detail).toBe(true)
    expect(byKey.computed_columns.detail).toContain("total")
    // a table without CDC: the fix is the exact sp_cdc_enable_table command
    await msExec(MS_SRC, [`CREATE TABLE dbo.tanpa_cdc (id int PRIMARY KEY)`])
    const pre2 = await api.post(`/api/connections/${ids.msSrc}/prerequisites`, { tables: ["dbo.tanpa_cdc"], cdc: true })
    const t2 = pre2.checks.find((c: any) => c.key === "cdc_tables")
    expect(t2.ok).toBe(false)
    expect(t2.fix).toContain("EXEC sys.sp_cdc_enable_table @source_schema = N'dbo', @source_name = N'tanpa_cdc'")
  })

  it("TRUNCATE is refused on a table with CDC (SQL Server does not log it to CDC)", async () => {
    await expect(msExec(MS_SRC, [`TRUNCATE TABLE dbo.logs`])).rejects.toThrow(/Cannot truncate table .* because it is published for replication or enabled for Change Data Capture/i)
  })

  it("SQL Server → PG: snapshot, full validation, CDC edge cases, keyless table, ADD COLUMN, pause/resume, no session left", async () => {
    onTestFailed(async () => {
      console.log(server.logs().slice(-8000))
      if (ids.jobMsPg) console.log(JSON.stringify(await api.get(`/api/jobs/${ids.jobMsPg}`).catch((e) => e.message), null, 1).slice(0, 4000))
    })
    // a transaction open when the job starts: its row must arrive (snapshot waits for it or CDC applies it)
    let releaseOpen!: () => void
    const openTx = msAdmin(async (p) => {
      const tx = p.transaction()
      await tx.begin()
      await tx.request().query(`INSERT dbo.items (id, name) VALUES (777777, N'transaksi terbuka')`)
      await new Promise<void>((r) => (releaseOpen = r))
      await tx.commit()
    }, MS_SRC)
    await waitFor(async () => !!releaseOpen, 10_000, "transaksi terbuka")

    const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.msSrc, targetConnectionId: ids.pgTgt, tables: ["dbo.items", "dbo.logs"], targetNamespace: "public" })
    const def = draft.definition
    expect(def.tables.map((t: any) => t.target.name).sort()).toEqual(["items", "logs"])
    const { pipeline } = await api.post("/api/pipelines", { name: "SQL Server ke PG", sourceConnectionId: ids.msSrc, targetConnectionId: ids.pgTgt, definition: def })
    const { job } = await api.post("/api/jobs", {
      name: "MS→PG",
      pipelineId: pipeline.id,
      mode: "snapshot_cdc",
      start: true,
      settings: { batchSize: 500, readersPerTable: 4, tableParallelism: 2, autoValidate: "none" },
    })
    ids.jobMsPg = job.id
    await new Promise((r) => setTimeout(r, 2000))
    releaseOpen()
    await openTx
    await waitSnapshot(api, job.id, slow(180_000))
    expect((await runValidation(api, job.id, "full")).status).toBe("passed")
    const row = await pgAdmin(async (c) => (await c.query(`SELECT * FROM items WHERE id = 7`)).rows[0], PG_TGT)
    expect(row.body.length).toBe(20000)
    expect(row.price).toBe("8.75")
    expect(row.total).toBeUndefined()
    const t = await pgAdmin(
      async (c) => (await c.query(`SELECT created::text c, legacy::text l, note, (SELECT note FROM items WHERE id = 10) n10, (SELECT qty FROM items WHERE id = -2147483648) q FROM items WHERE id = 11`)).rows[0],
      PG_TGT
    )
    expect(t).toEqual({ c: "2024-01-01 00:00:11.123456", l: "2024-01-01 00:00:11.003", note: "", n10: null, q: 255 })
    await waitFor(async () => (await pgAdmin(async (c) => (await c.query(`SELECT count(*)::int n FROM items WHERE id = 777777`)).rows[0].n, PG_TGT)) === 1, 60_000, "baris transaksi terbuka")
    expect(await pgAdmin(async (c) => (await c.query(`SELECT count(*)::int n FROM logs`)).rows[0].n, PG_TGT)).toBe(3)

    await msExec(MS_SRC, [
      `INSERT dbo.items (id, name, note, body) VALUES (5001, N'baru', N'', REPLICATE(CAST(N'm' AS nvarchar(max)), 5000))`,
      `UPDATE dbo.items SET name = N'diubah', price = 1.5 WHERE id BETWEEN 100 AND 110`,
      `DELETE dbo.items WHERE id BETWEEN 200 AND 209`,
      `UPDATE dbo.items SET id = 700000 WHERE id = 300`,
      `UPDATE dbo.items SET body = N'lob diubah' WHERE id = 7`,
      // LOB untouched by an update: the change table has NULL for it, the target must keep the value
      `UPDATE dbo.items SET note = N'lob tetap' WHERE id = 5001`,
      `BEGIN TRAN; UPDATE dbo.items SET id = -1 WHERE id = 1; UPDATE dbo.items SET id = 1 WHERE id = 2; UPDATE dbo.items SET id = 2 WHERE id = -1; COMMIT`,
      `BEGIN TRAN; INSERT dbo.items (id, name) VALUES (6001, N'sementara'); DELETE dbo.items WHERE id = 6001; COMMIT`,
      `WITH n AS (SELECT TOP (2000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS i FROM sys.all_objects a CROSS JOIN sys.all_objects b)
       INSERT dbo.items (id, name) SELECT 10000 + i, N'massal' FROM n`,
      `INSERT dbo.logs VALUES ('2024-01-03 00:00:00', N'baru')`,
      `DELETE TOP (1) FROM dbo.logs WHERE msg = N'satu'`,
      `UPDATE dbo.logs SET msg = N'kosong' WHERE msg IS NULL`,
    ])
    // logs: jumlah baris awal sudah 3, jadi tunggu juga isi tiap perubahan (insert, delete, update NULL)
    await waitFor(async () => {
      const r = await pgAdmin(
        async (c) =>
          (
            await c.query(
              `SELECT count(*)::int n, count(*) FILTER (WHERE name = 'diubah')::int u, count(*) FILTER (WHERE id = 700000)::int k,
                      max(CASE WHEN id = 7 THEN body END) b, max(CASE WHEN id = 5001 THEN length(body) END) l5, max(CASE WHEN id = 5001 THEN note END) n5,
                      (SELECT count(*)::int FROM logs) lg, (SELECT count(*)::int FROM logs WHERE msg IS NULL) ln,
                      (SELECT count(*)::int FROM logs WHERE msg = 'satu') l1, (SELECT count(*)::int FROM logs WHERE msg = 'baru') lb FROM items`
            )
          ).rows[0],
        PG_TGT
      )
      return r.n === 3001 + 1 + 1 - 10 + 2000 && r.u === 11 && r.k === 1 && r.b === "lob diubah" && r.l5 === 5000 && r.n5 === "lob tetap" && r.lg === 3 && r.ln === 0 && r.l1 === 1 && r.lb === 1 ? r : null
    }, slow(120_000), "CDC SQL Server → PG")
    const swapped = await pgAdmin(async (c) => (await c.query(`SELECT id, name FROM items WHERE id IN (1, 2) ORDER BY id`)).rows, PG_TGT)
    expect(swapped).toEqual([
      { id: 1, name: "barang 2" },
      { id: 2, name: "barang 1" },
    ])
    expect((await runValidation(api, job.id, "full")).status).toBe("passed")

    // ADD COLUMN while CDC runs: the old capture instance does not capture it (warning); a second instance does
    await msExec(MS_SRC, [`ALTER TABLE dbo.items ADD extra nvarchar(50) NULL`, `UPDATE dbo.items SET extra = N'tanpa instance', name = N'sebelum v2' WHERE id = 20`])
    await waitFor(async () => {
      const d = JSON.stringify(await api.get(`/api/jobs/${job.id}`))
      return d.includes("Kolom baru tidak ditangkap CDC") && d.includes("extra")
    }, slow(60_000), "peringatan kolom tidak ditangkap")
    await enableTableCdc(MS_SRC, "dbo", "items", { instance: "dbo_items_v2" })
    await msExec(MS_SRC, [`UPDATE dbo.items SET extra = N'dengan v2', name = N'sesudah v2' WHERE id = 21`])
    await waitFor(async () => {
      const r = await pgAdmin(async (c) => (await c.query(`SELECT name FROM items WHERE id = 21`)).rows[0], PG_TGT)
      return r?.name === "sesudah v2"
    }, slow(120_000), "perubahan lewat capture instance kedua")
    expect((await pgAdmin(async (c) => (await c.query(`SELECT name FROM items WHERE id = 20`)).rows[0], PG_TGT)).name).toBe("sebelum v2")
    // the second instance carries the new column: the engine adds it to the target and fills it from then on
    await waitFor(async () => (await pgAdmin(async (c) => (await c.query(`SELECT extra FROM items WHERE id = 21`)).rows[0], PG_TGT).catch(() => null))?.extra === "dengan v2", slow(60_000), "kolom baru di target")
    // the DBA then drops the old capture instance: the stream goes on with the second one only
    await msExec(MS_SRC, [`EXEC sys.sp_cdc_disable_table @source_schema = N'dbo', @source_name = N'items', @capture_instance = N'dbo_items'`])
    await msExec(MS_SRC, [`UPDATE dbo.items SET name = N'hanya v2' WHERE id = 22`])
    await waitFor(async () => (await pgAdmin(async (c) => (await c.query(`SELECT name FROM items WHERE id = 22`)).rows[0], PG_TGT)).name === "hanya v2", slow(120_000), "setelah instance lama dihapus")
    // a value written to the new column before the second instance existed was never captured: the full
    // validation finds it (documented limitation; fixed by touching the rows again or by a new snapshot)
    const gap = await runValidation(api, job.id, "full")
    expect(gap.status).toBe("failed")
    expect(JSON.stringify(gap.results)).toMatch(/"key":\{"id":20\},"actual":null,"column":"extra"/)
    await msExec(MS_SRC, [`UPDATE dbo.items SET extra = N'diulang' WHERE id = 20`])

    // a quiet source is reported idle with the lag back near 0
    await waitFor(async () => {
      const { job: j } = await api.get(`/api/jobs/${job.id}`)
      return j.lagMs !== null && j.lagMs <= 3000 && j.cdcState === "idle"
    }, slow(90_000), "lag kembali ≤ 3 dtk saat sumber sepi")

    await api.post(`/api/jobs/${job.id}/pause`)
    await waitJob(api, job.id, ["paused"])
    await waitFor(async () => (await msSessions(reader(), MS_SRC)) === 0, slow(60_000), "sesi ditutup saat jeda")
    await msExec(MS_SRC, [`UPDATE dbo.items SET note = N'saat jeda' WHERE id = 3`, `DELETE dbo.items WHERE id = 4`])
    await api.post(`/api/jobs/${job.id}/resume`)
    await waitFor(async () => {
      const r = await pgAdmin(async (c) => (await c.query(`SELECT (SELECT note FROM items WHERE id = 3) n, (SELECT count(*)::int FROM items WHERE id = 4) d`)).rows[0], PG_TGT)
      return r.n === "saat jeda" && r.d === 0
    }, slow(120_000), "perubahan saat jeda")
    expect((await runValidation(api, job.id, "full")).status).toBe("passed")

    await api.post(`/api/jobs/${job.id}/stop`)
    await waitJob(api, job.id, ["completed"], slow(120_000))
    await waitFor(async () => (await msSessions(reader(), MS_SRC)) === 0, slow(60_000), "tidak ada sesi setelah selesai")
  })

  it("PG → SQL Server: snapshot, full validation, CDC, case-sensitive keys, pause/resume", async () => {
    onTestFailed(async () => {
      console.log(server.logs().slice(-6000))
      if (ids.jobPgMs) console.log(JSON.stringify(await api.get(`/api/jobs/${ids.jobPgMs}`).catch((e) => e.message), null, 1).slice(0, 4000))
    })
    const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.pgSrc, targetConnectionId: ids.msTgt, tables: ["public.products"], targetNamespace: "dbo" })
    const def = draft.definition
    const plan = await api.post("/api/pipelines/plan", { sourceConnectionId: ids.pgSrc, targetConnectionId: ids.msTgt, definition: def })
    expect(plan.errors).toEqual([])
    expect(plan.statements.join("\n")).toContain("CREATE TABLE [dbo].[products]")
    const { pipeline } = await api.post("/api/pipelines", { name: "PG ke SQL Server", sourceConnectionId: ids.pgSrc, targetConnectionId: ids.msTgt, definition: def })
    const { job } = await api.post("/api/jobs", { name: "PG→MS", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { batchSize: 500, autoValidate: "none" } })
    ids.jobPgMs = job.id
    await waitSnapshot(api, job.id, slow(180_000))
    const v = await runValidation(api, job.id, "full")
    expect(v.status, JSON.stringify(v.results, null, 1)).toBe("passed")
    const [row] = await msQuery<any>(
      MS_TGT,
      `SELECT id, name, note, CONVERT(varchar(20), price) price, active, CONVERT(varchar(10), born, 23) born, CONVERT(varchar(27), created, 121) created,
              payload, CONVERT(varchar(19), CONVERT(datetime2(0), SWITCHOFFSET(tz, '+00:00')), 120) tz, (SELECT note FROM dbo.products WHERE id = 11) n11
         FROM dbo.products WHERE id = 1`
    )
    expect(row).toMatchObject({ id: 1, name: "produk 1", note: "", price: "0.50", active: false, born: "2000-01-01", created: "2024-02-29 23:58:59.999999", tz: "2024-01-01 01:00:00", n11: "" })
    expect(JSON.parse(row.payload)).toEqual({ g: 1, arr: [1, "dua"] })

    await pgAdmin(async (c) => {
      await c.query(`INSERT INTO products (id, name, note, price, active, code) VALUES (5001, 'baru ✓', 'é', 1.10, true, 'AA'), (5002, 'kosong', '', 0, false, 'aa')`)
      await c.query(`UPDATE products SET name = 'diubah', price = 77.77, payload = '{"x": null}' WHERE id BETWEEN 10 AND 20`)
      await c.query(`DELETE FROM products WHERE id BETWEEN 30 AND 39`)
      await c.query(`UPDATE products SET id = 900000 WHERE id = 40`)
    }, PG_SRC)
    await waitFor(async () => {
      const [r] = await msQuery<any>(MS_TGT, `SELECT COUNT(*) n, SUM(CASE WHEN name = N'diubah' THEN 1 ELSE 0 END) u, SUM(CASE WHEN id = 900000 THEN 1 ELSE 0 END) k FROM dbo.products`)
      return r.n === 1992 && r.u === 11 && r.k === 1 ? r : null
    }, slow(60_000), "CDC PG → SQL Server")
    expect((await runValidation(api, job.id, "full")).status).toBe("passed")

    await api.post(`/api/jobs/${job.id}/pause`)
    await waitJob(api, job.id, ["paused"])
    await pgAdmin((c) => c.query(`UPDATE products SET note = 'saat jeda' WHERE id = 50`), PG_SRC)
    await api.post(`/api/jobs/${job.id}/resume`)
    await waitFor(async () => (await msQuery<any>(MS_TGT, `SELECT note FROM dbo.products WHERE id = 50`))[0]?.note === "saat jeda", slow(120_000), "perubahan saat jeda")
    await api.post(`/api/jobs/${job.id}/stop`)
    await waitJob(api, job.id, ["completed"], slow(120_000))
    expect(await msSessions(TGT_LOGIN, MS_TGT)).toBe(0)
  })
})
