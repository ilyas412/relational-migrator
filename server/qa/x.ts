// Uji independen lintas mesin (PostgreSQL, MySQL, SQL Server, Oracle, MongoDB). Data dibaca kembali dengan driver
// masing-masing dan dibandingkan di sini, tidak hanya mengandalkan validator aplikasi.
//   cd server && npx tsx qa/x.ts sql-ora ora-sql ...      (pg my sql ora mg)
// Kredensial: QA_PG_*/QA_MY_*, SQLSERVER_*_URL dan ORACLE_*_URL (server/.env), ~/mongo-rm.uri. Tidak dicetak.
import { existsSync, readFileSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"

if (existsSync(".env")) process.loadEnvFile(".env")
const L = await import("./lib.js")
const env = process.env
const pick = (o: Record<string, unknown>, p: string) => {
  for (const [k, v] of [["host", env[`${p}_HOST`]], ["port", env[`${p}_PORT`]], ["user", env[`${p}_USER`]], ["password", env[`${p}_PASSWORD`]]] as const)
    if (v !== undefined) o[k] = k === "port" ? Number(v) : v
}
pick(L.PG, "QA_PG")
pick(L.MY, "QA_MY")
const { sleep, kasus } = L

type E = "pg" | "my" | "sql" | "ora" | "mg"
type Kind = "int" | "str" | "dec" | "ts" | "bin"
type Row = Record<string, any>
const FIELDS: Record<string, Kind> = { id: "int", name: "str", note: "str", amt: "dec", big: "int", ts: "ts", bin: "bin", long: "str", kode: "str", p_id: "int", v: "int" }
const COLS: Record<string, string[]> = { t: ["id", "name", "note", "amt", "big", "ts", "bin", "long"], p: ["id", "kode"], c: ["id", "p_id", "v"], s: ["id", "v"] }
const TABLES = ["t", "p", "c", "s"]

/** Where a logical table ended up: physical name and logical field → physical column. */
interface Loc { ns?: string; name: string; col: Record<string, string> }
interface Side {
  e: E
  key(t: string): string
  ns: string
  src: Record<string, Loc>
  /** app connection body */
  conf: Record<string, any>
  insert(t: string, rows: Row[]): Op
  update(t: string, id: number, set: Row): Op
  del(t: string, id: number): Op
  run(ops: Op[]): Promise<void>
  raw(sql: string): Promise<any[]>
  read(t: string, loc: Loc): Promise<Row[]>
  drop(): Promise<void>
}
type Op = any

const Q: Record<Exclude<E, "mg">, (s: string) => string> = {
  pg: (s) => `"${s}"`,
  my: (s) => `\`${s}\``,
  sql: (s) => `[${s}]`,
  ora: (s) => `"${s}"`,
}
const esc = (s: string) => s.replace(/'/g, "''")
function lit(e: E, kind: Kind, v: any): string {
  if (v === null || v === undefined) return "NULL"
  if (typeof v === "object" && "long" in v) {
    const n = v.long as number
    return e === "sql" ? `REPLICATE(CAST(N'y' AS nvarchar(max)), ${n})` : e === "ora" ? `RPAD(TO_CLOB('y'), ${n}, 'y')` : `repeat('y', ${n})`
  }
  if (kind === "int" || kind === "dec") return String(v)
  if (kind === "bin") return e === "pg" ? `'\\x${v}'::bytea` : e === "my" ? `X'${v}'` : e === "sql" ? `0x${v}` : `HEXTORAW('${v}')`
  if (kind === "ts") return e === "sql" ? `CAST('${v}' AS datetime2(6))` : e === "my" ? `'${v}'` : `TIMESTAMP '${v}'`
  if (e === "my") return `'${esc(String(v)).replace(/\\/g, "\\\\")}'`
  return `${e === "sql" ? "N" : ""}'${esc(String(v))}'`
}

function sel(e: Exclude<E, "mg">, kind: Kind, c: string): string {
  if (kind === "int") return e === "pg" ? `${c}::text` : e === "my" ? `CAST(${c} AS CHAR)` : e === "sql" ? `CONVERT(varchar(40), ${c})` : `TO_CHAR(${c})`
  if (kind === "dec") return e === "pg" ? `${c}::text` : e === "my" ? `CAST(${c} AS CHAR)` : e === "sql" ? `CONVERT(varchar(60), ${c})` : `TO_CHAR(${c}, 'FM99999999999999999990.0999999999')`
  if (kind === "ts") return e === "pg" ? `to_char(${c}, 'YYYY-MM-DD HH24:MI:SS.US')` : e === "my" ? `DATE_FORMAT(${c}, '%Y-%m-%d %H:%i:%s.%f')` : e === "sql" ? `CONVERT(varchar(34), ${c}, 121)` : `TO_CHAR(${c}, 'YYYY-MM-DD HH24:MI:SS.FF6')`
  if (kind === "bin") return e === "pg" ? `encode(${c}, 'hex')` : e === "my" ? `HEX(${c})` : e === "sql" ? `CONVERT(varchar(max), ${c}, 2)` : `RAWTOHEX(DBMS_LOB.SUBSTR(TO_BLOB(${c}), 2000, 1))`
  return c
}

const createSql: Record<Exclude<E, "mg">, (n: (t: string) => string) => string[]> = {
  pg: (n) => [
    `CREATE TABLE ${n("t")}(id int PRIMARY KEY, name varchar(100), note varchar(200), amt numeric(18,4), big bigint, ts timestamp(6), bin bytea, long text)`,
    `CREATE TABLE ${n("p")}(id int PRIMARY KEY, kode varchar(30) NOT NULL UNIQUE)`,
    `CREATE TABLE ${n("c")}(id int PRIMARY KEY, p_id int NOT NULL REFERENCES ${n("p")}(id), v int)`,
    `CREATE TABLE ${n("s")}(id serial PRIMARY KEY, v int)`,
  ],
  my: (n) => [
    `CREATE TABLE ${n("t")}(id int PRIMARY KEY, name varchar(100), note varchar(200), amt decimal(18,4), big bigint, ts datetime(6), bin varbinary(100), \`long\` longtext)`,
    `CREATE TABLE ${n("p")}(id int PRIMARY KEY, kode varchar(30) NOT NULL UNIQUE)`,
    `CREATE TABLE ${n("c")}(id int PRIMARY KEY, p_id int NOT NULL, v int, FOREIGN KEY (p_id) REFERENCES ${n("p")}(id))`,
    `CREATE TABLE ${n("s")}(id int AUTO_INCREMENT PRIMARY KEY, v int)`,
  ],
  sql: (n) => [
    `CREATE TABLE ${n("t")}(id int NOT NULL PRIMARY KEY, name nvarchar(100), note nvarchar(200), amt decimal(18,4), big bigint, ts datetime2(6), bin varbinary(100), long nvarchar(max))`,
    `CREATE TABLE ${n("p")}(id int NOT NULL PRIMARY KEY, kode nvarchar(30) NOT NULL UNIQUE)`,
    `CREATE TABLE ${n("c")}(id int NOT NULL PRIMARY KEY, p_id int NOT NULL REFERENCES ${n("p")}(id), v int)`,
    `CREATE TABLE ${n("s")}(id int IDENTITY(1,1) PRIMARY KEY, v int)`,
  ],
  ora: (n) => [
    `CREATE TABLE ${n("T")}("ID" NUMBER(10) PRIMARY KEY, "NAME" VARCHAR2(100 CHAR), "NOTE" VARCHAR2(200 CHAR), "AMT" NUMBER(18,4), "BIG" NUMBER(19), "TS" TIMESTAMP(6), "BIN" RAW(100), "LONG_" CLOB)`,
    `CREATE TABLE ${n("P")}("ID" NUMBER(10) PRIMARY KEY, "KODE" VARCHAR2(30 CHAR) NOT NULL UNIQUE)`,
    `CREATE TABLE ${n("C")}("ID" NUMBER(10) PRIMARY KEY, "P_ID" NUMBER(10) NOT NULL REFERENCES ${n("P")}("ID"), "V" NUMBER(10))`,
    `CREATE TABLE ${n("S")}("ID" NUMBER(10) GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, "V" NUMBER(10))`,
  ],
}

async function sqlSide(e: Exclude<E, "mg">, role: "src" | "tgt", tag: string): Promise<Side> {
  const db = `st_qx_${tag}_${role}`
  let conf: Record<string, any>
  let ns: string
  let exec: (s: string[]) => Promise<void>
  let raw: (s: string) => Promise<any[]>
  let drop: () => Promise<void>
  let phys = (t: string) => t
  let extra = async () => {}
  if (e === "pg") {
    await L.dropTestSlots([db]).catch(() => {})
    await L.recreatePgDb(db)
    conf = { type: "postgresql", host: L.PG.host, port: L.PG.port, username: L.PG.user, password: L.PG.password, database: db, options: {} }
    ns = "public"
    const on = <T>(fn: (c: any) => Promise<T>) => L.pgAdmin(async (c) => { await c.query("SET TIME ZONE 'UTC'"); return fn(c) }, db)
    exec = (s) => on(async (c) => { await c.query("BEGIN"); for (const q of s) await c.query(q); await c.query("COMMIT") })
    raw = (s) => on(async (c) => (await c.query(s)).rows)
    drop = async () => { await L.dropTestSlots([db]).catch(() => {}); await L.pgAdmin((c) => c.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`)) }
  } else if (e === "my") {
    await L.recreateMyDb(db)
    conf = { type: "mysql", host: L.MY.host, port: L.MY.port, username: L.MY.user, password: L.MY.password, database: db, options: {} }
    ns = db
    exec = (s) => L.myAdmin(async (c) => { await c.query("START TRANSACTION"); for (const q of s) await c.query(q); await c.query("COMMIT") }, db)
    raw = (s) => L.myAdmin(async (c) => (await c.query(s))[0] as any[], db)
    drop = async () => { await L.myAdmin((c) => c.query(`DROP DATABASE IF EXISTS ${db}`)) }
  } else if (e === "sql") {
    const H = await import("../test/integration/sqlserver-helpers.js")
    const d = `rm_qx_${tag}_${role}`
    const login = `rm_qx_w_${tag}`
    // SQL Server rejects LOB values above 'max text repl size' (default 65536 bytes) in CDC-enabled tables; the test row
    // with 100,000 characters needs the limit lifted on the test instance (a DBA setting, not something the app sets)
    if (role === "src") await H.msAdmin((p) => p.request().query("EXEC sp_configure 'max text repl size', -1; RECONFIGURE"))
    const cfg = role === "src" ? (await H.recreateMsDb(d), H.sqlServerConfig(d)) : (await H.recreateMsDb(d, { cdc: false, targetLogin: login }))!
    conf = { ...cfg }
    ns = "dbo"
    exec = (s) => H.msExec(d, [["SET XACT_ABORT ON", "BEGIN TRAN", ...s, "COMMIT"].join(";\n")])
    raw = (s) => H.msQuery<any>(d, s).then((r) => r ?? [])
    drop = () => H.dropMsDb(d, role === "tgt" ? [login] : [])
    if (role === "src") extra = async () => { for (const t of TABLES) await H.enableTableCdc(d, "dbo", t) }
  } else {
    const H = await import("../test/integration/oracle-helpers.js")
    const schema = `RM_QX_${tag}_${role}`.toUpperCase()
    const owner = await H.recreateOraSchema(schema)
    await H.oraAdmin((c) => c.execute(`GRANT CREATE SEQUENCE TO ${schema}`))
    conf = { ...(role === "src" ? H.oracleConfig({}, { options: { ...H.oracleConfig().options, schemas: [schema] } }) : owner) }
    ns = schema
    phys = (t) => t.toUpperCase()
    exec = (s) => H.oraExec(owner, s)
    raw = async (s) => {
      const { default: oracledb } = await import("oracledb")
      const c = await oracledb.getConnection({ user: owner.username!, password: owner.password!, connectString: `${owner.host}:${owner.port}/${owner.database}` })
      try {
        await c.execute("ALTER SESSION SET TIME_ZONE = 'UTC'")
        const r = await c.execute(s, [], { outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit: true, fetchInfo: {}, fetchTypeHandler: (m: any) => (m.dbTypeName === "CLOB" ? { type: oracledb.STRING } : undefined) } as any)
        return (r.rows ?? []) as any[]
      } finally {
        await c.close()
      }
    }
    drop = () => H.dropOraSchema(schema)
    if (role === "src") extra = async () => { for (const t of TABLES) await H.oraSupplemental(schema, phys(t)) }
  }
  const col = (f: string) => (e === "ora" ? (f === "long" ? "LONG_" : f.toUpperCase()) : f)
  const full = (t: string) => `${Q[e](ns)}.${Q[e](phys(t))}`
  const src = Object.fromEntries(TABLES.map((t) => [t, { ns, name: phys(t), col: Object.fromEntries(COLS[t].map((f) => [f, col(f)])) }]))
  if (role === "src") {
    const statements = createSql[e]((t) => full(t.toLowerCase()))
    for (const s of statements) await exec([s])
    await extra()
  }
  const where = (id: number) => `WHERE ${Q[e](col("id"))} = ${id}`
  return {
    e, ns, conf, src, raw, drop,
    key: (t) => `${ns}.${phys(t)}`,
    insert: (t, rows) => rows.map((r) => {
      const fs = Object.keys(r)
      const ins = `INSERT INTO ${full(t)} (${fs.map((f) => Q[e](col(f))).join(", ")}) VALUES (${fs.map((f) => lit(e, FIELDS[f], r[f])).join(", ")})`
      // identity tables: explicit ids are never given by the tests, the database numbers them
      return ins
    }),
    update: (t, id, set) => [`UPDATE ${full(t)} SET ${Object.keys(set).map((f) => `${Q[e](col(f))} = ${lit(e, FIELDS[f], set[f])}`).join(", ")} ${where(id)}`],
    del: (t, id) => [`DELETE FROM ${full(t)} ${where(id)}`],
    run: (ops) => exec(ops.flat()),
    read: async (t, loc) => {
      const fields = COLS[t].filter((f) => loc.col[f])
      const list = fields.map((f) => `${sel(e, FIELDS[f], Q[e](loc.col[f]))} AS ${Q[e](`f_${f}`)}`).join(", ")
      const rows = await raw(`SELECT ${list} FROM ${Q[e](loc.ns ?? ns)}.${Q[e](loc.name)}`)
      return rows.map((r) => Object.fromEntries(COLS[t].map((f) => [f, r[`f_${f}`] ?? null])))
    },
  }
}

async function mgSide(role: "src" | "tgt", tag: string): Promise<Side> {
  const { MongoClient, Long, Decimal128, Binary } = await import("mongodb")
  const uri = readFileSync(path.join(os.homedir(), "mongo-rm.uri"), "utf8").trim()
  const m = /^(mongodb(?:\+srv)?:\/\/)([^@/]+)@([^/?]*)(.*)$/.exec(uri)!
  const [u, p] = m[2].split(":")
  const db = `rm_qx_${tag}_${role}`
  const client = new MongoClient(uri, { useBigInt64: false, promoteLongs: false })
  await client.connect()
  const d = client.db(db)
  await d.dropDatabase()
  const conf = { type: "mongodb", host: m[3].split(",")[0].split(":")[0], port: 27017, database: db, username: decodeURIComponent(u), password: decodeURIComponent(p ?? ""), options: { uri: m[1] + m[3] + m[4] } }
  const src = Object.fromEntries(TABLES.map((t) => [t, { name: t, col: Object.fromEntries(COLS[t].map((f) => [f, f === "id" ? "_id" : f])) }]))
  const val = (f: string, v: any): any => {
    if (v === null) return null
    if (typeof v === "object" && "long" in v) return "y".repeat(v.long)
    if (FIELDS[f] === "dec") return Decimal128.fromString(String(v))
    if (f === "big") return Long.fromString(String(v))
    if (FIELDS[f] === "ts") return new Date(String(v).replace(" ", "T").slice(0, 23) + "Z")
    if (FIELDS[f] === "bin") return new Binary(Buffer.from(String(v), "hex"))
    return v
  }
  const doc = (r: Row) => Object.fromEntries(Object.entries(r).map(([f, v]) => [f === "id" ? "_id" : f, val(f, v)]))
  let nextS = 0
  if (role === "src") for (const t of TABLES) await d.createCollection(t)
  if (role === "src") await d.collection("p").createIndex({ kode: 1 }, { unique: true })
  const out = (kind: Kind, v: any): string | null => {
    if (v === null || v === undefined) return null
    if (v instanceof Date) return v.toISOString().replace("T", " ").replace("Z", "")
    if (kind === "bin") return Buffer.from(v.buffer ?? v).toString("hex")
    return String(v)
  }
  return {
    e: "mg", ns: db, conf, src,
    key: (t) => `${db}.${t}`,
    insert: (t, rows) => [() => d.collection(t).insertMany(rows.map((r) => doc(t === "s" ? { id: ++nextS, ...r } : r)) as any[])],
    update: (t, id, set) => [
      async () => {
        const { id: newId, ...rest } = set
        if (newId === undefined) return d.collection(t).updateOne({ _id: id as any }, { $set: doc(rest) })
        // MongoDB cannot change _id: a key change is the same document under the new _id, the old one removed
        const old = await d.collection(t).findOne({ _id: id as any })
        if (!old) return
        await d.collection(t).insertOne({ ...old, ...doc(rest), _id: newId as any })
        await d.collection(t).deleteOne({ _id: id as any })
      },
    ],
    del: (t, id) => [() => d.collection(t).deleteOne({ _id: id as any })],
    run: async (ops) => { for (const op of ops.flat()) await op() },
    raw: async () => [],
    read: async (t, loc) => {
      const rows = await client.db(loc.ns ?? db).collection(loc.name).find({}).toArray()
      return rows.map((r: any) => Object.fromEntries(COLS[t].map((f) => [f, out(FIELDS[f], loc.col[f] ? r[loc.col[f]] : null)])))
    },
    drop: async () => { await d.dropDatabase(); await client.close() },
  }
}

const side = (e: E, role: "src" | "tgt", tag: string) => (e === "mg" ? mgSide(role, tag) : sqlSide(e, role, tag))

/** TCP proxy between the app and a database, so that connections can be cut at will. */
async function proxy(host: string, port: number) {
  const socks = new Set<net.Socket>()
  const server = net.createServer((c) => {
    const u = net.connect(port, host)
    for (const s of [c, u]) { socks.add(s); s.on("error", () => {}); s.on("close", () => { socks.delete(s); c.destroy(); u.destroy() }) }
    c.pipe(u)
    u.pipe(c)
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  return {
    port: (server.address() as net.AddressInfo).port,
    cut: () => { const n = socks.size; for (const s of socks) s.destroy(); return n },
    close: () => { for (const s of socks) s.destroy(); server.close() },
  }
}

/** Same representation on both sides: trailing zeros, time zone suffix, Oracle's '' = NULL, MongoDB's milliseconds. */
function norm(rows: Row[], a: E, b: E): string[] {
  const ora = a === "ora" || b === "ora"
  const ms = a === "mg" || b === "mg"
  return rows.map((r) =>
    JSON.stringify(Object.entries(r).map(([f, v]) => {
      if (v === null || v === undefined || (ora && v === "")) return null
      let s = String(v)
      const k = FIELDS[f]
      if (k === "dec") s = s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s
      if (k === "ts") { s = s.replace(/ ?[+-]\d\d:\d\d$/, "").replace("T", " "); const [d, frac = ""] = s.split("."); s = `${d}.${(frac + "000000").slice(0, ms ? 3 : 6)}` }
      if (k === "bin") s = s.toLowerCase()
      return s
    }))
  ).sort()
}

const T0 = "2024-03-01 10:00:00.123456"
const row = (i: number): Row => ({ id: i, name: `baris ${i}`, note: i % 10 === 0 ? null : i % 10 === 1 ? "" : `catatan ${i}`, amt: `${i}.2500`, big: String(9000000000000000 + i), ts: T0, bin: "00ff10", long: `teks ${i}` })
const EDGE: Row[] = [
  { id: -2147483648, name: "Ünïcödé 中文 ꦲꦏ 😀 O'Brien \\ %_ \"x\"", note: "  spasi di ujung  ", amt: "99999999999999.9999", big: "9223372036854775807", ts: "9999-12-31 23:59:59.999999", bin: "deadbeef00", long: { long: 100000 } },
  { id: 2147483647, name: "baris1\nbaris2\ttab", note: "", amt: "-99999999999999.9999", big: "-9223372036854775808", ts: "1753-01-01 00:00:00.000001", bin: null, long: null },
  { id: 0, name: null, note: null, amt: "0.0001", big: "0", ts: null, bin: "00", long: "y" },
]

async function direction(a: E, b: E) {
  const tag = `${a}_${b}`
  const only = process.env.ONLY
  // the case limit scales like converge() does (TEST_SLOW_FACTOR), or a slow convergence ends as a bare timeout without its diff
  const run = (name: string, fn: () => Promise<{ ok: boolean | "info"; note: string }>) => kasus(`${a}-${b}:${name}`, fn, L.slow(900_000))
  if (only) delete process.env.ONLY
  let S: Side, T: Side
  try {
    S = await side(a, "src", tag)
    T = await side(b, "tgt", tag)
    await S.run([S.insert("t", [...EDGE, ...Array.from({ length: 2000 }, (_, i) => row(i + 1))])])
    await S.run([S.insert("p", Array.from({ length: 50 }, (_, i) => ({ id: i + 1, kode: `K${i + 1}` })))])
    await S.run([S.insert("c", Array.from({ length: 200 }, (_, i) => ({ id: i + 1, p_id: 1 + (i % 50), v: i })))])
    await S.run([S.insert("s", Array.from({ length: 30 }, (_, i) => ({ v: i })))])
  } catch (e: any) {
    await run("penyiapan", async () => ({ ok: false, note: String(e?.stack ?? e).slice(0, 900) }))
    return
  }
  const port = 4500 + Math.floor(Math.random() * 300)
  const meta = `st_qx_meta_${tag}`
  let { s, api } = await L.boot(port, {}, meta)
  const proxies: Awaited<ReturnType<typeof proxy>>[] = []
  const connect = async (x: Side, viaProxy = true) => {
    let conf = x.conf
    if (viaProxy && x.e !== "mg") {
      const pr = await proxy(conf.host, conf.port)
      proxies.push(pr)
      conf = { ...conf, host: "127.0.0.1", port: pr.port }
    }
    return (await api.post("/api/connections", { name: `${x.e}-${Math.random().toString(36).slice(2, 8)}`, maxConcurrentJobs: 10, ...conf })).connection.id as string
  }
  let jobId = ""
  const loc: Record<string, Loc> = {}
  const srcRows = (t: string) => S.read(t, S.src[t])
  const diff = async () => {
    const out: string[] = []
    for (const t of TABLES) {
      const x = norm(await srcRows(t), a, b)
      const y = norm(await T.read(t, loc[t]), a, b)
      const ys = new Set(y)
      const xs = new Set(x)
      const miss = x.filter((r) => !ys.has(r))
      const more = y.filter((r) => !xs.has(r))
      if (miss.length || more.length || x.length !== y.length) out.push(`${t}: sumber ${x.length} target ${y.length}; hanya di sumber ${miss.length} (${miss[0]?.slice(0, 160) ?? ""}); hanya di target ${more.length} (${more[0]?.slice(0, 160) ?? ""})`)
    }
    return out.join(" | ")
  }
  const converge = async (ms = 180_000) => {
    const t0 = Date.now()
    let d = "belum dibaca"
    while (Date.now() - t0 < L.slow(ms)) {
      d = await diff().catch((e) => `baca gagal: ${String(e.message).slice(0, 300)}`)
      if (!d) return ""
      await sleep(2000)
    }
    return d
  }
  const state = async () => { const j = await L.get(api, jobId); return `status=${j.status} openErrors=${j.openErrors}${j.error ? ` err=${String(j.error).slice(0, 300)}` : ""}` }
  const validate = async () => {
    const v = await L.runValidation(api, jobId, "full")
    return { ok: v.status === "passed", note: `validasi ${v.status}${v.status === "passed" ? "" : ` ${JSON.stringify(v).slice(0, 700)}`}` }
  }

  let ready = false
  await run("1-snapshot", async () => {
    const source = await connect(S)
    const target = await connect(T)
    const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: source, targetConnectionId: target, tables: TABLES.map((t) => S.key(t)), targetNamespace: T.ns })
    for (const t of TABLES) {
      const d = definition.tables.find((x: any) => x.source.toLowerCase() === S.key(t).toLowerCase())
      const col: Record<string, string> = {}
      for (const f of COLS[t]) {
        const c = d.columns.find((x: any) => x.source === S.src[t].col[f])
        if (c) col[f] = c.target
      }
      loc[t] = { ns: d.target.namespace ?? T.ns, name: d.target.name, col }
    }
    const pipeline = (await api.post("/api/pipelines", { name: `p-${tag}`, sourceConnectionId: source, targetConnectionId: target, definition })).pipeline.id
    jobId = await L.job(api, pipeline, "snapshot_cdc", { batchSize: 500 })
    await L.streaming(api, jobId, 600_000)
    ready = true
    const d = await converge(120_000)
    const v = await validate()
    return { ok: !d && v.ok && (await L.get(api, jobId)).openErrors === 0, note: `${await state()}; ${v.note}; ${d}` }
  })
  if (ready) {
    await run("2-cdc", async () => {
      await S.run([S.insert("t", [{ ...row(5001), name: "baru ✓ 中", note: "", long: { long: 30000 } }]), S.update("t", 7, { name: "diubah", note: null, long: { long: 60000 } }), S.update("t", 8, { note: "" }), S.update("t", 0, { amt: "12.3456", bin: "ff00" }), S.del("t", 9)])
      await S.run([S.update("t", 10, { id: 700000 }), S.del("t", 11), S.insert("t", [{ ...row(11), name: "dibuat lagi" }])])
      await S.run([S.insert("p", [{ id: 51, kode: "K51" }]), S.insert("c", [{ id: 201, p_id: 51, v: 1 }])])
      await S.run([S.del("c", 1), S.del("c", 51), S.del("c", 101), S.del("c", 151), S.del("p", 1)])
      await S.run([S.insert("t", Array.from({ length: 3000 }, (_, i) => row(10000 + i)))])
      await S.run([S.update("p", 2, { kode: "SEMENTARA" }), S.update("p", 3, { kode: "K2" }), S.update("p", 2, { kode: "K3" })])
      const d = await converge()
      const v = d ? { ok: false, note: "" } : await validate()
      return { ok: !d && v.ok, note: `${await state()}; ${v.note}; ${d}` }
    })
    await run("3-jeda-lanjut", async () => {
      await api.post(`/api/jobs/${jobId}/pause`)
      await L.until(api, jobId, (j) => j.status === "paused", 120_000, "jeda")
      await S.run([S.update("t", 20, { name: "saat jeda" }), S.del("t", 21), S.insert("t", [row(5002)])])
      await api.post(`/api/jobs/${jobId}/resume`)
      const d = await converge()
      return { ok: !d, note: `${await state()}; ${d}` }
    })
    await run("4-koneksi-diputus", async () => {
      let n = 0
      for (let i = 0; i < 4; i++) {
        await S.run([S.insert("t", Array.from({ length: 300 }, (_, k) => row(20000 + i * 300 + k))), S.update("t", 30 + i, { name: `putus ${i}` })])
        await sleep(i * 250)
        for (const p of proxies) n += p.cut()
        await sleep(2500)
      }
      const d = await converge(300_000)
      const healthy = !s.exited()
      return { ok: !d && healthy && (n > 0 || (a === "mg" && b === "mg")), note: `${n} soket diputus; proses ${healthy ? "hidup" : "MATI"}; ${await state()}; ${d}${healthy ? "" : s.logs().slice(-600)}` }
    })
    await run("5-aplikasi-mati-paksa", async () => {
      await S.run([S.insert("t", Array.from({ length: 1500 }, (_, k) => row(30000 + k)))])
      await sleep(300)
      await s.kill()
      await S.run([S.update("t", 40, { name: "saat mati" }), S.del("t", 41), S.insert("t", [row(5003)])])
      ;({ s, api } = await L.boot(port, {}, meta, false))
      const d = await converge(600_000)
      return { ok: !d, note: `${await state()}; ${d}` }
    })
    await run("6-baris-gagal-coba-ulang", async () => {
      if (b === "mg") return { ok: "info", note: "dilewati: target MongoDB" }
      const t = loc.t
      const full = `${Q[b](t.ns!)}.${Q[b](t.name)}`
      // Oracle: a text column without length (e.g. from MongoDB) is a CLOB, which <> cannot compare (ORA-22848);
      // NOT LIKE without wildcards is the same condition and works for CLOB and VARCHAR2
      await T.raw(`ALTER TABLE ${full} ADD CONSTRAINT qx_ck CHECK (${Q[b](t.col.name)} ${b === "ora" ? "NOT LIKE" : "<>"} 'TOLAK')`)
      for (const id of [50, 51, 52, 53]) await S.run([S.update("t", id, { name: "TOLAK" })])
      await sleep(8000)
      const before = (await L.get(api, jobId)).openErrors
      await T.raw(`ALTER TABLE ${full} DROP ${b === "my" ? "CHECK" : "CONSTRAINT"} qx_ck`)
      // newer changes that the retry must not overwrite
      await S.run([S.update("t", 50, { name: "lebih baru" }), S.del("t", 51)])
      await sleep(3000)
      await api.post(`/api/jobs/${jobId}/errors/retry`, {})
      const d = await converge()
      return { ok: !d && before > 0, note: `baris gagal sebelum coba ulang=${before}; ${await state()}; ${d}` }
    })
    await run("7-selesai-dan-siap-pindah", async () => {
      await api.post(`/api/jobs/${jobId}/stop`)
      await L.done(api, jobId, 300_000)
      const script: string = (await api.get(`/api/jobs/${jobId}/cutover`)).sql
      if (b === "mg") return { ok: "info", note: `${await state()}; skrip MongoDB: ${script.split("\n").filter((l) => !l.startsWith("//") && l).join(" ; ").slice(0, 500)}` }
      const code = script.split("\n").filter((l) => !l.startsWith("--"))
      const statements: string[] = []
      if (b === "sql") statements.push(...code.join("\n").split(/^GO$/m))
      else if (b === "ora") {
        let buf: string[] = []
        let block = false
        for (const l of code) {
          if (!buf.length && !l.trim()) continue
          if (!buf.length) block = /^(DECLARE|BEGIN)\b/.test(l)
          if (block && l.trim() === "/") { statements.push(buf.join("\n")); buf = []; continue }
          buf.push(l)
          if (!block && l.trimEnd().endsWith(";")) { statements.push(buf.join("\n").replace(/;\s*$/, "")); buf = [] }
        }
      } else statements.push(code.join("\n"))
      const failed: string[] = []
      for (const q of statements.map((x) => x.trim()).filter(Boolean)) await T.raw(q).catch((e) => failed.push(`${q.slice(0, 160)} => ${String(e.message).slice(0, 200)}`))
      const name = (t: string) => `${Q[b](loc[t].ns!)}.${Q[b](loc[t].name)}`
      const cols = (t: string, fs: string[]) => fs.map((f) => Q[b](loc[t].col[f])).join(", ")
      const tryIt = (q: string) => T.raw(q).then(() => "diterima", () => "ditolak")
      const max = Math.max(...(await T.read("s", loc.s)).map((r) => Number(r.id)))
      let identity = "tidak diuji (sumber MongoDB)"
      let unique = identity
      let fk = identity
      let ok = !failed.length
      if (a !== "mg") {
        identity = await tryIt(`INSERT INTO ${name("s")} (${cols("s", ["v"])}) VALUES (999)`)
        const newest = Math.max(...(await T.read("s", loc.s)).map((r) => Number(r.id)))
        unique = await tryIt(`INSERT INTO ${name("p")} (${cols("p", ["id", "kode"])}) VALUES (9001, 'K5')`)
        fk = await tryIt(`INSERT INTO ${name("c")} (${cols("c", ["id", "p_id", "v"])}) VALUES (9001, 987654, 1)`)
        ok = ok && identity === "diterima" && newest > max && unique === "ditolak" && fk === "ditolak"
        identity += ` (id ${max} → ${newest})`
      }
      return { ok, note: `${await state()}; insert tanpa id ${identity}; kode ganda ${unique}; FK salah ${fk}; ${failed.join(" | ")}` }
    })
    await run("8-sumber-sama-dengan-target", async () => {
      const x = await connect(S, false)
      const y = await connect(S, true)
      const before = (await srcRows("p")).length
      const { definition } = await api.post("/api/pipelines/draft", { sourceConnectionId: x, targetConnectionId: y, tables: [S.key("p")], targetNamespace: S.ns })
      definition.tables[0].target = { name: S.src.p.name, namespace: S.ns }
      definition.tables[0].targetAction = "recreate"
      let result: string
      try {
        const pipeline = (await api.post("/api/pipelines", { name: `sama-${tag}`, sourceConnectionId: x, targetConnectionId: y, definition })).pipeline.id
        const j = await L.job(api, pipeline, "snapshot")
        await sleep(5000)
        result = `DITERIMA (${(await L.get(api, j)).status})`
      } catch (e: any) {
        result = /→ 400/.test(e.message) ? "ditolak" : e.message.slice(0, 300)
      }
      const after = (await srcRows("p")).length
      return { ok: result === "ditolak" && after === before, note: `${result}; baris sumber ${before} → ${after}` }
    })
  }
  if (only) process.env.ONLY = only
  await s.stop().catch(() => {})
  for (const p of proxies) p.close()
  for (const x of [S, T]) await x.drop().catch((e) => console.log(`bersih-bersih ${tag}: ${String(e.message).slice(0, 200)}`))
  await L.pgAdmin((c) => c.query(`DROP DATABASE IF EXISTS ${meta} WITH (FORCE)`)).catch(() => {})
}

for (const arg of process.argv.slice(2)) {
  const [a, b] = arg.split("-") as [E, E]
  await direction(a, b).catch((e) => kasus(`${arg}:galat-skrip`, async () => ({ ok: false, note: String(e?.stack ?? e).slice(0, 900) })))
}
process.exit(0)
