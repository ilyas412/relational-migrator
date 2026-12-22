import type { NextConfig } from "next"
import { baselineCsp } from "./lib/csp"

/** Backend API (Fastify). Override with API_URL when the API runs elsewhere. */
const API_URL = (process.env.API_URL ?? "http://127.0.0.1:4000").replace(
  /\/+$/,
  ""
)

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
    // /api is rewritten to Fastify, whose responses do not pass through these headers.
    const csp = [{ key: "Content-Security-Policy", value: baselineCsp }]
    return [
      { source: "/:path*", headers: securityHeaders },
      { source: "/_next/:path*", headers: csp },
    ]
  },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API_URL}/api/:path*` }]
  },
  experimental: {
    // schema introspection, plans and validations can take a while on big databases
    proxyTimeout: 300_000,
  },
}

export default nextConfig
