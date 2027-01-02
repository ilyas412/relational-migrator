import { isTransientError } from "../../src/connectors/registry.js"
import { describe, expect, it } from "vitest"
import { parseRedoInsert, parseRedoWhere, parseTruncate } from "../../src/connectors/oracle/redo.js"

describe("Oracle SQL_REDO parser", () => {
  it("reads key and ROWID from a DELETE", () => {
    const w = parseRedoWhere(`delete from "RM_APP"."ORDERS" where "ID" = '42' and "NAME" = 'a' and ROWID = 'AAASd0AAMAAAADHAAA';`)
    expect(Object.fromEntries(w)).toEqual({ ID: "42", NAME: "a", ROWID: "AAASd0AAMAAAADHAAA" })
  })

  it("does not take a WHERE inside a SET literal for the clause", () => {
    const w = parseRedoWhere(`update "S"."T" set "NOTE" = 'x where "ID" = ''9''' where "ID" = '7' and ROWID = 'AAA';`)
    expect(w.get("ID")).toBe("7")
    expect(w.get("ROWID")).toBe("AAA")
  })

  it("handles doubled quotes, newlines and backslashes in literals", () => {
    const w = parseRedoWhere(`delete from "S"."T" where "K" = 'it''s
line 2 \\ back' and "N" IS NULL;`)
    expect(w.get("K")).toBe("it's\nline 2 \\ back")
    expect(w.has("N")).toBe(true)
    expect(w.get("N")).toBeNull()
  })

  it("unwraps TO_DATE, TO_TIMESTAMP, TO_TIMESTAMP_TZ, HEXTORAW, UNISTR and bare numbers", () => {
    const w = parseRedoWhere(
      `delete from "S"."T" where "D" = TO_DATE('2024-02-29T13:14:15', 'YYYY-MM-DD"T"HH24:MI:SS') and "TS" = TO_TIMESTAMP('2038-01-19T03:14:07.123456') and ` +
        `"TZ" = TO_TIMESTAMP_TZ('1970-01-01T00:00:00.000000+07:00') and "B" = HEXTORAW('0A1BFF') and "U" = UNISTR('caf\\00e9 \\4e2d') and "N" = 12.5 and "M" = -3`
    )
    expect(Object.fromEntries(w)).toEqual({
      D: "2024-02-29T13:14:15",
      TS: "2038-01-19T03:14:07.123456",
      TZ: "1970-01-01T00:00:00.000000+07:00",
      B: "0a1bff",
      U: "café 中",
      N: "12.5",
      M: "-3",
    })
  })

  it("keeps quoted mixed-case column names", () => {
    const w = parseRedoWhere(`delete from "S"."t" where "order id" = '1' and "Ab""c" = '2'`)
    expect(w.get("order id")).toBe("1")
    expect(w.get('Ab"c')).toBe("2")
  })

  it("returns nothing when there is no WHERE", () => {
    expect(parseRedoWhere(`insert into "S"."T"("A") values ('1');`).size).toBe(0)
  })

  it("reads an INSERT column list and values", () => {
    const v = parseRedoInsert(`insert into "S"."T"("ID","NAME","D","X") values ('1','a,b''c',TO_DATE('2000-01-01T00:00:00', 'fmt'),NULL);`)
    expect(Object.fromEntries(v)).toEqual({ ID: "1", NAME: "a,b'c", D: "2000-01-01T00:00:00", X: null })
  })

  it("recognizes TRUNCATE TABLE in DDL redo", () => {
    expect(parseTruncate(`truncate table "RM_APP"."ORDERS"`)).toEqual({ schema: "RM_APP", table: "ORDERS" })
    expect(parseTruncate(`TRUNCATE TABLE rm_app.orders DROP STORAGE`)).toEqual({ schema: "RM_APP", table: "ORDERS" })
    expect(parseTruncate(`truncate table orders`)).toEqual({ schema: null, table: "ORDERS" })
    expect(parseTruncate(`alter table "S"."T" add ("C" NUMBER)`)).toBeNull()
  })
})

import { decodeNumber, decodeOracleInternal } from "../../src/connectors/oracle/redo.js"

describe("Oracle internal value formats (positional LogMiner redo)", () => {
  const num = (hex: string) => decodeNumber(Buffer.from(hex, "hex"))
  it("decodes NUMBER", () => {
    expect(num("80")).toBe("0")
    expect(num("c102")).toBe("1")
    expect(num("c10b")).toBe("10")
    expect(num("c20304")).toBe("203")
    expect(num("c204")).toBe("300")
    expect(num("c20b02")).toBe("1001")
    expect(num("c202182e")).toBe("123.45")
    expect(num("c10233")).toBe("1.5")
    expect(num("c00b")).toBe("0.1")
    expect(num("bf0b")).toBe("0.001")
    expect(num("3e5f66")).toBe("-6")
    expect(num("3d614566")).toBe("-432")
  })
  it("decodes text, N-text, RAW, DATE, TIMESTAMP and BINARY_DOUBLE", () => {
    expect(decodeOracleInternal("736570756c7568", "VARCHAR2")).toBe("sepuluh")
    expect(decodeOracleInternal("00630061006600e9", "NVARCHAR2")).toBe("café")
    expect(decodeOracleInternal("0A1B", "RAW")).toBe("0a1b")
    expect(decodeOracleInternal("78640302020202", "DATE")).toBe("2000-03-02T01:01:01")
    expect(decodeOracleInternal("788a0113041008075bca00", "TIMESTAMP")).toBe("2038-01-19T03:15:07.123456")
    expect(decodeOracleInternal("bff8000000000000", "BINARY_DOUBLE")).toBe("1.5")
    expect(decodeOracleInternal("4007ffffffffffff", "BINARY_DOUBLE")).toBe("-1.5")
    expect(decodeOracleInternal("", "VARCHAR2")).toBeNull()
    expect(decodeOracleInternal("00", "XMLTYPE")).toBeUndefined()
  })
})

describe("Oracle: galat sementara", () => {
  it("database yang sedang restart (service belum terdaftar, koneksi ditolak) dicoba ulang", () => {
    const wrapped = new Error(
      'Gagal membaca skema sumber: NJS-518: cannot connect to Oracle Database. Service "FREEPDB1" is not registered with the listener at host 127.0.0.1 port 1521.'
    )
    expect(isTransientError(wrapped)).toBe(true)
    expect(isTransientError(new Error("NJS-511: connection to listener at host 127.0.0.1 port 1521 was refused"))).toBe(true)
    expect(isTransientError(new Error('ORA-16331: container "FREEPDB1" is not open'))).toBe(true)
    expect(isTransientError(new Error("ORA-01017: invalid credential or not authorized; logon denied"))).toBe(false)
  })

  it("ORA-00376 (datafile belum bisa dibaca saat Oracle baru naik) dianggap sementara; ORA-00604 lain tidak", () => {
    // dari uji ketahanan ora-mg sumber_mati (c95c740): LogMiner membaca kamus saat PDB baru dibuka
    const naik = new Error(
      "ORA-00604: Error occurred at recursive SQL level 1. Check subsequent errors.\nORA-00376: file 21 cannot be read at this time\nORA-01110: data file 21: '/opt/oracle/oradata/FREE/FREEPDB1/system01.dbf'\nORA-06512: at \"SYS.LOGMNR_DICT_CACHE\", line 7402"
    )
    expect(isTransientError(naik)).toBe(true)
    expect(isTransientError(new Error("ORA-00604: Error occurred at recursive SQL level 1.\nORA-01031: insufficient privileges"))).toBe(false)
    expect(isTransientError(new Error("ORA-003760: x"))).toBe(false) // batas kata: tidak melebar ke kode lain
  })
})
