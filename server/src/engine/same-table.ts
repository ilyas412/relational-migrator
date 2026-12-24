import type { Connector } from "../connectors/registry.js"
import type { TableRef } from "../connectors/types.js"

export interface SameTableConflict {
  source: string
  target: string
}

/**
 * Target tables of a job that are physically one of the job's own source tables (same server, database and table,
 * whatever host name, IP or port each connection uses). Writing there would truncate, drop or overwrite the source.
 * A connection reused as target with other table names is fine. Connectors without tableIdentity are not checked.
 */
export async function sameTableConflicts(
  source: Connector,
  target: Connector,
  sources: (TableRef & { key: string })[],
  targets: (TableRef & { id: string })[]
): Promise<SameTableConflict[]> {
  if (!source.tableIdentity || !target.tableIdentity || source.type !== target.type) return []
  const byIdentity = new Map<string, string>()
  for (const s of sources) {
    const id = await source.tableIdentity(s)
    if (id) byIdentity.set(id, s.key)
  }
  if (!byIdentity.size) return []
  const out: SameTableConflict[] = []
  for (const t of targets) {
    const id = await target.tableIdentity(t)
    const src = id ? byIdentity.get(id) : undefined
    if (src) out.push({ source: src, target: t.namespace ? `${t.namespace}.${t.name}` : t.name })
  }
  return out
}

export function sameTableMessage(conflicts: SameTableConflict[]): string {
  const list = conflicts.map((c) => (c.source === c.target || c.source.endsWith(`.${c.target}`) ? c.source : `${c.target} (= ${c.source})`))
  return (
    `Tabel target sama dengan tabel sumber: ${list.join(", ")}. Sumber dan target menunjuk server, database, dan tabel ` +
    `yang sama (walau nama host atau port berbeda), sehingga menyalin akan mengosongkan atau menimpa data sumber. ` +
    `Pilih database target lain, atau ganti nama tabel target di pipeline.`
  )
}

/** {@link sameTableConflicts} for a compiled pipeline: every target plan (child tables too) against every source table. */
export function conflictsForCompiled(
  source: Connector,
  target: Connector,
  compiled: { tables: { source: { key: string; namespace: string; name: string } }[]; plans: { id: string; namespace?: string; name: string }[] }
): Promise<SameTableConflict[]> {
  const sources = [...new Map(compiled.tables.map((t) => [t.source.key, t.source])).values()]
  return sameTableConflicts(source, target, sources, compiled.plans)
}

/** Opens both connections by id and checks a compiled pipeline (job creation and the plan). */
export async function conflictsForConnections(
  sourceConnectionId: string,
  targetConnectionId: string,
  compiled: Parameters<typeof conflictsForCompiled>[2]
): Promise<SameTableConflict[]> {
  const { getConnection, toConfig } = await import("../connections/repo.js")
  const { createConnector } = await import("../connectors/registry.js")
  const [s, t] = await Promise.all([getConnection(sourceConnectionId), getConnection(targetConnectionId)])
  if (s.type !== t.type) return []
  const source = createConnector(toConfig(s))
  const target = sourceConnectionId === targetConnectionId ? source : createConnector(toConfig(t))
  try {
    return await conflictsForCompiled(source, target, compiled)
  } finally {
    await source.close().catch(() => {})
    if (target !== source) await target.close().catch(() => {})
  }
}
