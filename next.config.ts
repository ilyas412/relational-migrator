import type { NextConfig } from "next"
import { baselineCsp } from "./lib/csp"

const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
]

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    // pages get a per-request nonce CSP from proxy.ts; static files get the baseline (no inline script at all).
    // /api/* is forwarded to the Fastify API by app/api/[...path]/route.ts (API_URL, read at runtime).
    const csp = [{ key: "Content-Security-Policy", value: baselineCsp }]
    return [
      { source: "/:path*", headers: securityHeaders },
      { source: "/_next/:path*", headers: csp },
    ]
  },
}

export default nextConfig
