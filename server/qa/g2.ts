import net from "node:net"
import { execSync } from "node:child_process"
import * as L from "./lib.js"
const { pg, my, sleep } = L
const prox = (port: number, to: number) => net.createServer((c) => { const u = net.connect(to, "127.0.0.1"); c.pipe(u); u.pipe(c); c.on("error", () => u.destroy()); u.on("error", () => c.destroy()); c.on("close", () => u.destroy()) }).listen(port, "127.0.0.1")
prox(25432, 5432); prox(25433, 5432); prox(23306, 3306)
const drop = (port: number) => { const o = execSync(`lsof -nP -iTCP:${port} -sTCP:ESTABLISHED -Fn | grep '^n' | sed 's/^n//'`).toString(); const sp = new Set([...o.matchAll(/127\.0\.0\.1:(\d+)->127\.0\.0\.1:(\d+)/g)].flatMap((m) => [m[1], m[2]]).filter((x) => Number(x) !== port)); for (const x of sp) execSync(`iptables -A INPUT -p tcp --dport ${port} --sport ${x} -j DROP; iptables -A INPUT -p tcp --sport ${port} --dport ${x} -j DROP`); return sp.size }
for (const [n, sp, tp, my_] of [["gs", 25432, 0, 0], ["gt", 0, 25433, 0], ["gy", 23306, 0, 1]] as const) {
  if (process.env.K && !process.env.K.split(",").includes(n)) continue
  await L.recreatePgDb("st_qa_meta_4317"); const { s, api } = await L.boot(4317); const c = `create table t(id int primary key, v int); insert into t values(1,1),(2,2)`
  if (my_) { await L.recreateMyDb(`st_qa_${n}`); await my(`st_qa_${n}`, c) } else { await L.recreatePgDb(`st_qa_${n}`); await pg(`st_qa_${n}`, c) } await L.recreatePgDb(`st_qa_${n}t`)
  const a = my_ ? await L.conn(api, "mysql", `st_qa_${n}`, { port: sp }) : await L.conn(api, "postgresql", `st_qa_${n}`, sp ? { port: sp } : {}), b = await L.conn(api, "postgresql", `st_qa_${n}t`, tp ? { port: tp } : {}); const j = await L.job(api, await L.pipe(api, a, b, [my_ ? `st_qa_${n}.t` : "public.t"]), "snapshot_cdc"); await L.streaming(api, j); await sleep(2000)
  const k = drop((sp || tp) as number); const t0 = Date.now(); my_ ? await my(`st_qa_${n}`, "update t set v=-v") : await pg(`st_qa_${n}`, "update t set v=-v"); let r = "tidak pulih 150 dtk"
  while (Date.now() - t0 < 150000) { if (!(await fetch(s.base + "/api/health").then((x) => x.ok).catch(() => false))) { r = "PROSES MATI"; break } const S = (await pg(`st_qa_${n}t`, "select table_schema s from information_schema.tables where table_name='t'"))[0].s; if ((await pg(`st_qa_${n}t`, `select sum(v)::int s from ${S}.t`))[0].s < 0) { r = "pulih"; break } await sleep(500) }
  console.log(`== ${n}: koneksi dibuang=${k} hasil=${r} setelah ${((Date.now() - t0) / 1000).toFixed(0)} dtk\n` + s.logs().slice(-1500)); if (r !== "PROSES MATI") console.log((await L.logs(api, j)).slice(0, 5)); execSync("iptables -F INPUT"); await s.stop().catch(() => {}) }
process.exit(0)
