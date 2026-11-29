import type { FastifyRequest } from "fastify"
import "@fastify/cookie"
import { z, type ZodTypeAny } from "zod"
import { hasRole, type Role, type SessionUser } from "../auth/sessions.js"
import { badRequest, forbidden, unauthorized } from "./errors.js"

declare module "fastify" {
  interface FastifyRequest {
    user: SessionUser | null
  }
}

export function requireUser(req: FastifyRequest, minRole: Role = "viewer"): SessionUser {
  if (!req.user) throw unauthorized()
  if (!hasRole(req.user, minRole)) throw forbidden()
  return req.user
}

export function parseBody<T extends ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body ?? {})
  if (!result.success) {
    const issues = result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }))
    throw badRequest(`Data tidak valid: ${issues.map((i) => `${i.path || "(root)"} ${i.message}`).join("; ")}`, issues)
  }
  return result.data
}

export const uuidParam = z.object({ id: z.string().uuid("ID tidak valid") })
