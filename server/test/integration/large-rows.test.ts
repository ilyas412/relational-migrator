import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PostgresConnector } from "../../src/connectors/postgres/connector.js"
import { MysqlConnector } from "../../src/connectors/mysql/connector.js"
import { PROBE_ROWS, approxRowBytes } from "../../src/connectors/batching.js"
import type { Row, TableSchema } from "../../src/core/canonical.js"
import type { TableReader, TargetTablePlan } from "../../src/connectors/types.js"
import { MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb } from "./helpers.js"

/**
 * Rows of ~512 KB with batchSize 1000: before the byte budget a reader fetched 1000 of them at once (~500 MB per
 * reader, several readers per table, and the validator held a source and a target batch), and the API died with
 * "JavaScript heap out of memory". Each batch must now stay near RM_BATCH_MAX_BYTES, and every row must be read
 * exactly once, with and without a key.
 */
const DB = "rm_large_rows"
const ROWS = 60
const ROW_BYTES = 512 * 1024
const BUDGET = 4 * 1024 * 1024
const BATCH = 1000

const prevBudget = process.env.RM_BATCH_MAX_BYTES

beforeAll(async () => {
  process.env.RM_BATCH_MAX_BYTES = String(BUDGET)
  await recreatePgDb(DB)
  await pgAdmin(async (c) => {
    for (const t of ["keyed", "nokey"]) {
      await c.query(`CREATE TABLE ${t} (id int${t === "keyed" ? " PRIMARY KEY" : ""}, body text)`)
      await c.query(`INSERT INTO ${t} SELECT g, repeat(chr(97 + g % 26), $1) FROM generate_series(1, $2) g`, [ROW_BYTES, ROWS])
    }
  }, DB)
  await recreateMyDb(DB)
  await myAdmin(async (c) => {
    for (const t of ["keyed", "nokey"]) {
      await c.query(`CREATE TABLE ${t} (id INT${t === "keyed" ? " PRIMARY KEY" : ""}, body LONGTEXT)`)
      for (let i = 1; i <= ROWS; i++) await c.query(`INSERT INTO ${t} VALUES (?, REPEAT(?, ?))`, [i, String.fromCharCode(97 + (i % 26)), ROW_BYTES])
    }
  }, DB)
})

afterAll(async () => {
  if (prevBudget === undefined) delete process.env.RM_BATCH_MAX_BYTES
  else process.env.RM_BATCH_MAX_BYTES = prevBudget
  await pgAdmin(async (c) => {
    await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [DB])
    await c.query(`DROP DATABASE IF EXISTS ${DB}`)
  })
  await myAdmin((c) => c.query(`DROP DATABASE IF EXISTS \`${DB}\``))
})

/** Batches above the budget: only the first probe may be larger (PROBE_ROWS rows), every later one must fit. */
function checkBatches(batches: Row[][]) {
  const ids = batches.flat().map((r) => Number(r.id)).sort((a, b) => a - b)
  expect(ids).toEqual(Array.from({ length: ROWS }, (_, i) => i + 1))
  for (const r of batches.flat()) expect(String(r.body).length).toBe(ROW_BYTES)
  expect(batches[0].length).toBeLessThanOrEqual(PROBE_ROWS)
  for (const b of batches.slice(1)) {
    const bytes = b.reduce((n, r) => n + approxRowBytes(r), 0)
    // one row of slack: the budget is computed from an average
    expect(bytes).toBeLessThanOrEqual(BUDGET + ROW_BYTES * 1.1)
  }
  expect(batches.length).toBeGreaterThan(ROWS / (BUDGET / ROW_BYTES))
}

async function readAll(reader: TableReader, keyed: boolean): Promise<Row[][]> {
  const batches: Row[][] = []
  try {
    await reader.readChunk(
      { id: "c", lower: null, upper: null, lastKey: null, done: false, rowsRead: 0 },
      BATCH,
      async (rows) => {
        batches.push(rows)
      },
      new AbortController().signal
    )
  } finally {
    await reader.close()
  }
  void keyed
  return batches
}

function planOf(t: TableSchema): TargetTablePlan {
  return {
    id: t.key,
    kind: "table",
    namespace: t.namespace,
    name: t.name,
    columns: t.columns.map((c) => ({ name: c.name, type: c.type, nativeType: c.sourceType ?? "", nullable: c.nullable })),
    primaryKey: t.primaryKey,
    indexes: [],
    action: "create",
  }
}

const connectors = {
  postgresql: () =>
    new PostgresConnector({ type: "postgresql", host: PG.host, port: PG.port, database: DB, username: PG.user, password: PG.password, options: {} }),
  mysql: () =>
    new MysqlConnector({ type: "mysql", host: MY.host, port: MY.port, database: DB, username: MY.user, password: MY.password, options: {} }),
}

describe.each(Object.entries(connectors))("%s: large rows are read in batches bounded by bytes", (kind, make) => {
  const ns = kind === "postgresql" ? "public" : DB

  it.each([
    ["keyed", ["id"]],
    ["nokey", []],
  ])("table reader, %s", async (name, keys) => {
    const conn = make()
    try {
      const [table] = await conn.introspect({ tables: [`${ns}.${name}`] })
      const reader = await conn.openTableReader(table, keys as string[], { consistent: false, readers: 1 })
      checkBatches(await readAll(reader, keys.length > 0))
    } finally {
      await conn.close()
    }
  })

  it("target scan (validation of tables without a key)", async () => {
    const conn = make()
    try {
      const [table] = await conn.introspect({ tables: [`${ns}.nokey`] })
      const plan = planOf(table)
      ;(conn as unknown as { registerPlans(p: TargetTablePlan[]): void }).registerPlans([plan])
      const batches: Row[][] = []
      await conn.scanAll(plan, BATCH, async (rows) => {
        batches.push(rows)
      })
      checkBatches(batches)
    } finally {
      await conn.close()
    }
  })
})
