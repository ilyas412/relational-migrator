import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { pool } from "../db/pool.js"
import { parseBody, requireUser } from "../http/context.js"
import { audit } from "../audit.js"
import { log } from "../logger.js"
import { appSettings, appSettingsSchema, refreshAppSettings, saveAppSettings, scheduleTimezone, systemTimezone } from "./app-settings.js"
import { nextCronRun, nextCronRuns } from "../scheduler/scheduler.js"

function view() {
  return {
    settings: appSettings(),
    effective: { scheduleTimezone: scheduleTimezone(), systemTimezone: systemTimezone(), envTimezone: process.env.SCHEDULE_TZ || null },
  }
}

export async function settingsRoutes(app: FastifyInstance) {
  app.get("/api/settings/app", async (req) => {
    requireUser(req)
    await refreshAppSettings(0)
    return view()
  })

  app.put("/api/settings/app", async (req) => {
    const user = requireUser(req, "admin")
    const body = parseBody(appSettingsSchema, req.body)
    const before = await refreshAppSettings(0)
    await saveAppSettings(body, user.id)
    const tzChanged = scheduleTimezoneOf(before) !== scheduleTimezoneOf(body)
    if (tzChanged) await rescheduleAll()
    await audit(user, "app_settings_update", "settings", "app", {
      publicUrl: body.publicUrl,
      lagThresholdSeconds: body.lagThresholdSeconds,
      lagSustainMinutes: body.lagSustainMinutes,
      scheduleTimezone: body.scheduleTimezone,
    })
    return view()
  })

  /** Next run times of a cron expression in the schedule time zone, for the schedule field. */
  app.post("/api/schedule/preview", async (req) => {
    requireUser(req)
    const { cron } = parseBody(z.object({ cron: z.string().trim().min(1).max(100) }), req.body)
    await refreshAppSettings()
    const timezone = scheduleTimezone()
    try {
      return { timezone, nextRuns: nextCronRuns(cron, 5).map((d) => d.toISOString()), error: null }
    } catch (err) {
      return { timezone, nextRuns: [], error: `Ekspresi cron tidak valid: ${(err as Error).message}` }
    }
  })
}

const scheduleTimezoneOf = (s: { scheduleTimezone: string | null }) => s.scheduleTimezone ?? ""

/** The schedule time zone changed: every pending next run time is recomputed in the new zone. */
async function rescheduleAll() {
  const { rows } = await pool.query<{ id: string; schedule_cron: string }>(
    "SELECT id, schedule_cron FROM jobs WHERE schedule_cron IS NOT NULL AND next_run_at IS NOT NULL"
  )
  for (const r of rows) {
    let next: string | null = null
    try {
      next = nextCronRun(r.schedule_cron).toISOString()
    } catch (err) {
      log.warn("jadwal tidak bisa dihitung ulang", { job: r.id, err: (err as Error).message })
    }
    await pool.query("UPDATE jobs SET next_run_at = $2 WHERE id = $1 AND next_run_at IS NOT NULL", [r.id, next])
  }
}
