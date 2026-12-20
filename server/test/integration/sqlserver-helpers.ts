import sql from "mssql"
import type { ConnectionConfig } from "../../src/connectors/types.js"

/**
 * SQL Server test setup. SQLSERVER_TEST_URL (the CDC reader login, e.g. sqlserver://rm_cdc:pw@127.0.0.1:1433/rm_uji) and
 * SQLSERVER_ADMIN_URL (sa, used to create and drop rm_* test databases and logins) come from the environment or
 * server/.env (see vitest.config.ts); `server/scripts/sqlserver-uji.sh url` writes both. Without them the SQL Server
 * tests are skipped.
 */
export const SQLSERVER_TEST_URL = process.env.SQLSERVER_TEST_URL
export const SQLSERVER_ADMIN_URL = process.env.SQLSERVER_ADMIN_URL
export const hasSqlServer = !!SQLSERVER_TEST_URL && !!SQLSERVER_ADMIN_URL

export interface SqlServerUrl {
  user: string
  password: string
  host: string
  port: number
  database: string
}

export function parseSqlServerUrl(url: string): SqlServerUrl {
  const u = new URL(url)
  return {
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    host: u.hostname,
    port: Number(u.port || 1433),
    database: u.pathname.replace(/^\//, ""),
  }
}

const checkDb = (db: string) => {
  if (!/^rm_[a-z0-9_]+$/.test(db)) throw new Error(`database uji SQL Server harus berawalan rm_: ${db}`)
}

/** Connection config for the app: the CDC reader login on database `db`. */
export function sqlServerConfig(db: string, over: Partial<SqlServerUrl> = {}): ConnectionConfig {
  const base = { ...parseSqlServerUrl(SQLSERVER_TEST_URL!), ...over }
  return { type: "sqlserver", host: base.host, port: base.port, database: db, username: base.user, password: base.password, options: { ssl: "require" } }
}

/** Runs fn on a pool as sa (database `db`, default master). */
export async function msAdmin<T>(fn: (p: sql.ConnectionPool) => Promise<T>, db = "master"): Promise<T> {
  const a = parseSqlServerUrl(SQLSERVER_ADMIN_URL!)
  const pool = new sql.ConnectionPool({ server: a.host, port: a.port, user: a.user, password: a.password, database: db, options: { encrypt: true, trustServerCertificate: true }, requestTimeout: 120_000 })
  pool.on("error", () => {})
  await pool.connect()
  try {
    return await fn(pool)
  } finally {
    await pool.close()
  }
}

export async function msExec(db: string, statements: string[]): Promise<void> {
  await msAdmin(async (p) => {
    for (const s of statements) await p.request().query(s)
  }, db)
}

export async function msQuery<T = Record<string, unknown>>(db: string, text: string): Promise<T[]> {
  return msAdmin(async (p) => (await p.request().query(text)).recordset as T[], db)
}

/**
 * (Re)creates test database `db` (rm_*) with snapshot isolation, CDC enabled, the CDC reader login mapped with its
 * minimum rights, and (optionally) a target login of its own with a random password; returns the target config.
 */
export async function recreateMsDb(db: string, opts: { cdc?: boolean; targetLogin?: string } = {}): Promise<ConnectionConfig | null> {
  checkDb(db)
  await dropMsDb(db)
  const reader = parseSqlServerUrl(SQLSERVER_TEST_URL!).user
  await msExec("master", [`CREATE DATABASE [${db}]`, `ALTER DATABASE [${db}] SET ALLOW_SNAPSHOT_ISOLATION ON`])
  await msExec(db, [
    ...(opts.cdc === false ? [] : ["EXEC sys.sp_cdc_enable_db"]),
    `CREATE USER [${reader}] FOR LOGIN [${reader}]`,
    `ALTER ROLE db_datareader ADD MEMBER [${reader}]`,
    `GRANT VIEW DATABASE STATE TO [${reader}]`,
    `GRANT VIEW DEFINITION TO [${reader}]`,
    ...(opts.cdc === false ? [] : [`GRANT SELECT ON SCHEMA::cdc TO [${reader}]`]),
  ])
  if (!opts.targetLogin) return null
  const login = opts.targetLogin
  if (!/^rm_[a-z0-9_]+$/.test(login)) throw new Error(`login uji harus berawalan rm_: ${login}`)
  const password = "Rm7" + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8).toUpperCase()
  await msExec("master", [
    `IF SUSER_ID('${login}') IS NOT NULL DROP LOGIN [${login}]`,
    `CREATE LOGIN [${login}] WITH PASSWORD = '${password}', CHECK_POLICY = OFF, DEFAULT_DATABASE = [${db}]`,
  ])
  await msExec(db, [`CREATE USER [${login}] FOR LOGIN [${login}]`, `ALTER ROLE db_owner ADD MEMBER [${login}]`])
  return { ...sqlServerConfig(db), username: login, password }
}

export async function enableTableCdc(db: string, schema: string, table: string, opts: { instance?: string; net?: boolean } = {}) {
  await msExec(db, [
    `EXEC sys.sp_cdc_enable_table @source_schema = N'${schema}', @source_name = N'${table}', @role_name = NULL` +
      (opts.instance ? `, @capture_instance = N'${opts.instance}'` : "") +
      (opts.net ? ", @supports_net_changes = 1" : ""),
  ])
}

export async function dropMsDb(db: string, logins: string[] = []): Promise<void> {
  checkDb(db)
  await msAdmin(async (p) => {
    const r = await p.request().query(`SELECT DB_ID('${db}') AS id`)
    if (r.recordset[0].id !== null) {
      // the CDC capture/cleanup jobs of the database are removed with it; sessions still open are disconnected
      await p.request().query(`ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE`)
      await p.request().query(`DROP DATABASE [${db}]`)
    }
    for (const l of logins) {
      if (!/^rm_[a-z0-9_]+$/.test(l)) continue
      await p.request().query(`IF SUSER_ID('${l}') IS NOT NULL DROP LOGIN [${l}]`)
    }
  })
}

/** Sessions of a login (other than admin sessions), to check that nothing is left after a job. */
export async function msSessions(login: string, db?: string): Promise<number> {
  const rows = await msQuery<{ N: number }>(
    "master",
    `SELECT COUNT(*) AS N FROM sys.dm_exec_sessions WHERE login_name = N'${login.replace(/'/g, "''")}'${db ? ` AND database_id = DB_ID(N'${db}')` : ""}`
  )
  return Number(rows[0].N)
}
