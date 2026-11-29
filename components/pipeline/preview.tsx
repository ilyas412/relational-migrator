"use client"

import * as React from "react"
import { EyeIcon, RefreshCwIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import type { PipelineDefinition } from "@/lib/types"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import {
  Alert,
  DataTable,
  EmptyState,
  Skeleton,
  Spinner,
  ValueCell,
} from "@/components/ui/misc"

interface PreviewResult {
  stages: {
    id: string
    label: string
    rows: (Record<string, unknown> | null)[]
  }[]
  errors: ({ row: number; stage: string; message: string } | string)[]
}

export function PreviewPanel({
  sourceConnectionId,
  targetConnectionId,
  definition,
  table,
  disabledReason,
}: {
  sourceConnectionId: string
  targetConnectionId: string
  definition: PipelineDefinition
  table: string
  disabledReason?: string | null
}) {
  const [result, setResult] = React.useState<PreviewResult | null>(null)
  const [stage, setStage] = React.useState<string>("target")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const defJson = JSON.stringify(definition)
  const [lastRun, setLastRun] = React.useState<string | null>(null)
  const stale = lastRun !== null && lastRun !== defJson

  const run = async () => {
    setBusy(true)
    setError(null)
    try {
      const res = await api<PreviewResult>("/api/pipelines/preview", {
        body: {
          sourceConnectionId,
          targetConnectionId,
          definition,
          table,
          limit: 10,
        },
      })
      setResult(res)
      setLastRun(defJson)
      if (!res.stages.some((s) => s.id === stage))
        setStage(res.stages[res.stages.length - 1]?.id ?? "source")
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const current =
    result?.stages.find((s) => s.id === stage) ??
    result?.stages[result.stages.length - 1]
  const columns = current
    ? [...new Set(current.rows.flatMap((r) => (r ? Object.keys(r) : [])))]
    : []
  const rowErrors = (result?.errors ?? []).filter(
    (e): e is { row: number; stage: string; message: string } =>
      typeof e !== "string"
  )
  const generalErrors = (result?.errors ?? []).filter(
    (e): e is string => typeof e === "string"
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          10 baris contoh dari sumber dijalankan melewati setiap processor dan
          pemetaan — tanpa menulis apa pun ke target.
        </p>
        <Button
          variant={result ? "outline" : "ink"}
          onClick={run}
          disabled={busy || Boolean(disabledReason)}
        >
          {busy ? <Spinner /> : result ? <RefreshCwIcon /> : <EyeIcon />}
          {result ? "Jalankan ulang" : "Jalankan pratinjau"}
        </Button>
      </div>
      {disabledReason && <Alert tone="warning">{disabledReason}</Alert>}
      {stale && result && (
        <Alert tone="info">
          Pemetaan berubah sejak pratinjau terakhir. Jalankan ulang untuk
          melihat hasil terbaru.
        </Alert>
      )}
      {error && (
        <Alert tone="danger" title="Pratinjau gagal">
          {error}
        </Alert>
      )}
      {busy && !result && <Skeleton className="h-48" />}
      {!result && !busy && !error && (
        <EmptyState
          icon={<EyeIcon />}
          title="Lihat data sebelum dimigrasi"
          description="Cek hasil filter, masking, kolom turunan, dan tipe data di setiap tahap."
          className="py-10"
        />
      )}
      {result && (
        <>
          {generalErrors.length > 0 && (
            <Alert tone="danger">{generalErrors.join(" · ")}</Alert>
          )}
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="tablist"
            aria-label="Tahap"
          >
            {result.stages.map((s, i) => (
              <React.Fragment key={s.id}>
                {i > 0 && <span className="text-muted-foreground">→</span>}
                <button
                  type="button"
                  role="tab"
                  aria-selected={current?.id === s.id}
                  onClick={() => setStage(s.id)}
                  className={cn(
                    "rounded-full border px-3 py-1 text-sm font-medium transition-colors duration-150",
                    current?.id === s.id
                      ? "border-foreground bg-foreground text-background"
                      : "border-border hover:bg-accent"
                  )}
                >
                  {s.label}
                  <span className="tabular ml-1.5 text-xs opacity-70">
                    {s.rows.filter(Boolean).length}
                  </span>
                </button>
              </React.Fragment>
            ))}
          </div>
          {current && (
            <DataTable className="max-h-[28rem]">
              <thead className="sticky top-0">
                <tr>
                  <th className="w-10">#</th>
                  {columns.map((c) => (
                    <th key={c} className="font-mono normal-case">
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {current.rows.map((r, i) => (
                  <tr key={i} className={cn(!r && "bg-muted/40")}>
                    <td className="tabular text-xs text-muted-foreground">
                      {i + 1}
                    </td>
                    {r ? (
                      columns.map((c) => (
                        <td key={c} className="max-w-72">
                          {c in r ? (
                            <ValueCell value={r[c]} />
                          ) : (
                            <span className="text-xs text-muted-foreground/60">
                              —
                            </span>
                          )}
                        </td>
                      ))
                    ) : (
                      <td
                        colSpan={Math.max(1, columns.length)}
                        className="text-xs text-muted-foreground italic"
                      >
                        {rowErrors.find((e) => e.row === i)?.message ??
                          "Tidak diteruskan (dibuang filter atau gagal di tahap sebelumnya)"}
                      </td>
                    )}
                  </tr>
                ))}
                {current.rows.length === 0 && (
                  <tr>
                    <td
                      colSpan={columns.length + 1}
                      className="py-8 text-center text-sm text-muted-foreground"
                    >
                      Tabel sumber kosong
                    </td>
                  </tr>
                )}
              </tbody>
            </DataTable>
          )}
          {rowErrors.length > 0 && (
            <Alert
              tone="danger"
              title={`${rowErrors.length} baris gagal diproses`}
            >
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                {rowErrors.slice(0, 10).map((e, i) => (
                  <li key={i}>
                    Baris {e.row + 1} di {e.stage}: {e.message}
                  </li>
                ))}
              </ul>
            </Alert>
          )}
        </>
      )}
    </div>
  )
}
