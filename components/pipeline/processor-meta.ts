import {
  BracesIcon,
  CopyMinusIcon,
  EraserIcon,
  EyeOffIcon,
  FilterIcon,
  LayersIcon,
  RepeatIcon,
  ReplaceIcon,
  SigmaIcon,
  SpellCheck2Icon,
  TypeIcon,
  type LucideIcon,
} from "lucide-react"
import type { CanonicalType, ProcessorConfig, ProcessorKind } from "@/lib/types"

export const PROCESSOR_META: Record<
  ProcessorKind,
  { label: string; description: string; icon: LucideIcon }
> = {
  filter: {
    label: "Filter baris",
    description:
      "Hanya baris yang memenuhi ekspresi yang diteruskan. Saat CDC, baris yang berubah jadi tidak lolos filter akan dihapus di target.",
    icon: FilterIcon,
  },
  set: {
    label: "Kolom turunan",
    description:
      "Isi atau buat field dari ekspresi, misalnya concat(first_name, ' ', last_name).",
    icon: SigmaIcon,
  },
  rename: {
    label: "Ganti nama field",
    description: "Mengganti nama field sebelum dipetakan ke target.",
    icon: SpellCheck2Icon,
  },
  remove: {
    label: "Hapus field",
    description: "Membuang field yang tidak perlu dibawa.",
    icon: EraserIcon,
  },
  mask: {
    label: "Masking",
    description:
      "Menyamarkan data sensitif: penuh, sebagian, email, hash SHA-256, atau dikosongkan.",
    icon: EyeOffIcon,
  },
  replace: {
    label: "Cari & ganti",
    description: "Mengganti teks di sebuah field, bisa dengan regex.",
    icon: ReplaceIcon,
  },
  convert: {
    label: "Konversi tipe",
    description: "Mengubah tipe nilai, misalnya teks ke angka atau tanggal.",
    icon: TypeIcon,
  },
  default: {
    label: "Nilai default",
    description: "Mengisi field yang kosong (null) dengan ekspresi.",
    icon: CopyMinusIcon,
  },
  lookup: {
    label: "Lookup",
    description:
      "Kamus nilai: mengganti kode dengan nama, misalnya 'ID' → 'Indonesia'.",
    icon: RepeatIcon,
  },
  flatten: {
    label: "Flatten",
    description:
      "Memecah objek bertingkat menjadi field datar (address.city → address_city).",
    icon: LayersIcon,
  },
  parseJson: {
    label: "Parse JSON",
    description: "Mengubah teks JSON menjadi objek/array.",
    icon: BracesIcon,
  },
}

export const PROCESSOR_ORDER: ProcessorKind[] = [
  "filter",
  "set",
  "default",
  "rename",
  "remove",
  "mask",
  "replace",
  "convert",
  "lookup",
  "flatten",
  "parseJson",
]

export function newProcessorId(existing: ProcessorConfig[]) {
  for (;;) {
    const id = `p_${Math.random().toString(36).slice(2, 8)}`
    if (!existing.some((p) => p.id === id)) return id
  }
}

export function defaultProcessor(
  kind: ProcessorKind,
  existing: ProcessorConfig[]
): ProcessorConfig {
  const id = newProcessorId(existing)
  switch (kind) {
    case "filter":
      return { id, kind, enabled: true, expression: "" }
    case "set":
    case "default":
      return { id, kind, enabled: true, field: "", expression: "" }
    case "rename":
      return { id, kind, enabled: true, renames: [{ from: "", to: "" }] }
    case "remove":
      return { id, kind, enabled: true, fields: [] }
    case "mask":
      return {
        id,
        kind,
        enabled: true,
        field: "",
        mode: "partial",
        keepStart: 0,
        keepEnd: 4,
        maskChar: "*",
      }
    case "replace":
      return {
        id,
        kind,
        enabled: true,
        field: "",
        find: "",
        replacement: "",
        regex: false,
        ignoreCase: false,
      }
    case "convert":
      return { id, kind, enabled: true, field: "", to: "text" as CanonicalType }
    case "lookup":
      return {
        id,
        kind,
        enabled: true,
        field: "",
        entries: [{ key: "", value: "" }],
        fallback: "keep",
      }
    case "flatten":
      return {
        id,
        kind,
        enabled: true,
        field: "",
        separator: "_",
        removeOriginal: true,
      }
    case "parseJson":
      return { id, kind, enabled: true, field: "" }
  }
}

/** Problems that would make the server reject the processor (shown inline before saving). */
export function processorProblems(p: ProcessorConfig): string[] {
  const out: string[] = []
  const need = (v: string | undefined, what: string) => {
    if (!v || !v.trim()) out.push(`${what} wajib diisi`)
  }
  switch (p.kind) {
    case "filter":
      need(p.expression, "Ekspresi")
      break
    case "set":
    case "default":
      need(p.field, "Field")
      need(p.expression, "Ekspresi")
      break
    case "rename":
      if (!p.renames?.length)
        out.push("Tambahkan minimal satu penggantian nama")
      p.renames?.forEach((r, i) => {
        if (!r.from.trim() || !r.to.trim())
          out.push(`Baris ${i + 1}: nama lama dan baru wajib diisi`)
      })
      break
    case "remove":
      if (!p.fields?.length) out.push("Pilih minimal satu field")
      break
    case "mask":
      need(p.field, "Field")
      if (p.maskChar !== undefined && p.maskChar.length !== 1)
        out.push("Karakter masking harus 1 karakter")
      break
    case "replace":
      need(p.field, "Field")
      if (!p.find) out.push("Teks yang dicari wajib diisi")
      if (p.regex && p.find) {
        try {
          new RegExp(p.find)
        } catch {
          out.push("Regex tidak valid")
        }
      }
      break
    case "convert":
    case "flatten":
    case "parseJson":
      need(p.field, "Field")
      if (p.kind === "flatten" && (!p.separator || p.separator.length > 5))
        out.push("Pemisah 1–5 karakter")
      break
    case "lookup":
      need(p.field, "Field")
      if (!p.entries?.length) out.push("Tambahkan minimal satu pasangan nilai")
      break
  }
  return out
}

/** Fields a processor creates or overwrites (used to suggest target columns). */
export function processorOutputs(p: ProcessorConfig): string[] {
  switch (p.kind) {
    case "set":
    case "default":
      return p.field ? [p.field] : []
    case "rename":
      return (p.renames ?? []).map((r) => r.to).filter(Boolean)
    case "lookup":
    case "parseJson":
      return p.targetField || p.field ? [p.targetField || p.field!] : []
    default:
      return []
  }
}

/** One-line description of a configured processor. */
export function processorSummary(p: ProcessorConfig): string {
  switch (p.kind) {
    case "filter":
      return p.expression
        ? `lolos jika ${p.expression}`
        : "ekspresi belum diisi"
    case "set":
      return p.field
        ? `${p.field} = ${p.expression || "…"}`
        : "field belum dipilih"
    case "default":
      return p.field
        ? `${p.field} ?? ${p.expression || "…"}`
        : "field belum dipilih"
    case "rename":
      return (
        (p.renames ?? [])
          .map((r) => `${r.from || "?"} → ${r.to || "?"}`)
          .join(", ") || "belum ada"
      )
    case "remove":
      return p.fields?.length ? p.fields.join(", ") : "belum ada field"
    case "mask":
      return p.field
        ? `${p.field} (${{ full: "penuh", partial: "sebagian", email: "email", hash: "hash", null: "dikosongkan" }[p.mode ?? "partial"]})`
        : "field belum dipilih"
    case "replace":
      return p.field
        ? `${p.field}: "${p.find ?? ""}" → "${p.replacement ?? ""}"${p.regex ? " (regex)" : ""}`
        : "field belum dipilih"
    case "convert":
      return p.field ? `${p.field} → ${p.to}` : "field belum dipilih"
    case "lookup":
      return p.field
        ? `${p.field}${p.targetField ? ` → ${p.targetField}` : ""} · ${p.entries?.length ?? 0} nilai`
        : "field belum dipilih"
    case "flatten":
      return p.field
        ? `${p.field}.* → ${p.field}${p.separator ?? "_"}*`
        : "field belum dipilih"
    case "parseJson":
      return p.field
        ? `${p.field}${p.targetField ? ` → ${p.targetField}` : ""}`
        : "field belum dipilih"
  }
}

export const EXPRESSION_HELP = {
  operators:
    "== != < <= > >= && || ! ?? + - * / %  ·  a ? b : c  ·  x in ['A','B']  ·  not in",
  functions: [
    "upper(s)",
    "lower(s)",
    "trim(s)",
    "length(s)",
    "substring(s, mulai, panjang)",
    "left(s, n)",
    "right(s, n)",
    "concat(a, b, …)",
    "coalesce(a, b, …)",
    "if(syarat, a, b)",
    "isNull(x)",
    "isEmpty(x)",
    "replace(s, cari, ganti)",
    "regexMatch(s, pola)",
    "regexReplace(s, pola, ganti)",
    "contains(s, x)",
    "startsWith(s, x)",
    "endsWith(s, x)",
    "lpad(s, n, c)",
    "rpad(s, n, c)",
    "split(s, pemisah)",
    "join(arr, pemisah)",
    "toString(x)",
    "toNumber(x)",
    "toInt(x)",
    "round(x, digit)",
    "floor(x)",
    "ceil(x)",
    "abs(x)",
    "min(a, b)",
    "max(a, b)",
    "now()",
    "today()",
    "year(d)",
    "month(d)",
    "day(d)",
    "sha256(s)",
    "md5(s)",
    "jsonParse(s)",
    "jsonStringify(x)",
  ],
  examples: [
    "status == 'active' && total > 100",
    "upper(trim(name))",
    "concat(first_name, ' ', last_name)",
    "country in ['ID', 'SG']",
    "address.city",
    "`kolom dengan spasi`",
  ],
}
