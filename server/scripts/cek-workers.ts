// GET /api/workers (sumber data tabel worker di halaman Pengaturan), tanpa mencetak rahasia
import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
const s = readFileSync(path.join(os.homedir(), "rahasia.txt"), "utf8")
const get = (k: string) => s.split("\n").find((l) => l.startsWith(k + "="))!.split("=").slice(1).join("=").trim().split(/\s+/)[0]
;(async () => {
  const base = "http://127.0.0.1:4000"
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: get("app_admin_email"), password: get("app_admin_password") }) })
  const cookie = (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ")
  const w = await (await fetch(base + "/api/workers", { headers: { cookie } })).json()
  for (const x of w.workers) console.log(`${x.id ?? x.hostname}: snapshot ${x.running - x.running_cdc}/${x.slots} · CDC ${x.running_cdc}/${x.cdc_slots}`)
})()
