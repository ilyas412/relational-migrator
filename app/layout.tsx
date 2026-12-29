import type { Metadata } from "next"
import { headers } from "next/headers"
import "@fontsource-variable/geist"
import "@fontsource-variable/jetbrains-mono"

import "./globals.css"
import { Providers } from "@/components/providers"

export const metadata: Metadata = {
  title: {
    default: "Portage",
    template: "%s · Portage",
  },
  description:
    "Portage: migrasi data antar PostgreSQL, MySQL, MongoDB, Oracle, dan SQL Server — snapshot, CDC, banyak job paralel.",
}

// Reading the request headers makes every page dynamic, which a per-request CSP nonce requires (proxy.ts).
export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  const nonce = (await headers()).get("x-nonce") ?? undefined
  return (
    <html lang="id" suppressHydrationWarning className="antialiased">
      <body className="min-h-dvh">
        <Providers nonce={nonce}>{children}</Providers>
      </body>
    </html>
  )
}
