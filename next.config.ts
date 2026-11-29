import type { NextConfig } from "next"

/** Backend API (Fastify). Override with API_URL when the API runs elsewhere. */
const API_URL = (process.env.API_URL ?? "http://127.0.0.1:4000").replace(
  /\/+$/,
  ""
)

const nextConfig: NextConfig = {
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API_URL}/api/:path*` }]
  },
  experimental: {
    // schema introspection, plans and validations can take a while on big databases
    proxyTimeout: 300_000,
  },
}

export default nextConfig
