"use client"

import * as React from "react"
import Link from "next/link"
import useSWR from "swr"
import { PlusIcon, Trash2Icon, WorkflowIcon, ZapIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import { useCan } from "@/lib/auth"
import type { Pipeline } from "@/lib/types"
import { formatNumber, formatRelative } from "@/lib/format"
import { PageHeader } from "@/components/app-shell"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { ConfirmDialog } from "@/components/ui/dialog"
import { Alert, EmptyState, Skeleton } from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"
import { FlowLine } from "@/components/db"

export default function PipelinesPage() {
  const canEdit = useCan("operator")
  const toast = useToast()
  const { data, error, isLoading, mutate } = useSWR<{ pipelines: Pipeline[] }>(
    "/api/pipelines"
  )
  const [deleting, setDeleting] = React.useState<Pipeline | null>(null)
  const [busy, setBusy] = React.useState(false)

  const remove = async () => {
    if (!deleting) return
    setBusy(true)
    try {
      await api(`/api/pipelines/${deleting.id}`, { method: "DELETE" })
      toast({ tone: "success", title: `Pipeline ${deleting.name} dihapus` })
      setDeleting(null)
      mutate()
    } catch (err) {
      toast({
        tone: "error",
        title: "Tidak bisa menghapus",
        description: errorMessage(err),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <PageHeader
        title="Pipeline"
        description="Pemetaan tabel sumber ke target: kolom, tipe, identitas baris, dan processor. Satu pipeline bisa dipakai banyak job."
        actions={
          canEdit && (
            <Button asChild variant="ink">
              <Link href="/pipelines/new">
                <PlusIcon />
                Pipeline baru
              </Link>
            </Button>
          )
        }
      />
      {error && !data && (
        <Alert tone="danger" title="Gagal memuat pipeline">
          {error.message}
        </Alert>
      )}
      {isLoading && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-44" />
          ))}
        </div>
      )}
      {data && data.pipelines.length === 0 && (
        <EmptyState
          icon={<WorkflowIcon />}
          title="Belum ada pipeline"
          description="Pipeline menentukan tabel mana yang dipindahkan dan bagaimana bentuknya di target."
          action={
            canEdit && (
              <Button asChild variant="ink">
                <Link href="/pipelines/new">
                  <PlusIcon /> Pipeline baru
                </Link>
              </Button>
            )
          }
        />
      )}
      {data && data.pipelines.length > 0 && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {data.pipelines.map((p) => (
            <Card key={p.id} className="flex flex-col">
              <Link href={`/pipelines/${p.id}`} className="group block min-w-0">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="truncate text-base font-semibold group-hover:text-primary">
                    {p.name}
                  </h3>
                  <Badge variant="outline">v{p.version}</Badge>
                </div>
                <p className="mt-1 line-clamp-2 min-h-10 text-sm text-muted-foreground">
                  {p.description || "Tanpa deskripsi"}
                </p>
                <FlowLine
                  source={p.source ?? null}
                  target={p.target ?? null}
                  className="mt-4"
                />
              </Link>
              <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                <span>{formatNumber(p.tableCount ?? 0)} tabel aktif</span>
                <span>{formatNumber(p.jobCount ?? 0)} job</span>
                <span>diubah {formatRelative(p.updatedAt)}</span>
              </div>
              <div className="mt-auto flex items-center gap-2 pt-5">
                <Button asChild variant="outline" size="sm">
                  <Link href={`/pipelines/${p.id}`}>Buka editor</Link>
                </Button>
                {canEdit && (
                  <>
                    <Button asChild variant="ghost" size="sm">
                      <Link href={`/jobs?new=1&pipeline=${p.id}`}>
                        <ZapIcon /> Buat job
                      </Link>
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="ml-auto"
                      aria-label={`Hapus ${p.name}`}
                      onClick={() => setDeleting(p)}
                    >
                      <Trash2Icon className="text-muted-foreground" />
                    </Button>
                  </>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(o) => !o && setDeleting(null)}
        title="Hapus pipeline?"
        description={
          <>
            Pipeline <b className="text-foreground">{deleting?.name}</b> beserta
            riwayat versinya akan dihapus. Pipeline yang masih dipakai job tidak
            bisa dihapus.
          </>
        }
        confirmLabel="Hapus pipeline"
        destructive
        busy={busy}
        onConfirm={remove}
      />
    </>
  )
}
