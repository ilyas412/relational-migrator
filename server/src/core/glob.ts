/**
 * Case-insensitive glob match (`*` any run, `?` one character) without a regex: greedy with one backtrack point, so
 * O(name × pattern) for any pattern. A glob turned into a regex (`*a*a*a…` → `.*a.*a.*a…`) backtracks polynomially.
 */
export function globMatch(pattern: string, name: string): boolean {
  const p = pattern.toLowerCase()
  const s = name.toLowerCase()
  let i = 0
  let j = 0
  let star = -1
  let mark = 0
  while (i < s.length) {
    if (j < p.length && (p[j] === "?" || p[j] === s[i])) {
      i++
      j++
    } else if (j < p.length && p[j] === "*") {
      star = j++
      mark = i
    } else if (star >= 0) {
      j = star + 1
      i = ++mark
    } else return false
  }
  while (j < p.length && p[j] === "*") j++
  return j === p.length
}
