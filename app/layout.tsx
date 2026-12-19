import type { Metadata } from "next"
import "@fontsource-variable/sora"
import "@fontsource-variable/jetbrains-mono"

import "./globals.css"
import { Providers } from "@/components/providers"

export const metadata: Metadata = {
  title: {
    default: "Universal DB Migrator",
    template: "%s · Universal DB Migrator",
  },
  description:
    "Migrasi data antar PostgreSQL, MySQL, MongoDB, Oracle, dan SQL Server — snapshot, CDC, banyak job paralel.",
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="id" suppressHydrationWarning className="antialiased">
      <body className="min-h-dvh">
        <Providers>{children}</Providers>
      </body>
    </html>
  )
}
