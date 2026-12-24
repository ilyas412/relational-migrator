// QA Q6: PostgreSQL does not send unchanged TOAST values (long text/bytea) with an UPDATE: the column arrives as
// undefined. An update in place keeps the old value in the target, but an update that CHANGES THE KEY is written as
// delete-old + insert-new, and the new row got NULL (or failed on NOT NULL, leaving the old row behind). The same
// holds for a row that newly passes a filter, and for MySQL with binlog_row_image=MINIMAL.
// Missing columns are taken from the full old image when the source sent one (REPLICA IDENTITY FULL), otherwise
// from the source's current row read by the new key. A row gone from the source by then is only deleted under its
// old key: its own delete follows later in the stream.
import type { CompiledTable } from "../core/compile.js"
import { normalizeForCompare, type Row } from "../core/canonical.js"
import type { ChangeEvent, SourceConnector } from "../connectors/types.js"

type Item = { table: CompiledTable; event: ChangeEvent }

const missing = (t: CompiledTable, after: Row) => t.source.columns.filter((c) => after[c.name] === undefined).map((c) => c.name)

function needsFill(it: Item): string[] | null {
  const { table: t, event: ev } = it
  if ((ev.op !== "update" && ev.op !== "insert") || !ev.after || !t.hasKey || !t.identityColumns.length) return null
  const cols = missing(t, ev.after)
  if (!cols.length) return null
  // QA Q7: generated columns the stream left out are read from the source for every insert and update
  // QA Q8: so are MySQL spatial columns (the binlog decoder loses their SRID)
  if (t.source.columns.some((c) => (c.generated || c.spatial) && cols.includes(c.name))) return cols
  if (ev.op !== "update") return null
  const old = ev.key ?? ev.before
  const keyChanged = !!old && t.identityColumns.some((c) => old[c] !== undefined && normalizeForCompare(old[c]) !== normalizeForCompare(ev.after![c]))
  const filtered = t.processors.some((p) => p.kind === "filter")
  return keyChanged || filtered ? cols : null
}

export async function fillUnchangedColumns(items: Item[], source: SourceConnector): Promise<void> {
  const todo = new Map<CompiledTable, { it: Item; cols: string[] }[]>()
  for (const it of items) {
    const cols = needsFill(it)
    if (!cols) continue
    const before = it.event.before
    if (before && cols.every((c) => before[c] !== undefined)) {
      it.event = { ...it.event, after: { ...it.event.after!, ...Object.fromEntries(cols.map((c) => [c, before[c]])) } }
      continue
    }
    const list = todo.get(it.table) ?? []
    list.push({ it, cols })
    todo.set(it.table, list)
  }
  for (const [t, list] of todo) {
    const ids = t.identityColumns
    const keyOf = (r: Row) => JSON.stringify(ids.map((c) => normalizeForCompare(r[c])))
    const rows = await source.readByKeys(t.source, ids, list.map(({ it }) => ids.map((c) => it.event.after![c])))
    const byKey = new Map(rows.map((r) => [keyOf(r), r]))
    for (const { it, cols } of list) {
      const now = byKey.get(keyOf(it.event.after!))
      if (now) {
        it.event = { ...it.event, after: { ...it.event.after!, ...Object.fromEntries(cols.map((c) => [c, now[c]])) } }
      } else {
        const old = it.event.key ?? it.event.before ?? it.event.after!
        it.event = { op: "delete", tableKey: it.event.tableKey, key: Object.fromEntries(ids.map((c) => [c, old[c] ?? it.event.after![c]])), before: it.event.before ?? null }
      }
    }
  }
}
