// QA Q11: after a migration the application could not insert into the target ("null value in column id",
// "Field 'id' doesn't have a default value"): sequences, defaults, indexes, unique/foreign keys and checks are not
// carried over. The "Siap pindah" endpoint generates the target SQL (never run by the app); running it must make
// the target usable: insert without id succeeds, defaults apply, unique and foreign keys are enforced.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Api, MY, PG, myAdmin, pgAdmin, recreateMyDb, recreatePgDb, slow, startServer, waitFor, type Server } from "./helpers.js"
import { dropMsDb, hasSqlServer, msExec, msQuery, recreateMsDb } from "./sqlserver-helpers.js"

let server: Server
let api: Api
const pg = async (db: string, q: string) => (await pgAdmin((c) => c.query(q), db)) as unknown as { rows: Record<string, unknown>[] }
const my = async (db: string, q: string) => myAdmin(async (c) => (await c.query(q))[0] as unknown as Record<string, unknown>[], db)
const conn = (name: string, type: string, database: string) =>
  type === "mysql"
    ? { name, type, host: MY.host, port: MY.port, database, username: MY.user, password: MY.password, options: {}, maxConcurrentJobs: 5 }
    : { name, type, host: PG.host, port: PG.port, database, username: PG.user, password: PG.password, options: {}, maxConcurrentJobs: 5 }
const fails = async (p: Promise<unknown>) => p.then(() => "OK", (e: Error) => e.message)

// schema A1 of the QA report: serial + identity, unique, default literal and now(), check, FK with cascade, index
const A1 = `create table pelanggan(id serial primary key, email varchar(100) not null unique, status text not null default 'aktif',
  dibuat timestamptz default now(), check (status in ('aktif','blokir')));
create table pesanan(id bigint generated always as identity primary key, pelanggan_id int not null references pelanggan(id) on delete cascade,
  total numeric(14,2) not null default 0);
create index ix_pes on pesanan(pelanggan_id);
insert into pelanggan(email) select 'u'||g||'@x.id' from generate_series(1,50) g;
insert into pesanan(pelanggan_id,total) select 1+g%50,g from generate_series(1,200) g`
// schema A2: AUTO_INCREMENT, unique, default, ON UPDATE timestamp, index
const A2 = `create table t(id int auto_increment primary key, email varchar(100) not null, st varchar(9) not null default 'x',
  upd timestamp default current_timestamp on update current_timestamp, unique key uq(email), key ix(st));
create table c(id int auto_increment primary key, t_id int not null, foreign key fk_t (t_id) references t(id) on delete cascade);
insert into t(email) values('a'),('b'),('c'); insert into c(t_id) values (1),(2),(3)`

beforeAll(async () => {
  await Promise.all([recreatePgDb("rm_qa_cut_a1"), recreateMyDb("rm_qa_cut_a2")])
  await pg("rm_qa_cut_a1", A1)
  await my("rm_qa_cut_a2", A2)
  server = await startServer("rm_meta_qa_cut", 4061)
  api = new Api(server.base)
  await api.post("/api/auth/setup", { name: "Admin", email: "admin@test.id", password: "rahasia12345" })
}, slow(120_000))
afterAll(async () => {
  await server?.stop()
})

async function copy(src: string, tgt: string, tables: string[]) {
  const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: src, targetConnectionId: tgt, tables })
  const name = `p${Math.random().toString(36).slice(2, 8)}`
  const { pipeline } = await api.post("/api/pipelines", { name, sourceConnectionId: src, targetConnectionId: tgt, definition })
  const { job } = await api.post("/api/jobs", { name, pipelineId: pipeline.id, mode: "snapshot", start: true, settings: { autoValidate: "none" } })
  await waitFor(async () => (await api.get(`/api/jobs/${job.id}`)).job.status === "completed", slow(120_000), "snapshot selesai")
  const script = await api.get(`/api/jobs/${job.id}/cutover`)
  expect(script.sql).toContain("Aplikasi ini tidak menjalankannya")
  return script as { sql: string; tables: { table: string; statements: string[]; notes: string[] }[] }
}
const runnable = (sql: string) => sql.split("\n").filter((l) => l.trim() && !l.startsWith("--")).join("\n")

describe("Q11: Siap pindah script", () => {
  it(
    "A1 PostgreSQL → PostgreSQL: after the script, insert without id works, defaults/unique/check/FK cascade apply",
    async () => {
      await recreatePgDb("rm_qa_cut_a1t")
      const src = (await api.post("/api/connections", conn("a1", "postgresql", "rm_qa_cut_a1"))).connection.id
      const tgt = (await api.post("/api/connections", conn("a1t", "postgresql", "rm_qa_cut_a1t"))).connection.id
      const s = await copy(src, tgt, ["public.pelanggan", "public.pesanan"])
      // before: the application's insert fails (the QA finding)
      expect(await fails(pg("rm_qa_cut_a1t", "insert into pelanggan(email) values('awal@x.id')"))).toMatch(/null value in column "id"/)
      // the app never runs it: nothing changed yet
      expect((await pg("rm_qa_cut_a1t", "select count(*)::int n from pg_constraint where contype='f'")).rows[0].n).toBe(0)
      await pg("rm_qa_cut_a1t", runnable(s.sql))
      expect(await fails(pg("rm_qa_cut_a1t", "insert into pelanggan(email) values('baru@x.id')"))).toBe("OK")
      const row = (await pg("rm_qa_cut_a1t", "select id, status, dibuat from pelanggan where email='baru@x.id'")).rows[0]
      expect(row.id).toBe(51)
      expect(row.status).toBe("aktif")
      expect(row.dibuat).not.toBeNull()
      expect(await fails(pg("rm_qa_cut_a1t", "insert into pesanan(pelanggan_id) values(51)"))).toBe("OK")
      expect(Number((await pg("rm_qa_cut_a1t", "select max(id) m from pesanan")).rows[0].m)).toBe(201)
      expect(await fails(pg("rm_qa_cut_a1t", "insert into pelanggan(email) values('u1@x.id')"))).toMatch(/unique|duplicate/i)
      expect(await fails(pg("rm_qa_cut_a1t", "insert into pelanggan(email, status) values('z@x.id', 'lain')"))).toMatch(/check/i)
      expect(await fails(pg("rm_qa_cut_a1t", "insert into pesanan(pelanggan_id) values(9999)"))).toMatch(/foreign key/i)
      await pg("rm_qa_cut_a1t", "delete from pelanggan where id = 7")
      expect((await pg("rm_qa_cut_a1t", "select count(*)::int n from pesanan where pelanggan_id = 7")).rows[0].n).toBe(0)
      expect((await pg("rm_qa_cut_a1t", "select count(*)::int n from pg_indexes where indexname = 'ix_pes'")).rows[0].n).toBe(1)
    },
    slow(600_000)
  )

  it(
    "A2 MySQL → MySQL: after the script, insert without id works, default applies, unique and FK are enforced",
    async () => {
      await recreateMyDb("rm_qa_cut_a2t")
      const src = (await api.post("/api/connections", conn("a2", "mysql", "rm_qa_cut_a2"))).connection.id
      const tgt = (await api.post("/api/connections", conn("a2t", "mysql", "rm_qa_cut_a2t"))).connection.id
      const s = await copy(src, tgt, ["rm_qa_cut_a2.t", "rm_qa_cut_a2.c"])
      expect(await fails(my("rm_qa_cut_a2t", "insert into t(email) values('awal')"))).toMatch(/doesn't have a default value/)
      await my("rm_qa_cut_a2t", runnable(s.sql))
      expect(await fails(my("rm_qa_cut_a2t", "insert into t(email) values('d')"))).toBe("OK")
      const row = (await my("rm_qa_cut_a2t", "select id, st, upd from t where email='d'"))[0]
      expect(Number(row.id)).toBe(4)
      expect(row.st).toBe("x")
      expect(row.upd).not.toBeNull()
      expect(await fails(my("rm_qa_cut_a2t", "insert into t(email) values('a')"))).toMatch(/Duplicate/)
      expect(await fails(my("rm_qa_cut_a2t", "insert into c(t_id) values(99)"))).toMatch(/foreign key/i)
    },
    slow(600_000)
  )

  it(
    "A1 PostgreSQL → MySQL and A2 MySQL → PostgreSQL: identity, portable defaults, unique and FK translated",
    async () => {
      await Promise.all([recreateMyDb("rm_qa_cut_x1"), recreatePgDb("rm_qa_cut_x2")])
      const a1 = (await api.post("/api/connections", conn("x-a1", "postgresql", "rm_qa_cut_a1"))).connection.id
      const x1 = (await api.post("/api/connections", conn("x1", "mysql", "rm_qa_cut_x1"))).connection.id
      const s1 = await copy(a1, x1, ["public.pelanggan", "public.pesanan"])
      await my("rm_qa_cut_x1", runnable(s1.sql))
      expect(await fails(my("rm_qa_cut_x1", "insert into pelanggan(email) values('baru@x.id')"))).toBe("OK")
      expect((await my("rm_qa_cut_x1", "select status from pelanggan where email='baru@x.id'"))[0].status).toBe("aktif")
      expect(await fails(my("rm_qa_cut_x1", "insert into pesanan(pelanggan_id) values(9999)"))).toMatch(/foreign key/i)
      // the check is in PostgreSQL syntax: left as a note, not guessed
      expect(s1.sql).toMatch(/CATATAN: Check pelanggan_status_check/)

      const a2 = (await api.post("/api/connections", conn("x-a2", "mysql", "rm_qa_cut_a2"))).connection.id
      const x2 = (await api.post("/api/connections", conn("x2", "postgresql", "rm_qa_cut_x2"))).connection.id
      const s2 = await copy(a2, x2, ["rm_qa_cut_a2.t", "rm_qa_cut_a2.c"])
      await pg("rm_qa_cut_x2", runnable(s2.sql))
      expect(await fails(pg("rm_qa_cut_x2", "insert into t(email) values('d')"))).toBe("OK")
      const row = (await pg("rm_qa_cut_x2", "select id, st, upd from t where email='d'")).rows[0]
      expect(Number(row.id)).toBe(4)
      expect(row.st).toBe("x")
      expect(row.upd).not.toBeNull()
      expect(await fails(pg("rm_qa_cut_x2", "insert into c(t_id) values(99)"))).toMatch(/foreign key/i)
    },
    slow(600_000)
  )

  it.skipIf(!hasSqlServer)(
    "A1 PostgreSQL → SQL Server: sequence default after the highest id, defaults, unique and FK",
    async () => {
      const MS = "rm_qa_cut_ms"
      const cfg = (await recreateMsDb(MS, { cdc: false, targetLogin: "rm_qa_cut_w" }))!
      const a1 = (await api.post("/api/connections", conn("ms-a1", "postgresql", "rm_qa_cut_a1"))).connection.id
      const t = (await api.post("/api/connections", { name: "ms", ...cfg, maxConcurrentJobs: 5 })).connection.id
      const s = await copy(a1, t, ["public.pelanggan", "public.pesanan"])
      const batches = runnable(s.sql).split(/^GO$/m).map((b) => b.trim()).filter(Boolean)
      await msExec(MS, batches)
      await msExec(MS, ["insert into dbo.pelanggan(email) values(N'baru@x.id')"])
      const row = (await msQuery<{ id: number; status: string }>(MS, "select id, status from dbo.pelanggan where email = N'baru@x.id'"))[0]
      expect(Number(row.id)).toBeGreaterThan(50)
      expect(row.status).toBe("aktif")
      expect(await fails(msExec(MS, ["insert into dbo.pesanan(pelanggan_id) values(9999)"]))).toMatch(/FOREIGN KEY/i)
      expect(await fails(msExec(MS, ["insert into dbo.pelanggan(email) values(N'u1@x.id')"]))).toMatch(/duplicate|UNIQUE/i)
      await dropMsDb(MS, ["rm_qa_cut_w"]).catch(() => {})
    },
    slow(600_000)
  )
})
