import { execSync, spawn } from "node:child_process"
import * as L from "./lib.js"
const { pg, my, kasus, sleep } = L
const W = { WORKER_LEASE_SECONDS: "6" }
let { s, api } = await L.boot(4314, W)
type D = "postgresql" | "mysql"
const mk = async (n: string, sa: D, sb: D) => { for (const [d, k] of [[`st_qa_${n}`, sa], [`st_qa_${n}t`, sb]] as const) k === "mysql" ? await L.recreateMyDb(d) : await L.recreatePgDb(d); return [await L.conn(api, sa, `st_qa_${n}`), await L.conn(api, sb, `st_qa_${n}t`)] }
const H = "select count(*)::int n, md5(string_agg(t::text,'|' order by id)) h from t"
const same = (n: string, t = "t") => L.eventually(async () => JSON.stringify(await pg(`st_qa_${n}`, H.replace("from t", "from " + t))) === JSON.stringify(await pg(`st_qa_${n}t`, H.replace("from t", "from " + t))), 60000)
const seed = (n: string, rows = 5000) => pg(`st_qa_${n}`, `create table t(id serial primary key, v int, x text); insert into t(v,x) select g,repeat('d',50) from generate_series(1,${rows}) g`)
import { readdirSync, readFileSync } from "node:fs"
const pidOf = (port: number) => { const r = readdirSync("/proc").filter((x) => /^\d+$/.test(x)).filter((x) => { try { return readFileSync(`/proc/${x}/cmdline`, "utf8").includes("src/index.ts") && readFileSync(`/proc/${x}/environ`, "utf8").includes(`PORT=${port}\0`) } catch { return false } }).map(Number); if (r.length !== 1) throw new Error("pid " + r); return r[0] }
await kasus("D1-worker-beku-lalu-hidup-lagi", async () => {
  const [a, b] = await mk("d1", "postgresql", "postgresql"); await seed("d1"); await pg("st_qa_d1", "create table lg(id serial, v int); alter table lg replica identity full")
  const j = await L.job(api, await L.pipe(api, a, b, ["public.t", "public.lg"]), "snapshot_cdc"); await L.streaming(api, j); await sleep(1500)
  const p1 = pidOf(4314); let stop = false; let n = 0
  const w = (async () => { while (!stop) { await pg("st_qa_d1", "update t set v=v+1 where id<=200; insert into t(v) values(1); insert into lg(v) values(1),(2)"); n++; await sleep(60) } })()
  await sleep(2000); process.kill(p1, "SIGSTOP")
  const { s: s2, api: api2 } = await (async () => { const s2 = await L.startServer("st_qa_meta_4314", 4315, W, false); const api2 = new L.Api(s2.base); await api2.post("/api/auth/login", { email: "qa@portage.test", password: "Rahasia-qa-123" }); return { s: s2, api: api2 } })()
  const own = await L.until(api2, j, (x) => x.workerId === "test-4315" && x.status === "running", 90000, "diambil alih").catch((e) => ({ workerId: e.message })); await sleep(3000); process.kill(p1, "SIGCONT"); await sleep(8000); stop = true; await w
  const ok = await same("d1"); const q = "select count(*)::int n, count(distinct id)::int d from lg"; const lx = (await pg("st_qa_d1", q))[0]; await L.eventually(async () => (await pg("st_qa_d1t", q))[0].n === lx.n); const ly = (await pg("st_qa_d1t", q))[0]
  const jj = await L.get(api2, j); await api2.post(`/api/jobs/${j}/cancel`); await L.until(api2, j, (x) => x.status === "cancelled"); await sleep(1000); const sl = await pg("st_qa_d1", "select slot_name,active from pg_replication_slots where database='st_qa_d1'"); await s2.stop()
  return { ok: ok && lx.n === ly.n, note: `putaran tulis=${n}; pengambil alih=${(own as any).workerId}; tabel kunci sama=${ok}; tanpa PK ${JSON.stringify(lx)} vs ${JSON.stringify(ly)}; status=${jj.status} worker=${jj.workerId}; slot sisa=${sl.length}` }
})
await kasus("D2-metadata-db-putus-saat-cdc", async () => {
  const [a, b] = await mk("d2", "postgresql", "postgresql"); await seed("d2"); const j = await L.job(api, await L.pipe(api, a, b, ["public.t"]), "snapshot_cdc"); await L.streaming(api, j); await sleep(1000)
  await pg("postgres", "alter database st_qa_meta_4314 allow_connections false"); await pg("postgres", "select pg_terminate_backend(pid) from pg_stat_activity where datname='st_qa_meta_4314'")
  await pg("st_qa_d2", "update t set v=-v; insert into t(v) select g from generate_series(1,500) g"); await sleep(15000); const h = await fetch(s.base + "/api/health").then(async (r) => r.status + " " + (await r.text()).slice(0, 120)).catch((e) => "mati " + e.message)
  await pg("postgres", "alter database st_qa_meta_4314 allow_connections true"); await sleep(2000); const ok = await same("d2"); const jj = await L.get(api, j)
  await api.post(`/api/jobs/${j}/cancel`).catch(() => {}); return { ok, note: `health saat putus=${h}; sama=${ok}; status=${jj.status} err=${jj.error}` }
})
await kasus("D3-izin-target-dicabut-lalu-kembali", async () => {
  await mk("d3", "postgresql", "postgresql"); await seed("d3"); await pg("postgres", "drop role if exists qa_app").catch(() => {}); await pg("postgres", "create role qa_app login password 'qa'").catch(() => {}); await pg("st_qa_d3t", "grant all on schema public to qa_app; grant create on database st_qa_d3t to qa_app")
  const a = await L.conn(api, "postgresql", "st_qa_d3"), b = await L.conn(api, "postgresql", "st_qa_d3t", { username: "qa_app", password: "qa" })
  const j = await L.job(api, await L.pipe(api, a, b, ["public.t"]), "snapshot_cdc"); await L.streaming(api, j); await sleep(1000); await pg("st_qa_d3t", "alter table t owner to postgres; revoke all on t from qa_app"); await pg("st_qa_d3", "update t set v=0 where id<=100"); await sleep(12000)
  const m = await L.get(api, j), e = await L.errs(api, j); await pg("st_qa_d3t", "grant all on t to qa_app"); await pg("st_qa_d3", "update t set v=1 where id between 101 and 200"); if (m.status === "failed") await api.post(`/api/jobs/${j}/resume`); const ok = await same("d3"); const z = await L.get(api, j); await api.post(`/api/jobs/${j}/cancel`).catch(() => {})
  return { ok, note: `saat dicabut: status=${m.status} openErr=${m.openErrors} err=${m.error?.slice(0, 200)} rec=${JSON.stringify(e).slice(0, 200)}; setelah pulih sama=${ok} status=${z.status} openErr=${z.openErrors}` }
})
await kasus("D4-2pc-savepoint-rollback", async () => {
  const [a, b] = await mk("d4", "postgresql", "postgresql"); await seed("d4", 100); const j = await L.job(api, await L.pipe(api, a, b, ["public.t"]), "snapshot_cdc"); await L.streaming(api, j); await sleep(1000)
  await pg("st_qa_d4", "begin; update t set v=1000 where id=1; savepoint a; update t set v=2000 where id=2; delete from t where id=3; rollback to a; insert into t(v) values(7); commit"); await pg("st_qa_d4", "begin; delete from t; rollback"); const mp = (await pg("postgres", "show max_prepared_transactions"))[0].max_prepared_transactions
  await pg("st_qa_d4", "begin; update t set id=-id where id=5; update t set id=5 where id=6; update t set id=6 where id=-5; commit"); const ok = await same("d4"); await api.post(`/api/jobs/${j}/cancel`); return { ok, note: `sama=${ok} (2PC tidak diuji: max_prepared_transactions=${mp})` }
})
await kasus("D5-toast-dan-baris-besar", async () => {
  const [a, b] = await mk("d5", "postgresql", "postgresql"); await pg("st_qa_d5", "create table t(id int primary key, v int, x text); alter table t alter x set storage external; insert into t select g,g,repeat(md5(g::text),3000) from generate_series(1,20) g; insert into t values(99,1,repeat('B',60000000))"); const j = await L.job(api, await L.pipe(api, a, b, ["public.t"]), "snapshot_cdc"); await L.streaming(api, j, 120000); await sleep(1000)
  await pg("st_qa_d5", "update t set v=v+1; update t set id=id+1000 where id<=5; insert into t values(100,1,repeat('C',40000000))"); const ok = await same("d5"); const z = await L.get(api, j); await api.post(`/api/jobs/${j}/cancel`); return { ok, note: `sama=${ok} status=${z.status} err=${z.error}` }
})
await kasus("D6-aksi-bersamaan", async () => {
  const [a, b] = await mk("d6", "postgresql", "postgresql"); await seed("d6", 20000); const p = await L.pipe(api, a, b, ["public.t"]); const j = (await api.post("/api/jobs", { name: "balapan", pipelineId: p, mode: "snapshot_cdc", start: false, settings: { autoValidate: "none" } })).job.id; const st: Record<string, number> = {}
  const raw = async (act: string) => { const r = await fetch(`${s.base}/api/jobs/${j}/${act}`, { method: "POST", headers: { "content-type": "application/json", cookie: (api as any).cookie }, body: "{}" }); st[`${act}:${r.status}`] = (st[`${act}:${r.status}`] ?? 0) + 1 }
  await Promise.all(Array.from({ length: 10 }, () => raw("start"))); for (let i = 0; i < 12; i++) { await Promise.all([raw("pause"), raw("resume"), raw("pause"), raw("resume")]); await sleep(150) }
  await sleep(3000); let z = await L.get(api, j); if (["paused", "failed"].includes(z.status)) await raw("resume"); await L.streaming(api, j); await pg("st_qa_d6", "update t set v=5 where id<100"); const ok = await same("d6"); const sl = (await pg("st_qa_d6", "select count(*)::int n from pg_replication_slots where database='st_qa_d6'"))[0].n
  const delRun = await api.del(`/api/jobs/${j}`, 409).then(() => "409").catch((e) => e.message.slice(0, 120)); const delConn = await api.del(`/api/connections/${a}`, 409).then(() => "409").catch((e) => e.message.slice(0, 120)); const delPipe = await api.del(`/api/pipelines/${p}`, 409).then(() => "409").catch((e) => e.message.slice(0, 120)); await api.post(`/api/jobs/${j}/cancel`).catch(() => {}); await sleep(3000); const sl2 = (await pg("st_qa_d6", "select count(*)::int n from pg_replication_slots where database='st_qa_d6'"))[0].n
  return { ok: ok && !Object.keys(st).some((k) => /:5/.test(k)), note: `respons=${JSON.stringify(st)} sama=${ok} slot=${sl}→setelah batal ${sl2}; hapus job berjalan=${delRun}; hapus koneksi terpakai=${delConn}; hapus pipeline terpakai=${delPipe}` }
})
await kasus("D7-target-punya-skema-FK-trigger", async () => {
  const [a, b] = await mk("d7", "postgresql", "postgresql"); const ddl = "create table induk(id serial primary key, n text not null default 'x'); create table anak(id serial primary key, induk_id int not null references induk(id), v int);"
  await pg("st_qa_d7", ddl + "insert into induk(n) select 'n'||g from generate_series(1,5000) g; insert into anak(induk_id,v) select g,g from generate_series(1,5000) g"); await pg("st_qa_d7t", ddl + "create table audit(n int); create function f() returns trigger language plpgsql as $$ begin insert into audit values(1); return new; end $$; create trigger tg after insert on induk for each row execute function f()")
  const j = await L.job(api, await L.pipe(api, a, b, ["public.anak", "public.induk"]), "snapshot_cdc", { batchSize: 200 }); await sleep(6000); const z = await L.get(api, j); await pg("st_qa_d7", "insert into induk(id,n) values(9001,'b'); insert into anak(id,induk_id,v) values(9001,9001,1); begin; delete from anak where induk_id=1; delete from induk where id=1; commit"); await sleep(5000)
  const c = async (d: string) => (await pg(d, "select (select count(*) from induk)::int i,(select count(*) from anak)::int a"))[0]; const au = (await pg("st_qa_d7t", "select count(*)::int n from audit"))[0].n; const x = await c("st_qa_d7"), y = await c("st_qa_d7t"); const z2 = await L.get(api, j), e = await L.errs(api, j); let ins = "OK"; try { await pg("st_qa_d7t", "insert into induk(n) values('baru')") } catch (q: any) { ins = q.message }
  await api.post(`/api/jobs/${j}/cancel`).catch(() => {}); return { ok: x.i === y.i && x.a === y.a, note: `sumber=${JSON.stringify(x)} target=${JSON.stringify(y)} status=${z.status}/${z2.status} err=${z2.error?.slice(0, 300)} openErr=${z2.openErrors} contohErr=${JSON.stringify(e?.[0] ?? null)?.slice(0, 350)}; trigger target jalan ${au}x; insert setelah cutover=${ins}` }
})
await kasus("D8-sigterm-rapi-lalu-start", async () => {
  const [a, b] = await mk("d8", "postgresql", "mysql"); await seed("d8", 200000); const j = await L.job(api, await L.pipe(api, a, b, ["public.t"]), "snapshot_cdc", { batchSize: 500 }); await sleep(1500); const t0 = Date.now(); await s.stop(); const dt = Date.now() - t0; await pg("st_qa_d8", "update t set v=-1 where id%100=0; delete from t where id%1000=1")
  ;({ s, api } = await L.boot(4314, W, "st_qa_meta_4314", false)); const z = await L.streaming(api, j, 120000); const q = "select count(*) n, sum(v) sv, sum(id) si from t"; const x = JSON.stringify((await pg("st_qa_d8", "select count(*)::text n, sum(v)::text sv, sum(id)::text si from t"))[0]); const ok = await L.eventually(async () => { const r = (await my("st_qa_d8t", q))[0]; return JSON.stringify({ n: String(r.n), sv: String(r.sv), si: String(r.si) }) === x }, 60000); await api.post(`/api/jobs/${j}/cancel`); return { ok, note: `stop ${dt}ms; status=${z.status}; sama=${ok} runCount=${z.runCount}` }
})
await kasus("D9-dua-pipeline-satu-target", async () => {
  await mk("d9", "postgresql", "postgresql"); await seed("d9", 100); await L.recreatePgDb("st_qa_d9b"); await pg("st_qa_d9b", "create table t(id serial primary key, v int, x text); insert into t(v) select -g from generate_series(1,50) g"); const a = await L.conn(api, "postgresql", "st_qa_d9"), a2 = await L.conn(api, "postgresql", "st_qa_d9b"), b = await L.conn(api, "postgresql", "st_qa_d9t")
  const j1 = await L.job(api, await L.pipe(api, a, b, ["public.t"]), "snapshot"); await L.done(api, j1); let m = ""; try { const j2 = await L.job(api, await L.pipe(api, a2, b, ["public.t"]), "snapshot"); const d = await L.done(api, j2); m = d.status + " log=" + JSON.stringify((await L.logs(api, j2)).filter((z: string) => !/^info/.test(z))) } catch (e: any) { m = "ditolak " + e.message }
  const r = await pg("st_qa_d9t", "select count(*)::int n, count(*) filter (where v<0)::int tertimpa from t"); return { ok: "info", note: `job kedua=${m}; target=${JSON.stringify(r)}` }
})
await s.stop(); process.exit(0)
