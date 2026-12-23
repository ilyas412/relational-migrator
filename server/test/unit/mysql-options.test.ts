import { describe, expect, it } from "vitest"
import { mysqlOptions } from "../../src/connectors/mysql/connector.js"
import type { ConnectionConfig } from "../../src/connectors/types.js"

const cfg = (ssl?: string) =>
  ({ type: "mysql", host: "db", port: 3306, database: "d", username: "u", password: "p", options: ssl ? { ssl } : {} }) as unknown as ConnectionConfig

// mysql2 >= 3.26 refuses to fetch the server's RSA key without TLS unless allowPublicKeyRetrieval is set; MySQL 8
// (caching_sha2_password) needs it for a full login, e.g. after every server restart.
describe("mysqlOptions: allowPublicKeyRetrieval", () => {
  it("tanpa TLS: diizinkan (perilaku mysql2 < 3.26 dipertahankan)", () => {
    const o = mysqlOptions(cfg())
    expect(o.ssl).toBeUndefined()
    expect(o.allowPublicKeyRetrieval).toBe(true)
  })
  it("dengan TLS require/verify: tidak perlu, tidak diizinkan", () => {
    for (const mode of ["require", "verify"]) {
      const o = mysqlOptions(cfg(mode))
      expect(o.ssl).toBeDefined()
      expect(o.allowPublicKeyRetrieval).toBe(false)
    }
  })
})
