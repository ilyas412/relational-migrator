import { describe, expect, it } from "vitest"
import {
  canonicalSqlServerValue,
  canonicalToSqlServer,
  compareLsn,
  describeLsn,
  isMaxType,
  lsnHex,
  quoteMs,
  sqlServerBindExpr,
  sqlServerSelectExpr,
  sqlServerToCanonical,
  toSqlServerBind,
  updateMaskHas,
} from "../../src/connectors/sqlserver/types.js"
import { compareSqlServerPoints, describeSqlServerPosition } from "../../src/connectors/sqlserver/cdc.js"
import { middleTime, sqlServerConfig } from "../../src/connectors/sqlserver/connector.js"
import { isTransientError } from "../../src/connectors/registry.js"

const col = (dataType: string, maxLength = 0, precision = 0, scale = 0) => sqlServerToCanonical({ dataType, maxLength, precision, scale })

describe("SQL Server type mapping", () => {
  it("maps sys.columns types to canonical types", () => {
    expect(col("tinyint").type).toBe("int16") // 0–255: needs smallint on the target
    expect(col("bit").type).toBe("boolean")
    expect(col("bigint").type).toBe("int64")
    expect(col("money")).toMatchObject({ type: "decimal", precision: 19, scale: 4 })
    expect(col("decimal", 9, 12, 2)).toMatchObject({ type: "decimal", precision: 12, scale: 2 })
    expect(col("real", 4, 24).type).toBe("float32")
    expect(col("float", 8, 53).type).toBe("float64")
    expect(col("nvarchar", 200)).toMatchObject({ type: "string", length: 100 })
    expect(col("varchar", 50)).toMatchObject({ type: "string", length: 50 })
    expect(col("nvarchar", -1).type).toBe("text")
    expect(col("ntext", 16).type).toBe("text")
    expect(col("datetime", 8, 23, 3)).toMatchObject({ type: "timestamp", precision: 3 })
    expect(col("smalldatetime", 4, 16, 0)).toMatchObject({ type: "timestamp", precision: 0 })
    expect(col("datetime2", 8, 27, 7)).toMatchObject({ type: "timestamp", precision: 7 })
    expect(col("datetimeoffset", 10, 34, 7).type).toBe("timestamptz")
    expect(col("uniqueidentifier", 16).type).toBe("uuid")
    expect(col("varbinary", -1).type).toBe("binary")
    expect(col("timestamp", 8).type).toBe("binary") // rowversion
    expect(col("xml", -1).type).toBe("text")
    expect(col("geography", -1).type).toBe("text") // WKT
  })

  it("reads values as exact text where the driver would lose precision", () => {
    expect(sqlServerSelectExpr({ name: "m", sourceType: "money" })).toContain("CONVERT(varchar(50), [m], 2)")
    expect(sqlServerSelectExpr({ name: "d", sourceType: "datetime2(6)" })).toContain("126")
    expect(sqlServerSelectExpr({ name: "o", sourceType: "datetimeoffset(7)" })).toContain("SWITCHOFFSET")
    expect(sqlServerSelectExpr({ name: "g", sourceType: "geography" })).toContain(".STAsText()")
    expect(sqlServerSelectExpr({ name: "u", sourceType: "uniqueidentifier" })).toContain("LOWER(")
  })

  it("canonical values", () => {
    expect(canonicalSqlServerValue("", { type: "string" })).toBe("") // '' is not NULL
    expect(canonicalSqlServerValue(null, { type: "string" })).toBeNull()
    expect(canonicalSqlServerValue(255, { type: "int16" })).toBe(255)
    expect(canonicalSqlServerValue("9223372036854775807", { type: "int64" })).toBe(9223372036854775807n)
    expect(canonicalSqlServerValue("12:34:56.1234500", { type: "time" })).toBe("12:34:56.12345")
    expect(canonicalSqlServerValue("A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11", { type: "uuid" })).toBe("a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11")
  })

  it("target DDL types and their limits", () => {
    expect(canonicalToSqlServer({ type: "int16", isKey: false }).nativeType).toBe("smallint")
    // n characters (code points) need up to 2n UTF-16 code units: 400 emoji fit a 400-character source column
    expect(canonicalToSqlServer({ type: "string", length: 400, isKey: false }).nativeType).toBe("nvarchar(800)")
    expect(canonicalToSqlServer({ type: "string", length: 2000, isKey: false }).nativeType).toBe("nvarchar(4000)")
    expect(canonicalToSqlServer({ type: "string", length: 2001, isKey: false }).nativeType).toBe("nvarchar(max)")
    expect(canonicalToSqlServer({ type: "string", length: 100, isKey: true }).nativeType).toBe("nvarchar(200)")
    expect(canonicalToSqlServer({ type: "string", length: 300, isKey: true }).nativeType).toBe("nvarchar(450)")
    const key = canonicalToSqlServer({ type: "text", isKey: true })
    expect(key.nativeType).toBe("nvarchar(450)")
    expect(key.warnings.length).toBe(1)
    const dec = canonicalToSqlServer({ type: "decimal", isKey: false })
    expect(dec.nativeType).toBe("decimal(38,10)")
    expect(dec.warnings[0]).toMatch(/tanpa presisi/)
    expect(canonicalToSqlServer({ type: "decimal", precision: 50, scale: 20, isKey: false }).nativeType).toBe("decimal(38,8)")
    expect(canonicalToSqlServer({ type: "timestamp", precision: 9, isKey: false }).nativeType).toBe("datetime2(7)")
    expect(canonicalToSqlServer({ type: "json", isKey: false }).nativeType).toBe("nvarchar(max)")
    expect(isMaxType("nvarchar(max)")).toBe(true)
    expect(isMaxType("nvarchar(100)")).toBe(false)
  })

  it("binds values with server-side CASTs", () => {
    expect(sqlServerBindExpr("@p0", "timestamp", "datetime")).toBe("CAST(CAST(@p0 AS datetime2(7)) AS datetime)")
    expect(sqlServerBindExpr("@p0", "decimal", "decimal(12,2)")).toBe("CAST(@p0 AS decimal(12,2))")
    expect(sqlServerBindExpr("@p0", "string", "nvarchar(10)")).toBe("@p0")
    expect(toSqlServerBind(12n, "int64", "bigint")).toBe("12")
    expect(toSqlServerBind("2024-01-01T00:00:00+07:00", "timestamptz", "datetimeoffset(6)")).toMatch(/^2023-12-31T17:00:00(\.0+)?\+00:00$/)
    expect(toSqlServerBind({ a: [1] }, "json", "nvarchar(max)")).toBe('{"a":[1]}')
    expect(() => toSqlServerBind(Infinity, "float64", "float")).toThrow(/float/)
    expect(quoteMs("a]b")).toBe("[a]]b]")
  })
})

describe("SQL Server LSN and positions", () => {
  it("LSN text form compares like the binary value", () => {
    const a = lsnHex(Buffer.from("0000002c000001f00042", "hex"))!
    const b = lsnHex("0x0000002D00000D5F0003")!
    expect(compareLsn(a, b)).toBe(-1)
    expect(describeLsn(b)).toBe("0000002D:00000D5F:0003")
    expect(describeSqlServerPosition({ lsn: b })).toBe("LSN 0000002D:00000D5F:0003")
  })

  it("snapshot points compare by commit time, CDC positions by LSN", () => {
    const point = { t: "2026-12-19 11:00:00.1234567", snapshot: 1, lock: 1 }
    expect(compareSqlServerPoints({ lsn: "01", t: "2026-12-19 11:00:00.123" }, point)).toBe(-1)
    expect(compareSqlServerPoints({ lsn: "01", t: "2026-12-19 11:00:00.124" }, point)).toBe(1)
    expect(compareSqlServerPoints({ lsn: "0000002c000001f00042" }, { lsn: "0000002c000001f00043" })).toBe(-1)
    expect(describeSqlServerPosition({ ...point, lock: 0 })).toContain("tanpa kunci tabel")
  })

  it("middleTime keeps 100 ns digits", () => {
    expect(middleTime("2026-12-19 11:00:00.0000000", "2026-12-19 11:00:00.0010000")).toBe("2026-12-19 11:00:00.0005000")
    expect(middleTime("2026-12-19 11:00:00.1234567", "2026-12-19 11:00:00.1234567")).toBe("2026-12-19 11:00:00.1234567")
  })

  it("update mask bits follow column_ordinal (last byte = columns 1–8)", () => {
    const mask = Buffer.from([0x01, 0x05]) // columns 1, 3 and 9
    expect(updateMaskHas(mask, 1)).toBe(true)
    expect(updateMaskHas(mask, 2)).toBe(false)
    expect(updateMaskHas(mask, 3)).toBe(true)
    expect(updateMaskHas(mask, 9)).toBe(true)
    expect(updateMaskHas(mask, 17)).toBe(false)
    expect(updateMaskHas(null, 5)).toBe(true)
  })
})

describe("SQL Server connection config", () => {
  it("named instance and TLS options", () => {
    const base = { type: "sqlserver" as const, port: 1433, database: "rm_uji", username: "u", password: "p" }
    const named = sqlServerConfig({ ...base, host: "db1\\SQLEXPRESS", options: { ssl: "disable" } })
    expect(named.server).toBe("db1")
    expect(named.options?.instanceName).toBe("SQLEXPRESS")
    expect(named.port).toBeUndefined()
    const req = sqlServerConfig({ ...base, host: "db1", options: { ssl: "require" } })
    expect(req.options).toMatchObject({ encrypt: true, trustServerCertificate: true })
    const ver = sqlServerConfig({ ...base, host: "db1", options: { ssl: "verify" } })
    expect(ver.options).toMatchObject({ encrypt: true, trustServerCertificate: false })
  })
})

describe("SQL Server transient errors", () => {
  it("retries a login refused while the server starts, socket errors and deadlocks", () => {
    expect(isTransientError(Object.assign(new Error("Login failed for user 'rm_cdc'."), { code: "ELOGIN" }))).toBe(true)
    expect(isTransientError(Object.assign(new Error("Connection lost - read ECONNRESET"), { code: "ESOCKET" }))).toBe(true)
    expect(isTransientError(new Error("Transaction (Process ID 61) was deadlocked on lock resources with another process and has been chosen as the deadlock victim."))).toBe(true)
    // sesi di-KILL DBA saat membaca (uji pesan-profil-putus: draf pipeline 500)
    expect(isTransientError(new Error("Cannot continue the execution because the session is in the kill state."))).toBe(true)
    // session killed (KILL) while a table was copied: the next request on that connection
    expect(isTransientError(Object.assign(new Error("Requests can only be made in the LoggedIn state, not the Final state"), { code: "EINVALIDSTATE" }))).toBe(true)
    expect(isTransientError(Object.assign(new Error("Requests can only be made in the LoggedIn state, not the SentClientRequest state"), { code: "EINVALIDSTATE" }))).toBe(false)
    expect(isTransientError(new Error("Violation of PRIMARY KEY constraint 'PK_x'. Cannot insert duplicate key in object 'dbo.x'."))).toBe(false)
  })
})

describe("SQL Server bind values", () => {
  it("names PostgreSQL infinity timestamps instead of a conversion failure", () => {
    expect(() => toSqlServerBind("infinity", "timestamp", "datetime2(6)")).toThrow(/tak hingga/)
    expect(() => toSqlServerBind("-infinity", "date", "date")).toThrow(/-infinity/)
    expect(toSqlServerBind("2024-02-29 12:00:00.5", "timestamp", "datetime2(6)")).toBe("2024-02-29T12:00:00.500000")
  })
})

describe("SQL Server Express", () => {
  it("pesan CDC menyebut SQL Server Agent dan edisi yang dibutuhkan", async () => {
    const { expressCdcMessage } = await import("../../src/connectors/sqlserver/connector.js")
    const m = expressCdcMessage("Express Edition (64-bit)")
    expect(m).toContain("CDC butuh SQL Server Agent (Standard/Enterprise)")
    expect(m).toContain("Express Edition (64-bit)")
    expect(m).toMatch(/Snapshot saja/)
  })
})

describe("galat sementara SQL Server", () => {
  it("pool mssql yang tidak dapat koneksi tepat waktu diulang, bukan dicatat sebagai baris galat", async () => {
    const { isTransientError } = await import("../../src/connectors/registry.js")
    const err = Object.assign(new Error("Failed to acquire a connection from the pool: operation timed out for an unknown reason"), { name: "TimeoutError" })
    expect(isTransientError(err)).toBe(true)
    expect(isTransientError(new Error("Violation of PRIMARY KEY constraint"))).toBe(false)
  })
})

