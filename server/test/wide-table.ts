import type { TableSchema } from "../src/core/canonical.js"

/** The stress test's wide table: id + 199 columns cycling int, numeric(12,2), varchar(50), timestamp. */
export function wideTable(cols = 200, varcharLen = 50): TableSchema {
  const types = [
    { sourceType: "integer", type: "int32" as const },
    { sourceType: "numeric(12,2)", type: "decimal" as const, precision: 12, scale: 2 },
    { sourceType: `character varying(${varcharLen})`, type: "string" as const, length: varcharLen },
    { sourceType: "timestamp", type: "timestamp" as const },
  ]
  return {
    key: "public.st_wide",
    namespace: "public",
    name: "st_wide",
    kind: "table",
    primaryKey: ["id"],
    uniqueKeys: [],
    estimatedRows: 0,
    columns: [
      { name: "id", sourceType: "bigint", type: "int64", nullable: false },
      ...Array.from({ length: cols - 1 }, (_, k) => ({ name: `c${k + 1}`, nullable: true, ...types[k % 4] })),
    ],
  }
}
