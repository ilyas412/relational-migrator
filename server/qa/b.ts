import * as L from "./lib.js"
const { pg, my, kasus, sleep } = L
const { s, api } = await L.boot(4312)
await kasus("B1-partisi-detail", async () => {
  await L.recreatePgDb("st_qa_a4"); await L.recreatePgDb("st_qa_a4t")
  await pg("st_qa_a4", `create table trx(id int, tgl date, v int, primary key(id,tgl)) partition by range(tgl); create table trx_1 partition of trx for values from ('2026-01-01') to ('2027-01-01'); insert into trx select g, date '2026-01-01'+g%360, g from generate_series(1,100) g`)
  const a = await L.conn(api, "postgresql", "st_qa_a4"), b = await L.conn(api, "postgresql", "st_qa_a4t")
  const pre = await api.post(`/api/connections/${a}/prerequisites`, { tables: ["public.trx"], cdc: true })
  const j = await L.job(api, await L.pipe(api, a, b, ["public.trx"]), "snapshot_cdc"); await L.streaming(api, j); await sleep(1500)
  await pg("st_qa_a4", "update trx set v=-1 where id<=10; insert into trx values(9001,'2026-03-03',1); delete from trx where id=50"); await sleep(8000)
  const pub = await pg("st_qa_a4", "select pubname,pubviaroot from pg_publication"), pt = await pg("st_qa_a4", "select * from pg_publication_tables")
  const d = await pg("st_qa_a4t", "select count(*)::int n, count(*) filter (where v=-1)::int u from trx"); const jj = await L.get(api, j)
  let val: any = await api.post(`/api/jobs/${j}/validations`, { mode: "full" }); await sleep(3000); const v = await api.get(`/api/jobs/${j}/validations`)
  const lg = await L.logs(api, j); await api.post(`/api/jobs/${j}/cancel`)
  return { ok: d[0].n === 100 && d[0].u === 10, note: `target ${JSON.stringify(d)} (harap n=100,u=10); pub=${JSON.stringify(pub)} tabel=${JSON.stringify(pt).slice(0, 200)}; status=${jj.status} lag=${jj.lagMs} openErr=${jj.openErrors}; prasyarat=${JSON.stringify(pre).slice(0, 700)}; validasi=${JSON.stringify(v).slice(0, 300)}; log=${JSON.stringify(lg.slice(0, 12))}` }
})
await kasus("B2-tipe-satu-satu", async () => {
  const vals: [string, string, string[]][] = [["e", "mood", ["'ok'"]], ["d", "pos", ["5"]], ["arr", "int[]", ["'{1,NULL,3}'", "'{}'", "'{{1,2},{3,4}}'"]], ["tarr", "text[]", [`'{"a,b",NULL,""}'`]], ["j", "jsonb", [`'{"a":12345678901234567890,"z":1.10}'`, "'null'"]], ["js", "json", [`'{"b":1, "a":2, "a":3}'`, "'[]'"]], ["u", "uuid", ["'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'"]], ["ip", "inet", ["'10.0.0.1/8'", "'::1'"]], ["cid", "cidr", ["'10.0.0.0/8'"]], ["mac", "macaddr", ["'08:00:2b:01:02:03'"]], ["iv", "interval", ["'1 year 2 mons 3 days 04:05:06.789'", "'-1 day'"]], ["r", "int4range", ["'[1,10)'", "'empty'"]], ["tr", "tstzrange", ["'[2026-01-01,2026-02-01)'"]], ["m", "money", ["'12.34'", "'-0.01'"]], ["b", "bit(5)", ["B'10101'"]], ["vb", "varbit", ["B'101'", "B''"]], ["x", "xml", ["'<a>1</a>'"]], ["ts", "timestamptz", ["'2026-01-01 00:00:00.123456+07'", "'infinity'"]], ["tsn", "timestamp", ["'2026-03-29 02:30:00.000001'", "'-infinity'", "'20000-01-01'"]], ["t", "time", ["'23:59:59.999999'", "'24:00:00'"]], ["tz", "timetz", ["'12:00+07'"]], ["dt", "date", ["'0044-03-15 BC'", "'infinity'"]], ["num", "numeric", ["123456789012345678901234567890.123456789", "'NaN'", "'Infinity'", "1.50"]], ["bt", "bytea", ["'\\x00ff'", "'\\x'"]], ["pt", "point", ["'(1.5,2.5)'"]], ["tsv", "tsvector", ["'a:1 b:2'"]], ["f8", "float8", ["0.1", "'NaN'", "'-0'", "1e308", "5e-324"]], ["f4", "float4", ["0.1", "'Infinity'"]], ["ch", "char(5)", ["'ab'"]], ["hs", "oid", ["4294967295"]], ["nm", "varchar", ["''", "E'\\t\\n\\\\N'", "'é😀'"]]]
  await L.recreatePgDb("st_qa_b2"); await L.recreatePgDb("st_qa_b2t")
  await pg("st_qa_b2", "create type mood as enum('ok','sad'); create domain pos as int check(value>0); create table g(id int primary key, a int, g int generated always as (a*2) stored); insert into g(id,a) values(1,1)")
  for (const [n, t, v] of vals) { await pg("st_qa_b2", `create table t_${n}(id int primary key, v ${t})`); for (let i = 0; i < v.length; i++) await pg("st_qa_b2", `insert into t_${n} values(${i + 1}, ${v[i]})`) }
  const T = ["public.g", ...vals.map((x) => `public.t_${x[0]}`)]
  const a = await L.conn(api, "postgresql", "st_qa_b2"), b = await L.conn(api, "postgresql", "st_qa_b2t")
  const j = await L.job(api, await L.pipe(api, a, b, T), "snapshot_cdc"); await L.streaming(api, j); await sleep(1500)
  { const q=await L.get(api,j); console.log("STAT",q.status,q.error) }
  await pg("st_qa_b2", "insert into g(id,a) values(11,5); update g set a=7 where id=1;" + vals.map((x) => `insert into t_${x[0]} select id+10, v from t_${x[0]}`).join(";")); await sleep(8000)
  const bad: string[] = []
  for (const [n, t] of vals) { const x = await pg("st_qa_b2", `select id,v::text v from t_${n} order by id`), y = await pg("st_qa_b2t", `select id,v::text v from t_${n}`); const m = new Map(y.map((r: any) => [r.id, r.v])); const ty = (await pg("st_qa_b2t", `select format_type(atttypid,atttypmod) f from pg_attribute where attrelid='t_${n}'::regclass and attname='v'`))[0].f
    for (const r of x) if (m.get(r.id) !== r.v) bad.push(`${t}[→${ty}] #${r.id} ${JSON.stringify(r.v)} → ${m.has(r.id) ? JSON.stringify(m.get(r.id)) : "HILANG"}`) }
  const g = [await pg("st_qa_b2", "select * from g order by id"), await pg("st_qa_b2t", "select * from g order by id")]
  const ee = await L.errs(api, j); await api.post(`/api/jobs/${j}/cancel`)
  return { ok: !bad.length && JSON.stringify(g[0]) === JSON.stringify(g[1]), note: `\n  ` + bad.join("\n  ") + `\n  generated: ${JSON.stringify(g)}\n  errRec: ${ee.map?.((e: any) => `${e.table_key ?? e.tableKey} ${e.stage} ${e.op}: ${e.message ?? e.error}`).join("\n    ")}` }
})
await kasus("B3-mysql-fk-cascade-cdc", async () => {
  await L.recreateMyDb("st_qa_a3"); await L.recreatePgDb("st_qa_a3t")
  await my("st_qa_a3", `create table induk(id int primary key, n varchar(9)); create table anak(id int primary key, induk_id int, foreign key(induk_id) references induk(id) on delete cascade);
   create table anak2(id int primary key, induk_id int null, foreign key(induk_id) references induk(id) on delete set null); insert into induk values(1,'a'),(2,'b'),(3,'c'); insert into anak values(10,1),(11,1),(20,2),(30,3); insert into anak2 values(10,1),(20,2),(30,3)`)
  const a = await L.conn(api, "mysql", "st_qa_a3"), b = await L.conn(api, "postgresql", "st_qa_a3t"), T = ["st_qa_a3.induk", "st_qa_a3.anak", "st_qa_a3.anak2"]
  const pre = await api.post(`/api/connections/${a}/prerequisites`, { tables: T, cdc: true })
  const j = await L.job(api, await L.pipe(api, a, b, T), "snapshot_cdc"); await L.streaming(api, j); await sleep(1500)
  await my("st_qa_a3", "delete from induk where id=1"); await sleep(8000)
  const src = [await my("st_qa_a3", "select * from anak order by id"), await my("st_qa_a3", "select * from anak2 order by id")]
  const sch = (await pg("st_qa_a3t", "select table_schema s from information_schema.tables where table_name='anak'"))[0].s
  const dst = [await pg("st_qa_a3t", `select * from ${sch}.anak order by id`), await pg("st_qa_a3t", `select * from ${sch}.anak2 order by id`)], ind = await pg("st_qa_a3t", `select * from ${sch}.induk order by id`)
  const lj = await L.get(api, j); const lg = await L.logs(api, j); await api.post(`/api/jobs/${j}/cancel`)
  return { ok: JSON.stringify(src) === JSON.stringify(dst), note: `induk target=${JSON.stringify(ind)}\n  sumber=${JSON.stringify(src)}\n  target=${JSON.stringify(dst)}\n  status=${lj.status} openErr=${lj.openErrors}; prasyarat=${JSON.stringify(pre).slice(0, 900)}; log=${JSON.stringify(lg.filter((x: string) => !/^info/.test(x)))}` }
})
await s.stop(); process.exit(0)
