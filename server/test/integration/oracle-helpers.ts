import oracledb from "oracledb"
import type { ConnectionConfig } from "../../src/connectors/types.js"

/**
 * Oracle test setup. ORACLE_TEST_URL (CDC user, e.g. oracle://C%23%23RM_CDC:pw@127.0.0.1:1521/FREEPDB1?cdb=FREE) and
 * ORACLE_ADMIN_URL (a DBA in the PDB, used to create and drop RM_* test users) come from the environment or
 * server/.env (see vitest.config.ts); `server/scripts/oracle-uji.sh url` writes both. Without ORACLE_TEST_URL the
 * Oracle tests are skipped.
 */
export const ORACLE_TEST_URL = process.env.ORACLE_TEST_URL
export const ORACLE_ADMIN_URL = process.env.ORACLE_ADMIN_URL
export const hasOracle = !!ORACLE_TEST_URL && !!ORACLE_ADMIN_URL

export interface OracleUrl {
  user: string
  password: string
  host: string
  port: number
  service: string
  cdbService?: string
}

export function parseOracleUrl(url: string): OracleUrl {
  const u = new URL(url)
  return {
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    host: u.hostname,
    port: Number(u.port || 1521),
    service: u.pathname.replace(/^\//, ""),
    cdbService: u.searchParams.get("cdb") ?? undefined,
  }
}

/** Connection config for the app (the CDC user, or a schema owner with its own password). */
export function oracleConfig(over: Partial<OracleUrl> = {}, extra: Partial<ConnectionConfig> = {}): ConnectionConfig {
  const base = { ...parseOracleUrl(ORACLE_TEST_URL!), ...over }
  return {
    type: "oracle",
    host: base.host,
    port: base.port,
    database: base.service,
    username: base.user,
    password: base.password,
    options: base.cdbService ? { cdbService: base.cdbService } : {},
    ...extra,
  }
}

/** Runs fn as the PDB admin. */
export async function oraAdmin<T>(fn: (c: oracledb.Connection) => Promise<T>): Promise<T> {
  const a = parseOracleUrl(ORACLE_ADMIN_URL!)
  const conn = await oracledb.getConnection({ user: a.user, password: a.password, connectString: `${a.host}:${a.port}/${a.service}` })
  try {
    return await fn(conn)
  } finally {
    await conn.close()
  }
}

/** (Re)creates test schema `name` (must start with RM_) with a random password; returns its config. */
export async function recreateOraSchema(name: string): Promise<ConnectionConfig> {
  if (!/^RM_[A-Z0-9_]+$/.test(name)) throw new Error(`schema uji Oracle harus berawalan RM_: ${name}`)
  const password = "Rm" + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8).toUpperCase()
  await dropOraSchema(name)
  await oraAdmin(async (c) => {
    await c.execute(`CREATE USER ${name} IDENTIFIED BY "${password}" QUOTA UNLIMITED ON USERS`)
    await c.execute(`GRANT CREATE SESSION, CREATE TABLE TO ${name}`)
  })
  return oracleConfig({ user: name, password, cdbService: undefined })
}

export async function dropOraSchema(name: string): Promise<void> {
  if (!/^RM_[A-Z0-9_]+$/.test(name)) throw new Error(`schema uji Oracle harus berawalan RM_: ${name}`)
  await oraAdmin(async (c) => {
    const r = await c.execute<[number]>(`SELECT COUNT(*) FROM dba_users WHERE username = :u`, { u: name })
    if (!Number(r.rows?.[0]?.[0])) return
    // sessions of the app still open on this schema would block DROP USER
    const s = await c.execute<[number, number]>(`SELECT sid, serial# FROM v$session WHERE username = :u`, { u: name })
    for (const [sid, serial] of s.rows ?? []) await c.execute(`ALTER SYSTEM KILL SESSION '${sid},${serial}' IMMEDIATE`).catch(() => {})
    await c.execute(`DROP USER ${name} CASCADE`)
  })
}

/** Runs statements as the schema owner (DDL/DML for test data), committing at the end. */
export async function oraExec(cfg: ConnectionConfig, statements: (string | [string, oracledb.BindParameters])[]): Promise<void> {
  const conn = await oracledb.getConnection({ user: cfg.username!, password: cfg.password!, connectString: `${cfg.host}:${cfg.port}/${cfg.database}` })
  try {
    for (const s of statements) {
      if (typeof s === "string") await conn.execute(s)
      else await conn.execute(s[0], s[1])
    }
    await conn.commit()
  } finally {
    await conn.close()
  }
}

/** Supplemental logging for CDC on test tables (as admin): PRIMARY KEY, or ALL for tables without a key. */
export async function oraSupplemental(schema: string, table: string, kind: "PRIMARY KEY" | "ALL" = "PRIMARY KEY"): Promise<void> {
  await oraAdmin((c) => c.execute(`ALTER TABLE "${schema}"."${table}" ADD SUPPLEMENTAL LOG DATA (${kind}) COLUMNS`))
}
