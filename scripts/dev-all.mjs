#!/usr/bin/env node
/**
 * Runs the API (server/, port 4000) and the web UI (Next.js, port 3000) together.
 * Ctrl+C stops both. Usage: npm run dev:all
 */
import { spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const npm = process.platform === "win32" ? "npm.cmd" : "npm"
const procs = []
let stopping = false

function run(name, args, cwd, color, env = process.env) {
  const child = spawn(npm, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  const prefix = `\x1b[${color}m[${name}]\x1b[0m `
  const pipe = (stream, out) => {
    let buf = ""
    stream.on("data", (chunk) => {
      buf += chunk.toString()
      const lines = buf.split("\n")
      buf = lines.pop() ?? ""
      for (const line of lines) out.write(prefix + line + "\n")
    })
  }
  pipe(child.stdout, process.stdout)
  pipe(child.stderr, process.stderr)
  child.on("exit", (code) => {
    if (!stopping) {
      console.error(`${prefix}berhenti (kode ${code}). Menghentikan proses lain…`)
      stop(code ?? 1)
    }
  })
  procs.push(child)
}

function stop(code = 0) {
  if (stopping) return
  stopping = true
  for (const p of procs) if (p.exitCode === null) p.kill("SIGINT")
  setTimeout(() => process.exit(code), 1500)
}

process.on("SIGINT", () => stop(0))
process.on("SIGTERM", () => stop(0))

run("api", ["run", "dev"], path.join(root, "server"), "36")
// PORT belongs to the API (server/.env); the web UI always uses WEB_PORT (default 3000)
const webEnv = { ...process.env }
delete webEnv.PORT
run("web", ["run", "dev", "--", "--port", process.env.WEB_PORT || "3000"], root, "35", webEnv)
