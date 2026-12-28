// Fase 4: peran viewer tidak melihat isi baris data nyata, ditegakkan di API (bukan hanya UI).
// Sumber berisi nilai penanda (SECRET, NAMA); job snapshot membuat error record nyata (konversi teks → int32) dan
// validasi yang gagal (nilai berbeda di target). Tiap rute yang bisa memuat nilai baris diperiksa per peran.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, pgAdmin, recreatePgDb, runValidation, slow, startServer, waitJob, type Server } from "./helpers.js"

const SECRET = "3174099988877766"
const NAMA = "nama-asli-777"
const PASSWORD = "rahasia12345"
let server: Server
const ids: Record<string, string> = {}
const as: Record<string, Api> = {}
let validationId = ""

const pgConn = (name: string, database: string) => ({ name, type: "postgresql", host: "127.0.0.1", port: 5432, database, username: "postgres", password: "", options: {} })
const sampleUrl = () => `/api/connections/${ids.src}/tables/${encodeURIComponent("public.t")}/sample?limit=20`

beforeAll(async () => {
  await Promise.all(["st_vrv_src", "st_vrv_tgt"].map(recreatePgDb))
  await pgAdmin(async (c) => {
    await c.query("CREATE TABLE t (id int PRIMARY KEY, v text, nama text)")
    await c.query("INSERT INTO t VALUES (1, '12', $1), (2, $2, 'x'), (3, '5', 'y')", [NAMA, SECRET])
  }, "st_vrv_src")
  server = await startServer("rm_meta_viewer_rows", 4033)
  const admin = new Api(server.base)
  await admin.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: PASSWORD })
  as.admin = admin
  ids.src = (await admin.post("/api/connections", pgConn("src", "st_vrv_src"))).connection.id
  ids.tgt = (await admin.post("/api/connections", pgConn("tgt", "st_vrv_tgt"))).connection.id
  const draft = await admin.post("/api/pipelines/draft", { sourceConnectionId: ids.src, targetConnectionId: ids.tgt, tables: ["public.t"], targetNamespace: "public" })
  draft.definition.tables[0].columns = draft.definition.tables[0].columns.map((c: any) => (c.source === "v" ? { ...c, type: "int32" } : c))
  ids.definitionJson = JSON.stringify(draft.definition)
  ids.pipeline = (await admin.post("/api/pipelines", { name: "p", sourceConnectionId: ids.src, targetConnectionId: ids.tgt, definition: draft.definition })).pipeline.id
  ids.job = (await admin.post("/api/jobs", { name: "j", pipelineId: ids.pipeline, mode: "snapshot", start: true, settings: { autoValidate: "none", maxRetries: 0 } })).job.id
  await waitJob(admin, ids.job, ["completed", "failed"], slow(120_000))
  await pgAdmin((c) => c.query("UPDATE t SET nama = 'diubah' WHERE id = 1"), "st_vrv_tgt")
  validationId = (await runValidation(admin, ids.job, "full")).id

  const mk = (email: string, role: string, scope = "all", connectionIds: string[] = []) => admin.post("/api/users", { name: email, email, role, password: PASSWORD, scope, connectionIds })
  await mk("op@test.id", "operator")
  await mk("viewer@test.id", "viewer")
  await mk("viewer-terbatas@test.id", "viewer", "limited", [ids.src, ids.tgt])
  for (const [k, email] of [["operator", "op@test.id"], ["viewer", "viewer@test.id"], ["viewerTerbatas", "viewer-terbatas@test.id"]]) {
    as[k] = new Api(server.base)
    await as[k].post("/api/auth/login", { email, password: PASSWORD })
  }
}, slow(240_000))

afterAll(async () => {
  await server?.stop()
})

describe("operator dan admin tetap melihat nilai (dasar uji bermakna)", () => {
  for (const role of ["admin", "operator"]) {
    it(`${role}: contoh baris, pratinjau, error records, validasi, log memuat nilai`, async () => {
      const api = as[role]
      expect(JSON.stringify(await api.get(sampleUrl()))).toContain(SECRET)
      const prev = await api.post("/api/pipelines/preview", { sourceConnectionId: ids.src, targetConnectionId: ids.tgt, definition: JSON.parse(ids.definitionJson), table: "public.t", limit: 10 })
      expect(JSON.stringify(prev)).toContain(NAMA)
      const errs = await api.get(`/api/jobs/${ids.job}/errors`)
      expect(errs.total).toBeGreaterThan(0)
      expect(JSON.stringify(errs.errors[0].payload)).toContain(SECRET)
      expect(errs.errors[0].error).toContain(SECRET)
      expect(JSON.stringify(await api.get(`/api/validations/${validationId}`))).toContain(NAMA)
      const logs = await api.get(`/api/jobs/${ids.job}/logs`)
      expect(JSON.stringify(logs)).toContain(SECRET)
      // pencarian log operator/admin mencakup pesan dan details (di skenario ini nilai hanya ada di details)
      const inDetails = (l: any) => JSON.stringify(l.details ?? null).includes(SECRET)
      expect(logs.logs.some(inDetails)).toBe(true)
      const hits = logs.logs.filter((l: any) => l.message.includes(SECRET) || inDetails(l)).length
      expect((await api.get(`/api/jobs/${ids.job}/logs?search=${SECRET}`)).logs.length).toBe(hits)
    })
  }
})

describe("viewer (semua dan terbatas) tidak melihat nilai baris", () => {
  for (const role of ["viewer", "viewerTerbatas"]) {
    it(`${role}: contoh baris tabel → 403`, async () => {
      const r = await as[role].get(sampleUrl(), 403)
      expect(r.error).toMatch(/viewer/)
    })
    it(`${role}: pratinjau pipeline → 403`, async () => {
      await as[role].post("/api/pipelines/preview", { sourceConnectionId: ids.src, targetConnectionId: ids.tgt, definition: JSON.parse(ids.definitionJson), table: "public.t", limit: 10 }, 403)
    })
    it(`${role}: error records tanpa payload, pesan tersamar, jumlah tetap`, async () => {
      const errs = await as[role].get(`/api/jobs/${ids.job}/errors`)
      expect(errs.total).toBeGreaterThan(0)
      expect(errs.errors[0].payload).toBeNull()
      expect(errs.errors[0].valuesHidden).toBe(true)
      expect(errs.errors[0].stage).toBeTruthy()
      expect(JSON.stringify(errs)).not.toContain(SECRET)
    })
    it(`${role}: hasil validasi tanpa kunci dan nilai, status dan jumlah tetap`, async () => {
      const { validation } = await as[role].get(`/api/validations/${validationId}`)
      expect(validation.status).toBe("failed")
      expect(validation.summary.mismatched).toBeGreaterThan(0)
      const s = JSON.stringify(validation)
      expect(s).not.toContain(NAMA)
      expect(s).not.toContain("diubah")
      expect(JSON.stringify(await as[role].get(`/api/jobs/${ids.job}/validations`))).not.toContain(NAMA)
    })
    it(`${role}: log job tersamar dan pencarian tidak bisa menebak nilai`, async () => {
      const logs = await as[role].get(`/api/jobs/${ids.job}/logs`)
      expect(logs.logs.length).toBeGreaterThan(0)
      expect(JSON.stringify(logs)).not.toContain(SECRET)
      expect((await as[role].get(`/api/jobs/${ids.job}/logs?search=${SECRET}`)).logs).toHaveLength(0)
    })
    it(`${role}: detail job, daftar job, dashboard tanpa nilai`, async () => {
      for (const url of [`/api/jobs/${ids.job}`, "/api/jobs", "/api/dashboard"]) expect(JSON.stringify(await as[role].get(url)), url).not.toContain(SECRET)
    })
    it(`${role}: struktur dan jumlah tetap boleh (skema, cek unik)`, async () => {
      const schema = await as[role].get(`/api/connections/${ids.src}/schema?tables=public.t`)
      expect(JSON.stringify(schema)).toContain("nama")
      expect(JSON.stringify(schema)).not.toContain(SECRET)
      const u = await as[role].post(`/api/connections/${ids.src}/check-unique`, { table: "public.t", columns: ["id"] })
      expect(u.unique).toBe(true)
    })
  }
})
