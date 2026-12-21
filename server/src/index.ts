import { migrateUriCredentials } from "./connections/repo.js"
import { config } from "./config.js"
import { log } from "./logger.js"
import { runMigrations } from "./db/migrate.js"
import { pool } from "./db/pool.js"
import { buildServer } from "./http/server.js"
import { Scheduler } from "./scheduler/scheduler.js"
import { purgeExpiredSessions } from "./auth/sessions.js"
import { NotificationService } from "./notifications/service.js"
import { refreshAppSettings } from "./settings/app-settings.js"

async function main() {
  // fail fast with a clear message when the metadata DB is unreachable
  try {
    await pool.query("SELECT 1")
  } catch (err) {
    log.error(
      `Tidak bisa terhubung ke database metadata (${config.databaseUrl.replace(/:[^:@/]*@/, ":***@")}). Periksa DATABASE_URL di server/.env`,
      err
    )
    process.exit(1)
  }
  // touch the secret key early so a broken key fails at startup
  void config.secretKey
  await runMigrations()
  const moved = await migrateUriCredentials()
  if (moved) log.info("kredensial dipindahkan dari connection string ke kolom password terenkripsi", { koneksi: moved })
  await refreshAppSettings(0)

  const app = await buildServer()
  await app.listen({ host: config.host, port: config.port })
  log.info(`API berjalan di http://${config.host}:${config.port}`)

  const scheduler = config.worker.enabled ? new Scheduler() : null
  if (scheduler) await scheduler.start()
  // notifications are sent by worker processes (an API-only process just records the events)
  const notifications = config.worker.enabled ? new NotificationService() : null
  notifications?.start({ dispatchMs: config.notifications.dispatchMs, alertMs: config.notifications.alertMs })
  const sessionTimer = setInterval(() => purgeExpiredSessions().catch(() => {}), 3600_000)

  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    log.info(`menerima ${signal}, berhenti dengan rapi…`)
    clearInterval(sessionTimer)
    await app.close().catch(() => {})
    await notifications?.stop()
    if (scheduler) await scheduler.stop().catch(() => {})
    await pool.end().catch(() => {})
    process.exit(0)
  }
  process.on("SIGINT", () => void shutdown("SIGINT"))
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
}

process.on("unhandledRejection", (err) => log.error("unhandled rejection", err))

main().catch((err) => {
  log.error("gagal memulai server", err)
  process.exit(1)
})
