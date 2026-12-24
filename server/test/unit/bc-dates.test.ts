// QA Q18: one timestamp before Christ failed the whole snapshot. BC values now read and write in both directions.
import { describe, expect, it } from "vitest"
import { isoToPgEra, pgDateToIso, toCanonicalDate, toCanonicalTimestamp, toCanonicalTimestamptz } from "../../src/core/canonical.js"
import { toPgParam } from "../../src/connectors/postgres/connector.js"

describe("dates before Christ", () => {
  it("PostgreSQL text → ISO astronomical years (1 BC = year 0)", () => {
    expect(toCanonicalTimestamp("0044-03-15 12:30:00 BC")).toBe("-0043-03-15T12:30:00.000000")
    expect(toCanonicalTimestamp("0001-01-01 00:00:00 BC")).toBe("0000-01-01T00:00:00.000000")
    expect(toCanonicalTimestamptz("2000-01-01 00:00:00+00 BC")).toBe("-1999-01-01T00:00:00.000000Z")
    expect(pgDateToIso("0044-03-15 BC")).toBe("-0043-03-15")
    expect(pgDateToIso("2024-01-01")).toBe("2024-01-01")
    expect(toCanonicalDate("-0043-03-15")).toBe("-0043-03-15")
    // leap years as PostgreSQL counts them: 1 BC (year 0) and 5 BC (year -4) are, 4 BC (year -3) is not
    expect(() => toCanonicalTimestamp("0005-02-29 00:00:00 BC")).not.toThrow()
    expect(() => toCanonicalTimestamp("0004-02-29 00:00:00 BC")).toThrow()
    expect(() => toCanonicalTimestamp("0001-02-29 00:00:00 BC")).not.toThrow()
  })
  it("ISO → PostgreSQL parameters", () => {
    expect(isoToPgEra("-0043-03-15T12:30:00.000000")).toBe("0044-03-15 12:30:00.000000 BC")
    expect(isoToPgEra("-1999-01-01T00:00:00.000000Z")).toBe("2000-01-01 00:00:00.000000+00 BC")
    expect(isoToPgEra("0000-01-01")).toBe("0001-01-01 BC")
    expect(isoToPgEra("2024-05-01T00:00:00.000000")).toBeNull()
    expect(toPgParam("-0043-03-15", "date")).toBe("0044-03-15 BC")
    expect(toPgParam("2024-05-01", "date")).toBe("2024-05-01")
  })
})
