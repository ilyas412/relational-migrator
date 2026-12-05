/**
 * Compares two V8 heap snapshots: self size per (type, constructor) and the retainer paths of the largest objects
 * that exist only in the second one.
 *
 *   node --max-old-space-size=6000 --import tsx scripts/heap-diff.ts before.heapsnapshot after.heapsnapshot
 */
import fs from "node:fs"

interface Snap {
  n: number
  type: string[]
  name: string[]
  id: Int32Array | number[]
  self: number[]
  edgesFrom: number[] // first edge index per node
  edgeCount: number[]
  edges: number[]
  edgeFields: number
  nodeFields: number
  edgeTypes: string[]
  strings: string[]
  nodeTypeIdx: number[]
  nameIdx: number[]
  ids: number[]
}

function load(file: string): Snap {
  const j = JSON.parse(fs.readFileSync(file, "utf8"))
  const meta = j.snapshot.meta
  const nf = meta.node_fields.length
  const ef = meta.edge_fields.length
  const types: string[] = meta.node_types[0]
  const edgeTypes: string[] = meta.edge_types[0]
  const iType = meta.node_fields.indexOf("type")
  const iName = meta.node_fields.indexOf("name")
  const iId = meta.node_fields.indexOf("id")
  const iSelf = meta.node_fields.indexOf("self_size")
  const iEc = meta.node_fields.indexOf("edge_count")
  const nodes: number[] = j.nodes
  const n = nodes.length / nf
  const self: number[] = new Array(n)
  const ec: number[] = new Array(n)
  const from: number[] = new Array(n)
  const nodeTypeIdx: number[] = new Array(n)
  const nameIdx: number[] = new Array(n)
  const ids: number[] = new Array(n)
  let e = 0
  for (let i = 0; i < n; i++) {
    self[i] = nodes[i * nf + iSelf]
    ec[i] = nodes[i * nf + iEc]
    nodeTypeIdx[i] = nodes[i * nf + iType]
    nameIdx[i] = nodes[i * nf + iName]
    ids[i] = nodes[i * nf + iId]
    from[i] = e
    e += ec[i] * ef
  }
  return { n, type: types, name: [], id: [], self, edgesFrom: from, edgeCount: ec, edges: j.edges, edgeFields: ef, nodeFields: nf, edgeTypes, strings: j.strings, nodeTypeIdx, nameIdx, ids }
}

const label = (s: Snap, i: number) => `${s.type[s.nodeTypeIdx[i]]}:${s.strings[s.nameIdx[i]].slice(0, 60)}`

function byCtor(s: Snap) {
  const m = new Map<string, { size: number; count: number }>()
  for (let i = 0; i < s.n; i++) {
    const k = label(s, i)
    const v = m.get(k) ?? { size: 0, count: 0 }
    v.size += s.self[i]
    v.count++
    m.set(k, v)
  }
  return m
}

const [a, b] = process.argv.slice(2)
const A = load(a)
const B = load(b)
const total = (s: Snap) => s.self.reduce((x, y) => x + y, 0)
console.log(`total self size: ${(total(A) / 1e6).toFixed(1)} MB → ${(total(B) / 1e6).toFixed(1)} MB; nodes ${A.n} → ${B.n}`)
const ma = byCtor(A)
const mb = byCtor(B)
const rows = [...mb.entries()].map(([k, v]) => ({ k, d: v.size - (ma.get(k)?.size ?? 0), size: v.size, dc: v.count - (ma.get(k)?.count ?? 0) }))
rows.sort((x, y) => y.d - x.d)
console.log("\nterbesar bertambah (self size):")
for (const r of rows.slice(0, 25)) console.log(`  ${(r.d / 1e6).toFixed(2).padStart(8)} MB  (+${r.dc} obj, total ${(r.size / 1e6).toFixed(1)} MB)  ${r.k}`)

// retainers in B for the largest new nodes
const idsA = new Set(A.ids)
const rev: number[][] = Array.from({ length: B.n }, () => [])
const edgeToNode = (ei: number) => B.edges[ei + 2] / B.nodeFields
for (let i = 0; i < B.n; i++) {
  for (let k = 0; k < B.edgeCount[i]; k++) {
    const ei = B.edgesFrom[i] + k * B.edgeFields
    const et = B.edgeTypes[B.edges[ei]]
    if (et === "weak") continue
    rev[edgeToNode(ei)].push(i * 1e6 + k) // encode (from, edge index)
  }
}
const edgeName = (from: number, k: number) => {
  const ei = B.edgesFrom[from] + k * B.edgeFields
  const et = B.edgeTypes[B.edges[ei]]
  const nm = B.edges[ei + 1]
  return et === "element" || et === "hidden" ? `[${nm}]` : B.strings[nm]
}
const big = [...Array(B.n).keys()].filter((i) => !idsA.has(B.ids[i]) && B.self[i] > 256 * 1024).sort((x, y) => B.self[y] - B.self[x])
console.log(`\nobjek baru > 256 KB: ${big.length}, total ${(big.reduce((x, i) => x + B.self[i], 0) / 1e6).toFixed(1)} MB`)
for (const i of big.slice(0, Number(process.env.PATHS ?? 6))) {
  console.log(`\n${(B.self[i] / 1e6).toFixed(2)} MB ${label(B, i)}`)
  // BFS up to the root (node 0) along the first non-weak retainers
  let cur = i
  const seen = new Set<number>([i])
  for (let depth = 0; depth < 25; depth++) {
    const r = rev[cur].find((x) => !seen.has(Math.floor(x / 1e6)))
    if (r === undefined) break
    const from = Math.floor(r / 1e6)
    const k = r % 1e6
    console.log(`   ← .${edgeName(from, k)} of ${label(B, from)}`)
    seen.add(from)
    cur = from
    if (from === 0) break
  }
}
