"use client"

import * as React from "react"
import { PauseIcon, PlayIcon, SearchIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import type { JobLog } from "@/lib/types"
import { formatDateTime, formatLogTime } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Alert, EmptyState, Skeleton } from "@/components/ui/misc"
import { Input } from "@/components/ui/form"

const LEVELS: JobLog["level"][] = ["error", "warn", "info", "debug"]
const LEVEL_STYLE: Record<JobLog["level"], string> = {
  error: "bg-[color-mix(in_oklab,var(--danger),transparent_85%)] text-danger",
  warn: "bg-[color-mix(in_oklab,var(--warning),transparent_85%)] text-warning",
  info: "bg-[color-mix(in_oklab,var(--info),transparent_87%)] text-info",
  debug: "bg-muted text-muted-foreground",
}
const LEVEL_LABEL: Record<JobLog["level"], string> = {
  error: "Error",
  warn: "Peringatan",
  info: "Info",
  debug: "Debug",
}

export function JobLogs({ jobId, live }: { jobId: string; live: boolean }) {
  const [levels, setLevels] = React.useState<JobLog["level"][]>([
    "error",
    "warn",
    "info",
  ])
  const [follow, setFollow] = React.useState(true)
  const [open, setOpen] = React.useState<number | null>(null)
  const [search, setSearch] = React.useState("")
  const [query, setQuery] = React.useState("")
  React.useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 300)
    return () => clearTimeout(t)
  }, [search])
  const levelKey = `${levels.join(",")}|${query}`
  // results are tagged with the level filter they were loaded for
  const [state, setState] = React.useState<{
    key: string
    logs: JobLog[]
  } | null>(null)
  const [errorState, setErrorState] = React.useState<{
    key: string
    message: string
  } | null>(null)
  const logs = state?.key === levelKey ? state.logs : null
  const error = errorState?.key === levelKey ? errorState.message : null
  const followRef = React.useRef(follow)
  const liveRef = React.useRef(live)
  React.useEffect(() => {
    followRef.current = follow
    liveRef.current = live
  }, [follow, live])

  React.useEffect(() => {
    let cancelled = false
    let maxId = 0
    let tick = 0
    const load = async (initial: boolean) => {
      try {
        const params = new URLSearchParams({
          limit: initial ? "300" : "500",
          level: levelKey.split("|")[0],
        })
        const q = levelKey.slice(levelKey.indexOf("|") + 1)
        if (q) params.set("search", q)
        if (!initial) params.set("after", String(maxId))
        const res = await api<{ logs: JobLog[] }>(
          `/api/jobs/${jobId}/logs?${params}`
        )
        if (cancelled) return
        if (res.logs.length)
          maxId = Math.max(maxId, ...res.logs.map((l) => l.id))
        setState((prev) => {
          if (initial || !prev || prev.key !== levelKey)
            return { key: levelKey, logs: res.logs }
          if (!res.logs.length) return prev
          const seen = new Set(prev.logs.map((l) => l.id))
          return {
            key: levelKey,
            logs: [
              ...res.logs.filter((l) => !seen.has(l.id)),
              ...prev.logs,
            ].slice(0, 2000),
          }
        })
        setErrorState(null)
      } catch (err) {
        if (!cancelled)
          setErrorState({ key: levelKey, message: errorMessage(err) })
      }
    }
    void load(true)
    const timer = setInterval(() => {
      tick++
      // every 3 s while the job runs, every 15 s otherwise
      if (followRef.current && (liveRef.current || tick % 5 === 0))
        void load(false)
    }, 3000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [jobId, levelKey])

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          className="flex flex-wrap gap-1.5"
          role="group"
          aria-label="Level log"
        >
          {LEVELS.map((l) => {
            const on = levels.includes(l)
            return (
              <button
                key={l}
                type="button"
                aria-pressed={on}
                onClick={() =>
                  setLevels(
                    on
                      ? levels.length > 1
                        ? levels.filter((x) => x !== l)
                        : levels
                      : [...levels, l]
                  )
                }
                className={cn(
                  "rounded-full border px-3 py-1 text-xs font-semibold transition-colors duration-150",
                  on
                    ? cn("border-transparent", LEVEL_STYLE[l])
                    : "border-border text-muted-foreground hover:bg-accent"
                )}
              >
                {LEVEL_LABEL[l]}
              </button>
            )
          })}
        </div>
        <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
        <div className="relative w-full sm:w-64">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Cari di log… (mis. snapshot, lag, terputus)"
            className="pl-9"
            aria-label="Cari di log"
          />
        </div>
        <Button variant="ghost" size="sm" onClick={() => setFollow(!follow)}>
          {follow ? <PauseIcon /> : <PlayIcon />}
          {follow ? "Hentikan pembaruan" : "Ikuti log baru"}
        </Button>
        </div>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {!logs && !error && <Skeleton className="h-64" />}
      {logs && logs.length === 0 && (
        <EmptyState
          title={query ? "Tidak ada log yang cocok" : "Belum ada log"}
          description={query ? `Tidak ada pesan yang memuat “${query}”.` : "Log muncul saat job berjalan."}
          className="py-10"
        />
      )}
      {logs && logs.length > 0 && (
        <ol className="max-h-[36rem] scrollbar-thin divide-y divide-border/60 overflow-y-auto rounded-2xl border border-border/70 bg-card font-mono text-[12.5px]">
          {logs.map((l) => (
            <li key={l.id}>
              <button
                type="button"
                className="flex w-full items-start gap-3 px-3 py-2 text-left hover:bg-accent/40"
                onClick={() => setOpen(open === l.id ? null : l.id)}
                aria-expanded={open === l.id}
              >
                <span
                  className="tabular w-32 shrink-0 whitespace-nowrap text-muted-foreground"
                  title={formatDateTime(l.ts)}
                >
                  {formatLogTime(l.ts)}
                </span>
                <span
                  className={cn(
                    "w-20 shrink-0 rounded-md px-1.5 text-center text-[11px] font-semibold",
                    LEVEL_STYLE[l.level]
                  )}
                >
                  {LEVEL_LABEL[l.level]}
                </span>
                <span className="min-w-0 flex-1 font-sans text-sm break-words">
                  {l.message}
                </span>
                {l.details && (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {open === l.id ? "▾" : "▸"} detail
                  </span>
                )}
              </button>
              {open === l.id && l.details && (
                <pre className="overflow-x-auto bg-muted/50 px-4 py-3 text-xs whitespace-pre-wrap">
                  {JSON.stringify(l.details, null, 2)}
                </pre>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
