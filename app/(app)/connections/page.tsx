"use client"

import * as React from "react"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import useSWR from "swr"
import {
  CableIcon,
  DatabaseIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlugZapIcon,
  PlusIcon,
  Trash2Icon,
  TableIcon,
} from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import { useCan } from "@/lib/auth"
import type { Connection } from "@/lib/types"
import { DB_LABEL, formatNumber, formatRelative } from "@/lib/format"
import { PageHeader } from "@/components/app-shell"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { ConfirmDialog } from "@/components/ui/dialog"
import { Alert, EmptyState, Skeleton, Spinner } from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"
import { DbIcon } from "@/components/db"
import { ConnectionFormDialog } from "@/components/connection-form"

function ConnectionsInner() {
  const params = useSearchParams()
  const toast = useToast()
  const canEdit = useCan("operator")
  const { data, error, isLoading, mutate } = useSWR<{
    connections: Connection[]
  }>("/api/connections", { refreshInterval: 10000 })
  const [formOpen, setFormOpen] = React.useState(false)
  const [editing, setEditing] = React.useState<Connection | null>(null)
  const [deleting, setDeleting] = React.useState<Connection | null>(null)
  const [deleteBusy, setDeleteBusy] = React.useState(false)
  const [testing, setTesting] = React.useState<string | null>(null)
  const [menu, setMenu] = React.useState<string | null>(null)

  // /connections?new=1 opens the form (links from the dashboard)
  const urlNew = params.get("new") === "1" && canEdit
  const dialogOpen = formOpen || urlNew
  const setDialogOpen = (o: boolean) => {
    setFormOpen(o)
    if (!o && urlNew) window.history.replaceState(null, "", "/connections")
  }

  React.useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener("click", close)
    return () => window.removeEventListener("click", close)
  }, [menu])

  const runTest = async (c: Connection) => {
    setTesting(c.id)
    try {
      const res = await api<
        | { ok: true; version: string; latencyMs: number }
        | { ok: false; error: string }
      >(`/api/connections/${c.id}/test`, { body: {} })
      if (res.ok)
        toast({
          tone: "success",
          title: `${c.name} terhubung`,
          description: `${res.version} · ${res.latencyMs} ms`,
        })
      else
        toast({
          tone: "error",
          title: `${c.name} gagal terhubung`,
          description: res.error,
        })
    } catch (err) {
      toast({
        tone: "error",
        title: "Tes koneksi tidak dijalankan",
        description: errorMessage(err),
      })
    } finally {
      setTesting(null)
    }
  }

  const remove = async () => {
    if (!deleting) return
    setDeleteBusy(true)
    try {
      await api(`/api/connections/${deleting.id}`, { method: "DELETE" })
      toast({ tone: "success", title: `Koneksi ${deleting.name} dihapus` })
      setDeleting(null)
      mutate()
    } catch (err) {
      toast({
        tone: "error",
        title: "Tidak bisa menghapus",
        description: errorMessage(err),
      })
    } finally {
      setDeleteBusy(false)
    }
  }

  return (
    <>
      <PageHeader
        title="Koneksi"
        description="Daftar database yang bisa dipakai sebagai sumber atau target. Satu koneksi bisa dipakai banyak pipeline."
        actions={
          canEdit && (
            <Button
              variant="ink"
              onClick={() => {
                setEditing(null)
                setFormOpen(true)
              }}
            >
              <PlusIcon />
              Koneksi baru
            </Button>
          )
        }
      />

      {error && !data && (
        <Alert tone="danger" title="Gagal memuat koneksi">
          {error.message}
        </Alert>
      )}
      {isLoading && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-48" />
          ))}
        </div>
      )}
      {data && data.connections.length === 0 && (
        <EmptyState
          icon={<CableIcon />}
          title="Belum ada koneksi"
          description="Tambahkan database sumber dan target. Mendukung PostgreSQL, MySQL, MongoDB, Oracle, dan SQL Server — ke arah mana pun."
          action={
            canEdit && (
              <Button variant="ink" onClick={() => setFormOpen(true)}>
                <PlusIcon />
                Koneksi baru
              </Button>
            )
          }
        />
      )}
      {data && data.connections.length > 0 && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {data.connections.map((c) => (
            <Card key={c.id} className="flex flex-col">
              <div className="flex items-start justify-between gap-3">
                <Link
                  href={`/connections/${c.id}`}
                  className="flex min-w-0 items-center gap-3 hover:text-primary"
                >
                  <DbIcon type={c.type} size="lg" />
                  <span className="min-w-0">
                    <span className="block truncate text-base font-semibold">
                      {c.name}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {DB_LABEL[c.type]}
                    </span>
                  </span>
                </Link>
                {canEdit && (
                  <div className="relative">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Menu ${c.name}`}
                      aria-expanded={menu === c.id}
                      onClick={(e) => {
                        e.stopPropagation()
                        setMenu(menu === c.id ? null : c.id)
                      }}
                    >
                      <MoreHorizontalIcon />
                    </Button>
                    {menu === c.id && (
                      <div
                        className="absolute top-full right-0 z-20 mt-1 w-44 rounded-2xl border border-border bg-popover p-1.5 shadow-clay-lg"
                        role="menu"
                      >
                        <button
                          role="menuitem"
                          className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm hover:bg-accent"
                          onClick={() => {
                            setEditing(c)
                            setFormOpen(true)
                          }}
                        >
                          <PencilIcon className="size-4" /> Ubah
                        </button>
                        <button
                          role="menuitem"
                          className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm text-danger hover:bg-accent"
                          onClick={() => setDeleting(c)}
                        >
                          <Trash2Icon className="size-4" /> Hapus
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
              <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                <div className="col-span-2 min-w-0">
                  <dt className="text-xs text-muted-foreground">Alamat</dt>
                  <dd
                    className="truncate font-mono text-[13px]"
                    title={
                      c.options.uri
                        ? "connection string"
                        : `${c.host}:${c.port}`
                    }
                  >
                    {c.options.uri
                      ? "connection string (URI)"
                      : `${c.host}:${c.port}`}{" "}
                    / {c.database}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">User</dt>
                  <dd className="truncate">{c.username ?? "—"}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    Job berjalan
                  </dt>
                  <dd className="tabular">
                    {c.runningJobs ?? 0} / {c.maxConcurrentJobs}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    Tabel tersimpan
                  </dt>
                  <dd className="tabular">
                    {c.schemaRefreshedAt
                      ? formatNumber(c.tableCount ?? 0)
                      : "belum dibaca"}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    Skema dibaca
                  </dt>
                  <dd>
                    {c.schemaRefreshedAt
                      ? formatRelative(c.schemaRefreshedAt)
                      : "—"}
                  </dd>
                </div>
              </dl>
              <div className="mt-auto flex flex-wrap items-center gap-2 pt-5">
                {c.options.ssl && c.options.ssl !== "disable" && (
                  <Badge variant="sage">TLS</Badge>
                )}
                {c.rowsPerSecond > 0 && (
                  <Badge variant="outline">
                    ≤ {formatNumber(c.rowsPerSecond)} baris/dtk
                  </Badge>
                )}
                <div className="ml-auto flex gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => runTest(c)}
                    disabled={testing === c.id}
                  >
                    {testing === c.id ? <Spinner /> : <PlugZapIcon />}
                    Tes
                  </Button>
                  <Button asChild variant="soft" size="sm">
                    <Link href={`/connections/${c.id}`}>
                      <TableIcon />
                      Skema
                    </Link>
                  </Button>
                </div>
              </div>
            </Card>
          ))}
          {canEdit && (
            <button
              type="button"
              onClick={() => {
                setEditing(null)
                setFormOpen(true)
              }}
              className="flex min-h-48 flex-col items-center justify-center gap-2 rounded-[1.75rem] border-2 border-dashed border-border text-sm font-semibold text-muted-foreground transition-colors duration-150 hover:border-primary/50 hover:bg-card hover:text-foreground"
            >
              <DatabaseIcon className="size-6" />
              Tambah koneksi
            </button>
          )}
        </div>
      )}

      <ConnectionFormDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        connection={urlNew && !formOpen ? null : editing}
        onSaved={(c) => {
          toast({
            tone: "success",
            title: editing ? "Koneksi diperbarui" : "Koneksi disimpan",
            description: c.name,
          })
          mutate()
        }}
      />
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(o) => !o && setDeleting(null)}
        title="Hapus koneksi?"
        description={
          <>
            Koneksi <b className="text-foreground">{deleting?.name}</b> dan
            skema tersimpannya akan dihapus. Database aslinya tidak disentuh.
            Koneksi yang masih dipakai pipeline atau job tidak bisa dihapus.
          </>
        }
        confirmLabel="Hapus koneksi"
        destructive
        busy={deleteBusy}
        onConfirm={remove}
      />
    </>
  )
}

export default function ConnectionsPage() {
  return (
    <React.Suspense fallback={<Skeleton className="h-48" />}>
      <ConnectionsInner />
    </React.Suspense>
  )
}
