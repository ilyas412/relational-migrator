/**
 * JSON serialization that understands values coming from databases:
 * bigint → string, Buffer → {"$binary": base64}, BSON wrappers → plain values.
 */
export function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") return value.toString()
  if (value && typeof value === "object") {
    // Buffer.toJSON runs before the replacer and yields {type:"Buffer", data:[...]}
    const v = value as { type?: unknown; data?: unknown; _bsontype?: string }
    if (v.type === "Buffer" && Array.isArray(v.data)) {
      return { $binary: Buffer.from(v.data as number[]).toString("base64") }
    }
  }
  return value
}

export function toJson(value: unknown): string {
  return JSON.stringify(value, jsonReplacer)
}
