"use client"

import * as React from "react"
import type { DbType, TableMapping } from "@/lib/types"
import { Alert } from "@/components/ui/misc"
import { Field, Input, Switch } from "@/components/ui/form"

/** Kenapa nilai sebelum bisa kosong, per sumber (sama dengan peringatan Cek rencana). */
const BEFORE_NOTE: Partial<Record<DbType, string>> = {
  postgresql:
    "PostgreSQL hanya mengirim nilai sebelum untuk update/delete bila tabel sumber memakai REPLICA IDENTITY FULL (perintah DBA: ALTER TABLE … REPLICA IDENTITY FULL). Tanpa itu rm_before kosong dan kunci tetap ada di rm_key.",
  mongodb: "Change stream MongoDB tidak mengirim nilai sebelum: rm_before kosong, dan delete hanya berisi kunci di rm_key.",
  oracle:
    "CDC Oracle diringkas menjadi efek bersih per transaksi: rm_before kosong, dan beberapa perubahan baris yang sama dalam satu transaksi menjadi satu baris riwayat.",
  mysql: "MySQL mengirim nilai sebelum lengkap bila binlog_row_image=FULL (bawaan, juga diperiksa prasyarat).",
  sqlserver: "SQL Server CDC mengirim nilai sebelum lengkap untuk update dan delete.",
}

/** Riwayat perubahan per tabel (docs/rancangan/riwayat-perubahan.md). */
export function HistoryEditor({
  mapping,
  sourceType,
  targetType,
  onChange,
  disabled,
}: {
  mapping: TableMapping
  sourceType: DbType
  targetType: DbType
  /** undefined when switched off, so a pipeline without history keeps its definition unchanged */
  onChange: (history: TableMapping["history"]) => void
  disabled: boolean
}) {
  const h = mapping.history
  const on = Boolean(h?.enabled)
  const defaultName = `${mapping.target.name}_riwayat`
  return (
    <div className="space-y-4">
      <p className="max-w-prose text-sm text-muted-foreground">
        Simpan setiap insert, update, dan delete dari CDC ke tabel riwayat di
        target: operasi, waktu commit di sumber, serta nilai sebelum dan
        sesudah (masking tetap berlaku). Baris snapshot bukan perubahan, jadi
        tidak dicatat. Membaca ulang dari checkpoint tidak membuat baris ganda.
      </p>
      <fieldset disabled={disabled} className="space-y-4">
        <Switch
          checked={on}
          disabled={disabled}
          label="Simpan riwayat perubahan"
          onCheckedChange={(v) => onChange(v ? { enabled: true, retentionDays: h?.retentionDays ?? 30, ...(h?.table ? { table: h.table } : {}) } : undefined)}
        />
        {on && h && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Tabel riwayat" htmlFor="riwayat-tabel" hint={`Kosong = ${defaultName}. ${targetType === "mongodb" ? "" : "Hanya huruf, angka, dan _. "}Tidak ikut dikosongkan saat snapshot diulang.`}>
              <Input
                id="riwayat-tabel"
                value={h.table ?? ""}
                placeholder={defaultName}
                maxLength={128}
                aria-invalid={targetType !== "mongodb" && !!h.table && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(h.table)}
                className="font-mono text-[13px]"
                onChange={(e) => {
                  const v = e.target.value.trim()
                  const next = { ...h }
                  if (v) next.table = v
                  else delete next.table
                  onChange(next)
                }}
              />
            </Field>
            <Field label="Masa simpan (hari)" htmlFor="riwayat-hari" hint="0 = selamanya. Baris lebih tua dihapus tiap jam selama job CDC berjalan.">
              <Input
                id="riwayat-hari"
                type="number"
                min={0}
                max={3650}
                value={h.retentionDays}
                onChange={(e) => onChange({ ...h, retentionDays: Math.min(3650, Math.max(0, Math.floor(Number(e.target.value) || 0))) })}
              />
            </Field>
          </div>
        )}
      </fieldset>
      {on && (
        <Alert tone={sourceType === "mysql" || sourceType === "sqlserver" ? "info" : "warning"} title="Nilai sebelum">
          {BEFORE_NOTE[sourceType]}
        </Alert>
      )}
      {on && (
        <p className="text-xs text-muted-foreground">
          Kolom: <code className="font-mono">rm_id</code> (kunci),{" "}
          <code className="font-mono">rm_op</code>,{" "}
          <code className="font-mono">rm_commit_at</code>,{" "}
          <code className="font-mono">rm_key</code>,{" "}
          <code className="font-mono">rm_before</code>,{" "}
          <code className="font-mono">rm_after</code> (JSON). Target Oracle
          memakai huruf besar.
        </p>
      )}
    </div>
  )
}
