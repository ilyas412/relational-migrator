// Riwayat perubahan (docs/rancangan/riwayat-perubahan.md): event CDC yang diterapkan ikut ditulis ke tabel riwayat
// dengan id deterministik; masking berlaku; yang tersaring/ditolak tidak dicatat.
import { describe, expect, it } from "vitest"
import type { TableSchema } from "../../src/core/canonical.js"
import { compilePipeline } from "../../src/core/compile.js"
import { draftMapping } from "../../src/core/draft.js"
import { pipelineDefinitionSchema } from "../../src/core/definition.js"
import { beforeImageNote, historyNameIssues, historyEventId } from "../../src/core/history.js"
import { planStatements } from "../../src/pipelines/service.js"
import { transformEvents } from "../../src/core/transform.js"
import type { ChangeEvent, DbType } from "../../src/connectors/types.js"
import { JobMetrics } from "../../src/engine/support.js"
import { typeMapperFor } from "../../src/pipelines/service.js"

const src = (replicaIdentity?: string) =>
  ({
    key: "public.pelanggan",
    namespace: "public",
    name: "pelanggan",
    kind: "table",
    columns: [
      { name: "id", type: "int32", sourceType: "integer", nullable: false },
      { name: "email", type: "text", sourceType: "text", nullable: true },
      { name: "saldo", type: "int32", sourceType: "integer", nullable: true },
    ],
    primaryKey: ["id"],
    uniqueKeys: [],
    estimatedRows: 0,
    replicaIdentity,
  }) as TableSchema

function compiled(extra: Record<string, unknown> = {}, tgt: DbType = "postgresql", source: DbType = "postgresql", ri = "full") {
  const s = src(ri)
  const m = { ...draftMapping(s, source, tgt), ...extra }
  const def = pipelineDefinitionSchema.parse({ tables: [m] })
  const c = compilePipeline(def, [s], source, typeMapperFor(tgt))
  return { def, c, t: c.byKey.get("public.pelanggan")! }
}
const withId = (ev: ChangeEvent, idx = 0, commit: unknown = { lsn: "0/10" }): ChangeEvent => ({
  ...ev,
  rm: { id: historyEventId(commit, String(idx), ev.tableKey, ev.op, ev.key ?? { id: (ev.after ?? ev.before)!.id }), commitMs: Date.UTC(2027, 0, 1, 3, 0, 0) },
})
const T = "public.pelanggan"

describe("riwayat perubahan", () => {
  it("tanpa riwayat: definisi tanpa field baru, tidak ada tabel riwayat", () => {
    const { def, c, t } = compiled()
    expect("history" in def.tables[0]).toBe(false)
    expect(t.history).toBeNull()
    expect(c.plans.map((p) => p.name)).toEqual(["pelanggan"])
  })

  it("rencana: tabel <target>_riwayat dengan kolom tetap, aksi selalu create (tidak ikut truncate/recreate)", () => {
    const { c, t } = compiled({ history: { enabled: true }, targetAction: "recreate" })
    expect(c.errors).toEqual([])
    const p = c.plans.find((x) => x.name === "pelanggan_riwayat")!
    expect(p).toMatchObject({ action: "create", primaryKey: ["rm_id"] })
    expect(p.columns.map((x) => `${x.name}:${x.type}`)).toEqual(["rm_id:string", "rm_op:string", "rm_commit_at:timestamptz", "rm_key:json", "rm_before:json", "rm_after:json"])
    expect(t.history?.retentionDays).toBe(30)
    // Oracle: nama huruf besar
    const o = compiled({ history: { enabled: true } }, "oracle").c.plans.find((x) => /riwayat/i.test(x.name))!
    expect(o.columns[0].name).toBe("RM_ID")
  })

  it("nama bentrok dengan tabel lain menjadi galat rencana", () => {
    const { c } = compiled({ history: { enabled: true, table: "pelanggan" } })
    expect(c.errors.map((e) => e.message).join(" ")).toMatch(/juga dipakai/)
  })

  it("nama tabel riwayat buatan pengguna hanya huruf, angka, garis bawah (Cek rencana/buat job)", () => {
    const def = (table?: string) => ({ tables: [{ source: "public.pelanggan", enabled: true, history: { enabled: true, retentionDays: 30, ...(table === undefined ? {} : { table }) } }] })
    for (const bad of ["nama tabel; drop", "a-b", "1riwayat", "riwayat.x", 'x"y'])
      expect(historyNameIssues(def(bad), "postgresql").map((e) => e.message).join(" "), bad).toMatch(/Nama tabel riwayat .*hanya boleh huruf, angka, dan _/)
    for (const ok of ["pelanggan_log", "_riwayat2", "Riwayat_Pelanggan", "  pelanggan_log  "])
      expect(historyNameIssues(def(ok), "oracle"), ok).toEqual([])
    // nama bawaan <target>_riwayat tidak dibatasi; MongoDB menerima nama koleksi lain (a-b, riwayat.x)
    expect(historyNameIssues(def(), "postgresql")).toEqual([])
    expect(historyNameIssues(def("a-b"), "mongodb")).toEqual([])
    // riwayat mati atau tabel mati: tidak dicek
    expect(historyNameIssues({ tables: [{ source: "public.x", enabled: false, history: { enabled: true, retentionDays: 30, table: "a b" } }] }, "mysql")).toEqual([])
    expect(historyNameIssues({ tables: [{ source: "public.x", enabled: true, history: { enabled: false, retentionDays: 30, table: "a b" } }] }, "mysql")).toEqual([])
  })

  it("Cek rencana: DDL target gagal karena nama yang sudah jadi galat rencana → tanpa DDL, bukan 500", async () => {
    const boom = async () => { throw new Error('Nama Oracle tidak boleh berisi tanda kutip ganda: riwayat"x') }
    const r = await planStatements(boom, true)
    expect(r.statements).toEqual([])
    expect(r.skipped).toMatch(/belum bisa dibuat.*tanda kutip ganda/) // penyebab tetap terlihat sebagai peringatan
    // tanpa galat rencana, kegagalan DDL tetap dilempar seperti dulu
    await expect(planStatements(boom, false)).rejects.toThrow(/tanda kutip ganda/)
    await expect(planStatements(async () => ["CREATE TABLE x"], true)).resolves.toEqual({ statements: ["CREATE TABLE x"] })
  })

  it("job lama dengan nama tabel riwayat yang kini ditolak tetap bisa dikompilasi runner", () => {
    // runner/retry/validator memanggil compilePipeline langsung; aturan nama hanya di compileFor
    expect(compiled({ history: { enabled: true, table: "nama tabel; drop" } }).c.errors).toEqual([])
  })

  it("peringatan nilai sebelum sesuai sumber", () => {
    expect(compiled({ history: { enabled: true } }, "postgresql", "postgresql", "default").c.warnings.map((w) => w.message).join(" ")).toMatch(/REPLICA IDENTITY FULL/)
    expect(compiled({ history: { enabled: true } }, "postgresql", "postgresql", "full").c.warnings.map((w) => w.message).join(" ")).not.toMatch(/REPLICA IDENTITY/)
    expect(beforeImageNote("mongodb")).toMatch(/tidak mengirim nilai sebelum/)
    expect(beforeImageNote("oracle")).toMatch(/efek bersih/)
    expect(beforeImageNote("mysql")).toBeNull()
    expect(beforeImageNote("sqlserver")).toBeNull()
  })

  it("insert/update/delete di CDC menulis baris riwayat; before/after termasking; snapshot tidak", async () => {
    const { t } = compiled({ history: { enabled: true }, processors: [{ id: "m", kind: "mask", enabled: true, field: "email", mode: "full" }] })
    const evs: ChangeEvent[] = [
      withId({ op: "insert", tableKey: T, after: { id: 1, email: "ani@contoh.id", saldo: 5 } }, 0),
      withId({ op: "update", tableKey: T, before: { id: 1, email: "ani@contoh.id", saldo: 5 }, after: { id: 1, email: "ani2@contoh.id", saldo: 9 } }, 1),
      withId({ op: "delete", tableKey: T, before: { id: 1, email: "ani2@contoh.id", saldo: 9 }, key: { id: 1 } }, 2),
    ]
    const res = await transformEvents(t, evs, { phase: "cdc", metrics: new JobMetrics() })
    expect(res.errors).toEqual([])
    const hist = res.ops.filter((o) => o.op.table === ".pelanggan_riwayat").map((o) => (o.op as any).row)
    expect(hist.map((r) => r.rm_op)).toEqual(["insert", "update", "delete"])
    expect(hist[0]).toMatchObject({ rm_key: { id: 1 }, rm_before: null, rm_after: { id: 1, email: "*************", saldo: 5 } })
    expect(hist[1].rm_before).toEqual({ id: 1, email: "*************", saldo: 5 })
    expect(hist[1].rm_after.email).toBe("**************")
    expect(hist[2]).toMatchObject({ rm_after: null, rm_before: { id: 1, saldo: 9 } })
    expect(hist[0].rm_commit_at).toMatch(/^2027-01-01T03:00:00/)
    expect(new Set(hist.map((r) => r.rm_id)).size).toBe(3)
    expect(JSON.stringify(hist)).not.toMatch(/ani/)

    const snap = await transformEvents(t, [{ op: "insert", tableKey: T, after: { id: 2, email: "b", saldo: 1 } }], { phase: "snapshot", metrics: new JobMetrics() })
    expect(snap.ops.every((o) => o.op.table !== ".pelanggan_riwayat")).toBe(true)
  })

  it("tersaring filter dan ditolak aturan kualitas: tidak dicatat", async () => {
    const { t } = compiled({
      history: { enabled: true },
      processors: [{ id: "f", kind: "filter", enabled: true, expression: "id != 3" }],
      quality: [{ id: "q", name: "saldo positif", expression: "saldo >= 0", action: "reject" }],
    })
    const res = await transformEvents(
      t,
      [withId({ op: "insert", tableKey: T, after: { id: 3, email: "x", saldo: 1 } }, 0), withId({ op: "insert", tableKey: T, after: { id: 4, email: "x", saldo: -1 } }, 1)],
      { phase: "cdc", metrics: new JobMetrics() }
    )
    expect(res.ops).toEqual([])
    expect(res.errors.map((e) => e.stage)).toEqual(["kualitas"])
  })

  it("id deterministik: transaksi yang sama dibaca ulang → id sama; event lain → id lain", () => {
    const a = historyEventId({ lsn: "0/10" }, "0", T, "update", { id: 1 })
    expect(historyEventId({ lsn: "0/10" }, "0", T, "update", { id: 1 })).toBe(a)
    expect(historyEventId({ lsn: "0/11" }, "0", T, "update", { id: 1 })).not.toBe(a)
    expect(historyEventId({ lsn: "0/10" }, "1", T, "update", { id: 1 })).not.toBe(a)
    expect(historyEventId({ lsn: "0/10" }, "0", T, "update", { id: 2 })).not.toBe(a)
    expect(historyEventId({ lsn: "0/10" }, "0", T, "delete", { id: 1 })).not.toBe(a)
  })

  it("target MongoDB: replaceDoc dengan _id = id event", async () => {
    const { t } = compiled({ history: { enabled: true } }, "mongodb")
    const res = await transformEvents(t, [withId({ op: "insert", tableKey: T, after: { id: 1, email: "a", saldo: 1 } })], { phase: "cdc", metrics: new JobMetrics() })
    const h = res.ops.find((o) => o.op.table.endsWith("pelanggan_riwayat"))!.op as any
    expect(h.kind).toBe("replaceDoc")
    expect(h.id).toMatch(/^[0-9a-f]{64}$/)
    expect(h.doc.rm_op).toBe("insert")
    expect(h.doc.rm_commit_at).toBeInstanceOf(Date)
  })
})
