// B9: TABLE_ROWS dengan information_schema_stats_expiry=0 di st_kat_<n> (tanpa mencetak rahasia)
import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import mysql from "mysql2/promise"
const s = readFileSync(path.join(os.homedir(), "rahasia.txt"), "utf8")
const pass = s.split("\n").find((l) => l.startsWith("mysql_root_password="))!.slice(20).trim().split(/\s+/)[0]
;(async () => {
  const db = `st_kat_${process.argv[2] ?? 200}`
  const c = await mysql.createConnection({ allowPublicKeyRetrieval: true, host: "127.0.0.1", port: 3306, user: "root", password: pass })
  for (const expiry of (process.argv[3] ?? "86400,0,0").split(",")) {
    await c.query(`SET SESSION information_schema_stats_expiry = ${expiry}`)
    let t0 = performance.now()
    await c.query("SELECT TABLE_NAME, TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?", [db])
    const a = Math.round(performance.now() - t0)
    t0 = performance.now()
    await c.query("SELECT table_name, n_rows FROM mysql.innodb_table_stats WHERE database_name = ?", [db])
    console.log(`expiry=${expiry}: TABLE_ROWS ${a} ms, innodb_table_stats ${Math.round(performance.now() - t0)} ms`)
  }
  const [v] = await c.query<any[]>("SHOW VARIABLES WHERE Variable_name IN ('table_open_cache','table_definition_cache','innodb_stats_persistent','innodb_stats_auto_recalc')")
  console.log(v.map((x: any) => `${x.Variable_name}=${x.Value}`).join(" "))
  await c.end()
})()
