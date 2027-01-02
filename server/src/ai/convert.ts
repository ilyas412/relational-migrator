// Konversi view, stored procedure, dan query ke dialek target dengan Claude (docs/rancangan/konversi-sql-ai.md).
// Yang dikirim hanya definisi SQL dan skema tabel (nama kolom dan tipe), tidak pernah isi baris. Payload dibangun
// deterministik: pengguna melihatnya lebih dulu, lalu persetujuan membawa hash-nya; server membangun ulang dan
// menolak bila berbeda. Hasilnya draf teks; Portage tidak menjalankannya.
import crypto from "node:crypto"
import Anthropic from "@anthropic-ai/sdk"
import type { TableSchema } from "../core/canonical.js"
import type { DbType } from "../connectors/types.js"

export const DIALECT: Record<DbType, string> = {
  postgresql: "PostgreSQL",
  mysql: "MySQL",
  oracle: "Oracle Database",
  sqlserver: "Microsoft SQL Server (T-SQL)",
  mongodb: "MongoDB",
}

export interface ConvertItem {
  /** Label yang tampil, mis. "view public.ringkasan" atau "query". */
  label: string
  sql: string
}

export interface AiPayload {
  model: string
  system: string
  user: string
}

export const MAX_SQL_CHARS = 200_000

const SYSTEM = [
  "You convert SQL objects (views, stored procedures, functions, packages, and ad-hoc queries) from one database dialect to another.",
  "For each object in the request, write the equivalent definition for the target dialect in one fenced ```sql block, in the order given, preceded by a heading line `### <label>`.",
  "Keep names, column order, and behavior. Use the table schema given to pick correct types and quoting.",
  "After each block, list under `Catatan:` in Indonesian every construct that has no exact equivalent, every assumption you made, and anything a DBA must check before running it. Write `Catatan: -` if there is nothing.",
  "The output is a draft that a person reviews; do not claim it was tested.",
].join("\n")

function schemaText(tables: TableSchema[]): string {
  if (!tables.length) return "(tidak ada tabel sumber yang dirujuk dikenali)"
  return tables
    .map((t) => {
      const cols = t.columns.map((c) => `  ${c.name} ${c.sourceType ?? c.type}${c.nullable ? "" : " NOT NULL"}`).join("\n")
      const pk = t.primaryKey.length ? `\n  PRIMARY KEY (${t.primaryKey.join(", ")})` : ""
      return `${t.key}\n${cols}${pk}`
    })
    .join("\n\n")
}

export function buildPayload(model: string, sourceType: DbType, targetType: DbType, items: ConvertItem[], tables: TableSchema[]): AiPayload {
  const objects = items.map((it) => `### ${it.label}\n\`\`\`sql\n${it.sql.trim()}\n\`\`\``).join("\n\n")
  const user = [
    `Source dialect: ${DIALECT[sourceType]}`,
    `Target dialect: ${DIALECT[targetType]}`,
    "",
    "Source table schema (names and types only):",
    schemaText(tables),
    "",
    "Objects to convert:",
    "",
    objects,
  ].join("\n")
  return { model, system: SYSTEM, user }
}

export const payloadHash = (p: AiPayload) => crypto.createHash("sha256").update(JSON.stringify([p.model, p.system, p.user])).digest("hex")

/** Tabel sumber yang namanya muncul sebagai kata di salah satu definisi (maks. 30). */
export function referencedTables(keys: { key: string; name: string }[], items: ConvertItem[]): string[] {
  const text = items.map((i) => i.sql).join("\n").toLowerCase()
  const hit = keys.filter((k) => new RegExp(`(^|[^a-z0-9_$#])${k.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9_$#])`).test(text))
  return hit.slice(0, 30).map((k) => k.key)
}

// models that take effort and server-side refusal fallbacks (claude-api skill, 2027-01)
const CURRENT = new Set(["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"])

export interface AiResult {
  draft: string
  model: string
  truncated: boolean
  inputTokens: number
  outputTokens: number
}

/** Galat yang pesannya aman ditampilkan (kunci API sudah disamarkan). */
export class AiError extends Error {
  constructor(
    message: string,
    public readonly status: number
  ) {
    super(message)
  }
}

export async function callClaude(p: AiPayload, apiKey: string, baseURL = process.env.RM_AI_BASE_URL || undefined): Promise<AiResult> {
  const scrub = (m: string) => m.split(apiKey).join("***")
  // nginx closes requests after 300 s; one retry at most keeps a slow answer inside that
  const client = new Anthropic({ apiKey, baseURL, timeout: 130_000, maxRetries: 1 })
  let res: Anthropic.Beta.BetaMessage
  try {
    const current = CURRENT.has(p.model)
    res = await client.beta.messages.create({
      model: p.model,
      max_tokens: 16_000,
      system: p.system,
      messages: [{ role: "user", content: p.user }],
      ...(current ? { output_config: { effort: "high" as const }, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
    })
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new AiError("Kunci API ditolak layanan (401). Periksa kunci di Pengaturan → AI.", 400)
    if (err instanceof Anthropic.PermissionDeniedError) throw new AiError(`Kunci API tidak punya izin untuk model ${p.model} (403).`, 400)
    if (err instanceof Anthropic.NotFoundError) throw new AiError(`Model ${p.model} tidak dikenal layanan (404).`, 400)
    if (err instanceof Anthropic.RateLimitError) throw new AiError("Batas permintaan layanan tercapai (429). Coba lagi beberapa saat lagi.", 429)
    if (err instanceof Anthropic.APIConnectionTimeoutError) throw new AiError("Layanan tidak menjawab dalam batas waktu. Coba dengan objek lebih sedikit.", 504)
    if (err instanceof Anthropic.APIConnectionError) throw new AiError(`Layanan tidak bisa dihubungi: ${scrub((err as Error).message)}`, 502)
    if (err instanceof Anthropic.APIError) throw new AiError(`Layanan membalas ${err.status ?? "galat"}: ${scrub(err.message)}`, 502)
    throw new AiError(scrub((err as Error).message), 500)
  }
  if (res.stop_reason === "refusal") {
    const d = res.stop_details
    const cat = d && d.type === "refusal" ? d.category : null
    throw new AiError(`Layanan menolak permintaan ini${cat ? ` (kategori ${cat})` : ""}. Tidak ada draf.`, 422)
  }
  const draft = res.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
  return {
    draft,
    model: res.model,
    truncated: res.stop_reason === "max_tokens",
    inputTokens: res.usage.input_tokens,
    outputTokens: res.usage.output_tokens,
  }
}
