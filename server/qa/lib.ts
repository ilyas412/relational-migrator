import { appendFileSync } from "node:fs"
import * as H from "../test/integration/helpers.js"
export * from "../test/integration/helpers.js"
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
export const pg = (db: string, sql: string, p: unknown[] = []) => H.pgAdmin(async (c) => (await c.query(sql, p as any[])).rows as any[], db)
export const my = (db: string, sql: string) => H.myAdmin(async (c) => (await c.query(sql))[0] as any, db)
export async function boot(port: number, env = {}, meta = `st_qa_meta_${port}`, fresh = true) {
  const s = await H.startServer(meta, port, env, fresh)
  const api = new H.Api(s.base)
  if (fresh) await api.post("/api/auth/setup", { name: "QA", email: "qa@portage.test", password: "Rahasia-qa-123" })
  else await api.post("/api/auth/login", { email: "qa@portage.test", password: "Rahasia-qa-123" })
  return { s, api }
}
let n = 0
export async function conn(api: H.Api, type: "postgresql" | "mysql", database: string, extra: any = {}) {
  // kredensial dari variabel lingkungan (QA_PG_*/QA_MY_*), cadangannya nilai helper tes integrasi
  const e = process.env
  const base = type === "postgresql"
    ? { host: e.QA_PG_HOST ?? H.PG.host, port: Number(e.QA_PG_PORT ?? H.PG.port), username: e.QA_PG_USER ?? H.PG.user, password: e.QA_PG_PASSWORD ?? H.PG.password }
    : { host: e.QA_MY_HOST ?? H.MY.host, port: Number(e.QA_MY_PORT ?? H.MY.port), username: e.QA_MY_USER ?? H.MY.user, password: e.QA_MY_PASSWORD ?? H.MY.password }
  return (await api.post("/api/connections", { name: `${database}-${++n}`, type, database, maxConcurrentJobs: 10, ...base, ...extra })).connection.id as string
}
export async function pipe(api: H.Api, s: string, t: string, tables: string[], mod?: (d: any) => void) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: s, targetConnectionId: t, tables })
  mod?.(definition)
  return (await api.post("/api/pipelines", { name: `p${++n}`, sourceConnectionId: s, targetConnectionId: t, definition })).pipeline.id as string
}
export async function job(api: H.Api, pipelineId: string, mode: string, settings: any = {}, extra: any = {}) {
  return (await api.post("/api/jobs", { name: `j${++n}`, pipelineId, mode, start: true, settings: { autoValidate: "none", ...settings }, ...extra })).job.id as string
}
export const get = async (api: H.Api, id: string) => { const r = await api.get(`/api/jobs/${id}`); return r.job ?? r }
export async function until(api: H.Api, id: string, pred: (j: any) => boolean, ms = 60000, label = "job") {
  const t0 = Date.now(); let j: any
  while (Date.now() - t0 < ms) { j = await get(api, id).catch(() => null); if (j && pred(j)) return j; await sleep(300) }
  throw new Error(`timeout ${label}: status=${j?.status} phase=${j?.phase} err=${j?.error}`)
}
export const streaming = (api: H.Api, id: string, ms = 90000) => until(api, id, (j) => { if (j.status === "failed") return true; return j.status === "running" && !!j.snapshotCompletedAt }, ms, "streaming")
export const done = (api: H.Api, id: string, ms = 90000) => until(api, id, (j) => ["completed", "failed"].includes(j.status), ms, "done")
export const logs = async (api: H.Api, id: string) => ((await api.get(`/api/jobs/${id}/logs?limit=200`)).logs ?? []).map((l: any) => `${l.level}: ${l.message}`)
export const errs = async (api: H.Api, id: string) => { const r = await api.get(`/api/jobs/${id}/errors`); return r.errors ?? r.records ?? r }
export async function eventually(fn: () => Promise<boolean>, ms = 25000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn().catch(() => false)) return true; await sleep(400) } return false }
export const results: any[] = []
export async function kasus(id: string, fn: () => Promise<{ ok: boolean | "info"; note: string }>, ms = 240000) {
  if (process.env.ONLY && !process.env.ONLY.split(",").includes(id)) return
  const t0 = Date.now(); let r: any
  try { r = await Promise.race([fn(), sleep(ms).then(() => { throw new Error("KASUS TIMEOUT") })]) } catch (e: any) { r = { ok: false, note: "EXC " + (e?.stack ?? e).toString().slice(0, 700) } }
  const line = `${r.ok === true ? "LOLOS" : r.ok === "info" ? "INFO " : "GAGAL"} ${id} (${((Date.now() - t0) / 1000).toFixed(0)}s): ${r.note}`
  results.push(r); console.log(line); appendFileSync(process.env.QA_HASIL ?? "/tmp/qa-hasil.txt", line + "\n")
}
