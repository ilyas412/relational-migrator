// QA Q16: with foreign keys on the target, child tables copied before (or alongside) their parents put every child row
// into error records ("violates foreign key constraint"), and the job still ended "Selesai". Tables are copied in
// levels: a table starts only after every table it references (in this job) is done.

/** Levels of ids, parents first. Ids on a cycle cannot be ordered: they come last, in `cycle`. */
export function foreignKeyLevels(ids: string[], edges: { child: string; parent: string }[]): { levels: string[][]; cycle: string[] } {
  const known = new Set(ids)
  const parents = new Map(ids.map((id) => [id, new Set<string>()]))
  for (const e of edges) if (known.has(e.child) && known.has(e.parent) && e.child !== e.parent) parents.get(e.child)!.add(e.parent)
  const levels: string[][] = []
  const done = new Set<string>()
  let left = [...ids]
  while (left.length) {
    const ready = left.filter((id) => [...parents.get(id)!].every((p) => done.has(p)))
    if (!ready.length) break
    levels.push(ready)
    for (const id of ready) done.add(id)
    left = left.filter((id) => !done.has(id))
  }
  return { levels, cycle: left }
}
