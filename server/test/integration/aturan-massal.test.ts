// Aturan massal (docs/rancangan/aturan-massal.md), PostgreSQL → PostgreSQL lewat API: pratinjau sebelum disimpan,
// hasilnya di target sama dengan pratinjau, aturan per tabel menang, CDC menerapkan aturan yang sama, dan tabel baru
// saat CDC (fitur tabel baru) ikut aturan.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, PG, dropTestSlots, pgAdmin, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"

const SRC = "rm_am_src"
const TGT = "rm_am_tgt"
const META = "rm_meta_am"
let server: Server
let api: Api

const sql = (db: string, q: string, params: unknown[] = []) => pgAdmin((c) => c.query(q, params), db) as Promise<{ rows: Record<string, any>[] }>
const conn = (name: string, database: string) => ({ name, type: "postgresql", host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 })

beforeAll(async () => {
  await dropTestSlots([SRC])
  await recreatePgDb(SRC)
  await recreatePgDb(TGT)
  await sql(
    SRC,
    `CREATE TABLE pelanggan (id int PRIMARY KEY, nama varchar(100), email varchar(200), telp text, saldo numeric(12,2));
     INSERT INTO pelanggan SELECT g, 'nama ' || g, 'orang' || g || '@contoh.id', '0812' || lpad(g::text, 6, '0'), g * 1.5 FROM generate_series(1, 3000) g;
     CREATE TABLE pesanan (id int PRIMARY KEY, email text, jumlah int);
     INSERT INTO pesanan SELECT g, 'p' || g || '@contoh.id', g FROM generate_series(1, 2000) g;`
  )
  server = await startServer(META, 4121, { WORKER_LEASE_SECONDS: "5", RM_NEW_TABLE_POLL_SECONDS: "2" })
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(180_000))
afterAll(async () => {
  await server?.stop()
  await dropTestSlots([SRC])
})

const columns = async (t: string) => (await sql(TGT, "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position", [t])).rows

describe("Aturan massal: PostgreSQL → PostgreSQL", () => {
  it(
    "pratinjau, lalu snapshot + CDC sesuai aturan; aturan per tabel menang; tabel baru saat CDC ikut aturan",
    async () => {
      const src = (await api.post("/api/connections", conn("s", SRC))).connection.id
      const tgt = (await api.post("/api/connections", conn("t", TGT))).connection.id
      const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables: ["public.pelanggan", "public.pesanan"] })
      // per table: pesanan keeps its own target name
      definition.tables.find((t: any) => t.source === "public.pesanan").target.name = "order_sendiri"
      definition.rules = {
        tableNames: [{ tables: "*", prefix: "stg_" }],
        columnNames: [{ tables: "pelanggan", columns: "telp", find: "telp", replace: "telepon" }],
        columnTypes: [{ tables: "*", columns: "saldo", type: "text" }],
        masks: [{ tables: "*", columns: "*email*", mode: "full" }],
      }
      const preview = await api.post("/api/pipelines/rules-preview", { sourceConnectionId: src, targetConnectionId: tgt, definition })
      expect(preview.errors).toEqual([])
      const line = (c: any) => `${c.table}|${c.kind}|${c.column ?? ""}|${c.after}|${c.skipped ? "lewat" : "ok"}`
      expect(preview.changes.map(line).sort()).toEqual(
        [
          "public.pelanggan|tableName||stg_pelanggan|ok",
          "public.pesanan|tableName||stg_pesanan|lewat",
          "public.pelanggan|columnName|telp|telepon|ok",
          "public.pelanggan|columnType|saldo|text|ok",
          "public.pelanggan|mask|email|full|ok",
          "public.pesanan|mask|email|full|ok",
        ].sort()
      )
      expect(preview.tables.map((t: any) => t.target).sort()).toEqual(["order_sendiri", "stg_pelanggan"])
      // invalid regex refused when saving
      await expect(
        api.post("/api/pipelines", { name: "salah", sourceConnectionId: src, targetConnectionId: tgt, definition: { ...definition, rules: { tableNames: [{ find: "(", regex: true }] } } })
      ).rejects.toThrow()

      const { pipeline } = await api.post("/api/pipelines", { name: "aturan", sourceConnectionId: src, targetConnectionId: tgt, definition })
      expect((await api.get(`/api/pipelines/${pipeline.id}`)).pipeline.definition.rules.tableNames[0].prefix).toBe("stg_")
      const { job } = await api.post("/api/jobs", {
        name: "aturan",
        pipelineId: pipeline.id,
        mode: "snapshot_cdc",
        start: true,
        settings: { autoValidate: "none", newTables: { mode: "auto", patterns: ["baru*"] } },
      })
      const inCdc = (keys: number) =>
        waitFor(async () => {
          const d = await api.get(`/api/jobs/${job.id}`)
          if (d.job.status === "failed") throw new Error(d.job.error)
          return d.tables.length === keys && d.job.phase === "cdc" && d.tables.every((t: any) => t.phase === "streaming" && !t.resnapshot) ? true : null
        }, 300_000, "CDC")
      await inCdc(2)
      expect((await columns("stg_pelanggan")).map((c) => `${c.column_name}:${c.data_type}`)).toEqual(["id:integer", "nama:character varying", "email:character varying", "telepon:text", "saldo:text"])
      expect((await columns("order_sendiri")).length).toBe(3)
      // CDC applies the same rules
      await sql(SRC, "UPDATE pelanggan SET email = 'baru@contoh.id', telp = '999', saldo = 7 WHERE id = 1; INSERT INTO pesanan VALUES (9001, 'x@y.z', 1)")
      await waitFor(async () => ((await sql(TGT, "SELECT telepon FROM stg_pelanggan WHERE id = 1")).rows[0]?.telepon === "999" ? true : null), 60_000, "CDC pelanggan")
      const p1 = (await sql(TGT, "SELECT email, saldo FROM stg_pelanggan WHERE id = 1")).rows[0]
      expect(p1.email).toBe("*".repeat("baru@contoh.id".length))
      // saldo is a text column now: the decimal arrives as its text form
      expect(typeof p1.saldo).toBe("string")
      expect(Number(p1.saldo)).toBe(7)
      await waitFor(async () => ((await sql(TGT, "SELECT email FROM order_sendiri WHERE id = 9001")).rows[0]?.email === "*****" ? true : null), 60_000, "CDC pesanan")
      const leaks = await sql(TGT, "SELECT count(*)::int n FROM stg_pelanggan WHERE email LIKE '%@%'")
      expect(leaks.rows[0].n).toBe(0)

      // a table created during CDC gets the same rules (prefix, masking)
      await sql(SRC, "CREATE TABLE baru_kontak (id int PRIMARY KEY, email_kantor text); INSERT INTO baru_kontak SELECT g, 'k' || g || '@contoh.id' FROM generate_series(1, 500) g")
      await inCdc(3)
      await sql(SRC, "INSERT INTO baru_kontak VALUES (501, 'akhir@contoh.id')")
      await waitFor(async () => ((await sql(TGT, "SELECT count(*)::int n FROM stg_baru_kontak")).rows[0].n === 501 ? true : null), 60_000, "tabel baru tersalin")
      expect((await sql(TGT, "SELECT count(*)::int n FROM stg_baru_kontak WHERE email_kantor LIKE '%@%'")).rows[0].n).toBe(0)
      const logs = ((await api.get(`/api/jobs/${job.id}/logs?limit=500`)).logs as { message: string }[]).map((l) => l.message).join("\n")
      expect(logs).toMatch(/public\.baru_kontak ditambahkan otomatis/)
      await api.post(`/api/jobs/${job.id}/cancel`)
    },
    slow(900_000)
  )
})
