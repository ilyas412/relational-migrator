// QA Q1 for the other connectors: tableIdentity is equal for one physical table reached through two connections
// (other host name / connection order), differs for another table or database, and is null for a missing table.
// Each block runs only when its database is available (SQLSERVER_TEST_URL, ORACLE_TEST_URL, ~/mongo-rm.uri).
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { createConnector } from "../../src/connectors/registry.js"
import type { ConnectionConfig } from "../../src/connectors/types.js"
import { dropMsDb, hasSqlServer, msExec, recreateMsDb, sqlServerConfig } from "./sqlserver-helpers.js"
import { dropOraSchema, hasOracle, oraExec, recreateOraSchema } from "./oracle-helpers.js"
import { slow } from "./helpers.js"

const closers: (() => Promise<void>)[] = []
afterAll(async () => {
  for (const c of closers) await c().catch(() => {})
})
const open = (cfg: ConnectionConfig) => {
  const c = createConnector(cfg)
  closers.push(() => c.close())
  return c
}

describe.skipIf(!hasSqlServer)("Q1 tableIdentity: SQL Server", () => {
  it("one table through 127.0.0.1 and localhost is the same; other database/table differs; missing is null", async () => {
    await recreateMsDb("rm_qa_id_a", { cdc: false })
    await recreateMsDb("rm_qa_id_b", { cdc: false })
    const a = sqlServerConfig("rm_qa_id_a")
    await msExec("rm_qa_id_a", ["CREATE TABLE dbo.t (id int PRIMARY KEY)", "CREATE TABLE dbo.u (id int PRIMARY KEY)"])
    await msExec("rm_qa_id_b", ["CREATE TABLE dbo.t (id int PRIMARY KEY)"])
    const viaIp = open({ ...a, host: "127.0.0.1" })
    const viaName = open({ ...a, host: "localhost" })
    const other = open(sqlServerConfig("rm_qa_id_b"))
    const id = await viaIp.tableIdentity!({ namespace: "dbo", name: "t" })
    expect(id).toMatch(/^mssql:/)
    expect(await viaName.tableIdentity!({ name: "t" })).toBe(id) // target plan without schema = dbo
    expect(await viaIp.tableIdentity!({ namespace: "dbo", name: "u" })).not.toBe(id)
    expect(await other.tableIdentity!({ namespace: "dbo", name: "t" })).not.toBe(id)
    expect(await viaIp.tableIdentity!({ namespace: "dbo", name: "tidak_ada" })).toBeNull()
    await dropMsDb("rm_qa_id_a")
    await dropMsDb("rm_qa_id_b")
  }, slow(120_000))
})

describe.skipIf(!hasOracle)("Q1 tableIdentity: Oracle", () => {
  it("one table through 127.0.0.1 and localhost is the same; another schema differs; missing is null", async () => {
    const a = await recreateOraSchema("RM_QA_ID_A")
    const b = await recreateOraSchema("RM_QA_ID_B")
    await oraExec(a, ["CREATE TABLE t (id NUMBER PRIMARY KEY)"])
    await oraExec(b, ["CREATE TABLE t (id NUMBER PRIMARY KEY)"])
    const viaIp = open({ ...a, host: "127.0.0.1" })
    const viaName = open({ ...a, host: "localhost" })
    const id = await viaIp.tableIdentity!({ namespace: "RM_QA_ID_A", name: "T" })
    expect(id).toMatch(/^ora:/)
    expect(await viaName.tableIdentity!({ namespace: "RM_QA_ID_A", name: "T" })).toBe(id)
    expect(await viaIp.tableIdentity!({ namespace: "RM_QA_ID_B", name: "T" })).not.toBe(id)
    expect(await viaIp.tableIdentity!({ namespace: "RM_QA_ID_A", name: "TIDAK_ADA" })).toBeNull()
    // the schema cannot be dropped while these connections are open
    await Promise.all([viaIp.close(), viaName.close()])
    await dropOraSchema("RM_QA_ID_A")
    await dropOraSchema("RM_QA_ID_B")
  }, slow(180_000))
})

const uriFile = path.join(os.homedir(), "mongo-rm.uri")
describe.skipIf(!existsSync(uriFile))("Q1 tableIdentity: MongoDB (replica set)", () => {
  const DB = "rm_st_qa_identity"
  const config = (hostsReversed = false): ConnectionConfig => {
    const raw = readFileSync(uriFile, "utf8").trim()
    const m = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@([^/?]*)(.*)$/.exec(raw)!
    const [u, p] = m[2].split(":")
    const hosts = hostsReversed ? m[3].split(",").reverse().join(",") : m[3]
    return {
      type: "mongodb",
      host: hosts.split(",")[0].split(":")[0],
      port: 27017,
      database: DB,
      username: decodeURIComponent(u),
      password: decodeURIComponent(p ?? ""),
      options: { uri: m[1] + hosts + m[4] },
    } as ConnectionConfig
  }

  it("same collection via another member order is the same; a re-created collection is a new identity", async () => {
    const a = open(config())
    const b = open(config(true))
    const db = await (a as unknown as { db(): Promise<import("mongodb").Db> }).db()
    await db.dropDatabase()
    await db.createCollection("t")
    await db.createCollection("u")
    const id = await a.tableIdentity!({ namespace: DB, name: "t" })
    expect(id).toMatch(/^mg:/)
    expect(await b.tableIdentity!({ name: "t" })).toBe(id)
    expect(await a.tableIdentity!({ name: "u" })).not.toBe(id)
    expect(await a.tableIdentity!({ name: "tidak_ada" })).toBeNull()
    await db.collection("t").drop()
    await db.createCollection("t")
    expect(await a.tableIdentity!({ name: "t" })).not.toBe(id)
    await db.dropDatabase()
  }, slow(120_000))
})
