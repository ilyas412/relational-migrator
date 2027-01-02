import { assertCanSeeRowValues, canSeeRowValues, maskRowValues } from "../security/row-values.js"
import { allowedConnectionIds, assertConnectionAccess, scopeCondition, visibleJobIds } from "../auth/access.js"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { longQuery, pool, withTransaction } from "../db/pool.js"
import { parseBody, requireUser, uuidParam } from "../http/context.js"
import { badRequest, conflict, notFound } from "../http/errors.js"
import { audit } from "../audit.js"
import { pipelineDefinitionSchema, type PipelineDefinition } from "../core/definition.js"
import { draftMapping, suggestEmbeds } from "../core/draft.js"
import { getConnection, getSchemaFor } from "../connections/repo.js"
import { buildPlan, compileFor, previewTable, profileErrorMessage, profileTable, schemaReadHttpError } from "./service.js"
import { redactProfile } from "../core/profile.js"
import { applyBulkRules } from "../core/bulk-rules.js"

const upsertSchema = z.object({
  name: z.string().trim().min(1, "Nama pipeline wajib diisi").max(120),
  description: z.string().max(2000).default(""),
  sourceConnectionId: z.string().uuid(),
  targetConnectionId: z.string().uuid(),
  definition: pipelineDefinitionSchema,
})

function rowToPipeline(r: Record<string, unknown>) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    sourceConnectionId: r.source_connection_id,
    targetConnectionId: r.target_connection_id,
    definition: r.definition as PipelineDefinition,
    version: r.version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export async function pipelineRoutes(app: FastifyInstance) {
  app.get("/api/pipelines", async (req) => {
    const user = requireUser(req)
    const values: unknown[] = []
    const scope = scopeCondition(await allowedConnectionIds(user), ["p.source_connection_id", "p.target_connection_id"], values)
    const { rows } = await pool.query(
      `SELECT p.*, s.name AS source_name, s.type AS source_type, t.name AS target_name, t.type AS target_type,
              (SELECT count(*) FROM jobs j WHERE j.pipeline_id = p.id)::int AS job_count
         FROM pipelines p
         JOIN connections s ON s.id = p.source_connection_id
         JOIN connections t ON t.id = p.target_connection_id
        WHERE ${scope}
        ORDER BY p.updated_at DESC`,
      values
    )
    return {
      pipelines: rows.map((r) => ({
        ...rowToPipeline(r),
        source: { name: r.source_name, type: r.source_type },
        target: { name: r.target_name, type: r.target_type },
        tableCount: (r.definition as PipelineDefinition).tables.filter((t) => t.enabled).length,
        jobCount: r.job_count,
      })),
    }
  })

  app.get("/api/pipelines/:id", async (req) => {
    requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    const { rows } = await pool.query("SELECT * FROM pipelines WHERE id = $1", [id])
    if (!rows[0]) throw notFound("Pipeline tidak ditemukan")
    return { pipeline: rowToPipeline(rows[0]) }
  })

  app.get("/api/pipelines/:id/versions", async (req) => {
    requireUser(req)
    const { id } = parseBody(uuidParam, req.params)
    const { rows } = await pool.query(
      `SELECT v.version, v.created_at, u.email AS created_by FROM pipeline_versions v
         LEFT JOIN users u ON u.id = v.created_by WHERE v.pipeline_id = $1 ORDER BY v.version DESC`,
      [id]
    )
    return { versions: rows }
  })

  app.post("/api/pipelines", async (req) => {
    const user = requireUser(req, "operator")
    const body = parseBody(upsertSchema, req.body)
    await assertConnectionAccess(user, body.sourceConnectionId, body.targetConnectionId)
    try {
      const pipeline = await withTransaction(async (c) => {
        const { rows } = await c.query(
          `INSERT INTO pipelines(name, description, source_connection_id, target_connection_id, definition, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING *`,
          [body.name, body.description, body.sourceConnectionId, body.targetConnectionId, JSON.stringify(body.definition), user.id]
        )
        await c.query(`INSERT INTO pipeline_versions(pipeline_id, version, definition, created_by) VALUES ($1, 1, $2, $3)`, [
          rows[0].id,
          JSON.stringify(body.definition),
          user.id,
        ])
        return rows[0]
      })
      await audit(user, "create_pipeline", "pipeline", pipeline.id, { name: body.name })
      return { pipeline: rowToPipeline(pipeline) }
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw conflict("Nama pipeline sudah dipakai")
      if ((err as { code?: string }).code === "23503") throw badRequest("Koneksi sumber/target tidak ditemukan")
      throw err
    }
  })

  app.put("/api/pipelines/:id", async (req) => {
    const user = requireUser(req, "operator")
    const { id } = parseBody(uuidParam, req.params)
    const body = parseBody(upsertSchema, req.body)
    await assertConnectionAccess(user, body.sourceConnectionId, body.targetConnectionId)
    try {
      const pipeline = await withTransaction(async (c) => {
        const { rows } = await c.query(
          `UPDATE pipelines SET name = $1, description = $2, source_connection_id = $3, target_connection_id = $4,
                  definition = $5, version = version + 1, updated_by = $6, updated_at = now()
            WHERE id = $7 RETURNING *`,
          [body.name, body.description, body.sourceConnectionId, body.targetConnectionId, JSON.stringify(body.definition), user.id, id]
        )
        if (!rows[0]) throw notFound("Pipeline tidak ditemukan")
        await c.query(`INSERT INTO pipeline_versions(pipeline_id, version, definition, created_by) VALUES ($1, $2, $3, $4)`, [
          id,
          rows[0].version,
          JSON.stringify(body.definition),
          user.id,
        ])
        return rows[0]
      })
      await audit(user, "update_pipeline", "pipeline", id, { name: body.name, version: pipeline.version })
      return { pipeline: rowToPipeline(pipeline) }
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw conflict("Nama pipeline sudah dipakai")
      throw err
    }
  })

  app.delete("/api/pipelines/:id", async (req) => {
    const user = requireUser(req, "operator")
    const { id } = parseBody(uuidParam, req.params)
    const { rows } = await pool.query<{ id: string; name: string }>("SELECT id, name FROM jobs WHERE pipeline_id = $1", [id])
    if (rows.length) {
      // a job keeps the connections of the pipeline version it was made from: name only the jobs this user may open
      const visible = await visibleJobIds(user, rows.map((r) => r.id))
      const shown = rows.filter((r) => visible === null || visible.has(r.id)).map((r) => r.name)
      const hidden = rows.length - shown.length
      const list = [...shown.slice(0, 5), ...(hidden ? [`${hidden} job lain di luar akses Anda`] : [])]
      throw conflict(`Pipeline masih dipakai job: ${list.join(", ")}. Hapus job tersebut dulu.`)
    }
    const res = await pool.query(longQuery("DELETE FROM pipelines WHERE id = $1 RETURNING name", [id]))
    if (!res.rowCount) throw notFound("Pipeline tidak ditemukan")
    await audit(user, "delete_pipeline", "pipeline", id, { name: res.rows[0].name })
    return { ok: true }
  })

  // Default mapping for the selected tables.
  app.post("/api/pipelines/draft", async (req) => {
    const user = requireUser(req, "operator")
    const body = parseBody(
      z.object({
        sourceConnectionId: z.string().uuid(),
        targetConnectionId: z.string().uuid(),
        tables: z.array(z.string()).min(1, "Pilih minimal satu tabel"),
        targetNamespace: z.string().trim().max(128).optional(),
      }),
      req.body
    )
    await assertConnectionAccess(user, body.sourceConnectionId, body.targetConnectionId)
    const source = await getConnection(body.sourceConnectionId)
    const target = await getConnection(body.targetConnectionId)
    let schema: Awaited<ReturnType<typeof getSchemaFor>>
    try {
      schema = await getSchemaFor(body.sourceConnectionId, body.tables)
    } catch (err) {
      // source driver errors (session killed, connection lost, no permission) are the source's state: 400. Anything
      // else (connection deleted → 404, metadata DB down → 500 and logged) goes on unchanged.
      throw schemaReadHttpError(err) ?? err
    }
    const tables = schema.tables.filter((t) => body.tables.includes(t.key))
    if (!tables.length) throw badRequest("Tabel yang dipilih tidak ada di skema sumber")
    const definition: PipelineDefinition = {
      tables: tables.map((t) => draftMapping(t, source.type, target.type, body.targetNamespace || undefined)),
    }
    return {
      definition,
      embedSuggestions: target.type === "mongodb" && source.type !== "mongodb" ? suggestEmbeds(tables) : [],
    }
  })

  app.post("/api/pipelines/plan", async (req) => {
    const user = requireUser(req)
    const body = parseBody(
      z.object({
        sourceConnectionId: z.string().uuid(),
        targetConnectionId: z.string().uuid(),
        definition: pipelineDefinitionSchema,
        cdc: z.boolean().default(true),
      }),
      req.body
    )
    await assertConnectionAccess(user, body.sourceConnectionId, body.targetConnectionId)
    return buildPlan(body.definition, body.sourceConnectionId, body.targetConnectionId, body.cdc)
  })

  // Aturan massal: what the rules would do to every table, before the pipeline is saved (no row values involved)
  app.post("/api/pipelines/rules-preview", async (req) => {
    const user = requireUser(req)
    const body = parseBody(
      z.object({ sourceConnectionId: z.string().uuid(), targetConnectionId: z.string().uuid(), definition: pipelineDefinitionSchema }),
      req.body
    )
    await assertConnectionAccess(user, body.sourceConnectionId, body.targetConnectionId)
    const { compiled, schema, sourceType, targetType } = await compileFor(body.definition, body.sourceConnectionId, body.targetConnectionId)
    const { changes } = applyBulkRules(body.definition, { sourceType, targetType, schemas: new Map(schema.map((t) => [t.key, t])) })
    return {
      changes,
      errors: compiled.errors,
      tables: compiled.tables.map((t) => ({
        source: t.key,
        target: t.embed ? `${t.embed.parent.mapping.target.name}.${t.embed.config.field}[]` : (t.plan?.name ?? ""),
        columns: t.columns.map((c) => ({ source: c.source, target: c.target, type: c.type })),
        masked: t.mapping.processors.filter((p) => p.kind === "mask" && p.id.startsWith("aturan-mask-")).map((p) => (p as { field: string }).field),
      })),
    }
  })

  app.post("/api/pipelines/preview", async (req) => {
    const user = requireUser(req)
    assertCanSeeRowValues(user)
    const body = parseBody(
      z.object({
        sourceConnectionId: z.string().uuid(),
        targetConnectionId: z.string().uuid(),
        definition: pipelineDefinitionSchema,
        table: z.string(),
        limit: z.number().int().min(1).max(50).default(10),
      }),
      req.body
    )
    await assertConnectionAccess(user, body.sourceConnectionId, body.targetConnectionId)
    return previewTable(body.definition, body.sourceConnectionId, body.targetConnectionId, body.table, body.limit)
  })

  // Profil data satu tabel (docs/rancangan/profil-data.md). Viewer boleh, tetapi tanpa nilai (min/maks, contoh).
  app.post("/api/pipelines/profile", async (req) => {
    const user = requireUser(req)
    const body = parseBody(
      z.object({
        sourceConnectionId: z.string().uuid(),
        targetConnectionId: z.string().uuid(),
        definition: pipelineDefinitionSchema,
        table: z.string(),
        mode: z.enum(["sample", "full"]).default("sample"),
        sampleSize: z.number().int().min(100).max(1000).default(1000),
        maxRows: z.number().int().min(1000).max(1_000_000).default(100_000),
      }),
      req.body
    )
    await assertConnectionAccess(user, body.sourceConnectionId, body.targetConnectionId)
    let result: Awaited<ReturnType<typeof profileTable>>
    try {
      result = await profileTable(body.definition, body.sourceConnectionId, body.targetConnectionId, body.table, body)
    } catch (err) {
      const msg = profileErrorMessage(err)
      throw badRequest(canSeeRowValues(user) ? msg : (maskRowValues(msg) ?? "Gagal membuat profil"))
    }
    return canSeeRowValues(user) ? result : redactProfile(result)
  })
}
