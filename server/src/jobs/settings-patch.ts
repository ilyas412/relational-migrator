import { z } from "zod"
import { jobSettingsSchema, type JobSettings } from "../core/definition.js"
import { parseBody } from "../http/context.js"

const envelope = z.object({ settings: jobSettingsSchema })

/**
 * Stored settings with a PATCH on top (shallow: a nested object such as newTables is replaced whole), validated as a
 * whole. Invalid values answer 400 naming the field ("settings.batchSize …").
 */
export function parseSettingsPatch(current: unknown, patch: Record<string, unknown>): JobSettings {
  return parseBody(envelope, { settings: { ...((current as Record<string, unknown> | null) ?? {}), ...patch } }).settings
}
