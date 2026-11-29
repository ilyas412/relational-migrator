import { pool, type Queryable } from "./db/pool.js"
import type { SessionUser } from "./auth/sessions.js"
import { log } from "./logger.js"

export async function audit(
  user: SessionUser | null,
  action: string,
  entityType: string | null,
  entityId: string | null,
  details?: Record<string, unknown>,
  db: Queryable = pool
) {
  try {
    await db.query(
      `INSERT INTO audit_log(user_id, user_email, action, entity_type, entity_id, details)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [user?.id ?? null, user?.email ?? null, action, entityType, entityId, details ? JSON.stringify(details) : null]
    )
  } catch (err) {
    // Audit must never break the main action.
    log.warn("gagal menulis audit log", err)
  }
}
