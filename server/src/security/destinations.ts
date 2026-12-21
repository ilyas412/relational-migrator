import dns from "node:dns/promises"
import net from "node:net"

/**
 * Outgoing notification destinations (webhook URL, SMTP host) must not reach the server itself or its internal
 * network: an admin account (or whoever takes one over) could otherwise make Portage send requests to 127.0.0.1,
 * the cloud metadata service (169.254.169.254) or LAN services, and read their answers back in the delivery error
 * (server-side request forgery). Installations that deliberately notify an internal webhook or SMTP relay set
 * RM_NOTIFY_ALLOW_PRIVATE=1.
 */
const blocked = new net.BlockList()
for (const [addr, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) blocked.addSubnet(addr, prefix, "ipv4")
for (const [addr, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
] as const) blocked.addSubnet(addr, prefix, "ipv6")

export class BlockedDestinationError extends Error {}

export function privateDestinationsAllowed(): boolean {
  return ["1", "true", "yes", "on"].includes(String(process.env.RM_NOTIFY_ALLOW_PRIVATE ?? "").toLowerCase())
}

/** True for an address in a blocked range; IPv4-mapped IPv6 (::ffff:127.0.0.1) is checked as IPv4. */
export function isBlockedAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return blocked.check(mapped[1], "ipv4")
  const family = net.isIP(address)
  if (!family) return true
  return blocked.check(address, family === 6 ? "ipv6" : "ipv4")
}

/**
 * Resolves a host name and refuses it when any of its addresses is internal. Called when a channel is saved and
 * again right before each delivery (the name may resolve differently later).
 */
export async function assertPublicHost(host: string): Promise<void> {
  if (privateDestinationsAllowed()) return
  const name = host.replace(/^\[(.*)\]$/, "$1")
  let addresses: string[]
  if (net.isIP(name)) addresses = [name]
  else {
    try {
      addresses = (await dns.lookup(name, { all: true, verbatim: true })).map((a) => a.address)
    } catch {
      return // unresolvable: the delivery itself reports the DNS error
    }
  }
  const bad = addresses.find(isBlockedAddress)
  if (bad) {
    throw new BlockedDestinationError(
      `Tujuan ${host} (${bad}) adalah alamat internal (loopback, jaringan privat, link-local, atau metadata cloud) dan diblokir. ` +
        "Untuk instalasi internal yang memang mengirim ke alamat seperti ini, set RM_NOTIFY_ALLOW_PRIVATE=1 di server/.env."
    )
  }
}
