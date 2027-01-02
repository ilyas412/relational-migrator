"use client"

import * as React from "react"
import { PlusIcon, ShieldCheckIcon, Trash2Icon } from "lucide-react"
import type { QualityRule } from "@/lib/types"
import { Button } from "@/components/ui/button"
import { Field, Input, Select, Textarea } from "@/components/ui/form"
import { EmptyState } from "@/components/ui/misc"
import { ExpressionHelp } from "./processors"

const ACTIONS: { value: QualityRule["action"]; label: string; help: string }[] = [
  { value: "log", label: "Catat saja", help: "Baris tetap ditulis; pelanggaran dicatat di log dan metrik." },
  { value: "reject", label: "Masuk Baris gagal", help: "Baris tidak ditulis dan masuk daftar Baris gagal (bisa dicoba ulang)." },
  { value: "pause", label: "Jeda job", help: "Seperti Baris gagal, dan job dijeda saat ambang tercapai." },
]

const newId = (rules: QualityRule[]) => {
  for (;;) {
    const id = `q_${Math.random().toString(36).slice(2, 8)}`
    if (!rules.some((r) => r.id === id)) return id
  }
}

/** Aturan kualitas data per tabel (docs/rancangan/aturan-kualitas.md). */
export function QualityEditor({
  tableName,
  rules,
  onChange,
  disabled,
}: {
  /** source table the rules belong to, shown next to "+ Aturan" so rules are not added to the wrong table */
  tableName: string
  rules: QualityRule[]
  /** undefined when the last rule is removed, so a pipeline without rules keeps its definition unchanged */
  onChange: (rules: QualityRule[] | undefined) => void
  disabled: boolean
}) {
  const set = (i: number, patch: Partial<QualityRule>) =>
    onChange(rules.map((r, k) => (k === i ? { ...r, ...patch } : r)))
  const add = () =>
    onChange([
      ...rules,
      { id: newId(rules), name: `Aturan ${rules.length + 1}`, expression: "", action: "log", thresholdCount: 1, minRows: 100 },
    ])
  const remove = (i: number) => {
    const next = rules.filter((_, k) => k !== i)
    onChange(next.length ? next : undefined)
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-prose text-sm text-muted-foreground">
          Aturan untuk tabel{" "}
          <span className="font-mono text-foreground break-all">{tableName}</span>.{" "}
          Syarat yang harus dipenuhi setiap baris, dinilai sesudah processor
          dan sebelum pemetaan (nama kolom sumber). Berlaku untuk snapshot dan
          CDC; baris yang dihapus tidak dinilai.
        </p>
        {!disabled && (
          <Button
            variant="outline"
            onClick={add}
            disabled={rules.length >= 50}
            aria-label={`Aturan baru untuk tabel ${tableName}`}
          >
            <PlusIcon />
            Aturan
          </Button>
        )}
      </div>
      <ExpressionHelp />
      {rules.length === 0 && (
        <EmptyState
          icon={<ShieldCheckIcon />}
          title="Belum ada aturan kualitas"
          description="Contoh: total >= 0, atau email != null && length(email) > 3."
          className="py-10"
        />
      )}
      {rules.map((r, i) => (
        <fieldset
          key={r.id}
          disabled={disabled}
          className="space-y-3 rounded-2xl border border-border p-4"
          aria-label={`Aturan kualitas ${r.name}`}
        >
          <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,14rem)_auto]">
            <Field label="Nama" htmlFor={`${r.id}-name`}>
              <Input id={`${r.id}-name`} value={r.name} maxLength={100} onChange={(e) => set(i, { name: e.target.value })} />
            </Field>
            <Field label="Bila dilanggar" htmlFor={`${r.id}-action`} hint={ACTIONS.find((a) => a.value === r.action)?.help}>
              <Select id={`${r.id}-action`} value={r.action} onChange={(e) => set(i, { action: e.target.value as QualityRule["action"] })}>
                {ACTIONS.map((a) => (
                  <option key={a.value} value={a.value}>
                    {a.label}
                  </option>
                ))}
              </Select>
            </Field>
            {!disabled && (
              <Button variant="ghost" size="icon" className="self-start md:mt-6" aria-label={`Hapus aturan ${r.name}`} onClick={() => remove(i)}>
                <Trash2Icon />
              </Button>
            )}
          </div>
          <Field label="Syarat (harus benar)" htmlFor={`${r.id}-expr`}>
            <Textarea
              id={`${r.id}-expr`}
              value={r.expression}
              rows={2}
              className="font-mono text-[13px]"
              placeholder="total >= 0"
              onChange={(e) => set(i, { expression: e.target.value })}
            />
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="Ambang jumlah" htmlFor={`${r.id}-count`} hint="Notifikasi (dan jeda) setelah sebanyak ini pelanggaran.">
              <Input
                id={`${r.id}-count`}
                type="number"
                min={1}
                value={r.thresholdCount}
                onChange={(e) => set(i, { thresholdCount: Math.max(1, Math.floor(Number(e.target.value) || 1)) })}
              />
            </Field>
            <Field label="Ambang persen (opsional)" htmlFor={`${r.id}-pct`} hint="Juga harus tercapai bila diisi.">
              <Input
                id={`${r.id}-pct`}
                type="number"
                min={0}
                max={100}
                step="0.1"
                value={r.thresholdPercent ?? ""}
                onChange={(e) => {
                  const v = e.target.value === "" ? undefined : Math.min(100, Math.max(0.1, Number(e.target.value)))
                  set(i, { thresholdPercent: v })
                }}
              />
            </Field>
            <Field label="Minimal baris dinilai" htmlFor={`${r.id}-min`} hint="Untuk ambang persen.">
              <Input
                id={`${r.id}-min`}
                type="number"
                min={1}
                value={r.minRows}
                disabled={disabled || r.thresholdPercent === undefined}
                onChange={(e) => set(i, { minRows: Math.max(1, Math.floor(Number(e.target.value) || 1)) })}
              />
            </Field>
          </div>
        </fieldset>
      ))}
    </div>
  )
}
