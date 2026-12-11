"use client"

import * as React from "react"
import useSWR from "swr"
import type { AccessScope, Connection } from "@/lib/types"
import { Checkbox, Field, Input, Select } from "@/components/ui/form"
import { Alert, Skeleton } from "@/components/ui/misc"

/**
 * Which connections a user may use. "Semua koneksi" is the default; "Hanya koneksi tertentu" shows a picker.
 * Pipelines and jobs follow from it: a limited user sees one only when both its source and target are granted.
 */
export function UserAccessFields({
  scope,
  onScopeChange,
  connectionIds,
  onConnectionIdsChange,
}: {
  scope: AccessScope
  onScopeChange: (s: AccessScope) => void
  connectionIds: string[]
  onConnectionIdsChange: (ids: string[]) => void
}) {
  const { data, error } = useSWR<{ connections: Connection[] }>(scope === "limited" ? "/api/connections" : null)
  const [filter, setFilter] = React.useState("")
  const selected = new Set(connectionIds)
  const shown = (data?.connections ?? []).filter((c) =>
    `${c.name} ${c.type} ${c.host} ${c.database}`.toLowerCase().includes(filter.trim().toLowerCase())
  )
  const toggle = (id: string, on: boolean) =>
    onConnectionIdsChange(on ? [...connectionIds, id] : connectionIds.filter((x) => x !== id))

  return (
    <div className="space-y-3">
      <Field
        label="Cakupan akses"
        htmlFor="u-scope"
        hint={
          scope === "all"
            ? "Melihat dan memakai semua koneksi, pipeline, dan job (sesuai perannya)."
            : "Hanya koneksi yang dicentang, serta pipeline dan job yang sumber dan targetnya termasuk koneksi itu. Yang lain tidak terlihat."
        }
      >
        <Select id="u-scope" value={scope} onChange={(e) => onScopeChange(e.target.value as AccessScope)}>
          <option value="all">Semua koneksi</option>
          <option value="limited">Hanya koneksi tertentu</option>
        </Select>
      </Field>
      {scope === "limited" && (
        <div className="space-y-2 rounded-lg border border-border p-3">
          {error && <Alert tone="danger">{error.message}</Alert>}
          {!data && !error && <Skeleton className="h-24" />}
          {data && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">
                  {selected.size} dari {data.connections.length} koneksi dipilih
                </span>
                {data.connections.length > 6 && (
                  <Input
                    aria-label="Cari koneksi"
                    placeholder="Cari koneksi…"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    className="h-8 w-full sm:w-48"
                  />
                )}
              </div>
              {data.connections.length === 0 ? (
                <p className="text-sm text-muted-foreground">Belum ada koneksi. Pengguna ini tidak akan melihat apa pun sampai diberi koneksi.</p>
              ) : (
                <div className="max-h-56 space-y-1 overflow-y-auto pr-1">
                  {shown.map((c) => (
                    <Checkbox
                      key={c.id}
                      checked={selected.has(c.id)}
                      onChange={(e) => toggle(c.id, e.target.checked)}
                      label={
                        <span className="min-w-0 break-words">
                          <span className="font-medium">{c.name}</span>{" "}
                          <span className="text-xs text-muted-foreground">
                            {c.type} · {c.host}/{c.database}
                          </span>
                        </span>
                      }
                    />
                  ))}
                  {!shown.length && <p className="text-sm text-muted-foreground">Tidak ada koneksi yang cocok.</p>}
                </div>
              )}
              {selected.size === 0 && data.connections.length > 0 && (
                <p className="text-xs text-muted-foreground">Tanpa koneksi yang dipilih, pengguna ini tidak melihat apa pun.</p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

export function accessLabel(u: { role: string; scope: AccessScope; connectionIds: string[] }) {
  if (u.role === "admin" || u.scope === "all") return "Semua koneksi"
  return `${u.connectionIds.length} koneksi`
}
