// QA Q3: MySQL applies ON DELETE/UPDATE CASCADE and SET NULL inside InnoDB; the binlog carries the parent change only,
// so the child rows in the target kept pointing at parents that no longer exist. The expander adds the missing child
// changes to the stream when it can do so exactly:
//   - the child table is in the pipeline, written to a target table (not embedded), identified by a key;
//   - the key and FK columns of the child are copied as they are (no processor writes them);
//   - every earlier change is already in the target (the runner applies what precedes a cascading event first).
// Affected child rows are found in the target by their FK value. CASCADE on delete deletes them; SET NULL and
// ON UPDATE CASCADE re-read them from the source by key (their current state, which the rest of the stream then
// brings up to date). Chained cascades (grandchildren) follow from the rows found at each level.
import type { CompiledTable } from "../core/compile.js"
import { normalizeForCompare, type Row } from "../core/canonical.js"
import type { CascadeRule, ChangeEvent, SourceConnector, TargetConnector } from "../connectors/types.js"

const ACTIVE = new Set(["CASCADE", "SET NULL", "SET DEFAULT"])
const MAX_DEPTH = 15 // InnoDB's own limit for chained cascades

export interface CascadeIssue {
  rule: CascadeRule
  reason: string
}

export class CascadeExpander {
  private readonly byParent = new Map<string, CascadeRule[]>()
  readonly issues: CascadeIssue[] = []
  private readonly usable = new Set<CascadeRule>()

  constructor(
    rules: CascadeRule[],
    private readonly tables: Map<string, CompiledTable>,
    private readonly source: SourceConnector,
    private readonly target: TargetConnector
  ) {
    for (const r of rules) {
      if (!ACTIVE.has(r.onDelete) && !ACTIVE.has(r.onUpdate)) continue
      // a child that is not replicated has nothing in the target to keep consistent
      if (!this.tables.has(r.child)) continue
      const why = this.problem(r)
      if (why) {
        this.issues.push({ rule: r, reason: why })
        continue
      }
      this.usable.add(r)
      const list = this.byParent.get(r.parent) ?? []
      list.push(r)
      this.byParent.set(r.parent, list)
    }
  }

  get active(): boolean {
    return this.byParent.size > 0
  }

  private problem(r: CascadeRule): string | null {
    const child = this.tables.get(r.child)
    if (!child) return "tabel anak tidak ikut"
    if (!this.tables.has(r.parent)) return `tabel induk ${r.parent} tidak ikut di pipeline`
    if (r.onDelete === "SET DEFAULT" || r.onUpdate === "SET DEFAULT") return "SET DEFAULT tidak didukung"
    if (!child.plan || child.embed) return `tabel anak ${r.child} tidak ditulis sebagai tabel sendiri di target`
    if (!child.hasKey || !child.identityColumns.length) return `tabel anak ${r.child} tidak punya kunci`
    const written = new Set(child.processors.flatMap((p) => p.writes))
    for (const c of [...child.identityColumns, ...r.childColumns]) {
      if (written.has(c)) return `kolom ${c} tabel anak ${r.child} diubah oleh prosesor`
      if (!child.columns.some((x) => x.source === c)) return `kolom ${c} tabel anak ${r.child} tidak dipetakan ke target`
    }
    return null
  }

  /** True when the event can change rows of other tables through a cascading foreign key. */
  cascades(ev: ChangeEvent): boolean {
    const rules = this.byParent.get(ev.tableKey)
    if (!rules) return false
    return rules.some((r) => this.actionFor(r, ev) !== null)
  }

  private actionFor(r: CascadeRule, ev: ChangeEvent): string | null {
    if (ev.op === "delete") return ACTIVE.has(r.onDelete) ? r.onDelete : null
    if (ev.op === "update" && ACTIVE.has(r.onUpdate)) {
      const before = ev.before ?? ev.key
      if (!before || !ev.after) return null
      const changed = r.parentColumns.some((c) => before[c] !== undefined && normalizeForCompare(before[c]) !== normalizeForCompare(ev.after![c]))
      return changed ? r.onUpdate : null
    }
    return null
  }

  /**
   * Child changes caused by `ev` (recursively), in the order to apply them: children of a deleted parent go before
   * it, children following an updated key after it. Returns `before` and `after` lists around the event.
   */
  async expand(ev: ChangeEvent, warn: (msg: string) => void, depth = 0): Promise<{ before: ChangeEvent[]; after: ChangeEvent[] }> {
    const out = { before: [] as ChangeEvent[], after: [] as ChangeEvent[] }
    if (depth >= MAX_DEPTH) return out
    for (const r of this.byParent.get(ev.tableKey) ?? []) {
      const action = this.actionFor(r, ev)
      if (!action) continue
      const parentRow = ev.before ?? ev.key ?? {}
      const values = r.parentColumns.map((c) => parentRow[c])
      if (values.some((v) => v === undefined)) {
        warn(
          `Perubahan berantai FK ${r.name} (${r.child}) tidak bisa diterapkan: binlog tidak memuat kolom ${r.parentColumns.join(", ")} baris induk (binlog_row_image bukan FULL).`
        )
        continue
      }
      if (values.some((v) => v === null)) continue
      const child = this.tables.get(r.child)!
      const plan = child.plan!
      const col = (source: string) => child.columns.find((c) => c.source === source)!.target
      const fkTargets = r.childColumns.map(col)
      const found = await this.target.readTargetByKeys(plan, fkTargets, [Object.fromEntries(fkTargets.map((c, i) => [c, values[i]]))])
      if (!found.length) continue
      // target rows back under source column names (only columns copied as they are)
      const asSource = found.map((t) => {
        const row: Row = {}
        for (const c of child.columns) if (t[c.target] !== undefined) row[c.source] = t[c.target]
        return row
      })
      const keys = asSource.map((row) => Object.fromEntries(child.identityColumns.map((c) => [c, row[c]])) as Row)
      let events: ChangeEvent[]
      if (ev.op === "delete" && action === "CASCADE") {
        events = asSource.map((row, i) => ({ op: "delete", tableKey: child.key, key: keys[i], before: row }))
      } else {
        // SET NULL, or ON UPDATE CASCADE: the rows still exist at the source with new FK values
        const current = await this.source.readByKeys(child.source, child.identityColumns, keys.map((k) => child.identityColumns.map((c) => k[c])))
        const byKey = new Map(current.map((row) => [child.identityColumns.map((c) => normalizeForCompare(row[c])).join("\u0000"), row]))
        events = asSource.map((row, i) => {
          const now = byKey.get(child.identityColumns.map((c) => normalizeForCompare(keys[i][c])).join("\u0000"))
          return now
            ? ({ op: "update", tableKey: child.key, key: keys[i], before: row, after: now } as ChangeEvent)
            : ({ op: "delete", tableKey: child.key, key: keys[i], before: row } as ChangeEvent)
        })
      }
      const list = ev.op === "delete" ? out.before : out.after
      for (const e of events) {
        const deeper = await this.expand(e, warn, depth + 1)
        // grandchildren of a deleted child go before it
        list.push(...deeper.before, e, ...deeper.after)
      }
    }
    return out
  }
}

export function describeCascadeIssue(i: CascadeIssue): string {
  const r = i.rule
  const acts = [ACTIVE.has(r.onDelete) ? `ON DELETE ${r.onDelete}` : "", ACTIVE.has(r.onUpdate) ? `ON UPDATE ${r.onUpdate}` : ""].filter(Boolean).join(" ")
  return `FK ${r.name} ${r.child}(${r.childColumns.join(", ")}) → ${r.parent} ${acts}: ${i.reason}. MySQL tidak mencatat perubahan berantai ini di binlog, jadi baris anak di target TIDAK ikut berubah.`
}

/**
 * Warnings for a CDC job at creation: cascades the job cannot apply (firm), and those it applies itself (info).
 */
export function cascadeWarnings(rules: CascadeRule[], tables: Map<string, CompiledTable>): string[] {
  const x = new CascadeExpander(rules, tables, null as unknown as SourceConnector, null as unknown as TargetConnector)
  const out = x.issues.map(describeCascadeIssue)
  const used = rules.filter((r) => tables.has(r.child) && tables.has(r.parent) && !x.issues.some((i) => i.rule === r) && (ACTIVE.has(r.onDelete) || ACTIVE.has(r.onUpdate)))
  if (used.length)
    out.push(
      `Foreign key CASCADE/SET NULL tidak tercatat di binlog MySQL; job menerapkannya sendiri di target untuk: ${used.map((r) => `${r.child} → ${r.parent}`).join(", ")}.`
    )
  return out
}
