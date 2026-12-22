// B9: mengukur katalog MySQL. Membuat st_kat_<n> berisi n tabel kosong (bila belum ada), mengukur tiap kueri
// introspectAll langsung via mysql2, lalu getCatalog lewat API rm-api. Tidak mencetak rahasia.
// Pakai: tsx b9-katalog.ts <n> [--keep] [--no-api]
import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import mysql from "mysql2/promise"
const s = readFileSync(path.join(os.homedir(), "rahasia.txt"), "utf8")
const secret = (k: string) => s.split("\n").find((l) => l.startsWith(`${k}=`))!.slice(k.length + 1).trim()
const rootPass = secret("mysql_root_password").split(/\s+/)[0]
const n = Number(process.argv[2] ?? 200)
const db = `st_kat_${n}`
const keep = process.argv.includes("--keep")
const API = "http://127.0.0.1:4000"
let cookie = ""
async function api(method: string, url: string, body?: unknown) {
  const r = await fetch(API + url, { method, headers: body ? { "content-type": "application/json", cookie } : { cookie }, body: body ? JSON.stringify(body) : undefined })
  const sc = r.headers.get("set-cookie")
  if (sc) cookie = sc.split(";")[0]
  const t = await r.text()
  if (!r.ok) throw new Error(`${method} ${url} ${r.status} ${t.slice(0, 200)}`)
  return t ? JSON.parse(t) : {}
}
const ms = (t0: number) => Math.round(performance.now() - t0)
const QUERIES: Record<string, string> = {
  columns_join_tables: `SELECT c.TABLE_NAME AS tbl, c.COLUMN_NAME AS col, c.DATA_TYPE, c.COLUMN_TYPE, c.IS_NULLABLE, c.CHARACTER_MAXIMUM_LENGTH, c.NUMERIC_PRECISION, c.NUMERIC_SCALE, c.EXTRA, t.TABLE_ROWS AS est
     FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
    WHERE c.TABLE_SCHEMA = ? AND t.TABLE_TYPE = 'BASE TABLE' ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
  columns_only: `SELECT c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, c.COLUMN_TYPE FROM information_schema.COLUMNS c WHERE c.TABLE_SCHEMA = ? ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
  tables_rows: `SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?`,
  tables_names: `SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?`,
  innodb_table_stats: `SELECT table_name, n_rows FROM mysql.innodb_table_stats WHERE database_name = ?`,
  statistics_unique: `SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX, SUB_PART, EXPRESSION FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND NON_UNIQUE = 0 ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
  key_column_usage_fk: `SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
  referential_constraints: `SELECT CONSTRAINT_NAME, TABLE_NAME, REFERENCED_TABLE_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ?`,
}
;(async () => {
  const c = await mysql.createConnection({ allowPublicKeyRetrieval: true, host: "127.0.0.1", port: 3306, user: "root", password: rootPass, multipleStatements: true })
  const [v] = await c.query<any[]>("SHOW VARIABLES LIKE 'information_schema_stats_expiry'")
  console.log("information_schema_stats_expiry =", v[0]?.Value, "| versi", (await c.query<any[]>("SELECT VERSION() AS v"))[0][0].v)
  const [have] = await c.query<any[]>("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?", [db])
  if (Number(have[0].n) !== n) {
    await c.query(`DROP DATABASE IF EXISTS \`${db}\`; CREATE DATABASE \`${db}\``)
    const t0 = performance.now()
    for (let i = 1; i <= n; i += 50) {
      const sql = Array.from({ length: Math.min(50, n - i + 1) }, (_, k) => `CREATE TABLE \`${db}\`.st_t${String(i + k).padStart(4, "0")} (id int PRIMARY KEY, name text, amount decimal(12,2), created_at datetime, code varchar(20), UNIQUE KEY u_code (code)) ENGINE=InnoDB;`).join("\n")
      await c.query(sql)
    }
    console.log(`${n} tabel dibuat dalam ${ms(t0)} ms`)
  }
  // --only=a,b: hanya kueri itu, dalam urutan itu (mengukur tiap kueri dalam keadaan dingin sesudah restart mysqld)
  const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(",")
  for (const round of ["pertama", "kedua (hangat)"]) {
    const parts: string[] = []
    for (const [name, q] of only ? only.map((k) => [k, QUERIES[k]] as const) : Object.entries(QUERIES)) {
      const t0 = performance.now()
      const [rows] = await c.query<any[]>(q, [db]).catch((e) => [[{ err: e.message }]] as any)
      parts.push(`${name}=${ms(t0)}ms(${(rows as any[]).length})`)
    }
    console.log(`kueri ${round}:`, parts.join(" "))
  }
  await c.end()
  if (process.argv.includes("--no-api")) return
  await api("POST", "/api/auth/login", { email: secret("app_admin_email"), password: secret("app_admin_password") })
  const { connection } = await api("POST", "/api/connections", { name: `st kat ${n}`, type: "mysql", host: "127.0.0.1", port: 3306, database: db, username: "root", password: rootPass, options: {} })
  try {
    for (const [label, url] of [["katalog pertama", ""], ["katalog refresh", "?refresh=1"], ["katalog cache", ""]] as const) {
      const t0 = performance.now()
      const cat = await api("GET", `/api/connections/${connection.id}/schema${url}`)
      console.log(`${label}: ${ms(t0)} ms, ${cat.tables.length} tabel, ${Math.round(JSON.stringify(cat).length / 1024)} KB`)
    }
  } finally {
    await api("DELETE", `/api/connections/${connection.id}`, {})
    if (!keep) {
      const c2 = await mysql.createConnection({ allowPublicKeyRetrieval: true, host: "127.0.0.1", port: 3306, user: "root", password: rootPass })
      await c2.query(`DROP DATABASE IF EXISTS \`${db}\``)
      await c2.end()
    }
  }
})()
