"use client"

import * as React from "react"
import { cn } from "@/lib/utils"
import { DB_LABEL } from "@/lib/format"
import type { DbType } from "@/lib/types"

/** Neutral database marker (initials, no vendor logos). */
export function DbIcon({
  type,
  size = "md",
  className,
}: {
  type: DbType | null | undefined
  size?: "sm" | "md" | "lg"
  className?: string
}) {
  const meta: Record<DbType, { short: string; cls: string }> = {
    postgresql: {
      short: "PG",
      cls: "text-info",
    },
    mysql: {
      short: "My",
      cls: "text-primary",
    },
    mongodb: {
      short: "Mg",
      cls: "text-success",
    },
    oracle: {
      short: "Or",
      cls: "text-danger",
    },
    sqlserver: {
      short: "SQ",
      cls: "text-chart-4",
    },
  }
  const m = type
    ? meta[type]
    : { short: "?", cls: "text-muted-foreground" }
  const sizes = {
    sm: "size-7 text-[10px] rounded-md",
    md: "size-8 text-[11px] rounded-md",
    lg: "size-10 text-xs rounded-lg",
  }
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center border border-border bg-muted/60 font-semibold tracking-tight",
        sizes[size],
        m.cls,
        className
      )}
      title={type ? DB_LABEL[type] : undefined}
      aria-label={type ? DB_LABEL[type] : "Tidak diketahui"}
    >
      {m.short}
    </span>
  )
}

/** Source → target flow. `active` moves short pulses along the line. */
export function FlowLine({
  source,
  target,
  active,
  compact,
  className,
}: {
  source: { name: string; type: DbType } | null
  target: { name: string; type: DbType } | null
  active?: boolean
  compact?: boolean
  className?: string
}) {
  return (
    <div className={cn("flex min-w-0 items-center gap-2", className)}>
      <div className="flex min-w-0 items-center gap-2">
        <DbIcon type={source?.type} size={compact ? "sm" : "md"} />
        {!compact && (
          <span className="truncate text-sm font-medium">
            {source?.name ?? "—"}
          </span>
        )}
      </div>
      <div className="relative h-4 min-w-10 flex-1" aria-hidden>
        <div className="absolute top-1/2 right-1 left-0 h-px -translate-y-1/2 bg-input" />
        <svg
          className="absolute top-1/2 right-0 size-3 -translate-y-1/2 text-muted-foreground"
          viewBox="0 0 12 12"
          fill="none"
        >
          <path
            d="M3 2l5 4-5 4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        {active && (
          <>
            <span
              className="flow-dot absolute top-1/2 h-0.5 w-3 -translate-y-1/2 rounded-full bg-primary"
              style={{ animationDelay: "0s" }}
            />
            <span
              className="flow-dot absolute top-1/2 h-0.5 w-3 -translate-y-1/2 rounded-full bg-primary"
              style={{ animationDelay: "1.2s" }}
            />
          </>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <DbIcon type={target?.type} size={compact ? "sm" : "md"} />
        {!compact && (
          <span className="truncate text-sm font-medium">
            {target?.name ?? "—"}
          </span>
        )}
      </div>
    </div>
  )
}
