"use client"

import * as React from "react"
import { SearchIcon } from "lucide-react"
import type { DbType, TableSchema } from "@/lib/types"
import { formatNumber } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Checkbox, Input } from "@/components/ui/form"

export function tableHasKey(t: TableSchema, type: DbType) {
  return (
    type === "mongodb" ||
    t.primaryKey.length > 0 ||
    t.uniqueKeys.some((u) => !u.nullable)
  )
}

/** Multi-select list of source tables with search and select-all. */
export function TablePicker({
  tables,
  sourceType,
  selected,
  onChange,
  disabledKeys,
  className,
}: {
  tables: TableSchema[]
  sourceType: DbType
  selected: string[]
  onChange: (keys: string[]) => void
  disabledKeys?: string[]
  className?: string
}) {
  const [query, setQuery] = React.useState("")
  const disabled = new Set(disabledKeys ?? [])
  const q = query.trim().toLowerCase()
  const visible = tables.filter((t) => !q || t.key.toLowerCase().includes(q))
  const selectable = visible.filter((t) => !disabled.has(t.key))
  const allSelected =
    selectable.length > 0 && selectable.every((t) => selected.includes(t.key))
  const toggle = (key: string) =>
    onChange(
      selected.includes(key)
        ? selected.filter((k) => k !== key)
        : [...selected, key]
    )
  const toggleAll = () => {
    const keys = new Set(selected)
    if (allSelected) selectable.forEach((t) => keys.delete(t.key))
    else selectable.forEach((t) => keys.add(t.key))
    onChange([...keys])
  }
  const byNamespace = new Map<string, TableSchema[]>()
  for (const t of visible)
    byNamespace.set(t.namespace, [...(byNamespace.get(t.namespace) ?? []), t])

  return (
    <div className={cn("flex min-h-0 flex-col", className)}>
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-48 flex-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Cari tabel…"
            className="pl-9"
            aria-label="Cari tabel"
          />
        </div>
        <Checkbox
          checked={allSelected}
          onChange={toggleAll}
          label={`Pilih semua${q ? " yang tampil" : ""}`}
          disabled={selectable.length === 0}
        />
        <span className="tabular text-sm text-muted-foreground">
          {formatNumber(selected.length)} dipilih
        </span>
      </div>
      <div className="mt-3 min-h-0 flex-1 scrollbar-thin overflow-y-auto rounded-2xl border border-border/70">
        {visible.length === 0 && (
          <p className="p-6 text-center text-sm text-muted-foreground">
            Tidak ada tabel yang cocok
          </p>
        )}
        {[...byNamespace].map(([ns, list]) => (
          <div key={ns}>
            <p className="sticky top-0 z-[1] border-b border-border/60 bg-muted/90 px-4 py-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase backdrop-blur">
              {ns}
            </p>
            <ul>
              {list.map((t) => {
                const isDisabled = disabled.has(t.key)
                const checked = selected.includes(t.key) || isDisabled
                return (
                  <li
                    key={t.key}
                    className="border-b border-border/50 last:border-b-0"
                  >
                    <label
                      className={cn(
                        "flex cursor-pointer items-center gap-3 px-4 py-2.5 text-sm hover:bg-accent/50",
                        isDisabled && "cursor-default opacity-60"
                      )}
                    >
                      <Checkbox
                        checked={checked}
                        disabled={isDisabled}
                        onChange={() => toggle(t.key)}
                        aria-label={t.key}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">
                          {t.name}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {t.light ? "koleksi" : `${t.columns.length} kolom`}
                          {isDisabled ? " · sudah ada di pipeline" : ""}
                        </span>
                      </span>
                      {!tableHasKey(t, sourceType) && (
                        <span className="rounded-full bg-[color-mix(in_oklab,var(--warning),transparent_80%)] px-2 py-0.5 text-[11px] font-semibold text-warning">
                          tanpa PK
                        </span>
                      )}
                      <span className="tabular w-20 shrink-0 text-right text-xs text-muted-foreground">
                        ~{formatNumber(t.estimatedRows)}
                      </span>
                    </label>
                  </li>
                )
              })}
            </ul>
          </div>
        ))}
      </div>
    </div>
  )
}
