"use client"

import * as React from "react"
import {
  CheckCircle2Icon,
  AlertTriangleIcon,
  InfoIcon,
  XIcon,
} from "lucide-react"
import { cn } from "@/lib/utils"

type Tone = "success" | "error" | "info"
interface Toast {
  id: number
  tone: Tone
  title: string
  description?: string
}

const ToastContext = React.createContext<(t: Omit<Toast, "id">) => void>(
  () => {}
)

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<Toast[]>([])
  const push = React.useCallback((t: Omit<Toast, "id">) => {
    const id = Date.now() + Math.random()
    setToasts((all) => [...all.slice(-3), { ...t, id }])
    setTimeout(
      () => setToasts((all) => all.filter((x) => x.id !== id)),
      t.tone === "error" ? 7000 : 3500
    )
  }, [])
  const icons = {
    success: CheckCircle2Icon,
    error: AlertTriangleIcon,
    info: InfoIcon,
  }
  const colors = {
    success: "text-success",
    error: "text-danger",
    info: "text-info",
  }
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2"
      >
        {toasts.map((t) => {
          const Icon = icons[t.tone]
          return (
            <div
              key={t.id}
              className="pointer-events-auto flex animate-in items-start gap-3 rounded-2xl border border-border bg-popover p-3.5 text-popover-foreground shadow-clay-lg duration-150 fade-in slide-in-from-bottom-2"
            >
              <Icon className={cn("mt-0.5 size-5 shrink-0", colors[t.tone])} />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold">{t.title}</p>
                {t.description && (
                  <p className="mt-0.5 text-sm break-words text-muted-foreground">
                    {t.description}
                  </p>
                )}
              </div>
              <button
                type="button"
                aria-label="Tutup"
                onClick={() =>
                  setToasts((all) => all.filter((x) => x.id !== t.id))
                }
                className="rounded-full p-1 text-muted-foreground hover:bg-accent"
              >
                <XIcon className="size-4" />
              </button>
            </div>
          )
        })}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  return React.useContext(ToastContext)
}
