/**
 * Ukur biaya aturan kualitas dan riwayat perubahan di transformEvents (docs/rancangan/aturan-kualitas.md,
 * riwayat-perubahan.md): event/detik tanpa fitur, 1 dan 5 aturan, riwayat; PG → PG, tanpa database. Dijalankan juga di main (tanpa aturan) untuk pembanding:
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

const withRm = events.map((e, i) => ({ ...e, rm: { id: `${i}`.padStart(64, "0"), commitMs: Date.now() } }))

async function run(label: string, quality: unknown[] | undefined, history = false) {
  const m: any = draftMapping(src, "postgresql", "postgresql")
  if (quality) m.quality = quality
  if (history) m.history = { enabled: true, retentionDays: 30 }
  const evs = history ? withRm : events
  const c = compilePipeline(pipelineDefinitionSchema.parse({ tables: [m] }), [src], "postgresql", typeMapperFor("postgresql"))
  const t = c.byKey.get("public.t")!
  const best: number[] = []
  for (let round = 0; round < 5; round++) {
    const metrics = new JobMetrics()
    const t0 = performance.now()
    for (let i = 0; i < N; i += 1000) await transformEvents(t, evs.slice(i, i + 1000), { phase: "cdc", metrics })
    best.push(N / ((performance.now() - t0) / 1000))
  }
  best.sort((a, b) => b - a)
  console.log(`${label.padEnd(12)} ${Math.round(best[0]).toLocaleString("id-ID")} event/dtk (terbaik dari 5), median ${Math.round(best[2]).toLocaleString("id-ID")}`)
  return best[2]
}

const none = await run("tanpa aturan", undefined)
const one = await run("1 aturan", RULES.slice(0, 1))
const five = await run("5 aturan", RULES)
const hist = await run("riwayat", undefined, true)
const pct = (x: number) => (((none - x) / none) * 100).toFixed(1)
console.log(`biaya transform: 1 aturan ${pct(one)}%, 5 aturan ${pct(five)}%, riwayat ${pct(hist)}% dari tanpa fitur (riwayat juga menambah satu baris tulis per event)`)
