import { z } from "zod"
import { pool, type Queryable } from "../db/pool.js"
import { log } from "../logger.js"

/** IANA time zone the server itself runs in (used when no schedule time zone is set). */
export function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz })
    return true
  } catch {
    return false
  }
}

export const appSettingsSchema = z.object({
  /** Address people open the app at (e.g. http://192.168.0.62:3000); links in notifications point here. */
  publicUrl: z
    .string()
    .trim()
    .max(300)
    .url("Alamat harus URL lengkap, misalnya http://192.168.0.62:3000")
    .refine((u) => /^https?:\/\//i.test(u), "Alamat harus diawali http:// atau https://")
    .transform((u) => u.replace(/\/+$/, ""))
    .nullable()
    .default(null),
  /** CDC lag at or above this is reported. */
  lagThresholdSeconds: z.number().int().min(10).max(86_400).default(300),
  /** The lag must stay that high this long before it is reported (0 = at once). */
  lagSustainMinutes: z.number().int().min(0).max(1_440).default(5),
  /** Time zone cron schedules are read in. null = SCHEDULE_TZ, else the server's own. */
  scheduleTimezone: z
    .string()
    .trim()
    .max(64)
    .refine(isValidTimezone, "Zona waktu tidak dikenal (contoh: Asia/Jakarta)")
    .nullable()
    .default(null),
})

export type AppSettings = z.infer<typeof appSettingsSchema>

const KEY = "app"
let cache: AppSettings = appSettingsSchema.parse({})
let loadedAt = 0

/** Last loaded settings (synchronous; refreshed by refreshAppSettings). */
export function appSettings(): AppSettings {
  return cache
}

/** Time zone cron expressions are evaluated in. */
export function scheduleTimezone(): string {
  const env = process.env.SCHEDULE_TZ
  return cache.scheduleTimezone || (env && isValidTimezone(env) ? env : systemTimezone())
}

/** Reloads the settings when the cached copy is older than maxAgeMs (other processes may have changed them). */
export async function refreshAppSettings(maxAgeMs = 30_000, db: Queryable = pool): Promise<AppSettings> {
  if (Date.now() - loadedAt < maxAgeMs) return cache
  try {
    const { rows } = await db.query<{ value: unknown }>("SELECT value FROM app_settings WHERE key = $1", [KEY])
    const parsed = appSettingsSchema.safeParse(rows[0]?.value ?? {})
    cache = parsed.success ? parsed.data : appSettingsSchema.parse({})
    if (!parsed.success) log.warn("pengaturan aplikasi tidak valid, memakai bawaan", { issues: parsed.error.issues })
    loadedAt = Date.now()
  } catch (err) {
    log.warn("gagal membaca pengaturan aplikasi", { err: (err as Error).message })
  }
  return cache
}

export async function saveAppSettings(next: AppSettings, userId: string | null, db: Queryable = pool): Promise<AppSettings> {
  await db.query(
    `INSERT INTO app_settings(key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [KEY, JSON.stringify(next), userId]
  )
  cache = next
  loadedAt = Date.now()
  return cache
}
