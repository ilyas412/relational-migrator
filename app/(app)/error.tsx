"use client"

import { RefreshCwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"

export default function AppError({
  error,
  retry,
}: {
  error: unknown
  retry: () => void
}) {
  const message = error instanceof Error ? error.message : String(error ?? "")
  return (
    <div className="mx-auto max-w-lg rounded-[1.75rem] border border-border bg-card p-8 text-center shadow-clay">
      <h1 className="text-lg font-semibold">Terjadi kesalahan di tampilan</h1>
      <p className="mt-2 text-sm break-words text-muted-foreground">
        {message || "Kesalahan tidak diketahui"}
      </p>
      <Button className="mt-5" onClick={() => retry()}>
        <RefreshCwIcon />
        Coba lagi
      </Button>
    </div>
  )
}
