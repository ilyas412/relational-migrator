import type { NextConfig } from "next"

/** Backend API (Fastify). Override with API_URL when the API runs elsewhere. */
const API_URL = (process.env.API_URL ?? "http://127.0.0.1:4000").replace(
  /\/+$/,
  ""
)

/**
 * Security headers for every page. Next.js inlines its bootstrap scripts, so script-src needs 'unsafe-inline'
 * (a nonce would make every page dynamic); 'unsafe-eval' only for `next dev` (fast refresh). Everything else, including
 * fonts (bundled @fontsource) and API calls (same origin, /api rewritten to the API), stays on 'self'.
 */
const dev = process.env.NODE_ENV !== "production"
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self'${dev ? " ws: wss:" : ""}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ")
const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
]

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }]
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
