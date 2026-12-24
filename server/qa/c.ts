import * as L from "./lib.js"
const { pg, my, kasus, sleep } = L
const { s, api } = await L.boot(4313)
type D = "postgresql" | "mysql"
const mk = async (n: string, sa: D, sb: D) => { for (const [d, k] of [[`st_qa_${n}`, sa], [`st_qa_${n}t`, sb]] as const) k === "mysql" ? await L.recreateMyDb(d) : await L.recreatePgDb(d); return [await L.conn(api, sa, `st_qa_${n}`), await L.conn(api, sb, `st_qa_${n}t`)] }
async function val(j: string, mode: string) { const r = await api.post(`/api/jobs/${j}/validations`, { mode, sampleSize: 1000 }); const id = r.id ?? r.validation?.id ?? r.validationId; for (let i = 0; i < 60; i++) { const v = await api.get(`/api/validations/${id}`); const x = v.validation ?? v; if (x.status !== "running") return x; await sleep(300) } }
const sch = async (db: string, t: string) => (await pg(db, `select table_schema s from information_schema.tables where table_name='${t}'`))[0]?.s
await kasus("C1-validator-mutasi", async () => {
  const [a, b] = await mk("c1", "postgresql", "postgresql")
  await pg("st_qa_c1", `create table t(id int primary key, n numeric(20,6), x text, f float8, ts timestamptz, j jsonb, b bytea, bo bool); insert into t select g, g+0.123456, 'teks '||g, g/3.0, '2026-01-01'::timestamptz+g*interval '1 microsecond', jsonb_build_object('id', 9007199254740993+g), decode(md5(g::text),'hex'), g%2=0 from generate_series(1,3000) g`)
  const j = await L.job(api, await L.pipe(api, a, b, ["public.t"]), "snapshot"); await L.done(api, j)
  const T = "st_qa_c1t", out: string[] = []; const base = await val(j, "full")
  out.push(`awal: ${base.status}; json sumber=${JSON.stringify((await pg("st_qa_c1", "select j::text from t where id=1"))[0].j)} target=${JSON.stringify((await pg(T, "select j::text from t where id=1"))[0].j)}`)
  const beda = Number((await pg(T, "select count(*) n from t where j is distinct from jsonb_build_object('id', 9007199254740993+id)"))[0].n); out.push(`baris JSON rusak=${beda}, validasi full=${base.status}`)
  const mut: [string, string, string][] = [["numeric mikro", "update t set n=n+0.000001 where id=2500", "update t set n=n-0.000001 where id=2500"], ["teks 1 huruf", "update t set x=x||' ' where id=2500", "update t set x=rtrim(x) where id=2500"], ["float ulp", "update t set f=f*1.0000000000000004 where id=2500", "update t set f=2500/3.0 where id=2500"], ["ts 1us", "update t set ts=ts+interval '1 microsecond' where id=2500", "update t set ts=ts-interval '1 microsecond' where id=2500"], ["bytea", "update t set b='\\x00' where id=2500", "update t set b=decode(md5('2500'),'hex') where id=2500"], ["bool null", "update t set bo=null where id=2500", "update t set bo=true where id=2500"], ["swap hapus+tambah", "update t set id=99999 where id=2500", "update t set id=2500 where id=99999"]]
  let ok = beda === 0
  for (const [n, m, u] of mut) { await pg(T, m); const f = (await val(j, "full")).status, sa = (await val(j, "sample")).status, c = (await val(j, "count")).status; out.push(`${n}: full=${f} sample=${sa} count=${c}`); if (f !== "failed") ok = false; await pg(T, u) }
  return { ok, note: "\n  " + out.join("\n  ") }
})
await kasus("C2-filter-validasi-dan-cdc", async () => {
  const [a, b] = await mk("c2", "postgresql", "postgresql")
  await pg("st_qa_c2", "create table t(id int primary key, st text, v int); insert into t select g, case when g%10=0 then 'batal' else 'ok' end, g from generate_series(1,1000) g")
  const j = await L.job(api, await L.pipe(api, a, b, ["public.t"], (d) => (d.tables[0].processors = [{ id: "f", kind: "filter", expression: "st != 'batal'" }])), "snapshot_cdc"); await L.streaming(api, j); await sleep(1500)
  await pg("st_qa_c2", "update t set st='batal' where id=1; update t set st='ok' where id=10; update t set v=v+1 where id=20; insert into t values(2001,'batal',1),(2002,'ok',1); delete from t where id=3; update t set id=3001 where id=4; update t set id=3010,st='batal' where id=5; update t set st=null where id=6"); await sleep(5000)
  const x = await pg("st_qa_c2", "select * from t where st is distinct from 'batal' order by id"), y = await pg("st_qa_c2t", "select * from t order by id")
  const eq = JSON.stringify(x) === JSON.stringify(y); const miss = x.filter((r: any) => !y.find((q: any) => q.id === r.id)).map((r: any) => r.id), ex = y.filter((r: any) => !x.find((q: any) => q.id === r.id)).map((r: any) => r.id)
  await api.post(`/api/jobs/${j}/stop`); await L.until(api, j, (q) => q.status === "completed"); const v0 = await val(j, "full")
  await pg("st_qa_c2t", "insert into t values(777777,'ok',1); delete from t where id=100+1"); const v1 = await val(j, "full"); await pg("st_qa_c2t", "insert into t values(101,'ok',101)"); const v2 = await val(j, "full"); await pg("st_qa_c2t", "insert into t values(20,'ok',1)"); const v3 = await val(j, "full")
  return { ok: eq && v1.status === "failed" && v2.status === "failed", note: `cdc filter sama=${eq} hilang=${miss} lebih=${ex}; validasi: bersih=${v0.status}, kurang1+lebih1=${v1.status}, hanya lebih1 (yatim)=${v2.status}, baris yang harusnya tersaring ada=${v3.status}` }
})
const strRows = () => { const w = ["abc", "ABC", "Abc", "áBC", "a b", "a-b", "a_b", "ab", "z", "Z", "é", "e", "E", "ß", "ss", "1", "10", "9", " ", "x ", "x", "I", "ı", "İ", "i", "中", "文", "😀", "😁", "_", "~", "'", '"', "\\", "%"]; const o: string[] = []; for (const p of w) for (const q of w) for (const r of ["", "1", "Q"]) o.push(p + q + r); return [...new Set(o)] }
for (const [sa, sb] of [["postgresql", "postgresql"], ["mysql", "mysql"], ["mysql", "postgresql"], ["postgresql", "mysql"]] as [D, D][])
  await kasus(`C3-kunci-teks-${sa}-${sb}`, async () => {
    const [a, b] = await mk("c3", sa, sb); const rows = strRows(); const lit = (x: string) => "'" + (sa === "mysql" ? x.replace(/\\/g, "\\\\") : x).replace(/'/g, "''") + "'"
    if (sa === "postgresql") await pg("st_qa_c3", `create table k(id varchar(50) primary key, v int); insert into k values ${rows.map((r, i) => `(${lit(r)},${i})`).join(",")}`)
    else await my("st_qa_c3", `create table k(id varchar(50) primary key, v int); insert ignore into k values ${rows.map((r, i) => `(${lit(r)},${i})`).join(",")}`)
    const key = sa === "mysql" ? "st_qa_c3.k" : "public.k"; const j = await L.job(api, await L.pipe(api, a, b, [key]), "snapshot", { batchSize: 7 }); const d = await L.done(api, j)
    const x = sa === "mysql" ? await my("st_qa_c3", "select id,v from k") : await pg("st_qa_c3", "select id,v from k"); const S = sb === "postgresql" ? await sch("st_qa_c3t", "k") : ""
    const y = sb === "mysql" ? await my("st_qa_c3t", "select id,v from k") : await pg("st_qa_c3t", `select id,v from ${S}.k`); const m = new Map(y.map((r: any) => [r.v, r.id])); const bad = (x as any[]).filter((r) => m.get(r.v) !== r.id)
    const v = await val(j, "full")
    return { ok: !bad.length || d.openErrors > 0, note: `sumber=${(x as any[]).length} target=${y.length} salah/hilang=${bad.length} contoh=${JSON.stringify(bad.slice(0, 6))} status=${d.status} openErr=${d.openErrors} err=${d.error} validasi=${v?.status} log=${JSON.stringify((await L.logs(api, j)).filter((q: string) => !/^info/.test(q)).slice(0, 3)).slice(0, 500)}` }
  })
await kasus("C4-kunci-aneh-pg", async () => {
  const [a, b] = await mk("c4", "postgresql", "postgresql")
  await pg("st_qa_c4", `create table u(id uuid primary key, v int); insert into u select md5(g::text)::uuid,g from generate_series(1,3000) g; create table d(k numeric(20,5), t timestamptz, v int, primary key(k,t)); insert into d select (g-1500)/7.0, '2026-01-01'::timestamptz + g%13*interval '1 microsecond', g from generate_series(1,3000) g;
   create table nk(a int, c text, v int, unique(a,c)); insert into nk select case when g%5=0 then null else g end, case when g%7=0 then null else 'c'||g end, g from generate_series(1,3000) g; create table neg(id bigint primary key, v int); insert into neg select (g-1500)*6000000000000000, g from generate_series(1,3000) g; create table bk(id bytea primary key, v int); insert into bk select decode(md5(g::text),'hex'),g from generate_series(1,3000) g; create table fk(id float8 primary key, v int); insert into fk select g/7.0,g from generate_series(1,3000) g`)
  const T = ["u", "d", "nk", "neg", "bk", "fk"]; const id = await L.pipe(api, a, b, T.map((x) => "public." + x), (d) => { for (const t of d.tables) console.log("   identity", t.source, JSON.stringify(t.identity)) }); const j = await L.job(api, id, "snapshot", { batchSize: 37, readersPerTable: 4 }); const d = await L.done(api, j); const o: string[] = []; let ok = true
  for (const t of T) { const q = `select md5(string_agg(x::text,'|' order by v)) h, count(*)::int n from ${t} x`; const p = (await pg("st_qa_c4", q))[0], r = (await pg("st_qa_c4t", q))[0]; const e = p.h === r.h; ok &&= e; o.push(`${t}: ${p.n}/${r.n} ${e ? "sama" : "BEDA"}`) }
  return { ok, note: `${d.status} ${o.join(", ")} err=${JSON.stringify(d.error)}` }
})
await kasus("C5-tanpa-pk-duplikat-cdc", async () => {
  const [a, b] = await mk("c5", "postgresql", "postgresql"); await pg("st_qa_c5", "create table l(a int, b text); alter table l replica identity full; insert into l select g%10,'x' from generate_series(1,100) g")
  const j = await L.job(api, await L.pipe(api, a, b, ["public.l"], (d) => console.log("   strategi:", JSON.stringify(d.tables[0].identity))), "snapshot_cdc"); await L.streaming(api, j); await sleep(1500)
  const n0 = (await pg("st_qa_c5t", "select count(*)::int n from l"))[0].n
  await pg("st_qa_c5", "insert into l values(1,'x'),(1,'x'); delete from l where ctid=(select ctid from l where a=2 limit 1); update l set b='y' where ctid=(select ctid from l where a=3 limit 1)"); await sleep(5000)
  const q = "select a,b,count(*)::int n from l group by 1,2 order by 1,2"; const x = await pg("st_qa_c5", q), y = await pg("st_qa_c5t", q); const jj = await L.get(api, j); const pre = (await L.logs(api, j)).filter((z: string) => !/^info/.test(z)); await api.post(`/api/jobs/${j}/cancel`)
  return { ok: JSON.stringify(x) === JSON.stringify(y), note: `snapshot 100→${n0}; sumber=${JSON.stringify(x).slice(0, 300)} target=${JSON.stringify(y).slice(0, 300)} status=${jj.status} log=${JSON.stringify(pre).slice(0, 400)}` }
})
await kasus("C6-snapshot-ulang-baris-terhapus", async () => {
  const [a, b] = await mk("c6", "postgresql", "postgresql"); await pg("st_qa_c6", "create table t(id int primary key, v int); insert into t select g,g from generate_series(1,100) g")
  const j = await L.job(api, await L.pipe(api, a, b, ["public.t"]), "snapshot", { autoValidate: "count" }); await L.done(api, j); await pg("st_qa_c6", "delete from t where id<=20; update t set v=0 where id=50")
  await api.post(`/api/jobs/${j}/start`); await sleep(1500); const d = await L.done(api, j); await sleep(1500); const n = (await pg("st_qa_c6t", "select count(*)::int n from t"))[0].n; const v = await api.get(`/api/jobs/${j}/validations`)
  return { ok: n === 80, note: `sumber=80 target=${n} status=${d.status} validasi=${v.validations.map((x: any) => x.status)} log=${JSON.stringify((await L.logs(api, j)).filter((z: string) => !/^info/.test(z)))}` }
})
await kasus("C7-sumber-sama-target", async () => {
  await L.recreatePgDb("st_qa_c7"); await pg("st_qa_c7", "create table t(id int primary key, v int); insert into t select g,g from generate_series(1,100) g"); const a = await L.conn(api, "postgresql", "st_qa_c7"), b = await L.conn(api, "postgresql", "st_qa_c7"); const o: string[] = []; let ok = true
  for (const act of ["create", "truncate", "recreate"]) { let m = ""; try { const j = await L.job(api, await L.pipe(api, a, b, ["public.t"], (d) => (d.tables[0].targetAction = act)), "snapshot"); const d = await L.done(api, j); m = d.status + " " + (d.error ?? "") } catch (e: any) { m = "ditolak: " + e.message.slice(0, 250) } const n = (await pg("st_qa_c7", "select count(*)::int n from t").catch(() => [{ n: "TABEL HILANG" }]))[0].n; o.push(`${act}: ${m} → sumber kini ${n}`); if (n !== 100) { ok = false; await pg("st_qa_c7", "drop table if exists t; create table t(id int primary key, v int); insert into t select g,g from generate_series(1,100) g") } }
  return { ok, note: "\n  " + o.join("\n  ") }
})
await s.stop(); process.exit(0)
