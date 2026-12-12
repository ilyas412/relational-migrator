"use client"

import * as React from "react"
import {
  CheckCircle2Icon,
  FingerprintIcon,
  KeyRoundIcon,
  ListPlusIcon,
  RefreshCcwIcon,
  ScanSearchIcon,
  XCircleIcon,
  KeySquareIcon,
} from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import type {
  DbType,
  IdentityStrategy,
  TableMapping,
  TableSchema,
} from "@/lib/types"
import { STRATEGY_HELP, STRATEGY_LABEL, formatNumber } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Field, Input } from "@/components/ui/form"
import { Alert, Spinner } from "@/components/ui/misc"

const ICONS: Record<
  IdentityStrategy,
  React.ComponentType<{ className?: string }>
> = {
  primaryKey: KeyRoundIcon,
  uniqueKey: KeySquareIcon,
  customKey: ScanSearchIcon,
  rowHash: FingerprintIcon,
  appendOnly: ListPlusIcon,
  fullRefresh: RefreshCcwIcon,
}

export function IdentityEditor({
  mapping,
  table,
  sourceType,
  sourceConnectionId,
  onChange,
  disabled,
  embedded,
}: {
  mapping: TableMapping
  table: TableSchema
  sourceType: DbType
  sourceConnectionId: string
  onChange: (identity: TableMapping["identity"]) => void
  disabled: boolean
  embedded: boolean
}) {
  const id = mapping.identity
  // results belong to the table + columns they were computed for
  const signature = `${mapping.source}|${id.columns.join(",")}`
  const [checkState, setCheck] = React.useState<{
    sig: string
    unique: boolean
    duplicates: number
    nulls: number
    note?: string
  } | null>(null)
  const [checkBusy, setCheckBusy] = React.useState(false)
  const [checkErrorState, setCheckError] = React.useState<{
    sig: string
    message: string
  } | null>(null)
  const check = checkState?.sig === signature ? checkState : null
  const checkError =
    checkErrorState?.sig === signature ? checkErrorState.message : null

  if (sourceType === "mongodb") {
    return (
      <Alert tone="info" title="Sumber MongoDB memakai _id">
        Setiap dokumen dikenali dari field{" "}
        <code className="font-mono">_id</code>, jadi tidak perlu memilih
        strategi identitas.
      </Alert>
    )
  }

  const usableUnique = table.uniqueKeys.filter((u) => !u.nullable)
  const options: {
    value: IdentityStrategy
    available: boolean
    reason?: string
  }[] = [
    {
      value: "primaryKey",
      available: table.primaryKey.length > 0,
      reason: "Tabel tidak punya primary key",
    },
    {
      value: "uniqueKey",
      available: usableUnique.length > 0,
      reason: "Tidak ada unique index yang semua kolomnya NOT NULL",
    },
    { value: "customKey", available: true },
    {
      value: "rowHash",
      available: !embedded,
      reason: "Tabel yang di-embed harus punya kunci",
    },
    {
      value: "appendOnly",
      available: !embedded,
      reason: "Tabel yang di-embed harus punya kunci",
    },
    {
      value: "fullRefresh",
      available: !embedded,
      reason: "Tabel yang di-embed harus punya kunci",
    },
  ]

  const pick = (s: IdentityStrategy) => {
    if (s === "primaryKey")
      onChange({ strategy: s, columns: [...table.primaryKey] })
    else if (s === "uniqueKey")
      onChange({ strategy: s, columns: [...(usableUnique[0]?.columns ?? [])] })
    else if (s === "customKey")
      onChange({
        strategy: s,
        columns: id.strategy === "customKey" ? id.columns : [],
      })
    else if (s === "fullRefresh")
      onChange({
        strategy: s,
        columns: [...table.primaryKey],
        refreshIntervalMinutes: id.refreshIntervalMinutes ?? 60,
      })
    else onChange({ strategy: s, columns: [] })
  }

  const runCheck = async () => {
    setCheckBusy(true)
    try {
      const res = await api<{
        unique: boolean
        duplicates: number
        nulls: number
        note?: string
      }>(`/api/connections/${sourceConnectionId}/check-unique`, {
        body: { table: table.key, columns: id.columns },
      })
      setCheck({ ...res, sig: signature })
    } catch (err) {
      setCheckError({ sig: signature, message: errorMessage(err) })
    } finally {
      setCheckBusy(false)
    }
  }

  const toggleColumn = (c: string) =>
    onChange({
      ...id,
      columns: id.columns.includes(c)
        ? id.columns.filter((x) => x !== c)
        : [...id.columns, c],
    })

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {options.map((o) => {
          const Icon = ICONS[o.value]
          const active = id.strategy === o.value
          return (
            <button
              key={o.value}
              type="button"
              disabled={disabled || !o.available}
              onClick={() => pick(o.value)}
              aria-pressed={active}
              title={!o.available ? o.reason : undefined}
              className={cn(
                "flex items-start gap-3 rounded-2xl border p-3 text-left transition-colors duration-150 disabled:cursor-not-allowed",
                active
                  ? "border-primary bg-peach ring-2 ring-primary/20"
                  : "border-border bg-card hover:bg-accent",
                !o.available && "opacity-50"
              )}
            >
              <span
                className={cn(
                  "inline-flex size-8 shrink-0 items-center justify-center rounded-[0.7rem]",
                  active
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary text-secondary-foreground"
                )}
              >
                <Icon className="size-4" />
              </span>
              <span>
                <span className="block text-sm font-semibold">
                  {STRATEGY_LABEL[o.value]}
                </span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {o.available ? STRATEGY_HELP[o.value] : o.reason}
                </span>
              </span>
            </button>
          )
        })}
      </div>

      {id.strategy === "primaryKey" && (
        <p className="text-sm">
          Kolom kunci:{" "}
          <span className="font-mono font-semibold">
            {table.primaryKey.join(", ") || "—"}
          </span>
        </p>
      )}

      {id.strategy === "uniqueKey" && (
        <div className="space-y-2">
          <p className="text-sm font-medium">Pilih unique index</p>
          {usableUnique.map((u) => {
            const active = u.columns.join(",") === id.columns.join(",")
            return (
              <label
                key={u.name}
                className={cn(
                  "flex cursor-pointer items-center gap-3 rounded-2xl border px-3 py-2.5 text-sm",
                  active
                    ? "border-primary bg-peach/60"
                    : "border-border hover:bg-accent"
                )}
              >
                <input
                  type="radio"
                  name={`uk-${mapping.source}`}
                  checked={active}
                  disabled={disabled}
                  onChange={() => onChange({ ...id, columns: [...u.columns] })}
                  className="accent-[var(--primary)]"
                />
                <span className="font-mono text-[13px]">{u.name}</span>
                <span className="text-muted-foreground">
                  ({u.columns.join(", ")})
                </span>
              </label>
            )
          })}
        </div>
      )}

      {(id.strategy === "customKey" || id.strategy === "fullRefresh") && (
        <div>
          <p className="mb-2 text-sm font-medium">
            {id.strategy === "customKey"
              ? "Kolom yang bersama-sama unik"
              : "Kolom kunci untuk tabel bayangan (opsional)"}
          </p>
          <div className="flex flex-wrap gap-2">
            {table.columns.map((c) => (
              <button
                key={c.name}
                type="button"
                disabled={disabled}
                onClick={() => toggleColumn(c.name)}
                aria-pressed={id.columns.includes(c.name)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-mono text-xs transition-colors duration-150",
                  id.columns.includes(c.name)
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border hover:bg-accent"
                )}
              >
                {c.name}
                {c.nullable && (
                  <span
                    className={cn(
                      "text-[10px]",
                      id.columns.includes(c.name)
                        ? "opacity-80"
                        : "text-warning"
                    )}
                  >
                    null?
                  </span>
                )}
              </button>
            ))}
          </div>
          {id.strategy === "customKey" && (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <Button
                variant="soft"
                size="sm"
                onClick={runCheck}
                disabled={checkBusy || id.columns.length === 0}
              >
                {checkBusy ? <Spinner /> : <ScanSearchIcon />}
                Cek keunikan
              </Button>
              {check &&
                (check.unique ? (
                  <span className="inline-flex items-center gap-1.5 text-sm font-medium text-success">
                    <CheckCircle2Icon className="size-4" /> Unik — aman dipakai
                    sebagai kunci
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-sm font-medium text-danger">
                    <XCircleIcon className="size-4" />{" "}
                    {formatNumber(check.duplicates)} grup duplikat,{" "}
                    {formatNumber(check.nulls)} baris berisi NULL
                  </span>
                ))}
              {checkError && (
                <span className="text-sm text-danger">{checkError}</span>
              )}
            </div>
          )}
        </div>
      )}

      {id.strategy === "fullRefresh" && (
        <Field
          label="Salin ulang setiap (menit)"
          htmlFor={`refresh-${mapping.source}`}
          hint="Untuk job dengan CDC. Perubahan CDC tabel ini diabaikan; tabel disalin ulang utuh lalu ditukar."
          className="max-w-xs"
        >
          <Input
            id={`refresh-${mapping.source}`}
            inputMode="numeric"
            disabled={disabled}
            value={String(id.refreshIntervalMinutes ?? "")}
            onChange={(e) => {
              const n = Number(e.target.value.replace(/\D/g, ""))
              onChange({
                ...id,
                refreshIntervalMinutes: n ? Math.min(10080, n) : undefined,
              })
            }}
          />
        </Field>
      )}

      {id.strategy === "rowHash" && (
        <Alert tone="warning" title="Cara kerja hash baris">
          Setiap baris dikenali dari hash semua kolom + nomor kemunculan (untuk
          baris kembar). UPDATE di sumber dianggap hapus baris lama + tambah
          baris baru. Pastikan tabel PostgreSQL memakai{" "}
          <code className="font-mono">REPLICA IDENTITY FULL</code> dan MySQL{" "}
          <code className="font-mono">binlog_row_image=FULL</code> agar CDC
          membawa nilai lama.
        </Alert>
      )}
      {id.strategy === "appendOnly" && (
        <Alert tone="info" title="Cocok untuk tabel log">
          Baris baru langsung ditambahkan tanpa pencocokan. Jika ternyata ada
          UPDATE/DELETE, baris dicocokkan dengan seluruh kolom (butuh before
          image lengkap).
        </Alert>
      )}
    </div>
  )
}
