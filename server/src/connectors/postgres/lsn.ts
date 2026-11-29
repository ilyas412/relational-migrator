/** PostgreSQL LSN helpers ("16/B374D848" ↔ bigint). */
export function lsnToBigInt(lsn: string): bigint {
  const [hi, lo] = lsn.split("/")
  if (hi === undefined || lo === undefined) throw new Error(`LSN tidak valid: ${lsn}`)
  return (BigInt(`0x${hi}`) << 32n) + BigInt(`0x${lo}`)
}

export function bigIntToLsn(n: bigint): string {
  const hi = n >> 32n
  const lo = n & 0xffffffffn
  return `${hi.toString(16).toUpperCase()}/${lo.toString(16).toUpperCase()}`
}

export function compareLsn(a: string, b: string): number {
  const x = lsnToBigInt(a)
  const y = lsnToBigInt(b)
  return x < y ? -1 : x > y ? 1 : 0
}

export function maxLsn(a: string, b: string): string {
  return compareLsn(a, b) >= 0 ? a : b
}
