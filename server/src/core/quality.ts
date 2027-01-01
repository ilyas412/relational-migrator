/**
 * Aturan kualitas data per tabel (docs/rancangan/aturan-kualitas.md): syarat dengan bahasa ekspresi yang sama dengan
 * processor Filter, dinilai pada baris sesudah processor dan sebelum pemetaan.
 */
import { z } from "zod"
import type { Row } from "./canonical.js"
import { compileExpression, expressionProblem, type CompiledExpression } from "./expression.js"

export const QUALITY_STAGE = "kualitas"
export const qualityStageId = (id: string) => `${QUALITY_STAGE}:${id}`

export const qualityRuleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1, "Nama aturan wajib diisi").max(100),
  expression: z
    .string()
    .trim()
    .min(1, "Syarat wajib diisi")
    .max(5000)
    .superRefine((s, ctx) => {
      const problem = expressionProblem(s)
      if (problem) ctx.addIssue({ code: "custom", message: `Syarat tidak valid: ${problem}` })
    }),
  action: z.enum(["log", "reject", "pause"]).default("log"),
  thresholdCount: z.number().int().min(1).max(1_000_000_000).default(1),
  thresholdPercent: z.number().gt(0).max(100).optional(),
  minRows: z.number().int().min(1).max(1_000_000_000).default(100),
})
export type QualityRule = z.infer<typeof qualityRuleSchema>

export interface CompiledQualityRule {
  id: string
  name: string
  action: QualityRule["action"]
  thresholdCount: number
  thresholdPercent?: number
  minRows: number
  expr: CompiledExpression
  stageId: string
}

export function compileQualityRules(rules: QualityRule[] | undefined): CompiledQualityRule[] {
  return (rules ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    action: r.action,
    thresholdCount: r.thresholdCount,
    thresholdPercent: r.thresholdPercent,
    minRows: r.minRows,
    expr: compileExpression(r.expression),
    stageId: qualityStageId(r.id),
  }))
}

/** Penghitung yang dipakai: `in` = baris dinilai, `errors` = pelanggaran (StageCounter JobMetrics). */
export interface QualityCounter {
  in: number
  errors: number
}

/** Pesan pelanggaran; tanpa nilai baris supaya aman juga untuk viewer. */
export const violationMessage = (r: Pick<CompiledQualityRule, "name">, evalError?: string) =>
  `Aturan kualitas "${r.name}" dilanggar${evalError ? ` (syarat gagal dinilai: ${evalError})` : ""}`

/**
 * Menilai semua aturan tabel untuk satu baris. Mengembalikan pesan pelanggaran pertama yang membuat baris ditolak
 * (aksi reject/pause), atau null bila baris boleh ditulis. Pelanggaran aksi log hanya dihitung.
 */
export function evaluateQuality(rules: CompiledQualityRule[], rec: Row, counter: (r: CompiledQualityRule) => QualityCounter): string | null {
  let reject: string | null = null
  for (const r of rules) {
    const c = counter(r)
    c.in++
    let ok: boolean
    let evalError: string | undefined
    try {
      ok = r.expr.test(rec)
    } catch (err) {
      ok = false
      evalError = (err as Error).message
    }
    if (ok) continue
    c.errors++
    if (r.action !== "log" && reject === null) reject = violationMessage(r, evalError)
  }
  return reject
}

/** Ambang tercapai: jumlah, lalu (bila diisi) persentase dengan minimal baris dinilai. */
export function thresholdReached(r: Pick<CompiledQualityRule, "thresholdCount" | "thresholdPercent" | "minRows">, c: QualityCounter): boolean {
  if (c.errors < r.thresholdCount) return false
  if (r.thresholdPercent === undefined) return true
  return c.in >= r.minRows && (c.errors / c.in) * 100 >= r.thresholdPercent
}

export const ACTION_LABEL: Record<QualityRule["action"], string> = {
  log: "catat saja",
  reject: "masuk Baris gagal",
  pause: "jeda job",
}
