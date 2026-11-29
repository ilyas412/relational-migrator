"use client"

import * as React from "react"
import { cn } from "@/lib/utils"
import { formatCompact, formatNumber } from "@/lib/format"

/**
 * Single-series bar chart (e.g. rows per day). Hover a bar for exact values.
 * Bars: rounded data end, 2px gap; grid and axis stay recessive.
 */
export function BarChart({
  data,
  height = 140,
  className,
  label,
}: {
  data: { label: string; value: number; detail?: string }[]
  height?: number
  className?: string
  label: string
}) {
  const [hover, setHover] = React.useState<number | null>(null)
  const max = Math.max(1, ...data.map((d) => d.value))
  const ticks = niceTicks(max)
  const top = ticks[ticks.length - 1]
  return (
    <figure className={cn("relative", className)} aria-label={label}>
      <div className="relative flex" style={{ height }}>
        <div className="tabular flex w-10 shrink-0 flex-col-reverse justify-between pr-2 text-right text-[10px] text-muted-foreground">
          {ticks.map((t) => (
            <span key={t} className="leading-none">
              {formatCompact(t)}
            </span>
          ))}
        </div>
        <div className="relative flex-1">
          {ticks.map((t) => (
            <div
              key={t}
              className="absolute right-0 left-0 border-t border-dashed border-border/80"
              style={{ bottom: `${(t / top) * 100}%` }}
            />
          ))}
          <div className="absolute inset-0 flex items-end gap-[2px]">
            {data.map((d, i) => (
              <div
                key={d.label}
                className="relative flex h-full flex-1 cursor-default items-end justify-center"
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                tabIndex={0}
                aria-label={`${d.label}: ${formatNumber(d.value)}${d.detail ? `, ${d.detail}` : ""}`}
              >
                <div
                  className={cn(
                    "w-full max-w-9 rounded-t-[4px] transition-[height,background-color] duration-200",
                    hover === i ? "bg-primary" : "bg-chart-1"
                  )}
                  style={{
                    height:
                      d.value > 0 ? `max(3px, ${(d.value / top) * 100}%)` : 0,
                  }}
                />
                {hover === i && (
                  <div className="pointer-events-none absolute bottom-full z-10 mb-1 rounded-xl border border-border bg-popover px-2.5 py-1.5 text-xs whitespace-nowrap shadow-clay-lg">
                    <p className="font-semibold">{d.label}</p>
                    <p className="tabular text-muted-foreground">
                      {formatNumber(d.value)} baris
                    </p>
                    {d.detail && (
                      <p className="text-muted-foreground">{d.detail}</p>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="mt-1.5 ml-10 flex gap-[2px] text-[10px] text-muted-foreground">
        {data.map((d) => (
          <span key={d.label} className="flex-1 truncate text-center">
            {d.label}
          </span>
        ))}
      </div>
      <table className="sr-only">
        <caption>{label}</caption>
        <tbody>
          {data.map((d) => (
            <tr key={d.label}>
              <th>{d.label}</th>
              <td>{d.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  )
}

/** Single-series line/area chart over time with crosshair + tooltip. */
export function TimeSeries({
  points,
  height = 160,
  className,
  label,
  unit = "baris/menit",
  formatX,
  formatValue,
  color = "var(--chart-1)",
  emptyText = "Belum ada data throughput",
}: {
  /** value null = no data for that point: the line breaks instead of bridging the gap */
  points: { t: number; value: number | null; detail?: string }[]
  height?: number
  className?: string
  label: string
  unit?: string
  formatX: (t: number) => string
  /** formats tick labels and the tooltip value (default: number + unit) */
  formatValue?: (v: number) => string
  color?: string
  emptyText?: string
}) {
  const gradientId = `ts-fill-${React.useId().replace(/:/g, "")}`
  const ref = React.useRef<HTMLDivElement>(null)
  const [width, setWidth] = React.useState(600)
  const [hover, setHover] = React.useState<number | null>(null)
  const empty = points.length === 0 || points.every((p) => p.value === null)
  // re-attach when the chart appears: while empty there is no <figure> to measure
  React.useEffect(() => {
    if (!ref.current) return
    const ro = new ResizeObserver((entries) =>
      setWidth(Math.max(200, entries[0].contentRect.width))
    )
    ro.observe(ref.current)
    return () => ro.disconnect()
  }, [empty])
  if (empty) {
    return (
      <div
        className={cn(
          "flex items-center justify-center rounded-2xl border border-dashed border-border text-sm text-muted-foreground",
          className
        )}
        style={{ height }}
      >
        {emptyText}
      </div>
    )
  }
  const padL = 40
  const padB = 20
  const w = width
  const h = height
  const innerW = w - padL - 4
  const innerH = h - padB - 6
  const t0 = points[0].t
  const t1 = points[points.length - 1].t
  const span = Math.max(1, t1 - t0)
  const max = Math.max(1, ...points.map((p) => p.value ?? 0))
  const ticks = niceTicks(max)
  const top = ticks[ticks.length - 1]
  const x = (t: number) =>
    padL + (points.length === 1 ? innerW / 2 : ((t - t0) / span) * innerW)
  const y = (v: number) => 6 + innerH - (v / top) * innerH
  // contiguous runs of points with data; each run is its own line + area
  const runs: { t: number; value: number }[][] = []
  let run: { t: number; value: number }[] = []
  for (const p of points) {
    if (p.value === null) {
      if (run.length) runs.push(run)
      run = []
    } else run.push({ t: p.t, value: p.value })
  }
  if (run.length) runs.push(run)
  const lines = runs.map((r) =>
    r.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ")
  )
  const areas = runs.map(
    (r, i) =>
      `${lines[i]} L${x(r[r.length - 1].t).toFixed(1)},${y(0)} L${x(r[0].t).toFixed(1)},${y(0)} Z`
  )
  const single = runs.filter((r) => r.length === 1).map((r) => r[0])
  const fmt = formatValue ?? ((v: number) => `${formatNumber(v)} ${unit}`)
  const xTicks = points.length > 1 ? [t0, t0 + span / 2, t1] : [t0]

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const px = e.clientX - rect.left
    let best = 0
    let bestD = Infinity
    points.forEach((p, i) => {
      const d = Math.abs(x(p.t) - px)
      if (d < bestD) {
        bestD = d
        best = i
      }
    })
    setHover(best)
  }
  const hp = hover !== null ? points[hover] : null
  return (
    <figure
      ref={ref}
      className={cn("relative w-full", className)}
      aria-label={label}
    >
      <svg
        width={w}
        height={h}
        className="block overflow-visible"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
        role="img"
        aria-label={label}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.32" />
            <stop offset="100%" stopColor={color} stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {ticks.map((t) => (
          <g key={t}>
            <line
              x1={padL}
              x2={w - 4}
              y1={y(t)}
              y2={y(t)}
              stroke="var(--border)"
              strokeDasharray="3 4"
            />
            <text
              x={padL - 8}
              y={y(t) + 3}
              textAnchor="end"
              className="tabular fill-muted-foreground text-[10px]"
            >
              {formatValue ? formatValue(t) : formatCompact(t)}
            </text>
          </g>
        ))}
        {xTicks.map((t, i) => (
          <text
            key={i}
            x={x(t)}
            y={h - 4}
            textAnchor={
              i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"
            }
            className="fill-muted-foreground text-[10px]"
          >
            {formatX(t)}
          </text>
        ))}
        {areas.map((d, i) => (
          <path key={`a${i}`} d={d} fill={`url(#${gradientId})`} />
        ))}
        {lines.map((d, i) => (
          <path
            key={`l${i}`}
            d={d}
            fill="none"
            stroke={color}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
        {single.map((p) => (
          <circle
            key={p.t}
            cx={x(p.t)}
            cy={y(p.value)}
            r={4}
            fill={color}
            stroke="var(--card)"
            strokeWidth={2}
          />
        ))}
        {hp && (
          <g>
            <line
              x1={x(hp.t)}
              x2={x(hp.t)}
              y1={6}
              y2={6 + innerH}
              stroke="var(--muted-foreground)"
              strokeOpacity={0.5}
            />
            {hp.value !== null && (
              <circle
                cx={x(hp.t)}
                cy={y(hp.value)}
                r={4.5}
                fill={color}
                stroke="var(--card)"
                strokeWidth={2}
              />
            )}
          </g>
        )}
      </svg>
      {hp && (
        <div
          className="pointer-events-none absolute top-0 z-10 rounded-xl border border-border bg-popover px-2.5 py-1.5 text-xs whitespace-nowrap shadow-clay-lg"
          style={{ left: Math.min(Math.max(0, x(hp.t) - 70), w - 150) }}
        >
          <p className="font-semibold">{formatX(hp.t)}</p>
          <p className="tabular text-muted-foreground">
            {hp.value === null ? "tidak ada data" : fmt(hp.value)}
          </p>
          {hp.detail && <p className="text-muted-foreground">{hp.detail}</p>}
        </div>
      )}
    </figure>
  )
}

/** Up to 5 "nice" ticks from 0 to ≥ max. */
function niceTicks(max: number): number[] {
  const raw = max / 4
  const mag = Math.pow(10, Math.floor(Math.log10(raw)))
  // counts are whole numbers: never a step below 1, and no 2.5 steps for small values
  const step = Math.max(
    1,
    [1, 2, 2.5, 5, 10]
      .map((m) => m * mag)
      .filter((s) => Number.isInteger(s))
      .find((s) => s >= raw) ?? 10 * mag
  )
  const n = Math.max(1, Math.ceil(max / step))
  return Array.from(
    { length: n + 1 },
    (_, i) => Math.round(i * step * 1000) / 1000
  )
}
