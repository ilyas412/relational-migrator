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
      cls: "bg-sky text-sky-foreground ring-[color-mix(in_oklab,var(--info),transparent_70%)]",
    },
    mysql: {
      short: "My",
      cls: "bg-peach text-peach-foreground ring-[color-mix(in_oklab,var(--primary),transparent_70%)]",
    },
    mongodb: {
      short: "Mg",
      cls: "bg-sage text-sage-foreground ring-[color-mix(in_oklab,var(--success),transparent_70%)]",
    },
    oracle: {
      short: "Or",
      cls: "bg-muted text-foreground ring-[color-mix(in_oklab,var(--danger),transparent_70%)]",
    },
    sqlserver: {
      short: "SQ",
      cls: "bg-muted text-foreground ring-[color-mix(in_oklab,var(--info),transparent_60%)]",
    },
  }
  const m = type
    ? meta[type]
    : { short: "?", cls: "bg-muted text-muted-foreground ring-border" }
  const sizes = {
    sm: "size-7 text-[10px] rounded-[0.6rem]",
    md: "size-9 text-xs rounded-[0.8rem]",
    lg: "size-12 text-sm rounded-[1rem]",
  }
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center font-bold tracking-tight ring-1 ring-inset",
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

/** Source → target flow. `active` animates little "data" dots along the line. */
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
        <div className="absolute top-1/2 right-1 left-0 h-0.5 -translate-y-1/2 rounded-full bg-[repeating-linear-gradient(90deg,var(--border)_0_6px,transparent_6px_10px)]" />
        <svg
          className="absolute top-1/2 right-0 size-3 -translate-y-1/2 text-muted-foreground"
          viewBox="0 0 12 12"
          fill="none"
        >
          <path
            d="M3 2l5 4-5 4"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        {active && (
          <>
            <span
              className="flow-dot absolute top-1/2 size-1.5 -translate-y-1/2 rounded-full bg-primary"
              style={{ animationDelay: "0s" }}
            />
            <span
              className="flow-dot absolute top-1/2 size-1.5 -translate-y-1/2 rounded-full bg-primary"
              style={{ animationDelay: "0.8s" }}
            />
            <span
              className="flow-dot absolute top-1/2 size-1.5 -translate-y-1/2 rounded-full bg-primary"
              style={{ animationDelay: "1.6s" }}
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
