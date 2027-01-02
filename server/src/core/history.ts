/**
 * Riwayat perubahan per tabel (docs/rancangan/riwayat-perubahan.md): setiap event CDC yang diterapkan juga ditulis
 * ke tabel riwayat di target, dengan id deterministik supaya pembacaan ulang dari checkpoint tidak menggandakan.
 */
import crypto from "node:crypto"
import { z } from "zod"
import type { DbType, TargetColumn, TargetTablePlan } from "../connectors/types.js"
import { stableStringify } from "./canonical.js"

export const historySchema = z.object({
  enabled: z.boolean().default(true),
  /** Nama tabel riwayat; kosong = "<target>_riwayat". */
  table: z.string().trim().max(128).optional(),
  /** Hari; 0 = selamanya. */
  retentionDays: z.number().int().min(0).max(3650).default(30),
})
export type HistoryConfig = z.infer<typeof historySchema>

export interface HistoryColumns {
  id: string
  op: string
  commitAt: string
  key: string
  before: string
  after: string
}

export interface CompiledHistory {
  plan: TargetTablePlan
  cols: HistoryColumns
  retentionDays: number
}

/**
 * Nama tabel riwayat yang diisi pengguna: hanya huruf, angka, dan _ (MongoDB bebas). Dicek di Cek rencana dan saat job
 * dibuat (pipelines/service.ts compileFor), bukan di compilePipeline, supaya job lama dengan nama lain tetap jalan.
 */
export function historyNameIssues(
  def: { tables: { source: string; enabled?: boolean; history?: { enabled?: boolean; table?: string } }[] },
  targetType: DbType
): { table: string; message: string }[] {
  if (targetType === "mongodb") return []
  const out: { table: string; message: string }[] = []
  for (const t of def.tables) {
    const name = t.history?.table?.trim()
    if (t.enabled === false || !t.history?.enabled || !name || /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue
    out.push({ table: t.source, message: `Nama tabel riwayat "${name}" hanya boleh huruf, angka, dan _ (tidak diawali angka)` })
  }
  return out
}

/** Nama kolom riwayat; huruf besar untuk target Oracle (nama tanpa kutip di sana huruf besar). */
export function historyColumns(targetType: DbType): HistoryColumns {
  const c = { id: "rm_id", op: "rm_op", commitAt: "rm_commit_at", key: "rm_key", before: "rm_before", after: "rm_after" }
  if (targetType === "mongodb") return { ...c, id: "_id" }
  if (targetType !== "oracle") return c
  return Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.toUpperCase()])) as unknown as HistoryColumns
}

export function historyTableName(cfg: HistoryConfig, mainName: string, targetType: DbType): string {
  if (cfg.table) return cfg.table
  const upper = targetType === "oracle" && mainName === mainName.toUpperCase()
  return `${mainName}${upper ? "_RIWAYAT" : "_riwayat"}`
}

export function buildHistoryPlan(
  cfg: HistoryConfig,
  main: TargetTablePlan,
  targetType: DbType,
  nativeTypeFor: (col: { type: TargetColumn["type"]; length?: number; isKey: boolean }) => { nativeType: string }
): CompiledHistory {
  const cols = historyColumns(targetType)
  const col = (name: string, type: TargetColumn["type"], nullable: boolean, length?: number, isKey = false): TargetColumn => ({
    name,
    type,
    nativeType: nativeTypeFor({ type, length, isKey }).nativeType,
    nullable,
    ...(length ? { length } : {}),
  })
  const name = historyTableName(cfg, main.name, targetType)
  return {
    cols,
    retentionDays: cfg.retentionDays,
    plan: {
      id: `${main.namespace ?? ""}.${name}`,
      kind: targetType === "mongodb" ? "collection" : "table",
      namespace: main.namespace,
      name,
      columns:
        targetType === "mongodb"
          ? []
          : [
              col(cols.id, "string", false, 64, true),
              col(cols.op, "string", false, 10),
              col(cols.commitAt, "timestamptz", true),
              col(cols.key, "json", true),
              col(cols.before, "json", true),
              col(cols.after, "json", true),
            ],
      primaryKey: [cols.id],
      // index on the commit time so the retention DELETE does not scan the whole table
      indexes: [{ name: `${name}_commit`.slice(0, 60), fields: [cols.commitAt], unique: false }],
      // never truncated or recreated with the main table ("Ulangi snapshot" keeps the history)
      action: "create",
    },
  }
}

/**
 * Id event: sama untuk transaksi yang sama saat dibaca ulang dari checkpoint, beda untuk event lain. Titik commit +
 * urutan di transaksi + tabel + operasi + kunci.
 */
export function historyEventId(commit: unknown, index: string, tableKey: string, op: string, key: unknown): string {
  return crypto.createHash("sha256").update(`${stableStringify(commit)}|${index}|${tableKey}|${op}|${stableStringify(key ?? null)}`).digest("hex")
}

/** Penjelasan nilai sebelum untuk Cek rencana dan UI. null = sumber memberi nilai sebelum lengkap. */
export function beforeImageNote(sourceType: DbType, replicaIdentity?: string, ref?: string): string | null {
  switch (sourceType) {
    case "postgresql":
      return replicaIdentity === "full"
        ? null
        : `Riwayat: PostgreSQL hanya mengirim nilai sebelum untuk update/delete bila REPLICA IDENTITY FULL; tanpa itu rm_before kosong (hanya kunci di rm_key). Perintah DBA: ALTER TABLE ${ref ?? "<tabel>"} REPLICA IDENTITY FULL;`
    case "mysql":
      return null
    case "mongodb":
      return "Riwayat: change stream MongoDB tidak mengirim nilai sebelum; rm_before kosong, delete hanya berisi kunci di rm_key."
    case "oracle":
      return "Riwayat: CDC Oracle (LogMiner) diringkas menjadi efek bersih per transaksi; rm_before kosong dan beberapa perubahan baris yang sama dalam satu transaksi menjadi satu baris riwayat."
    case "sqlserver":
      return null
  }
}
