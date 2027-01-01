"use client"

import * as React from "react"
import { BarChart3Icon, RefreshCwIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import { formatDuration, formatNumber } from "@/lib/format"
import type { PipelineDefinition } from "@/lib/types"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Select } from "@/components/ui/form"
import { Alert, DataTable, EmptyState, Skeleton, Spinner } from "@/components/ui/misc"

interface ColumnProfile {
  source: string
  target: string
  targetType: string
  nullable: boolean
  nulls: number
  nullPct: number
  distinct: number
  distinctCapped: boolean
  duplicates: number
  min: string | null
  max: string | null
  maxLength: number | null
  risky: number
  riskExamples: string[]
}

interface ProfileResult {
  mode: "sample" | "full"
  sampled: "random" | "first" | null
  truncated: "rows" | "time" | null
  rowsRead: number
  rowsProfiled: number
  filtered: number
  processorErrors: number
  processorExamples: string[]
  estimatedRows: number
  rowsPerSecond: number
  ms: number
  columns: ColumnProfile[]
  valuesHidden?: boolean
}

const FULL_MAX = [100_000, 1_000_000]

/** Hasil profil terakhir satu tabel, disimpan editor supaya tidak hilang saat pindah tab. */
export interface ProfileSnapshot {
  result: ProfileResult
  /** definisi (JSON) saat profil dibuat; beda dengan sekarang = basi */
  lastRun: string
}

/** Profil data satu tabel (docs/rancangan/profil-data.md). Viewer melihat jumlah saja, tanpa nilai. */
export function ProfilePanel({
  sourceConnectionId,
  targetConnectionId,
  definition,
  table,
  disabledReason,
  saved,
  onSaved,
}: {
  sourceConnectionId: string
  targetConnectionId: string
  definition: PipelineDefinition
  table: string
  disabledReason?: string | null
  saved?: ProfileSnapshot
  onSaved: (snapshot: ProfileSnapshot) => void
}) {
  const [mode, setMode] = React.useState("sample")
  const result = saved?.result ?? null
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const defJson = JSON.stringify(definition)
  const lastRun = saved?.lastRun ?? null
  const stale = lastRun !== null && lastRun !== defJson

  const run = async () => {
    setBusy(true)
    setError(null)
    try {
      const full = mode !== "sample"
      const res = await api<ProfileResult>("/api/pipelines/profile", {
        body: {
          sourceConnectionId,
          targetConnectionId,
          definition,
          table,
          mode: full ? "full" : "sample",
          ...(full ? { maxRows: Number(mode) } : {}),
        },
      })
      onSaved({ result: res, lastRun: defJson })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const risky = result?.columns.filter((c) => c.risky > 0) ?? []

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-prose text-sm text-muted-foreground">
          Statistik per kolom dari sumber, dihitung dengan processor dan tipe
          target pipeline ini. Hanya membaca sumber, mengikuti batas baris per
          detik koneksi.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            aria-label="Cara baca"
            value={mode}
            onChange={(e) => setMode(e.target.value)}
            className="w-auto"
            disabled={busy}
          >
            <option value="sample">Sampel acak (1.000 baris)</option>
            {FULL_MAX.map((n) => (
              <option key={n} value={String(n)}>
                Seluruh tabel (maks {formatNumber(n)} baris)
              </option>
            ))}
          </Select>
          <Button
            variant={result ? "outline" : "ink"}
            onClick={run}
            disabled={busy || Boolean(disabledReason)}
          >
            {busy ? <Spinner /> : result ? <RefreshCwIcon /> : <BarChart3Icon />}
            {result ? "Buat ulang" : "Buat profil"}
          </Button>
        </div>
      </div>
      {disabledReason && <Alert tone="warning">{disabledReason}</Alert>}
      {stale && result && (
        <Alert tone="info">
          Pemetaan berubah sejak profil terakhir. Buat ulang untuk melihat
          risiko terhadap tipe target terbaru.
        </Alert>
      )}
      {error && (
        <Alert tone="danger" title="Profil gagal">
          {error}
        </Alert>
      )}
      {busy && !result && <Skeleton className="h-48" />}
      {!result && !busy && !error && (
        <EmptyState
          icon={<BarChart3Icon />}
          title="Kenali data sebelum dimigrasi"
          description="Persentase kosong, nilai unik, duplikat, min/maks, panjang maksimum, dan nilai yang berisiko gagal di tipe target."
          className="py-10"
        />
      )}
      {result && (
        <>
          <p className="text-xs text-muted-foreground" data-testid="profil-ringkas">
            {formatNumber(result.rowsProfiled)} baris diprofil
            {result.mode === "sample"
              ? result.sampled === "random"
                ? " (sampel acak"
                : " (baris pertama menurut kunci"
              : " (seluruh tabel"}
            {result.estimatedRows > 0 &&
              `, perkiraan isi tabel ${formatNumber(result.estimatedRows)} baris`}
            ) dalam {formatDuration(result.ms)}.
            {result.rowsPerSecond > 0 &&
              ` Dibatasi ${formatNumber(result.rowsPerSecond)} baris/detik oleh koneksi.`}
            {result.filtered > 0 &&
              ` ${formatNumber(result.filtered)} baris dibuang filter.`}
            {result.mode === "sample" &&
              " Angka unik dan duplikat berlaku untuk sampel, bukan seluruh tabel."}
          </p>
          {result.truncated && (
            <Alert tone="warning">
              {result.truncated === "rows"
                ? `Berhenti di ${formatNumber(result.rowsRead)} baris (batas yang dipilih); sisa tabel tidak diprofil.`
                : "Berhenti karena batas waktu 4 menit; sisa tabel tidak diprofil."}
            </Alert>
          )}
          {result.valuesHidden && (
            <Alert tone="info">
              Peran viewer hanya melihat jumlah dan persentase; nilai min/maks
              dan contoh nilai disembunyikan.
            </Alert>
          )}
          {result.processorErrors > 0 && (
            <Alert
              tone="danger"
              title={`${formatNumber(result.processorErrors)} baris gagal di processor`}
            >
              {result.processorExamples.join(" · ")}
            </Alert>
          )}
          {risky.length > 0 ? (
            <Alert
              tone="danger"
              title={`${risky.length} kolom punya nilai yang akan gagal di target`}
            >
              Baris dengan nilai ini masuk daftar Baris gagal saat migrasi.
              Ubah tipe di tab Pemetaan atau perbaiki datanya.
            </Alert>
          ) : (
            <Alert tone="success">
              Tidak ada nilai berisiko di baris yang diprofil.
            </Alert>
          )}
          <DataTable className="max-h-[32rem]">
            <thead className="sticky top-0">
              <tr>
                <th>Kolom target</th>
                <th>Berisiko</th>
                <th className="text-right">Kosong</th>
                <th className="text-right">Unik</th>
                <th className="text-right">Duplikat</th>
                <th>Min / maks</th>
                <th className="text-right">Panjang maks</th>
              </tr>
            </thead>
            <tbody>
              {result.columns.map((c) => (
                <tr key={c.source} className={cn(c.risky > 0 && "bg-destructive/5")}>
                  <td>
                    <div className="font-mono text-sm">{c.target}</div>
                    <div className="text-xs text-muted-foreground">
                      {c.targetType}
                      {!c.nullable && " · NOT NULL"}
                      {c.source !== c.target && ` · dari ${c.source}`}
                    </div>
                  </td>
                  <td className="min-w-44 max-w-64 text-xs">
                    {c.risky > 0 ? (
                      <>
                        <span className="font-medium text-destructive">
                          {formatNumber(c.risky)} nilai
                        </span>
                        {c.riskExamples.map((m) => (
                          <div key={m} className="text-muted-foreground">
                            {m}
                          </div>
                        ))}
                      </>
                    ) : (
                      <span className="text-muted-foreground">0</span>
                    )}
                  </td>
                  <td className="tabular text-right">
                    {c.nullPct}%
                    <div className="text-xs text-muted-foreground">
                      {formatNumber(c.nulls)}
                    </div>
                  </td>
                  <td className="tabular text-right">
                    {formatNumber(c.distinct)}
                    {c.distinctCapped && "+"}
                  </td>
                  <td className="tabular text-right">
                    {c.distinctCapped ? "—" : formatNumber(c.duplicates)}
                  </td>
                  <td className="font-mono text-xs">
                    {/* div, bukan td: truncate hanya memotong elemen blok berlebar tetap */}
                    <div className="max-w-40 truncate" title={c.min ?? undefined}>
                      {c.min ?? <span className="text-muted-foreground/60">—</span>}
                    </div>
                    <div className="max-w-40 truncate text-muted-foreground" title={c.max ?? undefined}>
                      {c.max ?? <span className="text-muted-foreground/60">—</span>}
                    </div>
                  </td>
                  <td className="tabular text-right">
                    {c.maxLength == null ? "—" : formatNumber(c.maxLength)}
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        </>
      )}
    </div>
  )
}
