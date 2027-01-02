import type { ConnectionConfig, SourceConnector, TargetConnector } from "./types.js"
import { ConnectorClosedError } from "./closed.js"
import { PostgresConnector } from "./postgres/connector.js"
import { MysqlConnector } from "./mysql/connector.js"
import { MongoConnector } from "./mongodb/connector.js"
import { OracleConnector } from "./oracle/connector.js"
import { SqlServerConnector } from "./sqlserver/connector.js"

export type Connector = SourceConnector & TargetConnector

export function createConnector(cfg: ConnectionConfig): Connector {
  switch (cfg.type) {
    case "postgresql":
      return new PostgresConnector(cfg)
    case "mysql":
      return new MysqlConnector(cfg)
    case "mongodb":
      return new MongoConnector(cfg)
    case "oracle":
      return new OracleConnector(cfg)
    case "sqlserver":
      return new SqlServerConnector(cfg)
  }
}

/** Human readable CDC position without opening a connection (describePosition uses no connection state). */
export function describeCdcPosition(type: ConnectionConfig["type"], p: Record<string, unknown> | null | undefined): string | null {
  if (!p) return null
  try {
    const proto = { postgresql: PostgresConnector, mysql: MysqlConnector, mongodb: MongoConnector, oracle: OracleConnector, sqlserver: SqlServerConnector }[type].prototype
    return proto.describePosition.call(null as never, p)
  } catch {
    return null
  }
}

export const DEFAULT_PORTS = { postgresql: 5432, mysql: 3306, mongodb: 27017, oracle: 1521, sqlserver: 1433 } as const

/** Opens a connector, runs fn and always closes it. */
export async function withConnector<T>(cfg: ConnectionConfig, fn: (c: Connector) => Promise<T>): Promise<T> {
  const c = createConnector(cfg)
  try {
    return await fn(c)
  } finally {
    await c.close().catch(() => {})
  }
}

/**
 * Errors that mean "try again later" (network/server restarts) instead of "this data is bad".
 * Oracle NJS-518 (service not registered with the listener) is what a restarting database answers for a few
 * seconds to a minute after the listener is up, then ORA-16331/ORA-01109 until the PDB is open; a wrong service
 * name is caught earlier by the connection test.
 */
/**
 * QA Q17: the database refused for lack of privileges. Every row fails the same way, so the job stops with a clear
 * message instead of filing each row as an error record. PostgreSQL 42501; MySQL table/column/database access denied,
 * SUPER/specific privilege; SQL Server 229/230/262/297/300/916/1088; Oracle ORA-01031 (insufficient privileges),
 * ORA-01950 (no quota on tablespace), ORA-01536 (quota exceeded); MongoDB 13 (Unauthorized).
 */
export function isPermissionError(err: unknown): boolean {
  const e = err as { code?: string | number; number?: number; errno?: number; codeName?: string; message?: string; originalError?: { info?: { number?: number } } }
  const code = String(e?.code ?? "")
  if (code === "42501") return true
  if (["ER_TABLEACCESS_DENIED_ERROR", "ER_COLUMNACCESS_DENIED_ERROR", "ER_DBACCESS_DENIED_ERROR", "ER_SPECIFIC_ACCESS_DENIED_ERROR", "ER_PROCACCESS_DENIED_ERROR"].includes(code)) return true
  const msNumber = e?.number ?? e?.originalError?.info?.number
  if (msNumber !== undefined && [229, 230, 262, 297, 300, 916, 1088].includes(Number(msNumber))) return true
  if (/\bORA-0(1031|1950|1536)\b/.test(String(e?.message ?? ""))) return true
  if (e?.codeName === "Unauthorized" || (code === "13" && /not authorized|unauthorized/i.test(String(e?.message ?? "")))) return true
  return false
}

export function isTransientError(err: unknown): boolean {
  // a write that raced the job's own cleanup (another reader failed and the job is ending): not the row's fault, and
  // the batch was not checkpointed, so the resumed run reads it again
  if (err instanceof ConnectorClosedError) return true
  const e = err as { code?: string; name?: string; message?: string; errno?: string; errorLabels?: string[] }
  const code = String(e?.code ?? e?.errno ?? "")
  const msg = String(e?.message ?? "")
  if (
    [
      "ECONNRESET",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "EPIPE",
      "ECONNABORTED",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "ENETDOWN",
      "ER_SERVER_SHUTDOWN",
      "ENOTFOUND",
      "EAI_AGAIN",
      "PROTOCOL_CONNECTION_LOST",
      "57P01", // admin_shutdown
      "57P02",
      "57P03", // cannot_connect_now
      "08000",
      "08003",
      "08006",
      "08001",
      "40001", // serialization failure
      "40P01", // deadlock
      "55006", // object_in_use: the replication slot is still held by the previous walsender
      "ER_LOCK_DEADLOCK",
      "ER_LOCK_WAIT_TIMEOUT",
      "ER_CON_COUNT_ERROR",
      // mssql/tedious: socket errors, timeouts, connection closed while a request ran
      "ESOCKET",
      "ETIMEOUT",
      "ECONNCLOSED",
      "ENOTOPEN",
      // tedious ELOGIN: a starting SQL Server answers "Login failed for user …" (18456, no reason given to the client)
      // for ±20 s after it accepts connections, the same message as a wrong password. Retried with the usual backoff:
      // a wrong password still ends the job after the retries, with this message shown while retrying; the connection
      // test reports it at once
      "ELOGIN",
    ].includes(code)
  ) {
    return true
  }
  if (e?.name && /MongoNetwork|MongoServerSelection|MongoNotConnected|PoolClosed|MongoPoolCleared/i.test(e.name)) return true
  // mssql (tarn) pool: no connection free or creatable in time (TimeoutError, no code). Seen once against SQL Server 2019
  // under load: the batch was written row by row and the row landed in error records instead of being retried
  // (laporan/sqlserver-2019, temuan 17)
  if (/Failed to acquire a connection from the pool/i.test(msg)) return true
  // tedious: a request on a connection whose session was killed (KILL, failover) ends in the Final state. Only that
  // state: EINVALIDSTATE for a request sent while another one runs is a code bug, not a dead link (QA tabel-baru-cdc)
  if (code === "EINVALIDSTATE" && /not the Final state/i.test(msg)) return true
  if (Array.isArray(e?.errorLabels) && e.errorLabels.some((l) => /Retryable|TransientTransaction/i.test(l))) return true
  return /Connection terminated|connection.*(closed|reset|lost)|socket hang up|timeout exceeded when trying to connect|Too many connections|closed state|server has gone away|terminating connection|server closed the connection|connection error|not queryable|Connection terminated unexpectedly|read ECONNRESET|write EPIPE|replication slot .* is active for PID|ORA-0(3113|3114|3135|1033|1034|1089|1090|1092|1109|0028|1012|2396)\b|ORA-16331\b|ORA-125(14|16|18|19|20|28|37|41|43|70|71)\b|ORA-12170\b|ORA-25408\b|NJS-(500|501|503|510|511|518|521|040)\b|DPI-1080\b|Failed to connect to .*:\d+|Connection lost|Login failed .*(script upgrade mode|recovery)|is being recovered|database .* cannot be opened|chosen as the deadlock victim|session is in the kill state|Server is in script upgrade mode/i.test(msg)
}
