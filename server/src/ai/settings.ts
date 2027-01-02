// Konversi SQL dengan AI (docs/rancangan/konversi-sql-ai.md): pengaturan admin. Bawaannya MATI. Kunci API disimpan
// terenkripsi (AES-256-GCM, RM_SECRET_KEY) di app_settings dan tidak pernah dikirim ke browser atau ditulis ke log.
import { z } from "zod"
import { pool, type Queryable } from "../db/pool.js"
import { decryptSecret, encryptSecret } from "../security/secrets.js"

export const DEFAULT_MODEL = "claude-opus-5-5"
const KEY = "ai"

const stored = z.object({
  enabled: z.boolean().default(false),
  model: z.string().default(DEFAULT_MODEL),
  keySealed: z.string().nullable().default(null),
})
type Stored = z.infer<typeof stored>

export const aiSettingsInput = z.object({
  enabled: z.boolean(),
  model: z
    .string()
    .trim()
    .regex(/^claude-[a-z0-9.-]{1,60}$/, "Nama model harus diawali claude-, misalnya claude-opus-5-5")
    .default(DEFAULT_MODEL),
  /** Kunci baru; kosong/tidak ada = kunci lama dipertahankan. */
  apiKey: z.string().trim().min(20, "Kunci API terlalu pendek").max(400).optional(),
  clearKey: z.boolean().optional(),
})

export interface AiSettingsView {
  enabled: boolean
  model: string
  keySet: boolean
}

async function load(db: Queryable): Promise<Stored> {
  const { rows } = await db.query<{ value: unknown }>("SELECT value FROM app_settings WHERE key = $1", [KEY])
  const p = stored.safeParse(rows[0]?.value ?? {})
  return p.success ? p.data : stored.parse({})
}

const view = (s: Stored): AiSettingsView => ({ enabled: s.enabled, model: s.model, keySet: Boolean(s.keySealed) })

export async function getAiSettings(db: Queryable = pool): Promise<AiSettingsView> {
  return view(await load(db))
}

export async function saveAiSettings(input: z.infer<typeof aiSettingsInput>, userId: string | null, db: Queryable = pool): Promise<AiSettingsView> {
  const cur = await load(db)
  const next: Stored = {
    enabled: input.enabled,
    model: input.model,
    keySealed: input.clearKey ? null : input.apiKey ? encryptSecret(input.apiKey) : cur.keySealed,
  }
  await db.query(
    `INSERT INTO app_settings(key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [KEY, JSON.stringify(next), userId]
  )
  return view(next)
}

/** Kunci terbuka hanya untuk panggilan ke layanan; null bila fitur mati atau kunci belum diisi. */
export async function aiCredentials(db: Queryable = pool): Promise<{ apiKey: string; model: string } | null> {
  const s = await load(db)
  if (!s.enabled || !s.keySealed) return null
  return { apiKey: decryptSecret(s.keySealed), model: s.model }
}
