// Uji UI nyata SQL Server (Playwright headless, Chromium): koneksi SQL Server dibuat lewat form (tes koneksi, simpan),
// halaman koneksi + Prasyarat CDC, pipeline lewat wizard (pilih tabel, pemetaan), job Snapshot + CDC dibuat dari UI,
// lalu perubahan di sumber terlihat di target. Screenshot 1440 px dan 390 px; mencatat error console dan scroll
// horizontal. Dijalankan oleh uji-ui-sqlserver.ts (argumen: berkas JSON konfigurasi berisi cookie sesi; tidak dicetak).
import { readFileSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import { chromium } from "playwright-core"

const cfg = JSON.parse(readFileSync(process.argv[2], "utf8"))
const WEB = "http://127.0.0.1:3000"
const exe = path.join(os.homedir(), ".cache/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-linux64/chrome-headless-shell")
mkdirSync(cfg.out, { recursive: true })
const browser = await chromium.launch({ executablePath: exe })
const shots = []
const state = {}

async function context(width) {
  const [cn, ...cv] = cfg.cookie.split("=")
  const ctx = await browser.newContext({ viewport: { width, height: width > 500 ? 900 : 844 }, deviceScaleFactor: 1 })
  await ctx.addCookies([{ name: cn, value: cv.join("="), domain: "127.0.0.1", path: "/" }])
  const page = await ctx.newPage()
  const consoleErrors = []
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()))
  page.on("pageerror", (e) => consoleErrors.push(String(e)))
  return { ctx, page, consoleErrors }
}
async function snap(page, consoleErrors, width, name, note = "") {
  await page.waitForLoadState("networkidle").catch(() => {})
  await page.waitForTimeout(700)
  const horizontalScroll = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
  const file = `${name}-${width}.png`
  await page.screenshot({ path: path.join(cfg.out, file), fullPage: true })
  shots.push({ file, width, consoleErrors: consoleErrors.splice(0), horizontalScroll, note })
}
async function step(name, fn) {
  try {
    await fn()
  } catch (e) {
    shots.push({ file: null, step: name, error: String(e).split("\n")[0], consoleErrors: [] })
    throw e
  }
}

/** halaman koneksi: skema terbaca (tabel dbo.pelanggan), lalu Periksa → hasil Prasyarat CDC */
async function prereq(page) {
  await page.getByText("pelanggan").first().waitFor({ timeout: 60000 })
  const btn = page.getByRole("button", { name: "Periksa" })
  await btn.waitFor({ timeout: 30000 })
  await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent?.includes("Periksa") && !b.disabled), null, { timeout: 60000 })
  await btn.click()
  await page.getByText("Job capture CDC (SQL Server Agent)").first().waitFor({ timeout: 90000 })
}

/** form koneksi SQL Server; simpan = false hanya mengisi dan menguji (dipakai untuk 390 px) */
async function connectionForm(page, consoleErrors, width, save) {
  await page.goto(`${WEB}/connections`)
  await page.getByRole("button", { name: /Tambah koneksi|Koneksi baru/ }).first().click()
  const dlg = page.getByRole("dialog")
  await dlg.waitFor({ timeout: 15000 })
  await dlg.getByRole("button", { name: /SQL Server$/ }).click() // nama aksesibel memuat teks ikon ("SQ SQL Server")
  await dlg.locator("#c-name").fill(`${cfg.prefix} sumber SQL Server${save ? "" : " (390)"}`)
  await dlg.locator("#c-host").fill(cfg.ms.host)
  await dlg.locator("#c-port").fill(String(cfg.ms.port))
  await dlg.locator("#c-db").fill(cfg.ms.db)
  await dlg.locator("#c-user").fill(cfg.ms.user)
  await dlg.locator("#c-pass").fill(cfg.ms.password)
  await dlg.locator("#c-ssl").selectOption("require")
  await dlg.locator("#c-schemas").fill("dbo")
  await dlg.getByRole("button", { name: "Tes koneksi" }).click()
  await dlg.getByText("Koneksi berhasil").waitFor({ timeout: 60000 })
  await snap(page, consoleErrors, width, "1-form-koneksi-sqlserver", "tes koneksi: berhasil")
  if (!save) return
  await dlg.getByRole("button", { name: "Simpan koneksi" }).click()
  await dlg.waitFor({ state: "detached", timeout: 20000 })
}

// ───────────── 1440 px: alur lengkap ─────────────
{
  const width = 1440
  const { ctx, page, consoleErrors } = await context(width)
  try {
    await step("form koneksi", () => connectionForm(page, consoleErrors, width, true))
    await step("daftar koneksi", async () => {
      await page.getByText(`${cfg.prefix} sumber SQL Server`).first().waitFor({ timeout: 20000 })
      await snap(page, consoleErrors, width, "2-daftar-koneksi")
    })
    await step("halaman koneksi + prasyarat", async () => {
      const r = await page.request.get(`${WEB}/api/connections`)
      const conn = (await r.json()).connections.find((c) => c.name === `${cfg.prefix} sumber SQL Server`)
      state.srcId = conn.id
      await page.goto(`${WEB}/connections/${conn.id}`)
      await page.getByText("Prasyarat CDC").first().waitFor({ timeout: 30000 })
      await prereq(page)
      await snap(page, consoleErrors, width, "3-koneksi-prasyarat-cdc")
    })
    await step("wizard pipeline", async () => {
      await page.goto(`${WEB}/pipelines/new`)
      await page.locator("#np-name").fill(`${cfg.prefix} SQL Server ke PostgreSQL`)
      await page.locator("#np-src").selectOption(state.srcId)
      await page.locator("#np-tgt").selectOption(cfg.tgtId)
      await page.getByText("Schema target (opsional)").waitFor({ timeout: 10000 })
      await page.getByRole("button", { name: /Lanjut pilih tabel/ }).click()
      await page.getByLabel("dbo.pelanggan").check({ timeout: 60000 })
      await snap(page, consoleErrors, width, "4-pipeline-pilih-tabel")
      await page.getByRole("button", { name: /Buat pemetaan awal/ }).click()
      await page.getByRole("button", { name: /Simpan pipeline/ }).waitFor({ timeout: 60000 })
      await snap(page, consoleErrors, width, "5-pipeline-pemetaan")
      await page.getByRole("button", { name: /Simpan pipeline/ }).click()
      await page.waitForURL(/\/pipelines\/[0-9a-f-]{36}$/, { timeout: 30000 })
      state.pipelineId = page.url().split("/").at(-1)
    })
    await step("job dari UI", async () => {
      await page.goto(`${WEB}/jobs?new=1&pipeline=${state.pipelineId}`)
      const dlg = page.getByRole("dialog")
      await dlg.waitFor({ timeout: 15000 })
      await dlg.locator("#j-name").fill(`${cfg.prefix} job SQL Server ke PostgreSQL`)
      await dlg.getByRole("button", { name: /Snapshot \+ CDC/ }).first().click()
      await dlg.getByRole("button", { name: /Buat & jalankan/ }).click()
      await page.waitForURL(/\/jobs\/[0-9a-f-]{36}$/, { timeout: 30000 })
      state.jobId = page.url().split("/").at(-1)
      // tunggu fase CDC (snapshot selesai) lewat API, lalu beri tahu pemanggil untuk menulis ke sumber
      for (let i = 0; i < 180; i++) {
        const j = (await (await page.request.get(`${WEB}/api/jobs/${state.jobId}`)).json()).job
        if (j.status === "failed") throw new Error(`job gagal: ${j.error}`)
        if (j.phase === "cdc" && j.snapshotCompletedAt) break
        await page.waitForTimeout(2000)
      }
      writeFileSync(cfg.signal, JSON.stringify({ jobId: state.jobId, phase: "cdc" }))
      // pemanggil menulis ke sumber lalu membuat berkas .done setelah target sinkron
      for (let i = 0; i < 120; i++) {
        try {
          readFileSync(cfg.signal + ".done")
          break
        } catch {
          await page.waitForTimeout(1000)
        }
      }
      await page.reload()
      await page.getByText(/CDC/).first().waitFor({ timeout: 20000 })
      await snap(page, consoleErrors, width, "6-job-cdc", "setelah perubahan sumber tiba di target")
    })
  } catch {
    // dicatat di shots
  }
  await ctx.close()
}

// ───────────── 390 px: halaman yang sama ─────────────
{
  const width = 390
  const { ctx, page, consoleErrors } = await context(width)
  const pages = [
    ["1-form-koneksi-sqlserver", () => connectionForm(page, consoleErrors, width, false)],
    ["2-daftar-koneksi", async () => { await page.goto(`${WEB}/connections`); await page.getByText(`${cfg.prefix} sumber SQL Server`).first().waitFor({ timeout: 20000 }); await snap(page, consoleErrors, width, "2-daftar-koneksi") }],
    ["3-koneksi-prasyarat-cdc", async () => { await page.goto(`${WEB}/connections/${state.srcId}`); await prereq(page); await snap(page, consoleErrors, width, "3-koneksi-prasyarat-cdc") }],
    ["5-pipeline", async () => { await page.goto(`${WEB}/pipelines/${state.pipelineId}`); await page.getByText("pelanggan").first().waitFor({ timeout: 30000 }); await snap(page, consoleErrors, width, "5-pipeline-pemetaan") }],
    ["6-job-cdc", async () => { await page.goto(`${WEB}/jobs/${state.jobId}`); await page.getByText(/CDC/).first().waitFor({ timeout: 20000 }); await snap(page, consoleErrors, width, "6-job-cdc") }],
  ]
  for (const [name, fn] of pages) await step(`${name} 390`, fn).catch(() => {})
  await ctx.close()
}
await browser.close()
console.log(JSON.stringify({ shots, state }))
