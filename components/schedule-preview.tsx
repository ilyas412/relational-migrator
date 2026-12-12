"use client"

import * as React from "react"
import { api, errorMessage } from "@/lib/api"
import type { SchedulePreview as Preview } from "@/lib/types"
import { cn } from "@/lib/utils"

/** A run time shown in the schedule's own time zone (the zone the server reads cron in), not the browser's. */
export function formatInZone(iso: string, timeZone: string) {
  try {
    return new Date(iso).toLocaleString("id-ID", {
      timeZone,
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    })
  } catch {
    return new Date(iso).toLocaleString("id-ID")
  }
}

/**
 * Next run times of a cron expression, as the server will run them. Waits for typing to pause before asking.
 * Reports a problem through onError so the form can block saving an expression the server would refuse.
 */
export function SchedulePreview({
  cron,
  className,
  onError,
}: {
  cron: string
  className?: string
  onError?: (error: string | null) => void
}) {
  const expr = cron.trim()
  // the result belongs to the expression it was computed for; anything else is still being computed
  const [result, setResult] = React.useState<
    { expr: string; preview: Preview; error?: undefined } | { expr: string; preview?: undefined; error: string } | null
  >(null)
  const report = React.useRef(onError)
  React.useEffect(() => {
    report.current = onError
  })

  React.useEffect(() => {
    if (!expr) {
      report.current?.(null)
      return
    }
    const ctrl = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const preview = await api<Preview>("/api/schedule/preview", { body: { cron: expr }, signal: ctrl.signal })
        setResult({ expr, preview })
        report.current?.(preview.error)
      } catch (err) {
        if (ctrl.signal.aborted) return
        setResult({ expr, error: errorMessage(err) })
      }
    }, 350)
    return () => {
      clearTimeout(timer)
      ctrl.abort()
    }
  }, [expr])

  if (!expr) return null
  const state =
    result?.expr !== expr
      ? ({ status: "loading" } as const)
      : result.preview
        ? ({ status: "done", preview: result.preview } as const)
        : ({ status: "failed", error: result.error! } as const)
  return (
    <div className={cn("rounded-xl border border-border/70 bg-muted/40 px-3 py-2 text-xs", className)} aria-live="polite">
      {state.status === "loading" && <p className="text-muted-foreground">Menghitung jadwal…</p>}
      {state.status === "failed" && <p className="text-danger">{state.error}</p>}
      {state.status === "done" &&
        (state.preview.error ? (
          <p className="text-danger">{state.preview.error}</p>
        ) : (
          <>
            <p className="mb-1 text-muted-foreground">
              Lima run berikutnya · zona waktu <span className="font-medium text-foreground">{state.preview.timezone}</span>
            </p>
            <ul className="tabular grid grid-cols-1 gap-x-4 gap-y-0.5 sm:grid-cols-2">
              {state.preview.nextRuns.map((r) => (
                <li key={r}>{formatInZone(r, state.preview.timezone)}</li>
              ))}
            </ul>
          </>
        ))}
    </div>
  )
}
