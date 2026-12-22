import { NextResponse, type NextRequest } from "next/server"
import { pageCsp } from "@/lib/csp"

/**
 * A fresh CSP nonce for every page request (Next.js 16 "proxy", formerly middleware). Next.js reads the nonce from the
 * request's Content-Security-Policy header and adds it to its own scripts; the root layout passes it to next-themes.
 */
export function proxy(request: NextRequest) {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  const nonce = btoa(String.fromCharCode(...bytes))
  const csp = pageCsp(nonce)
  const requestHeaders = new Headers(request.headers)
  requestHeaders.set("x-nonce", nonce)
  requestHeaders.set("Content-Security-Policy", csp)
  const response = NextResponse.next({ request: { headers: requestHeaders } })
  response.headers.set("Content-Security-Policy", csp)
  return response
}

export const config = {
  matcher: [
    {
      // pages only: not the API (rewritten to Fastify), static files, or prefetches
      source: "/((?!api|_next/static|_next/image|favicon.ico|icon.svg|brand/).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
}
