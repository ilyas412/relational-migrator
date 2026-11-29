"use client"

import * as React from "react"
import { SWRConfig } from "swr"
import { ThemeProvider } from "@/components/theme-provider"
import { ToastProvider } from "@/components/ui/toast"
import { fetcher, ApiError } from "@/lib/api"

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider defaultTheme="light">
      <SWRConfig
        value={{
          fetcher,
          revalidateOnFocus: true,
          dedupingInterval: 1000,
          shouldRetryOnError: (err) =>
            !(err instanceof ApiError) || err.status >= 500 || err.status === 0,
          errorRetryCount: 3,
        }}
      >
        <ToastProvider>{children}</ToastProvider>
      </SWRConfig>
    </ThemeProvider>
  )
}
