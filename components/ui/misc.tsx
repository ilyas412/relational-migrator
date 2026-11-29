"use client"

import * as React from "react"
import { CheckIcon, CopyIcon, Loader2Icon } from "lucide-react"
import { cn } from "@/lib/utils"

/** Segmented tabs (pill style). */
export function Tabs<T extends string>({
  value,
  onChange,
  items,
  className,
}: {
  value: T
  onChange: (v: T) => void
  items: { value: T; label: React.ReactNode; count?: number }[]
  className?: string
}) {
  return (
    <div
      role="tablist"
      className={cn(
        "inline-flex max-w-full flex-wrap gap-1 rounded-full border border-border/70 bg-muted/70 p-1",
        className
      )}
    >
      {items.map((it) => (
        <button
          key={it.value}
          role="tab"
          type="button"
          aria-selected={value === it.value}
          onClick={() => onChange(it.value)}
          className={cn(
            "inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-sm font-medium whitespace-nowrap transition-colors duration-150",
            value === it.value
              ? "bg-card text-foreground shadow-clay"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          {it.label}
          {it.count !== undefined && (
            <span
              className={cn(
                "tabular rounded-full px-1.5 text-xs",
                value === it.value
                  ? "bg-highlight text-highlight-foreground"
                  : "bg-secondary"
              )}
            >
              {it.count}
            </span>
          )}
        </button>
      ))}
    </div>
  )
}

export function Progress({
  value,
  tone = "primary",
  className,
  label,
}: {
  value: number
  tone?: "primary" | "sage" | "danger" | "info"
  className?: string
  label?: string
}) {
  const colors = {
    primary: "bg-primary",
    sage: "bg-success",
    danger: "bg-danger",
    info: "bg-info",
  }
  const pct = Math.max(0, Math.min(1, value)) * 100
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
      className={cn(
        "h-2.5 w-full overflow-hidden rounded-full bg-[color-mix(in_oklab,var(--foreground),transparent_90%)]",
        className
      )}
    >
      <div
        className={cn(
          "h-full rounded-full transition-[width] duration-200 ease-out",
          colors[tone]
        )}
        style={{ width: `${pct}%` }}
      />
    </div>
  )
}

export function Spinner({ className }: { className?: string }) {
  return (
    <Loader2Icon className={cn("size-4 animate-spin", className)} aria-hidden />
  )
}

export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      className={cn(
        "animate-pulse rounded-2xl bg-[color-mix(in_oklab,var(--foreground),transparent_92%)]",
        className
      )}
    />
  )
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: React.ReactNode
  title: React.ReactNode
  description?: React.ReactNode
  action?: React.ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center rounded-[1.75rem] border border-dashed border-border px-6 py-12 text-center",
        className
      )}
    >
      {icon && (
        <div className="mb-4 inline-flex size-14 items-center justify-center rounded-[1.4rem_1.6rem_1.3rem_1.7rem] bg-highlight text-highlight-foreground [&_svg]:size-6">
          {icon}
        </div>
      )}
      <p className="text-base font-semibold">{title}</p>
      {description && (
        <p className="mt-1 max-w-md text-sm text-muted-foreground">
          {description}
        </p>
      )}
      {action && <div className="mt-5">{action}</div>}
    </div>
  )
}

export function Alert({
  tone = "info",
  title,
  children,
  className,
  action,
}: {
  tone?: "info" | "warning" | "danger" | "success"
  title?: React.ReactNode
  children?: React.ReactNode
  className?: string
  action?: React.ReactNode
}) {
  const tones = {
    info: "border-[color-mix(in_oklab,var(--info),transparent_70%)] bg-[color-mix(in_oklab,var(--info),transparent_92%)]",
    warning:
      "border-[color-mix(in_oklab,var(--warning),transparent_65%)] bg-[color-mix(in_oklab,var(--warning),transparent_91%)]",
    danger:
      "border-[color-mix(in_oklab,var(--danger),transparent_65%)] bg-[color-mix(in_oklab,var(--danger),transparent_92%)]",
    success:
      "border-[color-mix(in_oklab,var(--success),transparent_65%)] bg-[color-mix(in_oklab,var(--success),transparent_91%)]",
  }
  const titleTone = {
    info: "text-info",
    warning: "text-warning",
    danger: "text-danger",
    success: "text-success",
  }
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={cn(
        "flex items-start justify-between gap-4 rounded-2xl border px-4 py-3 text-sm",
        tones[tone],
        className
      )}
    >
      <div className="min-w-0">
        {title && (
          <p className={cn("font-semibold", titleTone[tone])}>{title}</p>
        )}
        {children && (
          <div className={cn("text-foreground/85", title && "mt-0.5")}>
            {children}
          </div>
        )}
      </div>
      {action}
    </div>
  )
}

export function CopyButton({
  text,
  className,
}: {
  text: string
  className?: string
}) {
  const [copied, setCopied] = React.useState(false)
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {
          // clipboard not available
        }
      }}
      className={cn(
        "inline-flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground",
        className
      )}
      aria-label="Salin"
      title="Salin"
    >
      {copied ? (
        <CheckIcon className="size-4 text-success" />
      ) : (
        <CopyIcon className="size-4" />
      )}
    </button>
  )
}

export function CodeBlock({
  code,
  className,
}: {
  code: string
  className?: string
}) {
  return (
    <div
      className={cn(
        "group relative rounded-2xl border border-border/70 bg-[color-mix(in_oklab,var(--foreground),transparent_95%)]",
        className
      )}
    >
      <pre className="scrollbar-thin overflow-x-auto p-4 pr-12 text-[12.5px] leading-relaxed whitespace-pre">
        {code}
      </pre>
      <CopyButton text={code} className="absolute top-2 right-2" />
    </div>
  )
}

/** Animated number (count-up). Respects prefers-reduced-motion. */
export function CountUp({
  value,
  format = (n: number) => n.toLocaleString("id-ID"),
}: {
  value: number
  format?: (n: number) => string
}) {
  const [shown, setShown] = React.useState(value)
  const from = React.useRef(value)
  React.useEffect(() => {
    const reduce =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    if (reduce || from.current === value) {
      from.current = value
      setShown(value)
      return
    }
    const start = performance.now()
    const a = from.current
    const duration = 200
    let raf = 0
    const step = (t: number) => {
      const p = Math.min(1, (t - start) / duration)
      setShown(Math.round(a + (value - a) * (1 - Math.pow(1 - p, 3))))
      if (p < 1) raf = requestAnimationFrame(step)
      else from.current = value
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [value])
  return <span className="tabular">{format(shown)}</span>
}

/** Simple data table wrapper. */
export function DataTable({
  className,
  children,
}: {
  className?: string
  children: React.ReactNode
}) {
  return (
    <div
      className={cn(
        "scrollbar-thin overflow-x-auto rounded-2xl border border-border/70",
        className
      )}
    >
      <table className="w-full border-collapse text-sm [&_td]:border-t [&_td]:border-border/60 [&_td]:px-3 [&_td]:py-2.5 [&_td]:align-top [&_th]:bg-muted/60 [&_th]:px-3 [&_th]:py-2.5 [&_th]:text-left [&_th]:text-xs [&_th]:font-semibold [&_th]:tracking-wide [&_th]:text-muted-foreground [&_th]:uppercase">
        {children}
      </table>
    </div>
  )
}

/** Pretty JSON-ish value for tables. */
export function ValueCell({ value }: { value: unknown }) {
  if (value === null || value === undefined)
    return <span className="text-muted-foreground/70 italic">null</span>
  if (typeof value === "boolean")
    return <span className="font-mono text-xs">{String(value)}</span>
  if (typeof value === "number")
    return <span className="tabular font-mono text-xs">{value}</span>
  if (typeof value === "string") {
    const short = value.length > 80 ? value.slice(0, 80) + "…" : value
    return <span title={value.length > 80 ? value : undefined}>{short}</span>
  }
  const json = JSON.stringify(value)
  return (
    <code
      className="font-mono text-xs text-muted-foreground"
      title={json.length > 80 ? json : undefined}
    >
      {json.length > 80 ? json.slice(0, 80) + "…" : json}
    </code>
  )
}
