/**
 * QA Q12: first TCP keepalive probe after this much idle time, on every connection (metadata, sources, targets,
 * CDC streams). Node >= 22 (libuv >= 1.49) then probes every second, 10 times, so a dead idle connection is noticed
 * in about 40 s instead of the OS default (net.ipv4.tcp_keepalive_time, often 2 hours). SQL Server (tedious)
 * already uses 30 s.
 */
export const KEEPALIVE_MS = 30_000
