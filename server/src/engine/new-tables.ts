// Tabel baru saat CDC (docs/rancangan/tabel-baru-cdc.md): which source tables count as new for a job.

export type NewTablesMode = "ignore" | "notify" | "auto"

const globToRegex = (glob: string) =>
  new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i")

const splitKey = (key: string) => {
  const i = key.indexOf(".") // MongoDB: database names have no dots, collection names may
  return i < 0 ? { ns: "", name: key } : { ns: key.slice(0, i), name: key.slice(i + 1) }
}

/**
 * Whether a source table key ("namespace.name") matches the job's patterns. A pattern with a dot matches the whole key,
 * one without matches the name inside the namespaces the job already uses; no patterns = every table in those namespaces.
 */
export function matchesNewTablePatterns(key: string, patterns: string[], jobNamespaces: Set<string>): boolean {
  const { ns, name } = splitKey(key)
  const inJobNs = [...jobNamespaces].some((n) => n.toLowerCase() === ns.toLowerCase())
  if (!patterns.length) return inJobNs
  return patterns.some((p) => (p.includes(".") ? globToRegex(p).test(key) : inJobNs && globToRegex(p).test(name)))
}

/** Source tables that are new for the job: not in its definition, not seen before, matching its patterns. */
export function pickNewTables(opts: { listed: string[]; inJob: string[]; seen: string[]; patterns: string[] }): string[] {
  const inJob = new Set(opts.inJob)
  const seen = new Set(opts.seen)
  const namespaces = new Set(opts.inJob.map((k) => splitKey(k).ns))
  return [...new Set(opts.listed)].filter((k) => !inJob.has(k) && !seen.has(k) && matchesNewTablePatterns(k, opts.patterns, namespaces)).sort()
}

/** The target namespace most mappings of the job use (new tables go next to them). */
export function commonTargetNamespace(namespaces: (string | undefined)[]): string | undefined {
  const count = new Map<string, number>()
  for (const n of namespaces) if (n) count.set(n, (count.get(n) ?? 0) + 1)
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
}
