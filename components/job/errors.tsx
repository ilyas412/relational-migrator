"use client"

import * as React from "react"
import useSWR from "swr"
import { EyeOffIcon, RotateCcwIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import type { ErrorRecord, JobDetail } from "@/lib/types"
import { formatDateTime, formatNumber } from "@/lib/format"
import { Button } from "@/components/ui/button"
import { Checkbox, Select } from "@/components/ui/form"
import { ConfirmDialog } from "@/components/ui/dialog"
import {
  Alert,
  DataTable,
  EmptyState,
  Skeleton,
  Spinner,
  Tabs,
} from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"

const PAGE = 50
const STAGE_LABEL: Record<string, string> = {
  mapping: "Pemetaan",
  writer: "Penulis",
  processor: "Processor",
  transform: "Transformasi",
  kualitas: "Aturan kualitas",
}
const OP_LABEL: Record<string, string> = {
  insert: "insert",
  update: "update",
  delete: "delete",
  snapshot: "snapshot",
}

export function JobErrors({
  detail,
  canOperate,
  onChanged,
}: {
  detail: JobDetail
  canOperate: boolean
  onChanged: () => void
}) {
  const toast = useToast()
  const jobId = detail.job.id
  const [status, setStatus] = React.useState<"open" | "resolved" | "ignored">(
    "open"
  )
  const [table, setTable] = React.useState("")
  const [page, setPage] = React.useState(0)
  const [selected, setSelected] = React.useState<number[]>([])
  const [open, setOpen] = React.useState<number | null>(null)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [confirmIgnoreAll, setConfirmIgnoreAll] = React.useState(false)
  const params = new URLSearchParams({
    status,
    limit: String(PAGE),
    offset: String(page * PAGE),
  })
  if (table) params.set("table", table)
  const { data, error, mutate } = useSWR<{
    total: number
    errors: ErrorRecord[]
  }>(`/api/jobs/${jobId}/errors?${params}`, { refreshInterval: 5000 })

  const rows = data?.errors ?? []
  const allOnPage =
    rows.length > 0 && rows.every((r) => selected.includes(r.id))
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE)) : 1

  const retry = async (ids: number[] | "all") => {
    setBusy(ids === "all" ? "retry-all" : "retry")
    try {
      const res = await api<{
        retried: number
        resolved: number
        failed: number
      }>(`/api/jobs/${jobId}/errors/retry`, { body: { ids } })
      toast({
        tone: res.failed ? "info" : "success",
        title: `${formatNumber(res.resolved)} dari ${formatNumber(res.retried)} baris berhasil ditulis`,
        description: res.failed
          ? `${formatNumber(res.failed)} masih gagal — periksa pesan error-nya.`
          : undefined,
      })
      setSelected([])
      mutate()
      onChanged()
    } catch (err) {
      toast({
        tone: "error",
        title: "Gagal mencoba ulang",
        description: errorMessage(err),
      })
    } finally {
      setBusy(null)
    }
  }

  const ignore = async (ids: number[] | "all") => {
    setBusy(ids === "all" ? "ignore-all" : "ignore")
    try {
      const res = await api<{ ignored: number }>(
        `/api/jobs/${jobId}/errors/ignore`,
        { body: { ids } }
      )
      toast({
        tone: "success",
        title: `${formatNumber(res.ignored)} baris diabaikan`,
      })
      setSelected([])
      setConfirmIgnoreAll(false)
      mutate()
      onChanged()
    } catch (err) {
      toast({
        tone: "error",
        title: "Gagal mengabaikan",
        description: errorMessage(err),
      })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-4">
      {canOperate ? (
        <p className="text-sm text-muted-foreground">
          Baris yang gagal ditulis tidak menghentikan job — baris itu disimpan di
          sini lengkap dengan datanya. Perbaiki penyebabnya (mis. tipe kolom
          target atau constraint), lalu coba ulang.
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">
          Baris yang gagal ditulis tidak menghentikan job. Contoh data dan nilai
          baris tidak ditampilkan untuk peran viewer; nilai di pesan error
          disamarkan. Minta peran operator bila perlu melihatnya.
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs
          value={status}
          onChange={(v) => {
            setStatus(v)
            setSelected([])
            setPage(0)
          }}
          items={[
            { value: "open", label: "Terbuka" },
            { value: "resolved", label: "Berhasil diulang" },
            { value: "ignored", label: "Diabaikan" },
          ]}
        />
        <Select
          value={table}
          onChange={(e) => {
            setTable(e.target.value)
            setSelected([])
            setPage(0)
          }}
          className="h-9 w-auto min-w-48"
          aria-label="Filter tabel"
        >
          <option value="">Semua tabel</option>
          {detail.tables.map((t) => (
            <option key={t.tableKey} value={t.tableKey}>
              {t.tableKey}
            </option>
          ))}
        </Select>
      </div>
      {status === "open" && canOperate && (data?.total ?? 0) > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-border/70 bg-muted/40 p-2.5">
          <span className="tabular px-2 text-sm text-muted-foreground">
            {selected.length
              ? `${selected.length} dipilih`
              : `${formatNumber(data?.total ?? 0)} baris`}
          </span>
          <Button
            variant="ink"
            size="sm"
            disabled={Boolean(busy)}
            onClick={() => retry(selected.length ? selected : "all")}
          >
            {busy?.startsWith("retry") ? <Spinner /> : <RotateCcwIcon />}
            {selected.length ? "Coba ulang terpilih" : "Coba ulang semua"}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={Boolean(busy)}
            onClick={() =>
              selected.length ? ignore(selected) : setConfirmIgnoreAll(true)
            }
          >
            {busy?.startsWith("ignore") ? <Spinner /> : <EyeOffIcon />}
            {selected.length ? "Abaikan terpilih" : "Abaikan semua"}
          </Button>
        </div>
      )}
      {error && <Alert tone="danger">{error.message}</Alert>}
      {!data && !error && <Skeleton className="h-48" />}
      {data && rows.length === 0 && (
        <EmptyState
          title={
            status === "open"
              ? "Tidak ada baris gagal yang terbuka"
              : status === "resolved"
                ? "Belum ada yang berhasil diulang"
                : "Tidak ada yang diabaikan"
          }
          description={
            status === "open"
              ? "Semua baris berhasil ditulis ke target."
              : undefined
          }
          className="py-10"
        />
      )}
      {rows.length > 0 && (
        <DataTable>
          <thead>
            <tr>
              {status === "open" && canOperate && (
                <th className="w-10">
                  <Checkbox
                    checked={allOnPage}
                    onChange={() =>
                      setSelected(
                        allOnPage
                          ? selected.filter(
                              (id) => !rows.some((r) => r.id === id)
                            )
                          : [
                              ...new Set([
                                ...selected,
                                ...rows.map((r) => r.id),
                              ]),
                            ]
                      )
                    }
                    aria-label="Pilih semua di halaman ini"
                  />
                </th>
              )}
              <th>#</th>
              <th>Tabel</th>
              <th>Tahap</th>
              <th>Pesan error</th>
              <th className="text-right">Percobaan</th>
              <th>Waktu</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <React.Fragment key={r.id}>
                <tr
                  className="cursor-pointer hover:bg-accent/30"
                  onClick={() => setOpen(open === r.id ? null : r.id)}
                >
                  {status === "open" && canOperate && (
                    <td onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        checked={selected.includes(r.id)}
                        onChange={(e) =>
                          setSelected(
                            e.target.checked
                              ? [...selected, r.id]
                              : selected.filter((x) => x !== r.id)
                          )
                        }
                        aria-label={`Pilih error ${r.id}`}
                      />
                    </td>
                  )}
                  <td className="tabular text-xs text-muted-foreground">
                    {r.id}
                  </td>
                  <td className="font-mono text-[13px]">{r.table_key}</td>
                  <td className="text-xs">
                    {STAGE_LABEL[r.stage] ?? r.stage}
                    <span className="block text-muted-foreground">
                      {OP_LABEL[r.op] ?? r.op}
                    </span>
                  </td>
                  <td className="max-w-lg text-sm break-words text-danger">
                    {r.error}
                  </td>
                  <td className="tabular text-right">{r.attempts}</td>
                  <td className="text-xs whitespace-nowrap text-muted-foreground">
                    {formatDateTime(r.updated_at)}
                  </td>
                </tr>
                {open === r.id && (
                  <tr>
                    <td colSpan={7} className="bg-muted/40">
                      <p className="mb-1 text-xs font-semibold text-muted-foreground">
                        Data baris
                      </p>
                      {r.valuesHidden ? (
                        <p className="text-sm text-muted-foreground">
                          Contoh data dan nilai baris tidak ditampilkan untuk peran viewer. Minta peran operator bila perlu melihatnya.
                        </p>
                      ) : (
                        <pre className="max-h-72 overflow-auto font-mono text-xs whitespace-pre-wrap">
                          {JSON.stringify(r.payload, null, 2)}
                        </pre>
                      )}
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </DataTable>
      )}
      {data && data.total > PAGE && (
        <div className="flex items-center justify-end gap-2 text-sm">
          <Button
            variant="ghost"
            size="sm"
            disabled={page === 0}
            onClick={() => setPage(page - 1)}
          >
            Sebelumnya
          </Button>
          <span className="tabular">
            {page + 1} / {pages}
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={page + 1 >= pages}
            onClick={() => setPage(page + 1)}
          >
            Berikutnya
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={confirmIgnoreAll}
        onOpenChange={setConfirmIgnoreAll}
        title="Abaikan semua baris gagal?"
        description={`${formatNumber(data?.total ?? 0)} baris yang gagal akan ditandai diabaikan dan tidak ditulis ke target. Data barisnya tetap tersimpan di tab Diabaikan.`}
        confirmLabel="Abaikan semua"
        destructive
        busy={busy === "ignore-all"}
        onConfirm={() => ignore("all")}
      />
    </div>
  )
}
