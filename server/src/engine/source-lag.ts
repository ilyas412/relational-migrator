import type { SnapshotPoint } from "../connectors/types.js"

/**
 * Lag measured from the source log position (stress test B2). Events only arrive once the source has decoded
 * a whole transaction (PostgreSQL decodes a big transaction for tens of seconds before sending anything), so a lag
 * computed from received events alone reads 0 / idle while changes are still waiting at the source.
 *
 * Every probe records the source's log head at that moment. A head the reader has not reached yet holds changes
 * committed no later than the probe time, so they wait for at least `now - probe time`.
 * The latest probe alone does not count: on a busy server the head is always a few bytes ahead of the reader.
 */
export class SourceProgress {
  private probes: { at: number; head: SnapshotPoint }[] = []
  private lastRead: SnapshotPoint | null = null
  /** The latest probe found the reader far behind (source-specific, e.g. MBs of WAL): it counts on its own. */
  private far = false
  /** Last time the reader's position moved (or was first seen). */
  readMovedAt = 0

  constructor(private readonly compare: (a: SnapshotPoint, b: SnapshotPoint) => number) {}

  record(at: number, head: SnapshotPoint | null | undefined, read: SnapshotPoint | null | undefined, far = false): void {
    if (!head || !read) return
    this.far = far
    if (!this.lastRead || this.compare(read, this.lastRead) !== 0) this.readMovedAt = at
    this.lastRead = read
    this.probes.push({ at, head })
    this.probes = this.probes.filter((p) => this.compare(p.head, read) > 0)
    // an hour of probes every 5 s at most; the oldest one carries the lag
    if (this.probes.length > 1000) this.probes.splice(1, this.probes.length - 1000)
  }

  /** Time of the oldest log head (before the latest probe) the reader has not reached; null when caught up. */
  unreadSince(): number | null {
    return this.probes.length >= 2 || (this.far && this.probes.length) ? this.probes[0].at : null
  }

  reset(): void {
    this.probes = []
    this.lastRead = null
    this.far = false
  }
}
