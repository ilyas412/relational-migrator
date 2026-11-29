import { config } from "./config.js"

type Level = "debug" | "info" | "warn" | "error"
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }
const threshold = order[(config.logLevel as Level) in order ? (config.logLevel as Level) : "info"]

function emit(level: Level, msg: string, extra?: unknown) {
  if (order[level] < threshold) return
  const line: Record<string, unknown> = { t: new Date().toISOString(), level, msg }
  if (extra !== undefined) line.extra = extra instanceof Error ? { error: extra.message, stack: extra.stack } : extra
  const out = JSON.stringify(line, (_k, v) => (typeof v === "bigint" ? v.toString() : v))
  if (level === "error" || level === "warn") process.stderr.write(out + "\n")
  else process.stdout.write(out + "\n")
}

export const log = {
  debug: (msg: string, extra?: unknown) => emit("debug", msg, extra),
  info: (msg: string, extra?: unknown) => emit("info", msg, extra),
  warn: (msg: string, extra?: unknown) => emit("warn", msg, extra),
  error: (msg: string, extra?: unknown) => emit("error", msg, extra),
}
