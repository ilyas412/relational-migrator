import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest"
import { Api, pgAdmin, recreatePgDb, runValidation, slow, startServer, waitFor, waitJob, waitSnapshot, type Server } from "./helpers.js"
import { dropMsDb, enableTableCdc, hasSqlServer, msExec, msQuery, msSessions, parseSqlServerUrl, recreateMsDb, sqlServerConfig, SQLSERVER_TEST_URL } from "./sqlserver-helpers.js"

/**
 * SQL Server CDC edge cases (stage 2): DDL while CDC runs (DROP COLUMN, ALTER COLUMN, column rename refused by SQL
 * Server, table rename), the old capture instance dropped before the job reached the new one, changes removed by the
 * CDC cleanup job while the job was paused (clear error, recovery by a new snapshot), and an rm-api restart in the
 * middle of CDC. Needs SQLSERVER_TEST_URL/SQLSERVER_ADMIN_URL; skipped otherwise.
 */
const MS = "rm_it_cdc"
const PG_TGT = "st_ms_cdc_tgt"
const META = "st_ms_cdc_meta"
const PORT = 4033

let server: Server
let api: Api
const ids: Record<string, string> = {}
const reader = () => parseSqlServerUrl(SQLSERVER_TEST_URL!).user
const pg = async <T = any>(sql: string): Promise<T[]> => pgAdmin(async (c) => (await c.query(sql)).rows as T[], PG_TGT)

async function startJob(name: string, tables: string[]): Promise<string> {
  const draft = await api.post("/api/pipelines/draft", { sourceConnectionId: ids.ms, targetConnectionId: ids.pg, tables, targetNamespace: "public" })
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: ids.ms, targetConnectionId: ids.pg, definition: draft.definition })
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode: "snapshot_cdc", start: true, settings: { batchSize: 500, autoValidate: "none" } })
  await waitSnapshot(api, job.id, slow(180_000))
  return job.id
}

/** After "Ulangi snapshot": waits for a snapshot completed after `since` and the job back in CDC. */
async function waitResnapshot(jobId: string, since: string) {
  return waitFor(async () => {
    const { job } = await api.get(`/api/jobs/${jobId}`)
    if (job.status === "failed") throw new Error(`job gagal: ${job.error}`)
    return job.status === "running" && job.phase === "cdc" && job.snapshotCompletedAt && job.snapshotCompletedAt > since ? job : null
  }, slow(180_000), `snapshot ulang job ${jobId}`)
}

const logsOf = async (jobId: string): Promise<string> => JSON.stringify(await api.get(`/api/jobs/${jobId}/logs?limit=500`).catch(() => api.get(`/api/jobs/${jobId}`)))

describe.skipIf(!hasSqlServer)("SQL Server CDC: DDL, retensi, restart", () => {
  beforeAll(async () => {
    await recreatePgDb(PG_TGT)
    await recreateMsDb(MS)
    const fill = (t: string, n: number) =>
      `WITH n AS (SELECT TOP (${n}) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS i FROM sys.all_objects a CROSS JOIN sys.all_objects b)
       INSERT dbo.${t} (id, a, b, c) SELECT i, CONCAT(N'a', i), i, CONCAT(N'c', i % 100) FROM n`
    const statements: string[] = []
    for (const t of ["t_ddl", "t_gap", "t_clean", "t_ren"]) {
      statements.push(`CREATE TABLE dbo.${t} (id int PRIMARY KEY, a nvarchar(20) NULL, b int NULL, c nvarchar(10) NULL)`, fill(t, 500))
    }
    await msExec(MS, statements)
    for (const t of ["t_ddl", "t_gap", "t_clean", "t_ren"]) await enableTableCdc(MS, "dbo", t)
    server = await startServer(META, PORT)
    api = new Api(server.base)
    await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
    ids.ms = (await api.post("/api/connections", { name: "MS", type: "sqlserver", ...sqlServerConfig(MS) })).connection.id
    ids.pg = (await api.post("/api/connections", { name: "PG", type: "postgresql", host: "127.0.0.1", port: 5432, database: PG_TGT, username: "postgres", password: "", options: {} })).connection.id
    // a database with CDC just enabled has no log scan session for a few seconds
    await waitFor(async () => {
      const pre = await api.post(`/api/connections/${ids.ms}/prerequisites`, { tables: ["dbo.t_ddl"], cdc: true })
      return pre.checks.find((c: any) => c.key === "capture_job")?.ok
    }, slow(60_000), "job capture berjalan")
  }, slow(300_000))

  afterAll(async () => {
    await server?.stop()
    await dropMsDb(MS).catch(() => {})
  }, slow(120_000))

  it("DDL during CDC: DROP COLUMN keeps the target's values, ALTER COLUMN read with the new type, column rename refused", async () => {
    onTestFailed(() => console.log(server.logs().slice(-6000)))
    const job = await startJob("DDL", ["dbo.t_ddl"])
    ids.jobDdl = job
    await msExec(MS, [`ALTER TABLE dbo.t_ddl DROP COLUMN b`])
    await msExec(MS, [`UPDATE dbo.t_ddl SET a = N'setelah drop' WHERE id = 1`])
    await waitFor(async () => (await pg(`SELECT a, b FROM t_ddl WHERE id = 1`))[0]?.a === "setelah drop", slow(90_000), "update setelah DROP COLUMN")
    // the capture instance still has b (NULL from now on): it must not overwrite the target's value
    expect((await pg(`SELECT b FROM t_ddl WHERE id = 1`))[0].b).toBe(1)
    await waitFor(async () => /DROP COLUMN b/.test(await logsOf(job)), slow(60_000), "peringatan DDL di log job")

    await msExec(MS, [`ALTER TABLE dbo.t_ddl ALTER COLUMN c nvarchar(50) NULL`])
    await msExec(MS, [`UPDATE dbo.t_ddl SET c = N'pendek' WHERE id = 2`, `UPDATE dbo.t_ddl SET c = REPLICATE(N'z', 30) WHERE id = 3`])
    await waitFor(async () => (await pg(`SELECT c FROM t_ddl WHERE id = 2`))[0]?.c === "pendek", slow(90_000), "update setelah ALTER COLUMN")
    // the 30-character value: the engine widens the target column (varchar(10) → varchar(50)) like for PG/MySQL sources
    await waitFor(async () => (await pg(`SELECT c FROM t_ddl WHERE id = 3`))[0]?.c?.length === 30, slow(90_000), "nilai lebar setelah ALTER COLUMN")
    expect((await pg(`SELECT character_maximum_length m FROM information_schema.columns WHERE table_name = 't_ddl' AND column_name = 'c'`))[0].m).toBe(50)

    await expect(msExec(MS, [`EXEC sp_rename 'dbo.t_ddl.a', 'a2', 'COLUMN'`])).rejects.toThrow(/Cannot alter column 'a' because it is 'REPLICATED'/)
  })

  it("rm-api restart in the middle of CDC: resumes from the checkpoint, nothing lost or doubled", async () => {
    onTestFailed(() => console.log(server.logs().slice(-6000)))
    const job = ids.jobDdl
    await msExec(MS, [`UPDATE dbo.t_ddl SET a = N'sebelum restart' WHERE id BETWEEN 10 AND 19`])
    await server.kill()
    await msExec(MS, [`UPDATE dbo.t_ddl SET a = N'saat mati' WHERE id BETWEEN 20 AND 29`, `DELETE dbo.t_ddl WHERE id BETWEEN 30 AND 34`, `INSERT dbo.t_ddl (id, a) VALUES (9001, N'baru saat mati')`])
    server = await startServer(META, PORT, {}, false)
    api = new Api(server.base)
    await api.post("/api/auth/login", { email: "admin@test.id", password: "rahasia12345" })
    await waitFor(async () => {
      const [r] = await pg(`SELECT count(*) FILTER (WHERE a = 'sebelum restart')::int s, count(*) FILTER (WHERE a = 'saat mati')::int m, count(*)::int n FROM t_ddl`)
      return r.s === 10 && r.m === 10 && r.n === 500 - 5 + 1
    }, slow(180_000), "perubahan saat rm-api mati")
    const v = await runValidation(api, job, "full")
    // the dropped column b: the source no longer has it, the validator compares the mapped columns that still exist
    expect(v.status, JSON.stringify(v.results).slice(0, 1500)).toBe("passed")
    await api.post(`/api/jobs/${job}/stop`)
    await waitJob(api, job, ["completed"], slow(120_000))
  })

  it("old capture instance dropped before the job reached the new one: clear error, recovery by a new snapshot", async () => {
    onTestFailed(() => console.log(server.logs().slice(-6000)))
    const job = await startJob("Gap", ["dbo.t_gap"])
    await api.post(`/api/jobs/${job}/pause`)
    await waitJob(api, job, ["paused"])
    await msExec(MS, [`UPDATE dbo.t_gap SET a = N'hanya instance lama' WHERE id = 1`])
    await new Promise((r) => setTimeout(r, 6000)) // captured by the old instance
    await msExec(MS, [`ALTER TABLE dbo.t_gap ADD d int NULL`])
    await enableTableCdc(MS, "dbo", "t_gap", { instance: "dbo_t_gap_v2" })
    await msExec(MS, [`EXEC sys.sp_cdc_disable_table @source_schema = N'dbo', @source_name = N't_gap', @capture_instance = N'dbo_t_gap'`])
    await msExec(MS, [`UPDATE dbo.t_gap SET a = N'instance baru' WHERE id = 2`])
    await api.post(`/api/jobs/${job}/resume`)
    const failed = await waitJob(api, job, ["failed"], slow(120_000))
    expect(failed.error).toMatch(/Capture instance lama tabel dbo\.t_gap dihapus/)
    expect((await pg(`SELECT a FROM t_gap WHERE id = 1`))[0].a).toBe("a1") // the lost change was not silently skipped
    await api.post(`/api/jobs/${job}/restart-snapshot`)
    await waitResnapshot(job, failed.snapshotCompletedAt)
    expect((await pg(`SELECT a FROM t_gap WHERE id IN (1, 2) ORDER BY id`)).map((r) => r.a)).toEqual(["hanya instance lama", "instance baru"])
    expect((await runValidation(api, job, "full")).status).toBe("passed")
    await api.post(`/api/jobs/${job}/stop`)
    await waitJob(api, job, ["completed"], slow(120_000))
  })

  it("changes removed by the CDC cleanup job while paused: clear error, recovery by a new snapshot", async () => {
    onTestFailed(() => console.log(server.logs().slice(-6000)))
    const job = await startJob("Cleanup", ["dbo.t_clean"])
    await api.post(`/api/jobs/${job}/pause`)
    await waitJob(api, job, ["paused"])
    await msExec(MS, [`UPDATE dbo.t_clean SET a = N'dibersihkan' WHERE id BETWEEN 1 AND 50`])
    await new Promise((r) => setTimeout(r, 6000))
    await msExec(MS, [`UPDATE dbo.t_clean SET a = N'terakhir' WHERE id = 60`])
    await new Promise((r) => setTimeout(r, 6000))
    // what the cleanup job does when retention passes: changes below the low water mark are deleted
    await msExec(MS, [
      `DECLARE @lw binary(10) = sys.fn_cdc_get_max_lsn(); EXEC sys.sp_cdc_cleanup_change_table @capture_instance = N'dbo_t_clean', @low_water_mark = @lw, @threshold = 100000`,
    ])
    const [{ N }] = await msQuery<{ N: number }>(MS, `SELECT COUNT(*) AS N FROM cdc.dbo_t_clean_CT WHERE a = N'dibersihkan'`)
    expect(N).toBe(0)
    await api.post(`/api/jobs/${job}/resume`)
    const failed = await waitJob(api, job, ["failed"], slow(120_000))
    expect(failed.error).toMatch(/sudah dihapus job cleanup CDC SQL Server/)
    expect(failed.error).toMatch(/Ulangi snapshot/)
    await api.post(`/api/jobs/${job}/restart-snapshot`)
    await waitResnapshot(job, failed.snapshotCompletedAt)
    expect((await pg(`SELECT count(*)::int n FROM t_clean WHERE a = 'dibersihkan'`))[0].n).toBe(50)
    expect((await runValidation(api, job, "full")).status).toBe("passed")
    await api.post(`/api/jobs/${job}/stop`)
    await waitJob(api, job, ["completed"], slow(120_000))
  })

  it("capture job stopped (B2): no false idle, a clear warning, changes arrive once it runs again", async () => {
    onTestFailed(() => console.log(server.logs().slice(-6000)))
    const job = await startJob("Capture", ["dbo.t_ren"])
    await waitFor(async () => (await api.get(`/api/jobs/${job}`)).job.cdcState === "idle", slow(60_000), "idle awal")
    try {
      await msExec(MS, [`EXEC sys.sp_cdc_stop_job @job_type = N'capture'`])
      await msExec(MS, [`UPDATE dbo.t_ren SET a = N'saat capture mati' WHERE id BETWEEN 1 AND 20`])
      // the change tables stay empty while the capture job is stopped: the job must not call that "idle, in sync"
      const warned = await waitFor(async () => {
        const logs = await logsOf(job)
        return /Job capture CDC tidak berjalan/.test(logs) ? logs : null
      }, slow(150_000), "peringatan job capture mati")
      expect(warned).toBeTruthy()
      // metrics are stored every few seconds: from then on the state is never "idle" while the capture job is stopped
      await waitFor(async () => (await api.get(`/api/jobs/${job}`)).job.cdcState !== "idle", slow(20_000), "status bukan idle")
      for (let i = 0; i < 10; i++) {
        const { job: j } = await api.get(`/api/jobs/${job}`)
        expect(j.cdcState).not.toBe("idle")
        await new Promise((r) => setTimeout(r, 2000))
      }
    } finally {
      await msExec(MS, [`EXEC sys.sp_cdc_start_job @job_type = N'capture'`])
    }
    await waitFor(async () => (await pg(`SELECT count(*)::int n FROM t_ren WHERE a = 'saat capture mati'`))[0].n === 20, slow(120_000), "perubahan setelah capture jalan lagi")
    await waitFor(async () => (await api.get(`/api/jobs/${job}`)).job.cdcState === "idle", slow(90_000), "idle lagi")
    await api.post(`/api/jobs/${job}/stop`)
    await waitJob(api, job, ["completed"], slow(120_000))
  })

  it("table renamed in the source while CDC runs: changes keep coming through the same capture instance, the rename is logged", async () => {
    onTestFailed(() => console.log(server.logs().slice(-6000)))
    const job = await startJob("Rename", ["dbo.t_ren"])
    await msExec(MS, [`EXEC sp_rename 'dbo.t_ren', 't_ren_baru'`])
    await msExec(MS, [`UPDATE dbo.t_ren_baru SET a = N'setelah ganti nama' WHERE id = 1`, `DELETE dbo.t_ren_baru WHERE id = 2`])
    await waitFor(async () => (await pg(`SELECT a FROM t_ren WHERE id = 1`))[0]?.a === "setelah ganti nama", slow(120_000), "perubahan setelah ganti nama")
    await waitFor(async () => (await pg(`SELECT count(*)::int n FROM t_ren WHERE id = 2`))[0].n === 0, slow(60_000), "delete setelah ganti nama")
    expect((await api.get(`/api/jobs/${job}`)).job.status).toBe("running")
    await waitFor(async () => /diganti nama \(sp_rename\): dbo\.t_ren → dbo\.t_ren_baru/.test(await logsOf(job)), slow(90_000), "ganti nama dicatat di log job")
    await api.post(`/api/jobs/${job}/stop`)
    await waitJob(api, job, ["completed"], slow(120_000))
    await waitFor(async () => (await msSessions(reader(), MS)) === 0, slow(60_000), "tidak ada sesi tertinggal")
  })

  it("bigint key read in several batches: every row (ORDER BY the column, not its text alias)", async () => {
    onTestFailed(() => console.log(server.logs().slice(-6000)))
    await msExec(MS, [
      `CREATE TABLE dbo.t_big (id bigint PRIMARY KEY, a nvarchar(20) NULL)`,
      `WITH n AS (SELECT TOP (3000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS i FROM sys.all_objects a CROSS JOIN sys.all_objects b)
       INSERT dbo.t_big (id, a) SELECT i, CONCAT(N'b', i) FROM n`,
    ])
    await enableTableCdc(MS, "dbo", "t_big")
    // batches of 500 rows: sorted as text ('10' < '9') the keyset skipped most rows of 2..9999
    const job = await startJob("Bigint", ["dbo.t_big"])
    const [r] = await pg(`SELECT count(*)::int n, min(id)::int lo, max(id)::int hi FROM t_big`)
    expect(r).toEqual({ n: 3000, lo: 1, hi: 3000 })
    await api.post(`/api/jobs/${job}/stop`)
    await waitJob(api, job, ["completed"], slow(120_000))
  })

  it("another table of the pipeline dropped in the source while CDC runs: the other tables go on, the drop is logged", async () => {
    onTestFailed(() => console.log(server.logs().slice(-6000)))
    await msExec(MS, [
      `CREATE TABLE dbo.t_keep (id int PRIMARY KEY, a nvarchar(20) NULL)`,
      `CREATE TABLE dbo.t_drop (id int PRIMARY KEY, a nvarchar(20) NULL)`,
      `INSERT dbo.t_keep VALUES (1, N'k1'), (2, N'k2')`,
      `INSERT dbo.t_drop VALUES (1, N'd1')`,
    ])
    for (const t of ["t_keep", "t_drop"]) await enableTableCdc(MS, "dbo", t)
    const job = await startJob("Drop", ["dbo.t_keep", "dbo.t_drop"])
    await msExec(MS, [`UPDATE dbo.t_drop SET a = N'sebelum drop' WHERE id = 1`])
    await msExec(MS, [`DROP TABLE dbo.t_drop`])
    await msExec(MS, [`UPDATE dbo.t_keep SET a = N'setelah drop' WHERE id = 1`, `INSERT dbo.t_keep VALUES (3, N'k3')`])
    await waitFor(async () => (await pg(`SELECT count(*)::int n FROM t_keep WHERE a = 'setelah drop' OR id = 3`))[0].n === 2, slow(120_000), "tabel lain tetap tereplikasi")
    expect((await api.get(`/api/jobs/${job}`)).job.status).toBe("running")
    await waitFor(async () => /Tabel sumber tidak ada lagi \(DROP TABLE atau sp_rename\): dbo\.t_drop/.test(await logsOf(job)), slow(90_000), "DROP TABLE dicatat di log job")
    await api.post(`/api/jobs/${job}/stop`)
    await waitJob(api, job, ["completed"], slow(120_000))
  })
})
