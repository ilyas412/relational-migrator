/**
 * Tabel 5×5 regresi dari laporan/matriks-db/hasil/<arah>.json: status, tanggal bukti, dan commit kode per sel.
 * Bukti "baru" = hasil yang mencatat commit (matrix.ts sejak Fase 3) dan dibuat setelah --sejak; selain itu "lama"
 * dengan commit diambil dari git log berkas hasilnya.
 * Pemakaian: npx tsx scripts/regresi-tabel.ts [--sejak 2026-12-21T00:00:00Z]
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

const ENG = ["pg", "my", "mg", "ora", "sql"] as const
const NAME: Record<string, string> = { pg: "PostgreSQL", my: "MySQL", mg: "MongoDB", ora: "Oracle", sql: "SQL Server" }
const dir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../laporan/matriks-db/hasil")
const i = process.argv.indexOf("--sejak")
const sejak = i > 0 ? Date.parse(process.argv[i + 1]) : 0

function gitCommitOf(file: string): string {
  try {
    return execFileSync("git", ["log", "-1", "--format=%h", "--", file], { cwd: dir, encoding: "utf8" }).trim() || "?"
  } catch {
    return "?"
  }
}

const rows: string[] = []
const detail: string[] = []
let lolos = 0
for (const s of ENG) {
  const cells: string[] = []
  for (const t of ENG) {
    const arah = `${s}-${t}`
    const f = path.join(dir, `${arah}.json`)
    if (!existsSync(f)) {
      cells.push("— belum ada bukti")
      continue
    }
    const j = JSON.parse(readFileSync(f, "utf8"))
    const steps = Object.entries(j.steps ?? {}) as [string, { ok: boolean | null }][]
    const ok = steps.length > 0 && steps.every(([, v]) => v.ok === true)
    const when = j.finishedAt ?? j.startedAt
    const baru = !!j.commit && Date.parse(when) >= sejak
    const commit = j.commit ?? gitCommitOf(f)
    if (ok) lolos++
    cells.push(`${ok ? "✅" : "❌"} ${String(when).slice(0, 10)} \`${commit}\`${baru ? "" : " (lama)"}`)
    const gagal = steps.filter(([, v]) => v.ok !== true).map(([k]) => k)
    detail.push(`| ${arah} | ${ok ? "lolos" : `gagal: ${gagal.join(", ")}`} | ${when} | \`${commit}\` | ${baru ? "baru" : "lama"} |`)
  }
  rows.push(`| **${NAME[s]}** | ${cells.join(" | ")} |`)
}
console.log(`| Sumber ↓ / Target → | ${ENG.map((e) => NAME[e]).join(" | ")} |`)
console.log(`|---|${ENG.map(() => "---").join("|")}|`)
console.log(rows.join("\n"))
console.log(`\n${lolos}/25 arah lolos penuh.\n`)
console.log("| Arah | Hasil | Selesai | Commit | Bukti |\n|---|---|---|---|---|")
console.log(detail.join("\n"))
