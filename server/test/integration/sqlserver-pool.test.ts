// Penulisan pertama yang paralel ke target SQL Server dulu bisa saling mengunci pool sendiri: tiap write() memegang satu
// koneksi untuk transaksinya, lalu membaca metadata kolom lewat pool dan menunggu koneksi kedua. Bila jumlah penulis
// sebanyak isi pool, semuanya menunggu sampai pool habis waktu (30 dtk, "Failed to acquire a connection from the pool").
// Terlihat di matriks sql-sql SQL Server 2019 (laporan/sqlserver-2019, temuan 17).
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createConnector } from "../../src/connectors/registry.js"
import type { TargetTablePlan } from "../../src/connectors/types.js"
import { SQLSERVER_ADMIN_URL, hasSqlServer, msAdmin, parseSqlServerUrl, sqlServerConfig } from "./sqlserver-helpers.js"

const DB = "rm_pool_uji"

describe.skipIf(!hasSqlServer)("SQL Server target: penulisan pertama paralel", () => {
  beforeAll(async () => {
    await msAdmin(async (p) => {
      await p.request().query(`IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}; END`)
      await p.request().query(`CREATE DATABASE ${DB}`)
    })
  })
  afterAll(async () => {
    await msAdmin(async (p) => {
      await p.request().query(`IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE ${DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DB}; END`)
    })
  })

  it("lebih banyak penulis daripada isi pool tidak saling mengunci", async () => {
    const a = parseSqlServerUrl(SQLSERVER_ADMIN_URL!)
    // pool 6 koneksi (maxParallelReaders 4 + 2)
    const c = createConnector({ ...sqlServerConfig(DB, { user: a.user, password: a.password }), maxParallelReaders: 4 })
    try {
      const plan: TargetTablePlan = {
        id: "dbo.barang",
        kind: "table",
        namespace: "dbo",
        name: "barang",
        columns: [
          { name: "id", type: "int32", nativeType: "int", nullable: false },
          { name: "nama", type: "string", nativeType: "nvarchar(50)", nullable: true },
        ],
        primaryKey: ["id"],
        indexes: [],
        action: "create",
      }
      await c.ensureTables([plan])
      const t0 = Date.now()
      // 12 batch serentak, sebelum metadata kolom pernah dibaca (ensureTables mengosongkan cache-nya)
      await Promise.all(
        Array.from({ length: 12 }, (_, i) => c.write([{ kind: "upsert", table: plan.id, row: { id: i + 1, nama: `barang ${i + 1}` }, keyColumns: ["id"] }]))
      )
      expect(Date.now() - t0).toBeLessThan(20_000)
      const n = await msAdmin(async (p) => (await p.request().query("SELECT COUNT(*) AS n FROM dbo.barang")).recordset[0].n, DB)
      expect(n).toBe(12)
    } finally {
      await c.close()
    }
  }, 90_000)
})
