import type { NextRequest } from "next/server"

/**
 * Forwards /api/* to the Fastify API (replaces a next.config rewrite). A rewrite passes the client's X-Forwarded-For
 * through untouched and never adds the address it received the request from, so anyone reaching this server directly
 * could make the API believe any client IP (login limits per IP, audit log). Here the chain is built like a real proxy:
 * proxy.ts moves the client-supplied header to x-rm-claimed-for and removes X-Forwarded-For, Next.js then fills
 * X-Forwarded-For with the socket's remote address, and the API receives "<claimed>, <real peer>". The API trusts
 * the claimed part only when the peer is loopback or listed in RM_TRUSTED_PROXIES.
 */
const API_URL = (process.env.API_URL ?? "http://127.0.0.1:4000").replace(/\/+$/, "")
const DROP_REQUEST = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "host", "content-length", "x-rm-claimed-for"]
const DROP_RESPONSE = ["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length"]

export const dynamic = "force-dynamic"

async function forward(req: NextRequest): Promise<Response> {
  const headers = new Headers(req.headers)
  for (const h of DROP_REQUEST) headers.delete(h)
  const peer = req.headers.get("x-forwarded-for") ?? ""
  const claimed = req.headers.get("x-rm-claimed-for")
  headers.set("x-forwarded-for", [claimed, peer].filter(Boolean).join(", "))
  headers.set("x-forwarded-host", req.headers.get("host") ?? "")
  const hasBody = req.method !== "GET" && req.method !== "HEAD"
  let res: Response
  try {
    res = await fetch(API_URL + req.nextUrl.pathname + req.nextUrl.search, {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      redirect: "manual",
      cache: "no-store",
      signal: req.signal,
      // @ts-expect-error Node fetch needs duplex for a streamed request body
      duplex: "half",
    })
  } catch {
    return Response.json({ error: "API tidak dapat dihubungi. Periksa service rm-api." }, { status: 502 })
  }
  const out = new Headers(res.headers)
  for (const h of DROP_RESPONSE) out.delete(h)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
}

export { forward as GET, forward as POST, forward as PUT, forward as PATCH, forward as DELETE, forward as OPTIONS, forward as HEAD }
