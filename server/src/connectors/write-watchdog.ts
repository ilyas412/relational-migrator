// QA Q12: a target connection that died without a FIN/RST (firewall, NAT, cable) left a write waiting forever: data
// was in flight, so TCP keepalive never probed, and the OS retransmitted for ~15 minutes (tcp_retries2) or more.
// A fixed statement timeout would also kill large transactions that are still progressing. This watchdog asks the
// server instead: a write older than RM_WRITE_STALL_MS whose server session is idle (waiting for us) or gone, twice
// in a row with no byte received in between, is on a dead connection; its socket is destroyed so the write fails
// with a transient error and the job resumes from its checkpoint. A session the server reports as executing is left
// alone however long it runs.
import type { Socket } from "node:net"

/** What the server says about a session: executing a statement, idle waiting for the client, or not there. */
export type SessionState = "busy" | "waiting" | "gone"

interface Entry {
  session: number
  socket: Socket | undefined
  startedAt: number
  suspectBytes: number | null
}

const envMs = (name: string, fallback: number) => {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? v : fallback
}

export function stalledWriteError(waitedMs: number): Error {
  const waited = waitedMs >= 120_000 ? `${Math.round(waitedMs / 60_000)} menit` : `${Math.round(waitedMs / 1000)} detik`
  return Object.assign(
    new Error(
      `Koneksi tulis ke target macet: transaksi tulis berjalan ${waited} dan server target menunggu data dari aplikasi (jaringan putus tanpa pemberitahuan). Koneksi diputus; job menyambung ulang dan melanjutkan dari checkpoint.`
    ),
    { code: "ETIMEDOUT" }
  )
}

export class WriteWatchdog {
  private entries = new Set<Entry>()
  private timer: NodeJS.Timeout | null = null
  private checking = false
  readonly stallMs = envMs("RM_WRITE_STALL_MS", 120_000)
  private readonly checkMs = envMs("RM_WRITE_STALL_CHECK_MS", 15_000)

  /** probe: the state of the given server sessions, read over a separate connection. */
  constructor(private probe: (sessions: number[]) => Promise<Map<number, SessionState>>) {}

  /** Registers a write on a connection; call the returned function when it ends (success or failure). */
  begin(session: number | undefined, socket: Socket | undefined): () => void {
    if (!session || !socket) return () => {}
    const e: Entry = { session, socket, startedAt: Date.now(), suspectBytes: null }
    this.entries.add(e)
    if (!this.timer) {
      this.timer = setInterval(() => void this.check(), this.checkMs)
      this.timer.unref()
    }
    return () => {
      this.entries.delete(e)
      if (!this.entries.size && this.timer) {
        clearInterval(this.timer)
        this.timer = null
      }
    }
  }

  async check(): Promise<void> {
    if (this.checking) return
    const now = Date.now()
    const old = [...this.entries].filter((e) => now - e.startedAt >= this.stallMs)
    if (!old.length) return
    this.checking = true
    try {
      const states = await this.probe(old.map((e) => e.session)).catch(() => null)
      if (!states) return // the server itself is unreachable: keepalive and the driver deal with that
      for (const e of old) {
        if (!this.entries.has(e)) continue
        const state = states.get(e.session) ?? "gone"
        const bytes = e.socket?.bytesRead ?? 0
        if (state === "busy") {
          e.suspectBytes = null
          continue
        }
        if (e.suspectBytes === null || e.suspectBytes !== bytes) {
          // first sighting (or a reply arrived meanwhile: the client is between statements); look again next round
          e.suspectBytes = bytes
          continue
        }
        this.entries.delete(e)
        e.socket?.destroy(stalledWriteError(Date.now() - e.startedAt))
      }
    } finally {
      this.checking = false
    }
  }
}
