import oracledb from "oracledb"
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest"
import { Api, pgAdmin, recreatePgDb, runValidation, slow, startServer, waitFor, waitJob, waitSnapshot, type Server } from "./helpers.js"
import { dropOraSchema, hasOracle, oraExec, oracleConfig, oraSupplemental, recreateOraSchema } from "./oracle-helpers.js"
import type { ConnectionConfig } from "../../src/connectors/types.js"

/**
 * Oracle end to end through the API (PG → Oracle and Oracle → PG): snapshot, full validation, CDC with LogMiner
 * (insert/update/delete, key change, LOB, '' = NULL), pause/resume, "Selesaikan CDC" without LogMiner sessions left.
 * Needs ORACLE_TEST_URL/ORACLE_ADMIN_URL (server/scripts/oracle-uji.sh url); skipped otherwise.
 */
const SRC_SCHEMA = "RM_ORA_SRC"
const TGT_SCHEMA = "RM_ORA_TGT"
const PG_SRC = "st_ora_src"
const PG_TGT = "st_ora_tgt"

let server: Server
let api: Api
let oraSrc: ConnectionConfig
let oraTgt: ConnectionConfig
const ids: Record<string, string> = {}

const pgConn = (name: string, database: string) => ({ name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {} })
const oraConn = (name: string, cfg: ConnectionConfig, options: Record<string, unknown>) => ({
  name,
  type: "oracle",
  host: cfg.host,
  port: cfg.port,
  database: cfg.database,
  username: cfg.username,
  password: cfg.password,
  options,
})

async function oraQuery<T = Record<string, unknown>>(cfg: ConnectionConfig, sql: string, service?: string): Promise<T[]> {
  const conn = await oracledb.getConnection({ user: cfg.username!, password: cfg.password!, connectString: `${cfg.host}:${cfg.port}/${service ?? cfg.database}` })
  try {
    return ((await conn.execute(sql, [], { outFormat: oracledb.OUT_FORMAT_OBJECT, fetchTypeHandler: (m) => (m.dbType === oracledb.DB_TYPE_NUMBER ? { type: oracledb.STRING } : m.dbType === oracledb.DB_TYPE_CLOB ? { type: oracledb.STRING } : undefined) })).rows ?? []) as T[]
  } finally {
    await conn.close()
  }
}

/** Sessions of the CDC user other than this one (LogMiner runs in CDB$ROOT). */
async function cdcSessions(): Promise<number> {
  const cdc = oracleConfig()
  const rows = await oraQuery<{ N: string }>(cdc, `SELECT COUNT(*) AS N FROM v$session WHERE username = USER AND sid <> SYS_CONTEXT('USERENV', 'SID')`, cdc.options?.cdbService)
  return Number(rows[0].N)
}

describe.skipIf(!hasOracle)("Oracle (LogMiner)", () => {
  beforeAll(async () => {
    await Promise.all([recreatePgDb(PG_SRC), recreatePgDb(PG_TGT)])
    oraSrc = await recreateOraSchema(SRC_SCHEMA)
    oraTgt = await recreateOraSchema(TGT_SCHEMA)
    await oraExec(oraSrc, [
      `CREATE TABLE ITEMS (ID NUMBER(10) PRIMARY KEY, NAME VARCHAR2(100) NOT NULL, NOTE VARCHAR2(200), PRICE NUMBER(12,2), QTY NUMBER(5),
         RATIO BINARY_DOUBLE, ACTIVE NUMBER(1), BORN DATE, CREATED TIMESTAMP(6), BODY CLOB, PIC BLOB)`,
      `INSERT INTO ITEMS SELECT LEVEL, 'barang ' || LEVEL, CASE WHEN MOD(LEVEL, 10) = 0 THEN NULL ELSE 'catatan ' || LEVEL END,
         LEVEL * 1.25, MOD(LEVEL, 100), LEVEL / 3, MOD(LEVEL, 2), DATE '2000-01-01' + LEVEL, TIMESTAMP '2024-01-01 00:00:00.123456' + NUMTODSINTERVAL(LEVEL, 'SECOND'),
         CASE WHEN LEVEL = 7 THEN RPAD(TO_CLOB('x'), 20000, 'y') ELSE NULL END, CASE WHEN LEVEL = 8 THEN HEXTORAW('00FF10') ELSE NULL END
         FROM dual CONNECT BY LEVEL <= 3000`,
      `INSERT INTO ITEMS (ID, NAME, NOTE, PRICE) VALUES (-2147483648, 'ꦲꦏ꧀ꦱꦫ 😀 O''Brien', 'baris1' || CHR(10) || 'baris2', 9999999999.99)`,
    ])
    await oraSupplemental(SRC_SCHEMA, "ITEMS")
    await pgAdmin(async (c) => {
      await c.query(`CREATE TABLE products (id integer PRIMARY KEY, name text NOT NULL, note text, price numeric(12,2), active boolean,
        born date, created timestamp(6), payload jsonb, raw bytea, tz timestamptz)`)
      await c.query(`INSERT INTO products SELECT g, 'produk ' || g, CASE WHEN g % 10 = 0 THEN NULL WHEN g % 10 = 1 THEN '' ELSE 'n' || g END,
        g * 0.5, g % 2 = 0, DATE '1999-12-31' + g, TIMESTAMP '2024-02-29 23:59:59.999999' - g * INTERVAL '1 minute',
        jsonb_build_object('g', g, 'arr', jsonb_build_array(1, 'dua')), CASE WHEN g = 5 THEN '\\x00ff'::bytea END, TIMESTAMPTZ '2024-01-01 07:00:00+07' + g * INTERVAL '1 hour'
        FROM generate_series(1, 2000) g`)
    }, PG_SRC)
    server = await startServer("st_ora_meta", 4031)
    api = new Api(server.base)
    await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
  }, slow(300_000))

  afterAll(async () => {
    await server?.stop()
    await dropOraSchema(SRC_SCHEMA).catch(() => {})
    await dropOraSchema(TGT_SCHEMA).catch(() => {})
  }, slow(120_000))

  it("connections: test, schema, prerequisites with fix commands", async () => {
    const cdc = oracleConfig()
    const bad = await api.post("/api/connections/test", { ...oraConn("salah", cdc, cdc.options ?? {}), password: "salah-sekali" })
    expect(bad.ok).toBe(false)
    expect(bad.error).toMatch(/password|ORA-01017/i)
    for (const [key, body] of Object.entries({
      oraSrc: oraConn("Oracle sumber", cdc, { ...cdc.options, schemas: [SRC_SCHEMA] }),
      oraTgt: oraConn("Oracle target", oraTgt, {}),
      pgSrc: pgConn("PG sumber", PG_SRC),
      pgTgt: pgConn("PG target", PG_TGT),
    })) {
      const { connection } = await api.post("/api/connections", body)
      ids[key] = connection.id
      const t = await api.post(`/api/connections/${connection.id}/test`)
      expect(t.ok, `${key}: ${t.error}`).toBe(true)
    }
    const schema = await api.get(`/api/connections/${ids.oraSrc}/schema?tables=${SRC_SCHEMA}.ITEMS&refresh=1`)
    const items = schema.tables.find((t: any) => t.key === `${SRC_SCHEMA}.ITEMS`)
    expect(items.primaryKey).toEqual(["ID"])
    expect(Object.fromEntries(items.columns.map((c: any) => [c.name, c.type]))).toMatchObject({
      ID: "int64", PRICE: "decimal", QTY: "int32", RATIO: "float64", BORN: "timestamp", CREATED: "timestamp", BODY: "text", PIC: "binary",
    })
    const pre = await api.post(`/api/connections/${ids.oraSrc}/prerequisites`, { tables: [`${SRC_SCHEMA}.ITEMS`], cdc: true })
    const byKey = Object.fromEntries(pre.checks.map((c: any) => [c.key, c]))
    expect(byKey.archivelog.ok).toBe(true)
    expect(byKey.supplemental_tables.ok).toBe(true)
    expect(byKey.logminer_grants.ok).toBe(true)
  })

  it("PG → Oracle: snapshot, full validation, CDC, pause/resume", async () => {
    onTestFailed(async () => {
      console.log(server.logs().slice(-6000))
      if (ids.jobPgOra) console.log(JSON.stringify((await api.get(`/api/jobs/${ids.jobPgOra}`).catch((e) => e.message)), null, 1).slice(0, 4000))
    })
    const draft = await api.post("/api/pipelines/draft", {
      sourceConnectionId: ids.pgSrc,
      targetConnectionId: ids.oraTgt,
      tables: ["public.products"],
      targetNamespace: TGT_SCHEMA,
    })
    const def = draft.definition
    expect(def.tables[0].target.name).toBe("PRODUCTS")
    const plan = await api.post("/api/pipelines/plan", { sourceConnectionId: ids.pgSrc, targetConnectionId: ids.oraTgt, definition: def })
    expect(plan.errors).toEqual([])
    expect(plan.statements.join("\n")).toContain(`CREATE TABLE "${TGT_SCHEMA}"."PRODUCTS"`)
    const { pipeline } = await api.post("/api/pipelines", { name: "PG ke Oracle", sourceConnectionId: ids.pgSrc, targetConnectionId: ids.oraTgt, definition: def })
    const { job } = await api.post("/api/jobs", { name: "PG→ORA", pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { batchSize: 500, autoValidate: "none" } })
    ids.jobPgOra = job.id
    await waitSnapshot(api, job.id, 180_000)
    const v = await runValidation(api, job.id, "full")
    expect(v.status, JSON.stringify(v.results, null, 1)).toBe("passed")
    const [row] = await oraQuery<any>(oraTgt, `SELECT ID, NAME, NOTE, PRICE, ACTIVE, TO_CHAR(BORN, 'YYYY-MM-DD') BORN, TO_CHAR(CREATED, 'YYYY-MM-DD HH24:MI:SS.FF6') CREATED, PAYLOAD, TO_CHAR(SYS_EXTRACT_UTC(TZ), 'YYYY-MM-DD HH24:MI:SS') TZ FROM PRODUCTS WHERE ID = 1`)
    expect(row).toMatchObject({ ID: "1", NAME: "produk 1", NOTE: null, PRICE: ".5", ACTIVE: "0", BORN: "2000-01-01", CREATED: "2024-02-29 23:58:59.999999", TZ: "2024-01-01 01:00:00" })
    expect(JSON.parse(row.PAYLOAD)).toEqual({ g: 1, arr: [1, "dua"] })

    // CDC
    await pgAdmin(async (c) => {
      await c.query(`INSERT INTO products (id, name, note, price, active) VALUES (5001, 'baru ✓', 'é', 1.10, true), (5002, 'kosong', '', 0, false)`)
      await c.query(`UPDATE products SET name = 'diubah', price = 77.77, payload = '{"x": null}' WHERE id BETWEEN 10 AND 20`)
      await c.query(`DELETE FROM products WHERE id BETWEEN 30 AND 39`)
      await c.query(`UPDATE products SET id = 900000 WHERE id = 40`)
    }, PG_SRC)
    await waitFor(async () => {
      const r = await oraQuery<any>(oraTgt, `SELECT COUNT(*) N, SUM(CASE WHEN DBMS_LOB.COMPARE(NAME, TO_CLOB('diubah')) = 0 THEN 1 ELSE 0 END) U, SUM(CASE WHEN ID = 900000 THEN 1 ELSE 0 END) K FROM PRODUCTS`)
      if (!(r[0].N === "1992" && r[0].U === "11" && r[0].K === "1")) throw new Error(JSON.stringify(r[0]))
      return true
    }, 45_000, "CDC PG → Oracle")
    expect((await runValidation(api, job.id, "full")).status).toBe("passed")

    await api.post(`/api/jobs/${job.id}/pause`)
    await waitJob(api, job.id, ["paused"])
    await pgAdmin((c) => c.query(`UPDATE products SET note = 'saat jeda' WHERE id = 50`), PG_SRC)
    await api.post(`/api/jobs/${job.id}/resume`)
    await waitFor(async () => (await oraQuery<any>(oraTgt, `SELECT NOTE FROM PRODUCTS WHERE ID = 50`))[0]?.NOTE === "saat jeda", 120_000, "perubahan saat jeda")
    await api.post(`/api/jobs/${job.id}/stop`)
    await waitJob(api, job.id, ["completed"], 120_000)
  })

  it("Oracle → PG: snapshot AS OF SCN, full validation, LogMiner CDC, pause/resume, no session left", async () => {
    const draft = await api.post("/api/pipelines/draft", {
      sourceConnectionId: ids.oraSrc,
      targetConnectionId: ids.pgTgt,
      tables: [`${SRC_SCHEMA}.ITEMS`],
      targetNamespace: "public",
    })
    const def = draft.definition
    expect(def.tables[0].target.name).toBe("items")
    const { pipeline } = await api.post("/api/pipelines", { name: "Oracle ke PG", sourceConnectionId: ids.oraSrc, targetConnectionId: ids.pgTgt, definition: def })
    const { job } = await api.post("/api/jobs", {
      name: "ORA→PG",
      pipelineId: pipeline.id,
      mode: "snapshot_cdc",
      start: true,
      settings: { batchSize: 500, readersPerTable: 2, autoValidate: "none" },
    })
    ids.jobOraPg = job.id
    await waitSnapshot(api, job.id, 180_000)
    expect((await runValidation(api, job.id, "full")).status).toBe("passed")
    const row = await pgAdmin(async (c) => (await c.query(`SELECT * FROM items WHERE id = 7`)).rows[0], PG_TGT)
    expect(row.body.length).toBe(20000)
    expect(row.price).toBe("8.75")
    expect(await pgAdmin(async (c) => (await c.query(`SELECT created::text t FROM items WHERE id = 7`)).rows[0].t, PG_TGT)).toBe("2024-01-01 00:00:07.123456")

    await oraExec(oraSrc, [
      `INSERT INTO ITEMS (ID, NAME, NOTE, BODY) VALUES (5001, 'baru', '', RPAD(TO_CLOB('l'), 5000, 'm'))`,
      `UPDATE ITEMS SET NAME = 'diubah', PRICE = 1.5 WHERE ID BETWEEN 100 AND 110`,
      `DELETE FROM ITEMS WHERE ID BETWEEN 200 AND 209`,
    ])
    await oraExec(oraSrc, [`UPDATE ITEMS SET ID = 700000 WHERE ID = 300`, `UPDATE ITEMS SET BODY = 'lob diubah' WHERE ID = 7`])
    await oraExec(oraSrc, [`INSERT INTO ITEMS (ID, NAME) SELECT 10000 + LEVEL, 'massal' FROM dual CONNECT BY LEVEL <= 2000`])
    await waitFor(async () => {
      const r = await pgAdmin(
        async (c) => (await c.query(`SELECT count(*)::int n, count(*) FILTER (WHERE name = 'diubah')::int u, count(*) FILTER (WHERE id = 700000)::int k, max(CASE WHEN id = 7 THEN body END) b FROM items`)).rows[0],
        PG_TGT
      )
      return r.n === 3001 + 1 - 10 + 2000 && r.u === 11 && r.k === 1 && r.b === "lob diubah"
    }, 180_000, "CDC Oracle → PG")
    const added = await pgAdmin(async (c) => (await c.query(`SELECT note, length(body) l FROM items WHERE id = 5001`)).rows[0], PG_TGT)
    expect(added).toEqual({ note: null, l: 5000 })
    expect((await runValidation(api, job.id, "full")).status).toBe("passed")

    // the job shows the read position and backlog
    const detail = await api.get(`/api/jobs/${job.id}`)
    expect(detail.cdc?.resources?.pdb).toBe("FREEPDB1")
    // a quiet source is reported idle with lag back near 0 (other commits in the database, incl. the stream's own
    // flush row, used to keep it "stalled" with an ever-growing lag)
    await waitFor(async () => {
      const { job: j } = await api.get(`/api/jobs/${job.id}`)
      return j.lagMs !== null && j.lagMs <= 2000 && j.cdcState === "idle"
    }, 60_000, "lag kembali ≤ 2 dtk saat sumber sepi")

    await api.post(`/api/jobs/${job.id}/pause`)
    await waitJob(api, job.id, ["paused"])
    await waitFor(async () => (await cdcSessions()) === 0, 60_000, "sesi LogMiner ditutup saat jeda")
    await oraExec(oraSrc, [`UPDATE ITEMS SET NOTE = 'saat jeda' WHERE ID = 1`, `DELETE FROM ITEMS WHERE ID = 2`])
    await api.post(`/api/jobs/${job.id}/resume`)
    await waitFor(async () => {
      const r = await pgAdmin(async (c) => (await c.query(`SELECT (SELECT note FROM items WHERE id = 1) n, (SELECT count(*)::int FROM items WHERE id = 2) d`)).rows[0], PG_TGT)
      return r.n === "saat jeda" && r.d === 0
    }, 120_000, "perubahan saat jeda")
    expect((await runValidation(api, job.id, "full")).status).toBe("passed")

    await api.post(`/api/jobs/${job.id}/stop`)
    await waitJob(api, job.id, ["completed"], 120_000)
    await waitFor(async () => (await cdcSessions()) === 0, 60_000, "tidak ada sesi LogMiner setelah selesai")
  })
})
