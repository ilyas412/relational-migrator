/**
 * Content Security Policy. Pages get a fresh nonce per request (proxy.ts): script-src allows only scripts carrying that
 * nonce plus what they load ('strict-dynamic'), so an injected inline script does not run. style-src keeps
 * 'unsafe-inline': a nonce does not cover style="" attributes, which React components use (progress bars, charts),
 * and with a nonce present browsers would ignore 'unsafe-inline'. 'unsafe-eval' only for `next dev` (fast refresh).
 */
const dev = process.env.NODE_ENV !== "production"

const common = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self'${dev ? " ws: wss:" : ""}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
]

/** CSP for an HTML page rendered with this nonce. */
export function pageCsp(nonce: string) {
  return [`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`, ...common].join("; ")
}

/** CSP for responses the proxy does not touch (static files under /_next): no inline script at all. */
export const baselineCsp = [`script-src 'self'${dev ? " 'unsafe-eval'" : ""}`, ...common].join("; ")
