// QA Tahap 4 (qa/e.ts after E4): a metadata query whose reply was lost (network blackholed, bytes dropped) never
// returned; the worker's heartbeat waited on it forever, no slot was handed out again and every later job stayed
// "Antre". Metadata queries now give up after RM_META_QUERY_TIMEOUT_MS and the pool drops that connection.
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { PG, slow } from "./helpers.js"

/** Forwards to PostgreSQL; drop() makes the open connections swallow every byte while staying open. */
class Blackhole {
  private server: net.Server
  private pairs = new Set<[net.Socket, net.Socket]>()
  constructor(readonly port: number, to: { host: string; port: number }) {
    this.server = net.createServer((c) => {
      const u = net.connect(to.port, to.host)
      const pair: [net.Socket, net.Socket] = [c, u]
      this.pairs.add(pair)
      c.pipe(u)
      u.pipe(c)
      const end = () => {
        this.pairs.delete(pair)
        c.destroy()
        u.destroy()
      }
      c.on("error", end).on("close", end)
      u.on("error", end).on("close", end)
    })
  }
  listen() {
    return new Promise<void>((r) => this.server.listen(this.port, "127.0.0.1", () => r()))
  }
  drop() {
    for (const [c, u] of this.pairs) {
      c.unpipe(u)
      u.unpipe(c)
      c.removeAllListeners("data")
      u.removeAllListeners("data")
      c.on("data", () => {})
      u.on("data", () => {})
    }
    this.pairs.clear()
  }
  close() {
    for (const [c, u] of this.pairs) {
      c.destroy()
      u.destroy()
    }
    this.server.close()
  }
}

function pgPassword(): string | undefined {
  if (PG.password) return PG.password
  try {
    for (const line of fs.readFileSync(path.join(os.homedir(), ".pgpass"), "utf8").split("\n")) {
      const [h, p, , u, pw] = line.split(":")
      if ((h === PG.host || h === "*" || (h === "localhost" && PG.host === "127.0.0.1")) && (p === String(PG.port) || p === "*") && (u === PG.user || u === "*")) return pw
    }
  } catch {
    // no .pgpass
  }
  return undefined
}

const proxy = new Blackhole(25451, { host: PG.host, port: PG.port })
afterAll(() => proxy.close())

describe("metadata query without a reply", () => {
  it(
    "fails after the time limit, and the next query works on a new connection",
    async () => {
      await proxy.listen()
      const pw = pgPassword()
      process.env.DATABASE_URL = `postgres://${encodeURIComponent(PG.user)}${pw ? `:${encodeURIComponent(pw)}` : ""}@127.0.0.1:${proxy.port}/postgres`
      process.env.RM_META_QUERY_TIMEOUT_MS = "3000"
      process.env.RM_SECRET_KEY ??= randomBytes(32).toString("base64")
      const { pool } = await import("../../src/db/pool.js")
      try {
        expect((await pool.query("SELECT 1 AS n")).rows[0].n).toBe(1)
        const lost = pool.query("SELECT pg_sleep(0.5)")
        proxy.drop()
        const started = Date.now()
        await expect(lost).rejects.toThrow(/timeout/i)
        expect(Date.now() - started).toBeLessThan(slow(15_000))
        expect((await pool.query("SELECT 2 AS n")).rows[0].n).toBe(2)
      } finally {
        await Promise.race([pool.end(), new Promise((r) => setTimeout(r, 2000))])
      }
    },
    slow(60_000)
  )
})
