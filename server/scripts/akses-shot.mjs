// Screenshot hak akses: Pengaturan → Pengguna dan dialog ubah pengguna terbatas (admin), halaman Koneksi dan Job
// (operator terbatas), pada 1440 px dan 390 px. Mencatat error console dan scroll horizontal.
// Argumen: berkas JSON { admin, op, opName, out } (cookie sesi; tidak dicetak).
import { readFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import { chromium } from "playwright-core"

const cfg = JSON.parse(readFileSync(process.argv[2], "utf8"))
const WEB = cfg.web ?? "http://127.0.0.1:3000"
const exe = path.join(os.homedir(), ".cache/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-linux64/chrome-headless-shell")
mkdirSync(cfg.out, { recursive: true })
const browser = await chromium.launch({ executablePath: exe })
const shots = []

async function shot(who, cookie, width, name, go) {
  const [cn, ...cv] = cookie.split("=")
  const ctx = await browser.newContext({ viewport: { width, height: width > 500 ? 900 : 844 }, deviceScaleFactor: 1 })
  await ctx.addCookies([{ name: cn, value: cv.join("="), domain: new URL(WEB).hostname, path: "/" }])
  const page = await ctx.newPage()
  const consoleErrors = []
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()))
  page.on("pageerror", (e) => consoleErrors.push(String(e)))
  const file = `${name}-${width}.png`
  const rec = { who, file, width, consoleErrors, horizontalScroll: false, error: null, note: "" }
  try {
    rec.note = (await go(page)) ?? ""
    await page.waitForLoadState("networkidle").catch(() => {})
    await page.waitForTimeout(600)
    rec.horizontalScroll = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    await page.screenshot({ path: path.join(cfg.out, file), fullPage: true })
  } catch (e) {
    rec.error = String(e).split("\n")[0]
  }
  shots.push(rec)
  await ctx.close()
}

const usersTab = async (page) => {
  await page.goto(`${WEB}/settings`)
  await page.getByRole("tab", { name: "Pengguna" }).or(page.getByRole("button", { name: "Pengguna", exact: true })).first().click()
  await page.getByText(cfg.opName).first().waitFor({ timeout: 20000 })
}

for (const width of [1440, 390]) {
  await shot("admin", cfg.admin, width, "pengaturan-pengguna", usersTab)
  await shot("admin", cfg.admin, width, "dialog-ubah-pengguna-terbatas", async (page) => {
    await usersTab(page)
    await page.getByRole("button", { name: `Ubah ${cfg.opName}` }).click()
    const dlg = page.getByRole("dialog")
    await dlg.waitFor({ timeout: 10000 })
    await dlg.getByText(/koneksi dipilih/).waitFor({ timeout: 15000 })
    return `dialog: ${(await dlg.getByText(/koneksi dipilih/).first().textContent())?.trim()}`
  })
  await shot("operator terbatas", cfg.op, width, "koneksi-operator-terbatas", async (page) => {
    await page.goto(`${WEB}/connections`)
    await page.getByText("uji-akses A (PG)").first().waitFor({ timeout: 20000 })
    const hasC = await page.getByText("uji-akses C (PG)").count()
    return `koneksi C tampil: ${hasC > 0}`
  })
  await shot("operator terbatas", cfg.op, width, "job-operator-terbatas", async (page) => {
    await page.goto(`${WEB}/jobs`)
    await page.getByText("uji-akses A→B").first().waitFor({ timeout: 20000 })
    const hasCB = await page.getByText("uji-akses C→B").count()
    return `job C→B tampil: ${hasCB > 0}`
  })
}
await browser.close()
console.log(JSON.stringify({ shots }))
