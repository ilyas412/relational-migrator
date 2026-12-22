import { NextResponse, type NextRequest } from "next/server"
import { pageCsp } from "@/lib/csp"

/**
 * A fresh CSP nonce for every page request (Next.js 16 "proxy", formerly middleware). Next.js reads the nonce from the
 * request's Content-Security-Policy header and adds it to its own scripts; the root layout passes it to next-themes.
 */
export function proxy(request: NextRequest) {
  if (request.nextUrl.pathname.startsWith("/api/")) return apiHeaders(request)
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

/**
 * /api/*: move the client's X-Forwarded-For aside so Next.js fills X-Forwarded-For with the real socket address;
 * app/api/[...path]/route.ts then forwards "<claimed>, <peer>" to the API.
 */
function apiHeaders(request: NextRequest) {
  const headers = new Headers(request.headers)
  const claimed = headers.get("x-forwarded-for")
  headers.delete("x-rm-claimed-for")
  if (claimed) headers.set("x-rm-claimed-for", claimed)
  headers.delete("x-forwarded-for")
  return NextResponse.next({ request: { headers } })
}

export const config = {
  matcher: [
    {
      // pages (nonce CSP): not the API, static files, or prefetches
      source: "/((?!api/|_next/static|_next/image|favicon.ico|icon.svg|brand/).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
    // API: X-Forwarded-For chain (see apiHeaders)
    "/api/:path*",
  ],
}
