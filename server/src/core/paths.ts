/** Dotted-path helpers for records (MongoDB documents can be nested). Copy-on-write. */

export function splitPath(path: string): string[] {
  return path.split(".").filter((p) => p.length > 0)
}

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    !Buffer.isBuffer(v) &&
    !(v instanceof Date) &&
    !("_bsontype" in (v as object))
  )
}

export function hasPath(record: Record<string, unknown>, path: string): boolean {
  if (own(record, path)) return true
  let cur: unknown = record
  for (const part of splitPath(path)) {
    if (!isPlainObject(cur) || !own(cur, part)) return false
    cur = cur[part]
  }
  return true
}

/** Reads a value by exact key first (keys may contain dots), then by dotted path. */
export function readPath(record: Record<string, unknown>, path: string): unknown {
  if (own(record, path)) return record[path]
  let cur: unknown = record
  for (const part of splitPath(path)) {
    if (!isPlainObject(cur) || !own(cur, part)) return undefined
    cur = cur[part]
  }
  return cur
}

/** Returns a new record with `path` set (intermediate objects are copied). */
export function writePath(record: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  if (own(record, path) || !path.includes(".")) return { ...record, [path]: value }
  const parts = splitPath(path)
  const root = { ...record }
  let cur: Record<string, unknown> = root
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cur[parts[i]]
    const copy = isPlainObject(next) ? { ...next } : {}
    cur[parts[i]] = copy
    cur = copy
  }
  cur[parts[parts.length - 1]] = value
  return root
}

export function deletePath(record: Record<string, unknown>, path: string): Record<string, unknown> {
  if (own(record, path)) {
    const { [path]: _removed, ...rest } = record
    return rest
  }
  const parts = splitPath(path)
  if (parts.length < 2) return record
  const root = { ...record }
  let cur: Record<string, unknown> = root
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cur[parts[i]]
    if (!isPlainObject(next)) return record
    const copy = { ...next }
    cur[parts[i]] = copy
    cur = copy
  }
  delete cur[parts[parts.length - 1]]
  return root
}

export { isPlainObject }
