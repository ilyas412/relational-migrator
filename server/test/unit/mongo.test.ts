import { describe, expect, it } from "vitest"
import { Decimal128, Double, Int32, Long, ObjectId, UUID, Binary } from "bson"
import { inferColumns, toBson, mergeTypes } from "../../src/connectors/mongodb/types.js"
import { compilePipeline } from "../../src/core/compile.js"
import { draftMapping } from "../../src/core/draft.js"
import { transformEvents, type StageMetrics } from "../../src/core/transform.js"
import type { TableSchema } from "../../src/core/canonical.js"
import type { PipelineDefinition, TableMapping } from "../../src/core/definition.js"
import { typeMapperFor } from "../../src/pipelines/service.js"
import { MongoConnector, mongoUri, afterPoint } from "../../src/connectors/mongodb/connector.js"
import { overlayCatalog } from "../../src/connections/repo.js"

const metrics: StageMetrics = { stage: () => ({ in: 0, out: 0, dropped: 0, errors: 0, ms: 0 }) }

const pgCustomers: TableSchema = {
  key: "public.customers",
  namespace: "public",
  name: "customers",
  kind: "table",
  primaryKey: ["id"],
  uniqueKeys: [],
  estimatedRows: 10,
  columns: [
    { name: "id", sourceType: "integer", type: "int32", nullable: false },
    { name: "name", sourceType: "text", type: "text", nullable: false },
    { name: "balance", sourceType: "numeric(12,2)", type: "decimal", precision: 12, scale: 2, nullable: true },
    { name: "created_at", sourceType: "timestamptz", type: "timestamptz", nullable: true },
    { name: "uid", sourceType: "uuid", type: "uuid", nullable: true },
  ],
}
const pgOrders: TableSchema = {
  key: "public.orders",
  namespace: "public",
  name: "orders",
  kind: "table",
  primaryKey: ["id"],
  uniqueKeys: [],
  estimatedRows: 10,
  foreignKeys: [{ name: "fk", columns: ["customer_id"], refTable: "public.customers", refColumns: ["id"] }],
  columns: [
    { name: "id", sourceType: "bigint", type: "int64", nullable: false },
    { name: "customer_id", sourceType: "integer", type: "int32", nullable: false },
    { name: "total", sourceType: "numeric", type: "decimal", nullable: true },
    { name: "status", sourceType: "text", type: "text", nullable: true },
  ],
}
const pgItems: TableSchema = {
  key: "public.items",
  namespace: "public",
  name: "items",
  kind: "table",
  primaryKey: ["order_id", "line"],
  uniqueKeys: [],
  estimatedRows: 10,
  columns: [
    { name: "order_id", sourceType: "bigint", type: "int64", nullable: false },
    { name: "line", sourceType: "integer", type: "int32", nullable: false },
    { name: "sku", sourceType: "text", type: "text", nullable: true },
  ],
}

describe("MongoDB schema inference", () => {
  it("infers nested fields, arrays and mixed types", () => {
    const oid = new ObjectId()
    const cols = inferColumns([
      { _id: oid, name: "a", n: new Int32(1), addr: { city: "X", geo: { lat: new Double(1.5) } }, items: [{ sku: "A", qty: new Int32(1) }], tags: ["x"] },
      { _id: new ObjectId(), name: "b", n: Long.fromNumber(2), addr: { city: "Y" }, items: [], mixed: "s" },
      { _id: new ObjectId(), name: "c", n: new Double(2.5), mixed: new Int32(1) },
    ])
    const by = Object.fromEntries(cols.map((c) => [c.name, c]))
    expect(cols[0].name).toBe("_id")
    expect(by._id.type).toBe("objectid")
    expect(by.n.type).toBe("float64")
    expect(by.addr.type).toBe("document")
    expect(by.addr.children!.find((c) => c.name === "geo")!.children![0]).toMatchObject({ name: "lat", type: "float64" })
    expect(by.items).toMatchObject({ type: "array" })
    expect(by.items.elementChildren!.map((c) => c.name).sort()).toEqual(["qty", "sku"])
    expect(by.tags.elementType).toBe("text")
    expect(by.mixed.type).toBe("json")
    expect(by.mixed.presence).toBeCloseTo(2 / 3)
    expect(mergeTypes(new Set(["Int32", "Long"]))).toBe("int64")
  })
})

describe("BSON conversion", () => {
  it("converts canonical values to BSON types", () => {
    expect(toBson(5, "int32")).toBeInstanceOf(Int32)
    expect((toBson(9007199254740993n, "int64") as Long).toString()).toBe("9007199254740993")
    expect((toBson("123.45", "decimal") as Decimal128).toString()).toBe("123.45")
    expect(toBson("2024-01-01T10:00:00.123456Z", "timestamptz")).toEqual(new Date("2024-01-01T10:00:00.123Z"))
    expect(toBson("2024-02-29", "date")).toEqual(new Date("2024-02-29T00:00:00.000Z"))
    expect((toBson("5d1f0b7e-6a2b-4c3d-8e9f-0a1b2c3d4e5f", "uuid") as UUID).toHexString()).toBe("5d1f0b7e-6a2b-4c3d-8e9f-0a1b2c3d4e5f")
    expect(toBson(Buffer.from([1, 2]), "binary")).toBeInstanceOf(Binary)
    expect((toBson("65a1b2c3d4e5f60718293a4b", "objectid") as ObjectId).toHexString()).toBe("65a1b2c3d4e5f60718293a4b")
    const passthrough = { a: new Int32(1) }
    expect(toBson(passthrough, undefined)).toBe(passthrough)
    expect(() => toBson("infinity", "timestamptz")).toThrow()
  })
})

function def(tables: TableMapping[]): PipelineDefinition {
  return { tables }
}

describe("relational → MongoDB with embedding", () => {
  const customers = draftMapping(pgCustomers, "postgresql", "mongodb")
  const orders: TableMapping = {
    ...draftMapping(pgOrders, "postgresql", "mongodb"),
    mode: "embed",
    embed: { parent: "public.customers", field: "orders", kind: "array", foreignKey: [{ child: "customer_id", parent: "id" }] },
    processors: [{ id: "f", kind: "filter", enabled: true, expression: "status != 'cancelled'" }],
  }
  const items = draftMapping(pgItems, "postgresql", "mongodb")
  const compiled = compilePipeline(def([customers, orders, items]), [pgCustomers, pgOrders, pgItems], "postgresql", typeMapperFor("mongodb"))

  it("compiles without errors and indexes the embedded key", () => {
    expect(compiled.errors).toEqual([])
    const parentPlan = compiled.plans.find((p) => p.name === "customers")!
    expect(parentPlan.indexes).toEqual([{ name: "rm_orders_id", fields: ["orders.id"], unique: false }])
    expect(compiled.plans.map((p) => p.name).sort()).toEqual(["customers", "items"])
  })

  it("parent rows become $set upserts with _id from the key", async () => {
    const t = compiled.byKey.get("public.customers")!
    const res = await transformEvents(
      t,
      [{ op: "insert", tableKey: t.key, after: { id: 7, name: "A", balance: "1.50", created_at: "2024-01-01T00:00:00.123456Z", uid: null } }],
      { phase: "snapshot", metrics }
    )
    expect(res.errors).toEqual([])
    const op = res.ops[0].op as any
    expect(op.kind).toBe("setFields")
    expect(op.id).toBeInstanceOf(Int32)
    expect(op.id.value).toBe(7)
    expect(op.fields.balance.toString()).toBe("1.50")
    expect(op.fields.created_at).toEqual(new Date("2024-01-01T00:00:00.123Z"))
    expect("_id" in op.fields).toBe(false)
  })

  it("child rows are upserted into the parent array; key/FK changes pull first; filtered updates pull", async () => {
    const t = compiled.byKey.get("public.orders")!
    const res = await transformEvents(
      t,
      [
        { op: "insert", tableKey: t.key, after: { id: 1n, customer_id: 7, total: "10", status: "paid" } },
        { op: "update", tableKey: t.key, before: null, key: { id: 1n }, after: { id: 1n, customer_id: 8, total: "11", status: "paid" } },
        { op: "update", tableKey: t.key, key: { id: 1n }, after: { id: 1n, customer_id: 8, total: "11", status: "cancelled" } },
        { op: "delete", tableKey: t.key, key: { id: 2n } },
        { op: "insert", tableKey: t.key, after: { id: 3n, customer_id: null, total: "1", status: "paid" } },
      ],
      { phase: "cdc", metrics }
    )
    const kinds = res.ops.map((o) => [o.eventIndex, (o.op as any).kind])
    expect(kinds).toEqual([
      [0, "embedArrayUpsert"],
      [1, "embedArrayUpsert"],
      [2, "embedArrayPull"],
      [3, "embedArrayPull"],
    ])
    const first = res.ops[0].op as any
    expect(first.pullFirst).toBe(false)
    expect(first.parentId.value).toBe(7)
    expect(first.elementKey.id.toString()).toBe("1")
    expect((res.ops[1].op as any).pullFirst).toBe(true)
    expect((res.ops[1].op as any).parentId.value).toBe(8)
    expect(res.errors).toEqual([{ eventIndex: 4, stage: "mapping", message: expect.stringContaining("foreign key customer_id kosong") }])
    expect(res.dropped).toBe(1)
  })

  it("composite keys become a sub-document _id; primary key changes delete the old document", async () => {
    const t = compiled.byKey.get("public.items")!
    const res = await transformEvents(
      t,
      [{ op: "update", tableKey: t.key, key: { order_id: 1n, line: 1 }, after: { order_id: 1n, line: 2, sku: "X" } }],
      { phase: "cdc", metrics }
    )
    expect(res.ops.map((o) => (o.op as any).kind)).toEqual(["deleteDoc", "setFields"])
    const del = res.ops[0].op as any
    expect(del.id.order_id.toString()).toBe("1")
    expect(del.id.line.value).toBe(1)
    expect((res.ops[1].op as any).id.line.value).toBe(2)
  })

  it("builds the bulk operations MongoDB executes", () => {
    const c = new MongoConnector({ type: "mongodb", host: "h", port: 1, database: "d", options: {} }) as any
    const ops = c.toBulk({ kind: "embedArrayUpsert", table: "customers", parentId: 7, field: "orders", elementKey: { id: 1 }, element: { id: 1, total: "$x" }, pullFirst: true })
    expect(ops).toHaveLength(2)
    expect(ops[0].updateMany.filter).toEqual({ orders: { $elemMatch: { id: 1 } }, _id: { $ne: 7 } })
    const upd = ops[1].updateOne
    expect(upd.upsert).toBe(true)
    const concat = upd.update[0].$set.orders.$concatArrays
    expect(concat[1]).toEqual([{ $literal: { id: 1, total: "$x" } }])
    expect(concat[0].$filter.cond).toEqual({ $not: [{ $and: [{ $eq: ["$$e.id", { $literal: 1 }] }] }] })
    expect(c.toBulk({ kind: "embedObjectUnset", table: "c", field: "profile", elementKey: {} })[0].updateMany.filter).toEqual({})
  })
})

describe("MongoDB → relational", () => {
  const orders: TableSchema = {
    key: "shop.orders",
    namespace: "shop",
    name: "orders",
    kind: "collection",
    primaryKey: ["_id"],
    uniqueKeys: [],
    estimatedRows: 2,
    columns: inferColumns([
      { _id: new ObjectId("65a1b2c3d4e5f60718293a4b"), no: new Int32(1), customer: { name: "Siti", city: "Bandung" }, items: [{ sku: "A", qty: new Int32(2) }], misc: "x" },
    ]),
  }
  it("flattens nested documents, explodes arrays into a child table and keeps the rest in _extra", async () => {
    const mapping = draftMapping(orders, "mongodb", "postgresql")
    expect(mapping.columns.map((c) => c.target)).toEqual(["_id", "customer_city", "customer_name", "items", "misc", "no"])
    mapping.columns = mapping.columns.filter((c) => c.source !== "items" && c.source !== "misc")
    mapping.arrayTables = [
      {
        field: "items",
        table: "orders_items",
        parentKeyColumn: "order_id",
        indexColumn: "idx",
        columns: [
          { source: "sku", target: "sku", include: true },
          { source: "qty", target: "qty", include: true },
        ],
      },
    ]
    const compiled = compilePipeline(def([mapping]), [orders], "mongodb", typeMapperFor("postgresql"))
    expect(compiled.errors).toEqual([])
    const child = compiled.plans.find((p) => p.name === "orders_items")!
    expect(child.primaryKey).toEqual(["order_id", "idx"])
    expect(child.columns.map((c) => [c.name, c.nativeType])).toEqual([
      ["order_id", "char(24)"],
      ["idx", "integer"],
      ["sku", "text"],
      ["qty", "integer"],
    ])
    const t = compiled.byKey.get("shop.orders")!
    const doc = {
      _id: new ObjectId("65a1b2c3d4e5f60718293a4b"),
      no: new Int32(1),
      customer: { name: "Siti", city: "Bandung" },
      items: [{ sku: "A", qty: new Int32(2) }, { sku: "B", qty: new Int32(3) }],
      misc: "x",
      later: { a: Long.fromNumber(5) },
    }
    const res = await transformEvents(t, [{ op: "insert", tableKey: t.key, after: doc }], { phase: "snapshot", metrics })
    expect(res.errors).toEqual([])
    const [upsert, children] = res.ops.map((o) => o.op as any)
    expect(upsert.kind).toBe("upsert")
    expect(upsert.row).toEqual({ _id: "65a1b2c3d4e5f60718293a4b", customer_city: "Bandung", customer_name: "Siti", no: 1, _extra: { misc: "x", later: { a: 5 } } })
    expect(children.kind).toBe("replaceChildren")
    expect(children.parentKey).toEqual({ order_id: "65a1b2c3d4e5f60718293a4b" })
    expect(children.rows).toEqual([
      { order_id: "65a1b2c3d4e5f60718293a4b", idx: 0, sku: "A", qty: 2 },
      { order_id: "65a1b2c3d4e5f60718293a4b", idx: 1, sku: "B", qty: 3 },
    ])
    const del = await transformEvents(t, [{ op: "delete", tableKey: t.key, key: { _id: doc._id } }], { phase: "cdc", metrics })
    expect(del.ops.map((o) => (o.op as any).kind)).toEqual(["delete", "deleteChildren"])
  })

  it("columns inferred from sampled documents are nullable in the target, except the key", () => {
    // every sampled document has "no" and "customer.name", but a later insert/replace may not
    expect(orders.columns.find((c) => c.name === "no")?.nullable).toBe(false)
    const compiled = compilePipeline(def([draftMapping(orders, "mongodb", "postgresql")]), [orders], "mongodb", typeMapperFor("postgresql"))
    expect(compiled.errors).toEqual([])
    const plan = compiled.plans.find((p) => p.name === "orders")!
    expect(plan.columns.filter((c) => !c.nullable).map((c) => c.name)).toEqual(["_id"])
  })

  it("MongoDB → MongoDB keeps BSON types and unmapped fields", async () => {
    const mapping = draftMapping(orders, "mongodb", "mongodb")
    expect(mapping.keepUnmapped).toBe(true)
    mapping.columns = mapping.columns.map((c) => (c.source === "no" ? { ...c, target: "number" } : c))
    const compiled = compilePipeline(def([mapping]), [orders], "mongodb", typeMapperFor("mongodb"))
    expect(compiled.errors).toEqual([])
    const t = compiled.byKey.get("shop.orders")!
    const doc = { _id: new ObjectId(), no: new Int32(1), d: Decimal128.fromString("1.10"), extra: { x: new Double(1) } }
    const res = await transformEvents(t, [{ op: "update", tableKey: t.key, after: doc, key: { _id: doc._id } }], { phase: "cdc", metrics })
    const op = res.ops[0].op as any
    expect(op.kind).toBe("replaceDoc")
    expect(op.id).toBe(doc._id)
    expect(op.doc.number).toBe(doc.no)
    expect(op.doc.d).toBe(doc.d)
    expect(op.doc.extra).toBe(doc.extra)
    expect("no" in op.doc).toBe(false)
  })

  it("rowHash to MongoDB uses hash#occurrence ids", async () => {
    const noKey: TableSchema = { ...pgItems, key: "public.logs", name: "logs", primaryKey: [] }
    const mapping = { ...draftMapping(noKey, "postgresql", "mongodb") }
    expect(mapping.identity.strategy).toBe("rowHash")
    const compiled = compilePipeline(def([mapping]), [noKey], "postgresql", typeMapperFor("mongodb"))
    const t = compiled.byKey.get("public.logs")!
    const counts = new Map<string, number>()
    const keyMap = {
      next: async (_t: string, h: string) => {
        const n = (counts.get(h) ?? 0) + 1
        counts.set(h, n)
        return n
      },
      release: async (_t: string, h: string) => {
        const n = counts.get(h) ?? 0
        if (!n) return null
        counts.set(h, n - 1)
        return n
      },
    }
    const row = { order_id: 1n, line: 1, sku: "dup" }
    const res = await transformEvents(
      t,
      [
        { op: "insert", tableKey: t.key, after: row },
        { op: "insert", tableKey: t.key, after: { ...row } },
        { op: "delete", tableKey: t.key, before: { ...row } },
      ],
      { phase: "cdc", metrics, keyMap }
    )
    const ids = res.ops.map((o) => (o.op as any).id)
    expect(ids[0]).toMatch(/^[0-9a-f]{40}#1$/)
    expect(ids[1]).toBe(ids[0].replace("#1", "#2"))
    expect((res.ops[2].op as any).kind).toBe("deleteDoc")
    expect(ids[2]).toBe(ids[1])
  })

  it("writes to the collection of the plan the op addresses (plan id ≠ collection name)", async () => {
    const pgCustomersOnly = compilePipeline(def([draftMapping(pgCustomers, "postgresql", "mongodb")]), [pgCustomers], "postgresql", typeMapperFor("mongodb"))
    const plan = pgCustomersOnly.plans[0]
    expect(plan.id).toBe(".customers")
    const used: string[] = []
    const conn = new MongoConnector({ type: "mongodb", host: "h", port: 27017, database: "shop", options: {} })
    ;(conn as any).db = async () => ({
      collection: (name: string) => ({ bulkWrite: async () => void used.push(name) }),
    })
    conn.registerPlans([plan])
    await conn.write([{ kind: "replaceDoc", table: plan.id, id: 1, doc: { _id: 1, name: "a" } }])
    // unregistered values are plain collection names (used by scripts and tools)
    await conn.write([{ kind: "deleteDoc", table: "logs", id: 1 }])
    expect(used).toEqual(["customers", "logs"])
  })

  it("introspects only the requested collections (a job reads its own tables, not the whole database)", async () => {
    const seen: unknown[] = []
    const conn = new MongoConnector({ type: "mongodb", host: "h", port: 27017, database: "shop", options: {} })
    ;(conn as any).db = async () => ({
      listCollections: (filter: unknown) => {
        seen.push(filter)
        return { toArray: async () => [] }
      },
    })
    await conn.introspect({ tables: ["shop.orders", "other.x", "shop.items"] })
    await conn.introspect()
    expect(seen).toEqual([{ type: "collection", name: { $in: ["orders", "items"] } }, { type: "collection" }])
  })

  it("lists collections cheaply: names and estimated sizes only, no sampling or index reads", async () => {
    const conn = new MongoConnector({ type: "mongodb", host: "h", port: 27017, database: "shop", username: "u", password: "p", options: {} })
    const calls: string[] = []
    ;(conn as any).db = async () => ({
      listCollections: (filter: unknown) => {
        calls.push(`list ${JSON.stringify(filter)}`)
        return { toArray: async () => [{ name: "orders" }, { name: "system.views" }, { name: "items" }, { name: "broken" }] }
      },
      collection: (name: string) => ({
        // the real client returns Int32/Long wrappers (promoteValues: false)
        estimatedDocumentCount: async () => {
          if (name === "broken") throw new Error("not authorized")
          return { valueOf: () => (name === "orders" ? 250_000 : 12) }
        },
        aggregate: () => {
          throw new Error("must not sample documents")
        },
        indexes: () => {
          throw new Error("must not read indexes")
        },
      }),
    })
    const list = await conn.listTables()
    expect(calls).toEqual(['list {"type":"collection"}'])
    expect(list.map((t) => [t.key, t.estimatedRows])).toEqual([
      ["shop.broken", 0],
      ["shop.items", 12],
      ["shop.orders", 250_000],
    ])
    expect(list.every((t) => t.light === true && t.columns.length === 0 && t.primaryKey[0] === "_id" && t.kind === "collection")).toBe(true)
  })

  it("catalog: a listing keeps full schemas for tables read before, with fresh sizes", () => {
    const light = (name: string, rows: number): TableSchema => ({
      key: `shop.${name}`,
      namespace: "shop",
      name,
      kind: "collection",
      columns: [],
      primaryKey: ["_id"],
      uniqueKeys: [],
      estimatedRows: rows,
      light: true,
    })
    const full: TableSchema = { ...light("orders", 100), light: undefined, columns: [{ name: "total", sourceType: "double", type: "float64", nullable: true }] }
    const stale: TableSchema = { ...light("gone", 5), light: undefined, columns: [{ name: "x", sourceType: "int", type: "int32", nullable: true }] }
    const out = overlayCatalog([light("items", 3), light("orders", 250)], [full, stale, light("items", 1)])
    expect(out.map((t) => t.key)).toEqual(["shop.items", "shop.orders"]) // dropped collections disappear
    expect(out[0].light).toBe(true) // never read: stays a listing entry
    expect(out[1].light).toBeUndefined() // read before: columns are kept
    expect(out[1].columns.map((c) => c.name)).toEqual(["total"])
    expect(out[1].estimatedRows).toBe(250) // sizes come from the fresh listing
    // a light cache entry never hides the listing
    expect(overlayCatalog([light("items", 3)], [light("items", 99)])[0].estimatedRows).toBe(3)
  })

  it("builds connection URIs", () => {
    expect(mongoUri({ type: "mongodb", host: "db", port: 27017, database: "shop", username: "u@x", password: "p/w", options: { authSource: "admin", replicaSet: "rs0" } })).toBe(
      "mongodb://u%40x:p%2Fw@db:27017/shop?authSource=admin&replicaSet=rs0"
    )
    expect(mongoUri({ type: "mongodb", host: "", port: 0, database: "shop", username: "u", password: "p", options: { uri: "mongodb+srv://c.example.net/shop" } })).toBe(
      "mongodb+srv://u:p@c.example.net/shop"
    )
  })
})

describe("titik CDC MongoDB eksklusif", () => {
  it("afterPoint: entri oplog terakhir yang sudah terlihat oleh snapshot tidak diputar ulang", () => {
    expect(afterPoint({ t: 1797264919, i: 6 })).toEqual({ t: 1797264919, i: 7 })
    // increment 32-bit habis: detik berikutnya
    expect(afterPoint({ t: 100, i: 0xffffffff })).toEqual({ t: 101, i: 0 })
  })
})
