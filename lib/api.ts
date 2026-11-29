/** Thin client for the backend API (proxied by Next.js under /api). */

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly details?: unknown
  ) {
    super(message)
  }
}

export async function api<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal } = {}
): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers:
        init.body === undefined
          ? undefined
          : { "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      credentials: "same-origin",
      signal: init.signal,
    })
  } catch {
    throw new ApiError(
      "Tidak bisa menghubungi server API. Pastikan backend berjalan (npm run dev di folder server).",
      0
    )
  }
  const text = await res.text()
  let data: unknown = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = { error: text.slice(0, 300) }
    }
  }
  if (!res.ok) {
    const body = (data ?? {}) as { error?: string; details?: unknown }
    if (
      res.status === 401 &&
      typeof window !== "undefined" &&
      !path.startsWith("/api/auth/")
    ) {
      const next = encodeURIComponent(
        window.location.pathname + window.location.search
      )
      // full page load on purpose: drops every cached response of the expired session
      window.location.replace(
        new URL(`/login?next=${next}`, window.location.origin).toString()
      )
    }
    if (res.status >= 500 && !body.error) {
      throw new ApiError(
        "Server API tidak merespons dengan benar. Periksa apakah backend berjalan.",
        res.status
      )
    }
    throw new ApiError(
      body.error ?? `Permintaan gagal (${res.status})`,
      res.status,
      body.details
    )
  }
  return data as T
}

export const fetcher = <T>(path: string) => api<T>(path)

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
