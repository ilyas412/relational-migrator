/**
 * Ukur biaya aturan kualitas di transformEvents (docs/rancangan/aturan-kualitas.md): event/detik tanpa aturan,
 * 1 aturan, dan 5 aturan, PG → PG, tanpa database. Dijalankan juga di main (tanpa aturan) untuk pembanding:
 *   npx tsx scripts/bench-kualitas.ts [jumlah_event]
 */
import type { TableSchema } from "../src/core/canonical.js"
import { compilePipeline } from "../src/core/compile.js"
import { draftMapping } from "../src/core/draft.js"
import { pipelineDefinitionSchema } from "../src/core/definition.js"
import { transformEvents } from "../src/core/transform.js"
import { JobMetrics } from "../src/engine/support.js"
import { typeMapperFor } from "../src/pipelines/service.js"

const N = Number(process.argv[2] ?? 200_000)
const src = {
  key: "public.t",
  namespace: "public",
  name: "t",
  kind: "table",
  columns: [
    { name: "id", type: "int32", sourceType: "integer", nullable: false },
    { name: "email", type: "text", sourceType: "text", nullable: true },
    { name: "total", type: "int32", sourceType: "integer", nullable: true },
    { name: "status", type: "text", sourceType: "text", nullable: true },
  ],
  primaryKey: ["id"],
  uniqueKeys: [],
  estimatedRows: 0,
} as TableSchema
const RULES = [
  { id: "a", name: "total", expression: "total >= 0", action: "log" },
  { id: "b", name: "email", expression: "email != null && length(email) > 3", action: "log" },
  { id: "c", name: "status", expression: "status in ['baru', 'kirim', 'selesai']", action: "log" },
  { id: "d", name: "upper", expression: "upper(status) != 'BATAL'", action: "log" },
  { id: "e", name: "gabung", expression: "total < 1000000 || status == 'selesai'", action: "log" },
]
const events = Array.from({ length: N }, (_, i) => ({
  op: "insert" as const,
  tableKey: "public.t",
  after: { id: i, email: `u${i}@contoh.id`, total: i % 97 === 0 ? -1 : i, status: ["baru", "kirim", "selesai"][i % 3] },
}))

async function run(label: string, quality: unknown[] | undefined) {
  const m: any = draftMapping(src, "postgresql", "postgresql")
  if (quality) m.quality = quality
  const c = compilePipeline(pipelineDefinitionSchema.parse({ tables: [m] }), [src], "postgresql", typeMapperFor("postgresql"))
  const t = c.byKey.get("public.t")!
  const best: number[] = []
  for (let round = 0; round < 5; round++) {
    const metrics = new JobMetrics()
    const t0 = performance.now()
    for (let i = 0; i < N; i += 1000) await transformEvents(t, events.slice(i, i + 1000), { phase: "cdc", metrics })
    best.push(N / ((performance.now() - t0) / 1000))
  }
  best.sort((a, b) => b - a)
  console.log(`${label.padEnd(12)} ${Math.round(best[0]).toLocaleString("id-ID")} event/dtk (terbaik dari 5), median ${Math.round(best[2]).toLocaleString("id-ID")}`)
  return best[2]
}

const none = await run("tanpa aturan", undefined)
const one = await run("1 aturan", RULES.slice(0, 1))
const five = await run("5 aturan", RULES)
console.log(`biaya: 1 aturan ${(((none - one) / none) * 100).toFixed(1)}%, 5 aturan ${(((none - five) / none) * 100).toFixed(1)}% dari tanpa aturan`)
