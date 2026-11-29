/**
 * Small, safe expression language for processors (filter, set, default).
 * No eval, no access to globals or prototypes.
 *
 *   status == 'active' && total > 100
 *   upper(trim(name))            concat(first_name, ' ', last_name)
 *   address.city                 `nama kolom dengan spasi`
 *   country in ['ID', 'SG']      total > 0 ? 'paid' : 'free'
 */
import crypto from "node:crypto"
import { checkRegexInput, compileRegex } from "./regex.js"
import { toPlainJson, unwrapBson, toCanonicalTimestamptz, toCanonicalDate } from "./canonical.js"

export class ExpressionError extends Error {
  constructor(
    message: string,
    public readonly position?: number
  ) {
    super(position !== undefined ? `${message} (posisi ${position + 1})` : message)
  }
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

type TokenType = "num" | "str" | "ident" | "op" | "punc" | "eof"
interface Token {
  type: TokenType
  value: string
  pos: number
}

const OPERATORS = ["===", "!==", "==", "!=", "<=", ">=", "&&", "||", "??", "<", ">", "+", "-", "*", "/", "%", "!", "?", ":"]
const PUNCT = ["(", ")", "[", "]", ",", "."]

function tokenize(src: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i))!
      tokens.push({ type: "num", value: m[0], pos: i })
      i += m[0].length
      continue
    }
    if (c === "'" || c === '"') {
      let j = i + 1
      let out = ""
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") {
          const n = src[j + 1]
          const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"' }
          if (n === undefined) throw new ExpressionError("Teks tidak ditutup", i)
          out += map[n] ?? n
          j += 2
          continue
        }
        out += src[j]
        j++
      }
      if (j >= src.length) throw new ExpressionError("Teks tidak ditutup", i)
      tokens.push({ type: "str", value: out, pos: i })
      i = j + 1
      continue
    }
    if (c === "`") {
      const end = src.indexOf("`", i + 1)
      if (end < 0) throw new ExpressionError("Nama kolom dengan ` tidak ditutup", i)
      tokens.push({ type: "ident", value: src.slice(i + 1, end), pos: i })
      i = end + 1
      continue
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i))!
      tokens.push({ type: "ident", value: m[0], pos: i })
      i += m[0].length
      continue
    }
    const op = OPERATORS.find((o) => src.startsWith(o, i))
    if (op) {
      tokens.push({ type: "op", value: op, pos: i })
      i += op.length
      continue
    }
    if (PUNCT.includes(c)) {
      tokens.push({ type: "punc", value: c, pos: i })
      i++
      continue
    }
    throw new ExpressionError(`Karakter tidak dikenal "${c}"`, i)
  }
  tokens.push({ type: "eof", value: "", pos: src.length })
  return tokens
}

// ---------------------------------------------------------------------------
// Parser (Pratt)
// ---------------------------------------------------------------------------

export type Node =
  | { t: "lit"; v: unknown }
  | { t: "field"; path: string[] }
  | { t: "unary"; op: string; arg: Node }
  | { t: "bin"; op: string; left: Node; right: Node }
  | { t: "cond"; test: Node; then: Node; else: Node }
  | { t: "call"; name: string; args: Node[] }
  | { t: "list"; items: Node[] }
  | { t: "in"; left: Node; right: Node; negate: boolean }

const BINARY_PRECEDENCE: Record<string, number> = {
  "??": 1,
  "||": 2,
  or: 2,
  "&&": 3,
  and: 3,
  "==": 4,
  "!=": 4,
  "===": 4,
  "!==": 4,
  "<": 5,
  "<=": 5,
  ">": 5,
  ">=": 5,
  in: 5,
  "+": 6,
  "-": 6,
  "*": 7,
  "/": 7,
  "%": 7,
}

class Parser {
  private i = 0
  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.i]
  }
  private next(): Token {
    return this.tokens[this.i++]
  }
  private expect(type: TokenType, value?: string): Token {
    const t = this.next()
    if (t.type !== type || (value !== undefined && t.value !== value)) {
      throw new ExpressionError(`Diharapkan "${value ?? type}" tetapi ditemukan "${t.value || "akhir ekspresi"}"`, t.pos)
    }
    return t
  }

  parse(): Node {
    const node = this.expression(0)
    const t = this.peek()
    if (t.type !== "eof") throw new ExpressionError(`Token tidak terduga "${t.value}"`, t.pos)
    return node
  }

  private binaryOp(t: Token): string | null {
    if (t.type === "op" && BINARY_PRECEDENCE[t.value] !== undefined) return t.value
    if (t.type === "ident" && ["and", "or", "in"].includes(t.value.toLowerCase())) return t.value.toLowerCase()
    if (t.type === "ident" && t.value.toLowerCase() === "not" && this.tokens[this.i + 1]?.value.toLowerCase() === "in") return "not in"
    return null
  }

  private expression(minPrec: number): Node {
    let left = this.prefix()
    for (;;) {
      const t = this.peek()
      // ternary has the lowest precedence
      if (t.type === "op" && t.value === "?" && minPrec === 0) {
        this.next()
        const thenNode = this.expression(0)
        this.expect("op", ":")
        const elseNode = this.expression(0)
        left = { t: "cond", test: left, then: thenNode, else: elseNode }
        continue
      }
      const op = this.binaryOp(t)
      if (!op) break
      const prec = op === "not in" ? BINARY_PRECEDENCE.in : BINARY_PRECEDENCE[op]
      if (prec <= minPrec) break
      this.next()
      if (op === "not in") this.next()
      const right = this.expression(prec)
      if (op === "in" || op === "not in") left = { t: "in", left, right, negate: op === "not in" }
      else left = { t: "bin", op: op === "and" ? "&&" : op === "or" ? "||" : op, left, right }
    }
    return left
  }

  private prefix(): Node {
    const t = this.next()
    if (t.type === "num") return { t: "lit", v: Number(t.value) }
    if (t.type === "str") return { t: "lit", v: t.value }
    if (t.type === "op" && (t.value === "-" || t.value === "!" || t.value === "+")) {
      return { t: "unary", op: t.value, arg: this.expression(8) }
    }
    if (t.type === "punc" && t.value === "(") {
      const e = this.expression(0)
      this.expect("punc", ")")
      return e
    }
    if (t.type === "punc" && t.value === "[") {
      const items: Node[] = []
      if (!(this.peek().type === "punc" && this.peek().value === "]")) {
        for (;;) {
          items.push(this.expression(0))
          if (this.peek().type === "punc" && this.peek().value === ",") {
            this.next()
            continue
          }
          break
        }
      }
      this.expect("punc", "]")
      return { t: "list", items }
    }
    if (t.type === "ident") {
      const lower = t.value.toLowerCase()
      if (lower === "true") return { t: "lit", v: true }
      if (lower === "false") return { t: "lit", v: false }
      if (lower === "null") return { t: "lit", v: null }
      if (lower === "not") return { t: "unary", op: "!", arg: this.expression(8) }
      if (this.peek().type === "punc" && this.peek().value === "(") {
        this.next()
        const args: Node[] = []
        if (!(this.peek().type === "punc" && this.peek().value === ")")) {
          for (;;) {
            args.push(this.expression(0))
            if (this.peek().type === "punc" && this.peek().value === ",") {
              this.next()
              continue
            }
            break
          }
        }
        this.expect("punc", ")")
        if (!Object.prototype.hasOwnProperty.call(FUNCTIONS, lower)) {
          throw new ExpressionError(`Fungsi tidak dikenal: ${t.value}`, t.pos)
        }
        return { t: "call", name: lower, args }
      }
      const path = [t.value]
      while (this.peek().type === "punc" && this.peek().value === ".") {
        this.next()
        const part = this.next()
        if (part.type !== "ident") throw new ExpressionError("Nama field setelah titik tidak valid", part.pos)
        path.push(part.value)
      }
      return { t: "field", path }
    }
    throw new ExpressionError(`Token tidak terduga "${t.value || "akhir ekspresi"}"`, t.pos)
  }
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/** Converts BSON wrappers and bigint-safe values to plain JS for evaluation. */
function plain(v: unknown): unknown {
  if (v === undefined) return null
  if (v && typeof v === "object" && "_bsontype" in (v as object)) return unwrapBson(v)
  return v
}

function num(v: unknown, fn: string): number {
  const p = plain(v)
  if (p === null) return NaN
  if (typeof p === "number") return p
  if (typeof p === "bigint") return Number(p)
  if (typeof p === "boolean") return p ? 1 : 0
  if (typeof p === "string" && p.trim() !== "" && !Number.isNaN(Number(p))) return Number(p)
  throw new ExpressionError(`${fn}: nilai "${String(p)}" bukan angka`)
}

function str(v: unknown): string {
  const p = plain(v)
  if (p === null) return ""
  if (typeof p === "string") return p
  if (Buffer.isBuffer(p)) return p.toString("base64")
  if (p instanceof Date) return p.toISOString()
  if (typeof p === "object") return JSON.stringify(toPlainJson(p))
  return String(p)
}

function truthy(v: unknown): boolean {
  const p = plain(v)
  if (p === null || p === undefined) return false
  if (typeof p === "bigint") return p !== 0n
  if (typeof p === "string") return p.length > 0
  return Boolean(p)
}

/** Exact integer arithmetic when a bigint meets another integer. */
function asBigPair(a: unknown, b: unknown): [bigint, bigint] | null {
  if (typeof a !== "bigint" && typeof b !== "bigint") return null
  const toBig = (v: unknown) =>
    typeof v === "bigint" ? v : typeof v === "number" && Number.isInteger(v) ? BigInt(v) : null
  const x = toBig(a)
  const y = toBig(b)
  return x !== null && y !== null ? [x, y] : null
}

function looseEquals(a: unknown, b: unknown): boolean {
  const x = plain(a)
  const y = plain(b)
  if (x === null || y === null) return x === y
  if ((typeof x === "number" || typeof x === "bigint") && (typeof y === "number" || typeof y === "bigint")) {
    return Number(x) === Number(y) || (typeof x === "bigint" && typeof y === "bigint" && x === y)
  }
  if (typeof x === "number" && typeof y === "string" && y.trim() !== "") return x === Number(y)
  if (typeof y === "number" && typeof x === "string" && x.trim() !== "") return y === Number(x)
  if (x instanceof Date && y instanceof Date) return x.getTime() === y.getTime()
  if (typeof x === "object" || typeof y === "object") {
    return JSON.stringify(toPlainJson(x)) === JSON.stringify(toPlainJson(y))
  }
  return x === y
}

function compare(a: unknown, b: unknown): number {
  const x = plain(a)
  const y = plain(b)
  if (x === null || y === null) return NaN
  if ((typeof x === "number" || typeof x === "bigint") && (typeof y === "number" || typeof y === "bigint")) {
    if (typeof x === "bigint" && typeof y === "bigint") return x < y ? -1 : x > y ? 1 : 0
    return Number(x) - Number(y)
  }
  if ((typeof x === "number" || typeof x === "bigint") && typeof y === "string") return Number(x) - Number(y)
  if (typeof x === "string" && (typeof y === "number" || typeof y === "bigint")) return Number(x) - Number(y)
  const sx = x instanceof Date ? x.toISOString() : String(x)
  const sy = y instanceof Date ? y.toISOString() : String(y)
  return sx < sy ? -1 : sx > sy ? 1 : 0
}

type Fn = (args: unknown[]) => unknown

const arity = (name: string, args: unknown[], min: number, max = min) => {
  if (args.length < min || args.length > max) {
    throw new ExpressionError(`${name}() butuh ${min === max ? min : `${min}-${max}`} argumen, diberi ${args.length}`)
  }
}

/** Longest string any expression may produce (guards memory). */
const MAX_STRING = 10_000_000

function padLength(name: string, v: unknown): number {
  const n = num(v, name)
  if (n > MAX_STRING) throw new ExpressionError(`${name}(): panjang maksimum ${MAX_STRING.toLocaleString("id-ID")} karakter`)
  return n
}

export const FUNCTIONS: Record<string, Fn> = {
  upper: (a) => (arity("upper", a, 1), plain(a[0]) === null ? null : str(a[0]).toUpperCase()),
  lower: (a) => (arity("lower", a, 1), plain(a[0]) === null ? null : str(a[0]).toLowerCase()),
  trim: (a) => (arity("trim", a, 1), plain(a[0]) === null ? null : str(a[0]).trim()),
  length: (a) => {
    arity("length", a, 1)
    const p = plain(a[0])
    if (p === null) return null
    if (Array.isArray(p)) return p.length
    return [...str(p)].length
  },
  substring: (a) => {
    arity("substring", a, 2, 3)
    if (plain(a[0]) === null) return null
    const chars = [...str(a[0])]
    const start = Math.max(0, Math.trunc(num(a[1], "substring")))
    const len = a.length === 3 ? Math.max(0, Math.trunc(num(a[2], "substring"))) : undefined
    return chars.slice(start, len === undefined ? undefined : start + len).join("")
  },
  left: (a) => (arity("left", a, 2), plain(a[0]) === null ? null : [...str(a[0])].slice(0, Math.max(0, num(a[1], "left"))).join("")),
  right: (a) => {
    arity("right", a, 2)
    if (plain(a[0]) === null) return null
    const chars = [...str(a[0])]
    const n = Math.max(0, num(a[1], "right"))
    return n === 0 ? "" : chars.slice(-n).join("")
  },
  concat: (a) => a.map((v) => str(v)).join(""),
  coalesce: (a) => a.find((v) => plain(v) !== null) ?? null,
  if: (a) => (arity("if", a, 3), truthy(a[0]) ? a[1] : a[2]),
  isnull: (a) => (arity("isNull", a, 1), plain(a[0]) === null),
  isempty: (a) => {
    arity("isEmpty", a, 1)
    const p = plain(a[0])
    return p === null || p === "" || (Array.isArray(p) && p.length === 0)
  },
  replace: (a) => (arity("replace", a, 3), plain(a[0]) === null ? null : str(a[0]).split(str(a[1])).join(str(a[2]))),
  regexmatch: (a) => {
    arity("regexMatch", a, 2, 3)
    if (plain(a[0]) === null) return false
    const text = str(a[0])
    checkRegexInput(text)
    return safeRegex(str(a[1]), a.length === 3 ? str(a[2]) : "").test(text)
  },
  regexreplace: (a) => {
    arity("regexReplace", a, 3, 4)
    if (plain(a[0]) === null) return null
    const flags = a.length === 4 ? str(a[3]) : "g"
    const text = str(a[0])
    checkRegexInput(text)
    return text.replace(safeRegex(str(a[1]), flags), str(a[2]))
  },
  contains: (a) => (arity("contains", a, 2), str(a[0]).includes(str(a[1]))),
  startswith: (a) => (arity("startsWith", a, 2), str(a[0]).startsWith(str(a[1]))),
  endswith: (a) => (arity("endsWith", a, 2), str(a[0]).endsWith(str(a[1]))),
  lpad: (a) => (arity("lpad", a, 2, 3), plain(a[0]) === null ? null : str(a[0]).padStart(padLength("lpad", a[1]), a.length === 3 ? str(a[2]) : " ")),
  rpad: (a) => (arity("rpad", a, 2, 3), plain(a[0]) === null ? null : str(a[0]).padEnd(padLength("rpad", a[1]), a.length === 3 ? str(a[2]) : " ")),
  split: (a) => (arity("split", a, 2), plain(a[0]) === null ? null : str(a[0]).split(str(a[1]))),
  join: (a) => {
    arity("join", a, 2)
    const p = plain(a[0])
    if (p === null) return null
    if (!Array.isArray(p)) throw new ExpressionError("join(): argumen pertama harus array")
    return p.map((v) => str(v)).join(str(a[1]))
  },
  tostring: (a) => (arity("toString", a, 1), plain(a[0]) === null ? null : str(a[0])),
  tonumber: (a) => {
    arity("toNumber", a, 1)
    if (plain(a[0]) === null) return null
    const n = num(a[0], "toNumber")
    if (Number.isNaN(n)) throw new ExpressionError(`toNumber(): "${str(a[0])}" bukan angka`)
    return n
  },
  toint: (a) => {
    arity("toInt", a, 1)
    if (plain(a[0]) === null) return null
    const n = num(a[0], "toInt")
    if (Number.isNaN(n)) throw new ExpressionError(`toInt(): "${str(a[0])}" bukan angka`)
    return Math.trunc(n)
  },
  round: (a) => {
    arity("round", a, 1, 2)
    if (plain(a[0]) === null) return null
    const digits = a.length === 2 ? Math.trunc(num(a[1], "round")) : 0
    const f = 10 ** digits
    const n = num(a[0], "round")
    return Math.sign(n) * Math.round(Math.abs(n) * f + Number.EPSILON) / f
  },
  floor: (a) => (arity("floor", a, 1), plain(a[0]) === null ? null : Math.floor(num(a[0], "floor"))),
  ceil: (a) => (arity("ceil", a, 1), plain(a[0]) === null ? null : Math.ceil(num(a[0], "ceil"))),
  abs: (a) => (arity("abs", a, 1), plain(a[0]) === null ? null : Math.abs(num(a[0], "abs"))),
  min: (a) => (a.some((v) => plain(v) === null) ? null : Math.min(...a.map((v) => num(v, "min")))),
  max: (a) => (a.some((v) => plain(v) === null) ? null : Math.max(...a.map((v) => num(v, "max")))),
  now: (a) => (arity("now", a, 0), toCanonicalTimestamptz(new Date())),
  today: (a) => (arity("today", a, 0), toCanonicalDate(new Date())),
  year: (a) => (arity("year", a, 1), plain(a[0]) === null ? null : Number(toCanonicalDate(plain(a[0])).slice(0, 4))),
  month: (a) => (arity("month", a, 1), plain(a[0]) === null ? null : Number(toCanonicalDate(plain(a[0])).slice(5, 7))),
  day: (a) => (arity("day", a, 1), plain(a[0]) === null ? null : Number(toCanonicalDate(plain(a[0])).slice(8, 10))),
  sha256: (a) => (arity("sha256", a, 1), plain(a[0]) === null ? null : crypto.createHash("sha256").update(str(a[0])).digest("hex")),
  md5: (a) => (arity("md5", a, 1), plain(a[0]) === null ? null : crypto.createHash("md5").update(str(a[0])).digest("hex")),
  jsonparse: (a) => {
    arity("jsonParse", a, 1)
    if (plain(a[0]) === null) return null
    try {
      return JSON.parse(str(a[0]))
    } catch {
      throw new ExpressionError("jsonParse(): teks bukan JSON yang valid")
    }
  },
  jsonstringify: (a) => (arity("jsonStringify", a, 1), JSON.stringify(toPlainJson(plain(a[0])))),
}

const regexCache = new Map<string, RegExp>()
function safeRegex(pattern: string, flags: string): RegExp {
  const key = `${flags}/${pattern}`
  let re = regexCache.get(key)
  if (!re) {
    if (pattern.length > 500) throw new ExpressionError("Pola regex terlalu panjang")
    if (!/^[gimsuy]*$/.test(flags)) throw new ExpressionError(`Flag regex tidak valid: ${flags}`)
    try {
      re = compileRegex(pattern, flags)
    } catch (err) {
      throw new ExpressionError(`Regex tidak valid: ${(err as Error).message}`)
    }
    if (regexCache.size > 500) regexCache.clear()
    regexCache.set(key, re)
  }
  re.lastIndex = 0
  return re
}

export function getPath(record: Record<string, unknown>, path: string[]): unknown {
  let cur: unknown = record
  for (const part of path) {
    if (cur === null || cur === undefined || typeof cur !== "object") return null
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return null
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur === undefined ? null : cur
}

function evaluate(node: Node, record: Record<string, unknown>): unknown {
  switch (node.t) {
    case "lit":
      return node.v
    case "field":
      return getPath(record, node.path)
    case "list":
      return node.items.map((i) => evaluate(i, record))
    case "unary": {
      const v = evaluate(node.arg, record)
      if (node.op === "!") return !truthy(v)
      if (plain(v) === null) return null
      return node.op === "-" ? -num(v, "-") : num(v, "+")
    }
    case "cond":
      return truthy(evaluate(node.test, record)) ? evaluate(node.then, record) : evaluate(node.else, record)
    case "in": {
      const left = evaluate(node.left, record)
      const right = plain(evaluate(node.right, record))
      let found: boolean
      if (Array.isArray(right)) found = right.some((v) => looseEquals(left, v))
      else if (typeof right === "string") found = right.includes(str(left))
      else found = false
      return node.negate ? !found : found
    }
    case "call": {
      const result = FUNCTIONS[node.name](node.args.map((a) => evaluate(a, record)))
      if (typeof result === "string" && result.length > MAX_STRING) {
        throw new ExpressionError(`${node.name}(): hasil terlalu panjang (maks ${MAX_STRING.toLocaleString("id-ID")} karakter)`)
      }
      return result
    }
    case "bin": {
      if (node.op === "&&") return truthy(evaluate(node.left, record)) && truthy(evaluate(node.right, record))
      if (node.op === "||") return truthy(evaluate(node.left, record)) || truthy(evaluate(node.right, record))
      if (node.op === "??") {
        const l = evaluate(node.left, record)
        return plain(l) !== null ? l : evaluate(node.right, record)
      }
      const l = evaluate(node.left, record)
      const r = evaluate(node.right, record)
      switch (node.op) {
        case "==":
        case "===":
          return looseEquals(l, r)
        case "!=":
        case "!==":
          return !looseEquals(l, r)
        case "<":
          return compare(l, r) < 0
        case "<=":
          return compare(l, r) <= 0
        case ">":
          return compare(l, r) > 0
        case ">=":
          return compare(l, r) >= 0
        case "+": {
          const pl = plain(l)
          const pr = plain(r)
          if (typeof pl === "string" || typeof pr === "string") return str(pl) + str(pr)
          if (pl === null || pr === null) return null
          const big = asBigPair(pl, pr)
          if (big) return big[0] + big[1]
          return num(pl, "+") + num(pr, "+")
        }
        case "-":
        case "*":
        case "/":
        case "%": {
          const pl = plain(l)
          const pr = plain(r)
          if (pl === null || pr === null) return null
          const big = node.op !== "/" ? asBigPair(pl, pr) : null
          if (big) {
            if (node.op === "-") return big[0] - big[1]
            if (node.op === "*") return big[0] * big[1]
            if (big[1] === 0n) throw new ExpressionError("Pembagian dengan nol")
            return big[0] % big[1]
          }
          const a = num(pl, node.op)
          const b = num(pr, node.op)
          if ((node.op === "/" || node.op === "%") && b === 0) throw new ExpressionError("Pembagian dengan nol")
          if (node.op === "-") return a - b
          if (node.op === "*") return a * b
          if (node.op === "/") return a / b
          return a % b
        }
      }
      throw new ExpressionError(`Operator tidak dikenal ${node.op}`)
    }
  }
}

export interface CompiledExpression {
  source: string
  fields: string[][]
  evaluate(record: Record<string, unknown>): unknown
  test(record: Record<string, unknown>): boolean
}

function collectFields(node: Node, out: string[][]) {
  switch (node.t) {
    case "field":
      out.push(node.path)
      break
    case "unary":
      collectFields(node.arg, out)
      break
    case "bin":
    case "in":
      collectFields(node.left, out)
      collectFields(node.right, out)
      break
    case "cond":
      collectFields(node.test, out)
      collectFields(node.then, out)
      collectFields(node.else, out)
      break
    case "call":
      node.args.forEach((a) => collectFields(a, out))
      break
    case "list":
      node.items.forEach((a) => collectFields(a, out))
      break
  }
}

export function compileExpression(source: string): CompiledExpression {
  if (!source || !source.trim()) throw new ExpressionError("Ekspresi kosong")
  if (source.length > 5000) throw new ExpressionError("Ekspresi terlalu panjang (maks 5000 karakter)")
  const ast = new Parser(tokenize(source)).parse()
  const fields: string[][] = []
  collectFields(ast, fields)
  return {
    source,
    fields,
    evaluate: (record) => evaluate(ast, record),
    test: (record) => truthy(evaluate(ast, record)),
  }
}

/** Returns an error message for an invalid expression, or null when it parses. */
export function expressionProblem(source: string): string | null {
  try {
    compileExpression(source)
    return null
  } catch (err) {
    return (err as Error).message
  }
}
