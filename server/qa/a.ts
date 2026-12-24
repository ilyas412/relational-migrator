// Batch A: cutover (sequence, index, FK, default, trigger), cascade MySQL, partisi, tipe khusus
import * as L from "./lib.js"
const { pg, my, kasus, sleep } = L
const { s, api } = await L.boot(4311)
async function pair(a: string, b: string, sa: "postgresql" | "mysql", sb: "postgresql" | "mysql") {
  sa === "mysql" ? await L.recreateMyDb(a) : await L.recreatePgDb(a); sb === "mysql" ? await L.recreateMyDb(b) : await L.recreatePgDb(b)
}
await kasus("A1-cutover-pg", async () => {
  await pair("st_qa_a1", "st_qa_a1t", "postgresql", "postgresql")
  await pg("st_qa_a1", `create table pelanggan(id serial primary key, email varchar(100) not null unique, status text not null default 'aktif', dibuat timestamptz default now(), check (status in ('aktif','blokir')));
   create table pesanan(id bigint generated always as identity primary key, pelanggan_id int not null references pelanggan(id) on delete cascade, total numeric(14,2) not null default 0);
   create index ix_pes on pesanan(pelanggan_id); create view v as select * from pesanan;
   insert into pelanggan(email) select 'u'||g||'@x.id' from generate_series(1,5000) g; insert into pesanan(pelanggan_id,total) select 1+g%5000,g from generate_series(1,20000) g`)
  const a = await L.conn(api, "postgresql", "st_qa_a1"), b = await L.conn(api, "postgresql", "st_qa_a1t")
  const plan = await api.post("/api/pipelines/draft", { sourceConnectionId: a, targetConnectionId: b, tables: ["public.pelanggan", "public.pesanan"] })
  const j = await L.job(api, await L.pipe(api, a, b, ["public.pelanggan", "public.pesanan"]), "snapshot_cdc")
  await L.streaming(api, j); await pg("st_qa_a1", "delete from pelanggan where id=7")
  const cas = await L.eventually(async () => (await pg("st_qa_a1t", "select count(*)::int n from pesanan where pelanggan_id=7"))[0].n === 0)
  await api.post(`/api/jobs/${j}/stop`); await L.until(api, j, (x) => x.status === "completed")
  const idx = await pg("st_qa_a1t", "select indexname from pg_indexes where schemaname='public'"), con = await pg("st_qa_a1t", "select conname,contype from pg_constraint where connamespace='public'::regnamespace")
  const def = await pg("st_qa_a1t", "select table_name t,column_name c,column_default d,is_nullable n,is_identity i from information_schema.columns where table_schema='public'")
  let ins = "OK"; try { await pg("st_qa_a1t", "insert into pelanggan(email) values('baru@x.id')") } catch (e: any) { ins = e.message }
  const lg = await L.logs(api, j)
  return { ok: ins === "OK" && idx.length > 2, note: `cascade=${cas}; insert setelah cutover: ${ins}; index=${idx.map((x: any) => x.indexname)}; constraint=${con.map((x: any) => x.contype + ":" + x.conname)}; default=${JSON.stringify(def.filter((x: any) => x.d || x.i === "YES"))}; warnDraft=${JSON.stringify(plan.warnings ?? null)?.slice(0, 200)}; log menyebut sequence/index/fk=${lg.filter((x: string) => /sequence|index|foreign|kunci asing/i.test(x))}` }
})
await kasus("A2-cutover-my", async () => {
  await pair("st_qa_a2", "st_qa_a2t", "mysql", "mysql")
  await my("st_qa_a2", `create table t(id int auto_increment primary key, email varchar(100) not null, st varchar(9) not null default 'x', upd timestamp default current_timestamp on update current_timestamp, unique key uq(email), key ix(st)); insert into t(email) values('a'),('b'),('c')`)
  const a = await L.conn(api, "mysql", "st_qa_a2"), b = await L.conn(api, "mysql", "st_qa_a2t")
  const j = await L.job(api, await L.pipe(api, a, b, ["st_qa_a2.t"]), "snapshot"); const d = await L.done(api, j)
  const ddl = (await my("st_qa_a2t", "show create table t"))[0]["Create Table"]
  let ins = "OK"; try { await my("st_qa_a2t", "insert into t(email) values('d')") } catch (e: any) { ins = e.message }
  return { ok: d.status === "completed" && ins === "OK", note: `insert baru: ${ins}; ddl=${ddl.replace(/\s+/g, " ")}` }
})
await kasus("A3-mysql-fk-cascade-cdc", async () => {
  await pair("st_qa_a3", "st_qa_a3t", "mysql", "postgresql")
  await my("st_qa_a3", `create table induk(id int primary key, n varchar(9)); create table anak(id int primary key, induk_id int, foreign key(induk_id) references induk(id) on delete cascade);
   create table anak2(id int primary key, induk_id int null, foreign key(induk_id) references induk(id) on delete set null on update cascade); insert into induk values(1,'a'),(2,'b'),(3,'c'); insert into anak values(10,1),(11,1),(20,2),(30,3); insert into anak2 values(10,1),(20,2),(30,3)`)
  const a = await L.conn(api, "mysql", "st_qa_a3"), b = await L.conn(api, "postgresql", "st_qa_a3t"), T = ["st_qa_a3.induk", "st_qa_a3.anak", "st_qa_a3.anak2"]
  const pre = await api.post(`/api/connections/${a}/prerequisites`, { tables: T, cdc: true })
  const j = await L.job(api, await L.pipe(api, a, b, T), "snapshot_cdc"); await L.streaming(api, j)
  await my("st_qa_a3", "delete from induk where id=1; update induk set id=22 where id=2"); await sleep(8000)
  const src = [await my("st_qa_a3", "select * from anak order by id"), await my("st_qa_a3", "select * from anak2 order by id")]
  const sch = (await pg("st_qa_a3t", "select table_schema s from information_schema.tables where table_name='anak'"))[0].s
  const dst = [await pg("st_qa_a3t", `select * from ${sch}.anak order by id`), await pg("st_qa_a3t", `select * from ${sch}.anak2 order by id`)]
  const ok = JSON.stringify(src) === JSON.stringify(dst); const lj = await L.get(api, j)
  const warn = [...(pre.checks ?? pre.items ?? [])].filter((x: any) => /cascade|foreign/i.test(JSON.stringify(x)))
  await api.post(`/api/jobs/${j}/cancel`)
  return { ok, note: `sumber=${JSON.stringify(src)} target=${JSON.stringify(dst)}; status=${lj.status} lag=${lj.lagMs}; peringatan prasyarat=${warn.length}; log=${(await L.logs(api, j)).filter((x: string) => /cascade|foreign/i.test(x)).length}` }
})
await kasus("A4-pg-partisi-cdc", async () => {
  await pair("st_qa_a4", "st_qa_a4t", "postgresql", "postgresql")
  await pg("st_qa_a4", `create table trx(id int, tgl date, v int, primary key(id,tgl)) partition by range(tgl); create table trx_1 partition of trx for values from ('2026-01-01') to ('2026-07-01'); create table trx_2 partition of trx for values from ('2026-07-01') to ('2027-01-01'); insert into trx select g, date '2026-01-01'+g%360, g from generate_series(1,3000) g`)
  const a = await L.conn(api, "postgresql", "st_qa_a4"), b = await L.conn(api, "postgresql", "st_qa_a4t")
  const sc = await api.get(`/api/connections/${a}/schema`); const keys = (sc.schema?.tables ?? sc.tables).map((t: any) => t.key)
  if (!keys.includes("public.trx")) return { ok: false, note: `tabel induk partisi tidak terdaftar: ${keys}` }
  const j = await L.job(api, await L.pipe(api, a, b, ["public.trx"]), "snapshot_cdc"); await L.streaming(api, j)
  await pg("st_qa_a4", "update trx set v=-1 where id<=10; insert into trx values(9001,'2026-03-03',1),(9002,'2026-09-09',2); update trx set tgl='2026-12-30' where id=9001; delete from trx where id=50")
  await pg("st_qa_a4", "create table trx_3 partition of trx for values from ('2027-01-01') to ('2027-07-01'); insert into trx values(9003,'2027-02-02',3)")
  const q = "select md5(string_agg(t::text,'|' order by id,tgl)) h,count(*)::int n from trx t"
  const src = (await pg("st_qa_a4", q))[0]; const ok = await L.eventually(async () => (await pg("st_qa_a4t", q))[0].h === src.h)
  const dst = (await pg("st_qa_a4t", q))[0]; const jj = await L.get(api, j); await api.post(`/api/jobs/${j}/cancel`)
  return { ok, note: `keys=${keys}; src n=${src.n} dst n=${dst.n} status=${jj.status} err=${jj.error}` }
})
await kasus("A5-pg-tipe-khusus", async () => {
  await pair("st_qa_a5", "st_qa_a5t", "postgresql", "postgresql")
  await pg("st_qa_a5", `create type mood as enum('ok','sad'); create domain pos as int check(value>0);
   create table k(id int primary key, e mood, d pos, arr int[], tarr text[], j jsonb, js json, u uuid, ip inet, cid cidr, mac macaddr, iv interval, r int4range, tr tstzrange, m money, b bit(5), vb varbit, x xml, ts timestamptz, t time, tz timetz, dt date, num numeric, bt bytea, pt point, tsv tsvector, f8 float8, f4 float4, g int generated always as (id*2) stored, ch char(5));
   insert into k(id,e,d,arr,tarr,j,js,u,ip,cid,mac,iv,r,tr,m,b,vb,x,ts,t,tz,dt,num,bt,pt,tsv,f8,f4,ch) values
   (1,'ok',5,'{1,NULL,3}','{"a,b","c\\"d",NULL,""}','{"a":12345678901234567890,"z":1.10}','{"b":1, "a":2, "a":3}','a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11','10.0.0.1/8','10.0.0.0/8','08:00:2b:01:02:03','1 year 2 mons 3 days 04:05:06.789','[1,10)','[2026-01-01,2026-02-01)','12.34',B'10101',B'101','<a>1</a>','2026-01-01 00:00:00.123456+07','23:59:59.999999','12:00+07','0044-03-15 BC',123456789012345678901234567890.123456789,'\\x00ff','(1.5,2.5)','a:1 b:2',0.1,0.1,'ab'),
   (2,null,null,'{}','{}','null','[]',null,'::1',null,null,'-1 day','empty','(,)','-0.01',B'00000',B'',null,'infinity','24:00:00',null,'infinity','NaN','\\x',null,'','NaN','Infinity',''),
   (3,'sad',1,'{{1,2},{3,4}}','{x}','{"u":"\\u00e9😀"}','{}',null,null,null,null,'0','(1,)',null,null,null,null,null,'-infinity','00:00',null,'9999-12-31',-0.000000000001,null,null,null,'-0','1e-40','abcde')`)
  const a = await L.conn(api, "postgresql", "st_qa_a5"), b = await L.conn(api, "postgresql", "st_qa_a5t")
  const j = await L.job(api, await L.pipe(api, a, b, ["public.k"]), "snapshot_cdc"); await L.streaming(api, j).catch(() => {})
  await pg("st_qa_a5", "insert into k(id,e,d,arr,tarr,j,js,u,ip,cid,mac,iv,r,tr,m,b,vb,x,ts,t,tz,dt,num,bt,pt,tsv,f8,f4,ch) select id+10,e,d,arr,tarr,j,js,u,ip,cid,mac,iv,r,tr,m,b,vb,x,ts,t,tz,dt,num,bt,pt,tsv,f8,f4,ch from k"); await sleep(6000)
  const q = "select to_jsonb(k) r from (select * from k order by id) k"
  const cols = (await pg("st_qa_a5", "select column_name c from information_schema.columns where table_name='k'")).map((x: any) => x.c)
  const sel = (c: string) => `select id, ${c}::text v from k order by id`
  const diff: string[] = []
  for (const c of cols) { try { const x = await pg("st_qa_a5", sel(c)), y = await pg("st_qa_a5t", sel(c)); const m = new Map(y.map((r: any) => [r.id, r.v])); for (const r of x) if (m.get(r.id) !== r.v) diff.push(`${c}#${r.id}: ${r.v} → ${m.has(r.id) ? m.get(r.id) : "<hilang>"}`) } catch (e: any) { diff.push(`${c}: ${e.message}`) } }
  const jj = await L.get(api, j); const ee = await L.errs(api, j); if (jj.status === "running") await api.post(`/api/jobs/${j}/cancel`)
  return { ok: !diff.length, note: `status=${jj.status} ${jj.error ?? ""} beda=${diff.length}: ${diff.slice(0, 40).join(" ; ")}; errRec=${JSON.stringify(ee).slice(0, 500)}` }
})
await s.stop(); process.exit(0)
