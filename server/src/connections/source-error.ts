/**
 * Marks an error thrown by a source connector (introspect) so a route can tell "the source said no" (session killed,
 * connection lost, no permission: the user's to fix, 400) from a fault of the app itself (metadata DB down: 500, logged).
 * The error object is kept as is (message, code) so isTransientError and retries see the same thing as before.
 */
const SOURCE_READ = Symbol.for("rm.sourceRead")

export function markSourceRead<T>(err: T): T {
  if (err && typeof err === "object") {
    try {
      Object.defineProperty(err, SOURCE_READ, { value: true, enumerable: false })
    } catch {
      // frozen error object: stays unmarked, the route then treats it as before (500)
    }
  }
  return err
}

export const isSourceReadError = (err: unknown): boolean =>
  !!err && typeof err === "object" && (err as Record<symbol, unknown>)[SOURCE_READ] === true
