// Tabel MySQL tanpa kunci dibaca lewat stream query mysql2 tanpa callback. Bila koneksi putus (KILL, restart mysqld,
// jaringan), mysql2 memancarkan galat hanya di objek koneksi, bukan di query/stream (base/connection.js _notifyError:
// command tanpa onResult). Dulu stream menunggu selamanya: profil tanpa jawaban, job snapshot macet dan tidak bisa dibatalkan.
import { EventEmitter } from "node:events"
import { Readable } from "node:stream"
import { describe, expect, it } from "vitest"
import type { TableSchema } from "../../src/core/canonical.js"
import { MysqlConnector } from "../../src/connectors/mysql/connector.js"
import { isTransientError } from "../../src/connectors/registry.js"
import type { ConnectionConfig } from "../../src/connectors/types.js"

const table: TableSchema = {
  key: "d.t",
  namespace: "d",
  name: "t",
  kind: "table",
  columns: [{ name: "id", type: "int32", sourceType: "int", nullable: false }],
  primaryKey: [],
  uniqueKeys: [],
  estimatedRows: 0,
} as unknown as TableSchema

const poolHandler = () => {}
/** Koneksi palsu seperti mysql2: stream hanya tahu baris dan akhir; galat koneksi hanya di `connection`. */
function fake(opts: { closed?: boolean } = {}) {
  const connection = new EventEmitter()
  const stream = new Readable({ objectMode: true, read() {} })
  const state = { destroyed: 0, socketDestroyed: 0 }
  // PoolConnection punya listener 'error' sendiri (lepas dari pool), jadi galat koneksi tidak membuat proses jatuh
  connection.on("error", poolHandler)
  ;(connection as unknown as { query: () => unknown }).query = () => {
    // mysql2 _addCommandClosedState: koneksi sudah tertutup → galat sinkron di koneksi, stream diam
    if (opts.closed) connection.emit("error", Object.assign(new Error("Can't add new command when connection is in closed state"), { fatal: true }))
    return { stream: () => stream }
  }
  ;(connection as unknown as { destroy: () => void }).destroy = () => void state.destroyed++
  ;(connection as unknown as { stream: { destroy: () => void } }).stream = { destroy: () => void state.socketDestroyed++ }
  return { conn: { connection } as never, connection, stream, state }
}
// listener milik streamWholeTable saja (tanpa listener pool)
const listeners = (f: ReturnType<typeof fake>) => f.connection.listeners("error").filter((l) => l !== poolHandler).length + f.connection.listenerCount("end")

const connector = new MysqlConnector({ type: "mysql", host: "db", port: 3306, database: "d", username: "u", password: "p", options: {} } as unknown as ConnectionConfig)
type Stream = (conn: never, sql: string, t: TableSchema, batch: number, onBatch: (rows: unknown[]) => Promise<void>, signal: AbortSignal) => Promise<void>
const streamWholeTable = (connector as unknown as { streamWholeTable: Stream }).streamWholeTable.bind(connector)

const within = <T>(p: Promise<T>, ms = 2000) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("menggantung")), ms))])

const lost = () => Object.assign(new Error("Connection lost: The server closed the connection."), { code: "PROTOCOL_CONNECTION_LOST", fatal: true })

describe("MySQL stream tabel tanpa kunci: koneksi putus", () => {
  it("koneksi putus saat batch sedang diproses → ditolak sesudah batch itu selesai (tidak ada tulisan terlambat)", async () => {
    const f = fake()
    let release!: () => void
    let batchDone = false
    const p = streamWholeTable(f.conn, "SELECT", table, 2, () => new Promise<void>((r) => (release = () => { batchDone = true; r() })), new AbortController().signal)
    f.stream.push({ id: 1 })
    f.stream.push({ id: 2 })
    await new Promise((r) => setTimeout(r, 20))
    f.connection.emit("error", lost())
    let settledEarly = false
    p.catch(() => { settledEarly = !batchDone })
    setTimeout(() => release(), 50)
    await expect(within(p)).rejects.toThrow(/Connection lost/)
    expect(settledEarly).toBe(false)
    expect(listeners(f)).toBe(0)
  })

  it("koneksi sudah tertutup sebelum query → ditolak, tidak menggantung", async () => {
    const f = fake({ closed: true })
    await expect(within(streamWholeTable(f.conn, "SELECT", table, 100, async () => {}, new AbortController().signal))).rejects.toThrow(/closed state/)
  })

  it("koneksi putus sesudah semua baris terbaca (flush terakhir) → tetap selesai normal", async () => {
    const f = fake()
    let release!: () => void
    const got: unknown[] = []
    const p = streamWholeTable(f.conn, "SELECT", table, 100, (rows) => new Promise<void>((r) => (release = () => { got.push(...rows); r() })), new AbortController().signal)
    f.stream.push({ id: 1 })
    f.stream.push(null)
    await new Promise((r) => setTimeout(r, 20))
    f.connection.emit("error", lost())
    release()
    await within(p)
    expect(got).toHaveLength(1)
  })

  it("koneksi putus saat menunggu baris → ditolak", async () => {
    const f = fake()
    const p = streamWholeTable(f.conn, "SELECT", table, 100, async () => {}, new AbortController().signal)
    f.stream.push({ id: 1 })
    await new Promise((r) => setTimeout(r, 20))
    f.connection.emit("error", lost())
    await expect(within(p)).rejects.toThrow(/Connection lost/)
  })

  it("koneksi ditutup tanpa galat → ditolak", async () => {
    const f = fake()
    const p = streamWholeTable(f.conn, "SELECT", table, 100, async () => {}, new AbortController().signal)
    f.connection.emit("end")
    await expect(within(p)).rejects.toThrow(/koneksi MySQL tertutup/)
    // gagal/mysql-stream-putus Temuan 1: restart mysqld memicu "end" lebih dulu; harus dicoba ulang seperti tabel berkunci
    const err = await within(p).catch((e: unknown) => e)
    expect((err as { code?: string }).code).toBe("PROTOCOL_CONNECTION_LOST")
    expect(isTransientError(err)).toBe(true)
  })

  it("batal (signal) saat menunggu baris → ditolak dan stream dihentikan", async () => {
    const f = fake()
    const ac = new AbortController()
    const p = streamWholeTable(f.conn, "SELECT", table, 100, async () => {}, ac.signal)
    f.stream.push({ id: 1 })
    await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    await expect(within(p)).rejects.toThrow(/dibatalkan/)
    expect(f.stream.destroyed).toBe(true)
    // query masih berjalan di server: koneksi dan socket diputus, bukan dipakai ulang dengan hasil yang masih mengalir
    expect(f.state.destroyed).toBe(1)
    expect(f.state.socketDestroyed).toBe(1)
    expect(listeners(f)).toBe(0)
  })

  it("onBatch gagal di tengah stream → ditolak dengan galat itu, koneksi diputus", async () => {
    const f = fake()
    const p = streamWholeTable(f.conn, "SELECT", table, 1, async () => { throw new Error("target penuh") }, new AbortController().signal)
    f.stream.push({ id: 1 })
    await expect(within(p)).rejects.toThrow(/target penuh/)
    expect(f.state.destroyed).toBe(1)
  })

  it("signal yang sudah dibatalkan sebelum mulai → langsung ditolak", async () => {
    const f = fake()
    const ac = new AbortController()
    ac.abort()
    await expect(within(streamWholeTable(f.conn, "SELECT", table, 100, async () => {}, ac.signal))).rejects.toThrow(/dibatalkan/)
  })

  it("batal saat flush terakhir → koneksi tidak diputus, hasil sesudah flush selesai", async () => {
    const f = fake()
    const ac = new AbortController()
    let release!: () => void
    let flushed = false
    const p = streamWholeTable(f.conn, "SELECT", table, 100, () => new Promise<void>((r) => (release = () => { flushed = true; r() })), ac.signal)
    f.stream.push({ id: 1 })
    f.stream.push(null)
    await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    let early = false
    p.catch(() => { early = !flushed })
    setTimeout(() => release(), 30)
    await within(p).catch(() => {})
    expect(early).toBe(false)
    expect(f.state.destroyed).toBe(0)
  })

  it("onBatch gagal sesudah koneksi putus → satu penolakan (galat koneksi), galat batch di cause", async () => {
    const f = fake()
    let fail!: () => void
    const p = streamWholeTable(f.conn, "SELECT", table, 1, () => new Promise<void>((_, rej) => (fail = () => rej(new Error("target penuh")))), new AbortController().signal)
    f.stream.push({ id: 1 })
    await new Promise((r) => setTimeout(r, 20))
    f.connection.emit("error", lost())
    fail()
    const err = (await within(p).catch((e: unknown) => e)) as Error & { cause?: Error }
    expect(err.message).toMatch(/Connection lost/)
    expect(err.cause?.message).toBe("target penuh")
  })

  it("tanpa gangguan: semua baris terkirim, listener koneksi dilepas", async () => {
    const f = fake()
    const got: unknown[] = []
    const p = streamWholeTable(f.conn, "SELECT", table, 2, async (rows) => void got.push(...rows), new AbortController().signal)
    for (let i = 1; i <= 5; i++) f.stream.push({ id: i })
    f.stream.push(null)
    await within(p)
    expect(got).toHaveLength(5)
    expect(f.state.destroyed).toBe(0)
    expect(listeners(f)).toBe(0)
  })
})
