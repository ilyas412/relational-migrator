import type { TargetTablePlan } from "./types.js"

export type FkRow = { cs: string; ct: string; ps: string; pt: string }

/** Foreign keys (child schema/table → parent schema/table) that point at one of the plans, from any table except the plan itself. */
export function referencingTables(rows: FkRow[], plans: TargetTablePlan[], defaultSchema: string): { parent: string; child: string }[] {
  const id = (s: string, t: string) => `${String(s).toLowerCase()}.${String(t).toLowerCase()}`
  const byName = new Map(plans.map((p) => [id(p.namespace ?? defaultSchema, p.name), p.id]))
  const out: { parent: string; child: string }[] = []
  for (const r of rows) {
    const parent = byName.get(id(r.ps, r.pt))
    if (parent && id(r.cs, r.ct) !== id(r.ps, r.pt)) out.push({ parent, child: `${r.cs}.${r.ct}` })
  }
  return out
}
