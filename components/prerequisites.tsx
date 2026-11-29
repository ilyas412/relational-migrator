"use client"

import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  InfoIcon,
  XCircleIcon,
} from "lucide-react"
import type { Prerequisite } from "@/lib/types"
import { cn } from "@/lib/utils"
import { CodeBlock } from "@/components/ui/misc"

export function PrerequisiteList({ checks }: { checks: Prerequisite[] }) {
  if (!checks.length)
    return (
      <p className="text-sm text-muted-foreground">
        Tidak ada prasyarat khusus.
      </p>
    )
  return (
    <ul className="space-y-2.5">
      {checks.map((p) => {
        const Icon = p.ok
          ? CheckCircle2Icon
          : p.severity === "error"
            ? XCircleIcon
            : p.severity === "warning"
              ? AlertTriangleIcon
              : InfoIcon
        const color = p.ok
          ? "text-success"
          : p.severity === "error"
            ? "text-danger"
            : p.severity === "warning"
              ? "text-warning"
              : "text-info"
        return (
          <li
            key={p.key}
            className="rounded-2xl border border-border/70 bg-background/50 p-3"
          >
            <div className="flex items-start gap-2.5">
              <Icon className={cn("mt-0.5 size-4.5 shrink-0", color)} />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold">{p.label}</p>
                <p className="mt-0.5 text-sm break-words text-muted-foreground">
                  {p.detail}
                </p>
                {!p.ok && p.fix && <CodeBlock code={p.fix} className="mt-2" />}
              </div>
            </div>
          </li>
        )
      })}
    </ul>
  )
}
