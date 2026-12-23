"use client"

import * as React from "react"
import useSWR from "swr"
import { ShieldCheckIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import type { Validation } from "@/lib/types"
import { formatDateTime, formatDuration, formatNumber } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Field, Input } from "@/components/ui/form"
import {
  Alert,
  DataTable,
  EmptyState,
  Skeleton,
  Spinner,
  ValueCell,
} from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"
import { ValidationBadge } from "@/components/status"

const MODE_TEXT = {
  count: {
    label: "Jumlah baris",
    help: "Cepat: membandingkan COUNT(*) sumber dan target per tabel.",
  },
  sample: {
    label: "Sampel",
    help: "Mengambil sejumlah baris acak dari sumber, membaca baris yang sama di target, lalu membandingkan nilainya kolom per kolom.",
  },
  full: {
    label: "Penuh",
    help: "Membandingkan semua baris (kunci + nilai). Paling teliti, paling lama — sebaiknya saat beban rendah.",
  },
}

type ListItem = Omit<Validation, "results" | "job_id"> & {
  created_by: string | null
}

// Module-level so their identity never changes: SWR restarts its polling timer whenever
// refreshInterval changes, and an inline function would change on every render.
const listRefresh = (d?: { validations: ListItem[] }) =>
  d?.validations.some((v) => v.status === "running") ? 2000 : 15000
// SWR evaluates the function only when it schedules the next poll, against what is cached at that moment. Right after
// a validation is started the detail cache is still empty, so "no data yet" must keep polling; returning 0 there left
// the panel on "Berjalan" until the page was reloaded.
const detailRefresh = (d?: { validation: Validation }) => (!d || d.validation.status === "running" ? 2000 : 0)

export function JobValidations({
  jobId,
  canOperate,
  cdcRunning,
}: {
  jobId: string
  canOperate: boolean
  cdcRunning: boolean
}) {
  const toast = useToast()
  const { data, error, mutate } = useSWR<{ validations: ListItem[] }>(
    `/api/jobs/${jobId}/validations`,
    { refreshInterval: listRefresh }
  )
  const [mode, setMode] = React.useState<"count" | "sample" | "full">("sample")
  const [sampleSize, setSampleSize] = React.useState("200")
  const [busy, setBusy] = React.useState(false)
  const [selected, setSelected] = React.useState<string | null>(null)
  const list = data?.validations ?? []
  const current = selected ?? list[0]?.id ?? null
  const { data: detail } = useSWR<{ validation: Validation }>(
    current ? `/api/validations/${current}` : null,
    {
      refreshInterval: detailRefresh,
      // the list polls every 15 s once nothing looks running; refresh it as soon as the open validation finishes
      onSuccess: (d) => {
        if (d.validation.status !== "running" && list.some((x) => x.id === d.validation.id && x.status === "running"))
          void mutate()
      },
    }
  )

  const run = async () => {
    const n = Number(sampleSize)
    if (mode === "sample" && (!Number.isInteger(n) || n < 1 || n > 1000)) {
      toast({ tone: "error", title: "Ukuran sampel 1–1.000" })
      return
    }
    setBusy(true)
    try {
      const res = await api<{ id: string }>(`/api/jobs/${jobId}/validations`, {
        body: { mode, sampleSize: mode === "sample" ? n : undefined },
      })
      setSelected(res.id)
      await mutate()
      toast({ tone: "info", title: "Validasi dimulai" })
    } catch (err) {
      toast({
        tone: "error",
        title: "Validasi tidak bisa dimulai",
        description: errorMessage(err),
      })
    } finally {
      setBusy(false)
    }
  }

  const v = detail?.validation
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
      <div className="space-y-4">
        {canOperate && (
          <Card padding="sm" className="p-4">
            <p className="mb-3 text-sm font-semibold">Jalankan validasi</p>
            <div className="space-y-2">
              {(Object.keys(MODE_TEXT) as (keyof typeof MODE_TEXT)[]).map(
                (m) => (
                  <label
                    key={m}
                    className={cn(
                      "flex cursor-pointer items-start gap-2.5 rounded-2xl border p-3 text-sm",
                      mode === m
                        ? "border-primary bg-peach/70"
                        : "border-border hover:bg-accent"
                    )}
                  >
                    <input
                      type="radio"
                      name="vmode"
                      checked={mode === m}
                      onChange={() => setMode(m)}
                      className="mt-0.5 accent-[var(--primary)]"
                    />
                    <span>
                      <span className="block font-semibold">
                        {MODE_TEXT[m].label}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {MODE_TEXT[m].help}
                      </span>
                    </span>
                  </label>
                )
              )}
            </div>
            {mode === "sample" && (
              <Field
                label="Jumlah sampel per tabel"
                htmlFor="v-size"
                className="mt-3"
              >
                <Input
                  id="v-size"
                  inputMode="numeric"
                  value={sampleSize}
                  onChange={(e) =>
                    setSampleSize(e.target.value.replace(/\D/g, ""))
                  }
                />
              </Field>
            )}
            {cdcRunning && (
              <p className="mt-3 text-xs text-warning">
                CDC sedang berjalan: data masih berubah, jadi selisih kecil bisa
                muncul. Untuk hasil yang pasti, jeda job dulu lalu jalankan
                validasi.
              </p>
            )}
            <Button
              variant="ink"
              className="mt-4 w-full"
              onClick={run}
              disabled={busy || list.some((x) => x.status === "running")}
            >
              {busy ? <Spinner /> : <ShieldCheckIcon />}
              Mulai validasi
            </Button>
          </Card>
        )}
        <Card padding="sm" className="p-2">
          {error && <Alert tone="danger">{error.message}</Alert>}
          {!data && !error && <Skeleton className="h-32" />}
          {data && list.length === 0 && (
            <p className="p-4 text-sm text-muted-foreground">
              Belum ada validasi untuk job ini.
            </p>
          )}
          <ul className="space-y-1">
            {list.map((x) => (
              <li key={x.id}>
                <button
                  type="button"
                  onClick={() => setSelected(x.id)}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-left text-sm",
                    current === x.id
                      ? "bg-foreground text-background"
                      : "hover:bg-accent"
                  )}
                >
                  <span className="min-w-0">
                    <span className="block font-medium">
                      {MODE_TEXT[x.mode].label}
                    </span>
                    <span
                      className={cn(
                        "block truncate text-xs",
                        current === x.id
                          ? "text-background/70"
                          : "text-muted-foreground"
                      )}
                    >
                      {formatDateTime(x.started_at)}
                      {x.created_by ? ` · ${x.created_by}` : " · otomatis"}
                    </span>
                  </span>
                  <ValidationBadge status={x.status} />
                </button>
              </li>
            ))}
          </ul>
        </Card>
      </div>

      <div className="min-w-0">
        {!current && (
          <EmptyState
            icon={<ShieldCheckIcon />}
            title="Pastikan data sama persis"
            description="Bandingkan sumber dan target setelah snapshot atau kapan saja saat CDC berjalan."
          />
        )}
        {current && !v && <Skeleton className="h-64" />}
        {v && (
          <Card>
            <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-lg font-semibold">
                  Validasi {MODE_TEXT[v.mode].label.toLowerCase()}
                </p>
                <p className="text-sm text-muted-foreground">
                  {formatDateTime(v.started_at)}
                  {v.finished_at &&
                    ` · ${formatDuration(new Date(v.finished_at).getTime() - new Date(v.started_at).getTime())}`}
                  {v.sample_size ? ` · ${v.sample_size} sampel/tabel` : ""}
                </p>
              </div>
              <ValidationBadge status={v.status} />
            </div>
            {v.error && (
              <Alert tone="danger" className="mb-4">
                {v.error}
              </Alert>
            )}
            {v.summary && (
              <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  ["Tabel lolos", `${v.summary.passed}/${v.summary.tables}`],
                  ["Tabel gagal", v.summary.failed + v.summary.errored],
                  ...(v.mode === "count"
                    ? [
                        // a count check compares no rows; totals say more than "0 dibandingkan · selisih 0"
                        ["Baris di sumber", formatNumber((v.results ?? []).reduce((n, r) => n + (r.sourceCount ?? 0), 0))],
                        ["Baris di target", formatNumber((v.results ?? []).reduce((n, r) => n + (r.targetCount ?? 0), 0))],
                      ]
                    : [
                        ["Baris dibandingkan", formatNumber(v.summary.compared)],
                        ["Selisih", formatNumber(v.summary.mismatched)],
                      ]),
                ].map(([k, val]) => (
                  <div
                    key={k as string}
                    className="rounded-2xl bg-muted/60 p-3"
                  >
                    <p className="text-xs text-muted-foreground">{k}</p>
                    <p className="tabular text-lg font-semibold">{val}</p>
                  </div>
                ))}
              </div>
            )}
            {v.status === "running" && (
              <p className="mb-3 inline-flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner /> Sedang memeriksa tabel…
              </p>
            )}
            <div className="space-y-3">
              {(v.results ?? []).map((r) => (
                <details
                  key={r.table}
                  className="rounded-2xl border border-border/70"
                  // also open when the counts differ (e.g. a filter drops rows): the note explaining why sits inside
                  open={r.status !== "passed" || (r.sourceCount !== null && r.targetCount !== null && r.sourceCount !== r.targetCount)}
                >
                  <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 p-3 text-sm">
                    <ValidationBadge status={r.status} />
                    <span className="font-mono font-semibold">{r.table}</span>
                    <span className="text-muted-foreground">→ {r.target}</span>
                    <span className="tabular ml-auto text-xs text-muted-foreground">
                      {r.sourceCount !== null &&
                        `sumber ${formatNumber(r.sourceCount)} · `}
                      {r.targetCount !== null &&
                        `target ${formatNumber(r.targetCount)}`}
                      {v.mode !== "count" &&
                        `${r.targetCount !== null ? " · " : ""}${formatNumber(r.compared)} dibandingkan`}
                    </span>
                  </summary>
                  <div className="space-y-3 border-t border-border/60 p-3">
                    {(r.mismatched > 0 || r.missing > 0 || r.extra > 0) && (
                      <p className="text-sm">
                        <span className="font-semibold text-danger">
                          {formatNumber(r.mismatched)}
                        </span>{" "}
                        nilai berbeda ·{" "}
                        <span className="font-semibold text-danger">
                          {formatNumber(r.missing)}
                        </span>{" "}
                        tidak ada di target ·{" "}
                        <span className="font-semibold text-danger">
                          {formatNumber(r.extra)}
                        </span>{" "}
                        lebih di target
                      </p>
                    )}
                    {r.notes.length > 0 && (
                      <ul className="list-disc space-y-0.5 pl-5 text-sm text-muted-foreground">
                        {r.notes.map((n, i) => (
                          <li key={i}>{n}</li>
                        ))}
                      </ul>
                    )}
                    {r.examples.length > 0 && r.valuesHidden && (
                      <div className="space-y-1">
                        <p className="text-sm text-muted-foreground">
                          Nilai dan kunci baris tidak ditampilkan untuk peran viewer. Minta peran operator bila perlu melihatnya.
                        </p>
                        <ul className="list-disc space-y-0.5 pl-5 text-sm">
                          {r.examples.map((e, i) => (
                            <li key={i}>
                              {e.problem}
                              {e.column ? (
                                <span className="font-mono text-xs"> · {e.column}</span>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {r.examples.length > 0 && !r.valuesHidden && (
                      <DataTable>
                        <thead>
                          <tr>
                            <th>Kunci</th>
                            <th>Masalah</th>
                            <th>Kolom</th>
                            <th>Sumber</th>
                            <th>Target</th>
                          </tr>
                        </thead>
                        <tbody>
                          {r.examples.map((e, i) => (
                            <tr key={i}>
                              <td>
                                <ValueCell value={e.key} />
                              </td>
                              <td>{e.problem}</td>
                              <td className="font-mono text-xs">
                                {e.column ?? "—"}
                              </td>
                              <td>
                                {e.column ? (
                                  <ValueCell value={e.expected} />
                                ) : (
                                  "—"
                                )}
                              </td>
                              <td>
                                {e.column ? (
                                  <ValueCell value={e.actual} />
                                ) : (
                                  "—"
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </DataTable>
                    )}
                  </div>
                </details>
              ))}
            </div>
          </Card>
        )}
      </div>
    </div>
  )
}
