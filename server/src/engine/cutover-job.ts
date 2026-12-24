import { compilePipeline } from "../core/compile.js"
import { createConnector } from "../connectors/registry.js"
import { getConnection, getSchemaFor, toConfig } from "../connections/repo.js"
import { getJob } from "../jobs/repo.js"
import { buildCutover, type CutoverScript } from "./cutover.js"

/** The "Siap pindah" script of a job: generated from the source's objects and the job's definition, never run. */
export async function cutoverForJob(jobId: string): Promise<CutoverScript & { unsupported?: string }> {
  const job = await getJob(jobId)
  const sourceRow = await getConnection(job.source_connection_id)
  const targetRow = await getConnection(job.target_connection_id)
  const source = createConnector(toConfig(sourceRow))
  const target = createConnector(toConfig(targetRow))
  try {
    const schema = (await getSchemaFor(job.source_connection_id, job.definition.tables.map((t) => t.source))).tables
    const compiled = compilePipeline(job.definition, schema, sourceRow.type, target)
    if (!source.describeObjects) {
      return { targetType: targetRow.type, tables: [], sql: "", unsupported: "Sumber ini belum bisa membaca indeks/constraint." }
    }
    // read live from the source: the cached schema does not hold indexes, defaults or constraints
    const objects = await source.describeObjects(compiled.tables.map((t) => t.source))
    return buildCutover(compiled, objects, sourceRow.type, targetRow.type)
  } finally {
    await source.close().catch(() => {})
    await target.close().catch(() => {})
  }
}
