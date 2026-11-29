import crypto from "node:crypto"
import { checkRegexInput, compileRegex } from "./regex.js"
import type { ProcessorConfig } from "./definition.js"
import { compileExpression } from "./expression.js"
import { coerce, toPlainJson, unwrapBson } from "./canonical.js"
import { deletePath, isPlainObject, readPath, writePath } from "./paths.js"

export type Record_ = Record<string, unknown>

export interface CompiledProcessor {
  id: string
  kind: ProcessorConfig["kind"]
  label: string
  /** Fields this processor writes or removes (used to protect key columns). */
  writes: string[]
  /** Returns the new record, or null when the record is filtered out. Throws on errors. */
  apply(record: Record_): Record_ | null
}

const KIND_LABEL: Record<ProcessorConfig["kind"], string> = {
  filter: "Filter baris",
  set: "Kolom turunan",
  rename: "Ganti nama field",
  remove: "Hapus field",
  mask: "Masking",
  replace: "Cari & ganti",
  convert: "Konversi tipe",
  default: "Nilai default",
  lookup: "Lookup",
  flatten: "Flatten",
  parseJson: "Parse JSON",
}

function asText(v: unknown): string {
  const u = unwrapBson(v)
  if (u === null || u === undefined) return ""
  if (typeof u === "string") return u
  if (Buffer.isBuffer(u)) return u.toString("base64")
  if (typeof u === "object") return JSON.stringify(toPlainJson(u))
  return String(u)
}

export function maskValue(
  value: unknown,
  mode: "full" | "partial" | "email" | "hash" | "null",
  keepStart: number,
  keepEnd: number,
  maskChar: string
): unknown {
  if (value === null || value === undefined) return value ?? null
  if (mode === "null") return null
  const text = asText(value)
  if (mode === "hash") return crypto.createHash("sha256").update(text).digest("hex")
  const chars = [...text]
  if (mode === "full") return maskChar.repeat(chars.length)
  if (mode === "email") {
    const at = text.lastIndexOf("@")
    if (at <= 0) return maskChar.repeat(chars.length)
    const local = [...text.slice(0, at)]
    return local[0] + maskChar.repeat(Math.max(local.length - 1, 1)) + text.slice(at)
  }
  // partial
  if (keepStart + keepEnd >= chars.length) return maskChar.repeat(chars.length)
  return (
    chars.slice(0, keepStart).join("") +
    maskChar.repeat(chars.length - keepStart - keepEnd) +
    (keepEnd > 0 ? chars.slice(-keepEnd).join("") : "")
  )
}

function flattenInto(out: Record_, prefix: string, value: unknown, sep: string, depth: number) {
  if (isPlainObject(value) && depth < 10) {
    for (const [k, v] of Object.entries(value)) flattenInto(out, `${prefix}${sep}${k}`, v, sep, depth + 1)
  } else out[prefix] = value
}

export function compileProcessor(cfg: ProcessorConfig): CompiledProcessor {
  const label = cfg.label || KIND_LABEL[cfg.kind]
  const base = { id: cfg.id, kind: cfg.kind, label }
  switch (cfg.kind) {
    case "filter": {
      const expr = compileExpression(cfg.expression)
      return { ...base, writes: [], apply: (r) => (expr.test(r) ? r : null) }
    }
    case "set": {
      const expr = compileExpression(cfg.expression)
      return { ...base, writes: [cfg.field], apply: (r) => writePath(r, cfg.field, expr.evaluate(r)) }
    }
    case "default": {
      const expr = compileExpression(cfg.expression)
      return {
        ...base,
        writes: [cfg.field],
        apply: (r) => {
          const v = readPath(r, cfg.field)
          return v === null || v === undefined ? writePath(r, cfg.field, expr.evaluate(r)) : r
        },
      }
    }
    case "rename":
      return {
        ...base,
        writes: cfg.renames.flatMap((x) => [x.from, x.to]),
        apply: (r) => {
          let out = r
          for (const { from, to } of cfg.renames) {
            const v = readPath(out, from)
            if (v === undefined) continue
            out = writePath(deletePath(out, from), to, v)
          }
          return out
        },
      }
    case "remove":
      return {
        ...base,
        writes: cfg.fields,
        apply: (r) => cfg.fields.reduce((acc, f) => deletePath(acc, f), r),
      }
    case "mask":
      return {
        ...base,
        writes: [cfg.field],
        apply: (r) => {
          const v = readPath(r, cfg.field)
          if (v === undefined) return r
          return writePath(r, cfg.field, maskValue(v, cfg.mode, cfg.keepStart, cfg.keepEnd, cfg.maskChar))
        },
      }
    case "replace": {
      let pattern: RegExp
      if (cfg.regex) {
        try {
          pattern = compileRegex(cfg.find, cfg.ignoreCase ? "gi" : "g")
        } catch (err) {
          throw new Error(`Regex tidak valid di processor ${label}: ${(err as Error).message}`)
        }
      } else {
        pattern = new RegExp(cfg.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), cfg.ignoreCase ? "gi" : "g")
      }
      return {
        ...base,
        writes: [cfg.field],
        apply: (r) => {
          const v = readPath(r, cfg.field)
          if (v === null || v === undefined) return r
          pattern.lastIndex = 0
          const replacement = cfg.regex ? cfg.replacement : cfg.replacement.replace(/\$/g, "$$$$")
          const text = asText(v)
          if (cfg.regex) checkRegexInput(text)
          return writePath(r, cfg.field, text.replace(pattern, replacement))
        },
      }
    }
    case "convert":
      return {
        ...base,
        writes: [cfg.field],
        apply: (r) => {
          const v = readPath(r, cfg.field)
          if (v === undefined) return r
          return writePath(r, cfg.field, coerce(v, cfg.to))
        },
      }
    case "lookup": {
      const map = new Map(cfg.entries.map((e) => [e.key, e.value]))
      const target = cfg.targetField ?? cfg.field
      return {
        ...base,
        writes: [target],
        apply: (r) => {
          const v = readPath(r, cfg.field)
          const key = v === null || v === undefined ? "" : asText(v)
          if (map.has(key)) return writePath(r, target, map.get(key))
          if (cfg.fallback === "null") return writePath(r, target, null)
          if (cfg.fallback === "value") return writePath(r, target, cfg.fallbackValue ?? null)
          return target === cfg.field ? r : writePath(r, target, v ?? null)
        },
      }
    }
    case "flatten":
      return {
        ...base,
        writes: [cfg.field],
        apply: (r) => {
          const v = readPath(r, cfg.field)
          if (!isPlainObject(v)) return r
          const flat: Record_ = {}
          for (const [k, val] of Object.entries(v)) flattenInto(flat, `${cfg.field}${cfg.separator}${k}`, val, cfg.separator, 1)
          let out = cfg.removeOriginal ? deletePath(r, cfg.field) : r
          for (const [k, val] of Object.entries(flat)) out = { ...out, [k]: val }
          return out
        },
      }
    case "parseJson": {
      const target = cfg.targetField ?? cfg.field
      return {
        ...base,
        writes: [target],
        apply: (r) => {
          const v = readPath(r, cfg.field)
          if (v === null || v === undefined) return r
          if (typeof v !== "string") return target === cfg.field ? r : writePath(r, target, v)
          try {
            return writePath(r, target, JSON.parse(v))
          } catch {
            throw new Error(`Field ${cfg.field} bukan JSON yang valid`)
          }
        },
      }
    }
  }
}

export function compileProcessors(configs: ProcessorConfig[]): CompiledProcessor[] {
  return configs.filter((c) => c.enabled !== false).map(compileProcessor)
}
