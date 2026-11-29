"use client"

import * as React from "react"
import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import { useTheme } from "next-themes"
import {
  CableIcon,
  HomeIcon,
  LogOutIcon,
  MenuIcon,
  MoonIcon,
  RefreshCwIcon,
  SettingsIcon,
  SunIcon,
  WorkflowIcon,
  XIcon,
  ZapIcon,
  ServerCrashIcon,
} from "lucide-react"
import { useSWRConfig } from "swr"
import { cn } from "@/lib/utils"
import { api } from "@/lib/api"
import { AuthProvider, ROLE_LABEL, useAuthStatus } from "@/lib/auth"
import { useMounted } from "@/lib/hooks"
import type { User } from "@/lib/types"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/misc"

const NAV = [
  { href: "/", label: "Beranda", icon: HomeIcon },
  { href: "/connections", label: "Koneksi", icon: CableIcon },
  { href: "/pipelines", label: "Pipeline", icon: WorkflowIcon },
  { href: "/jobs", label: "Job", icon: ZapIcon },
  { href: "/settings", label: "Pengaturan", icon: SettingsIcon },
]

function isActive(pathname: string, href: string) {
  return href === "/"
    ? pathname === "/"
    : pathname === href || pathname.startsWith(href + "/")
}

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <span className="relative inline-flex size-9 items-center justify-center rounded-[0.9rem_1.1rem_0.9rem_1.2rem] bg-primary text-primary-foreground shadow-clay">
        <svg
          viewBox="0 0 24 24"
          className="size-5"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <ellipse cx="7" cy="6.5" rx="4" ry="2" />
          <path d="M3 6.5v5c0 1.1 1.8 2 4 2" />
          <ellipse cx="17" cy="12.5" rx="4" ry="2" />
          <path d="M13 12.5v5c0 1.1 1.8 2 4 2s4-.9 4-2v-5" />
          <path d="M11 6.5h3.5a2 2 0 0 1 2 2V10" />
        </svg>
      </span>
      <span className="leading-tight">
        <span className="block text-[15px] font-bold tracking-tight">
          Migrator
        </span>
        <span className="block text-[11px] font-medium text-muted-foreground">
          Universal DB
        </span>
      </span>
    </span>
  )
}

function ThemeToggle({ className }: { className?: string }) {
  const { resolvedTheme, setTheme } = useTheme()
  const mounted = useMounted()
  const dark = mounted && resolvedTheme === "dark"
  return (
    <button
      type="button"
      onClick={() => setTheme(dark ? "light" : "dark")}
      className={cn(
        "inline-flex size-9 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground",
        className
      )}
      aria-label={dark ? "Mode terang" : "Mode gelap"}
      title={dark ? "Mode terang (D)" : "Mode gelap (D)"}
    >
      {dark ? (
        <SunIcon className="size-4.5" />
      ) : (
        <MoonIcon className="size-4.5" />
      )}
    </button>
  )
}

function Sidebar({
  user,
  onNavigate,
}: {
  user: User
  onNavigate?: () => void
}) {
  const pathname = usePathname()
  const router = useRouter()
  const { mutate } = useSWRConfig()
  const [busy, setBusy] = React.useState(false)
  const logout = async () => {
    setBusy(true)
    try {
      await api("/api/auth/logout", { method: "POST", body: {} })
    } catch {
      // the session is gone either way
    }
    // forget every cached response of this user
    await mutate(() => true, undefined, { revalidate: false })
    router.replace("/login")
  }
  const initials = user.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => s[0]?.toUpperCase())
    .join("")
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-2 pt-1 pb-6">
        <Link href="/" onClick={onNavigate}>
          <Logo />
        </Link>
        <ThemeToggle />
      </div>
      <nav className="flex flex-col gap-1" aria-label="Navigasi utama">
        {NAV.map((item) => {
          const active = isActive(pathname, item.href)
          const Icon = item.icon
          return (
            <Link
              key={item.href}
              href={item.href}
              onClick={onNavigate}
              aria-current={active ? "page" : undefined}
              className={cn(
                "group flex h-11 items-center gap-3 rounded-2xl px-3 text-sm font-medium transition-colors duration-150",
                active
                  ? "bg-foreground text-background shadow-clay"
                  : "text-foreground/80 hover:bg-accent hover:text-foreground"
              )}
            >
              <span
                className={cn(
                  "inline-flex size-7 items-center justify-center rounded-[0.65rem] transition-colors duration-150",
                  active
                    ? "bg-highlight text-highlight-foreground"
                    : "bg-transparent text-muted-foreground group-hover:text-foreground"
                )}
              >
                <Icon className="size-4.5" />
              </span>
              {item.label}
            </Link>
          )
        })}
      </nav>
      <div className="mt-auto rounded-3xl border border-border/70 bg-card/70 p-3">
        <div className="flex items-center gap-3">
          <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-soft text-sm font-bold text-soft-foreground">
            {initials || "?"}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">{user.name}</p>
            <p className="truncate text-xs text-muted-foreground">
              {ROLE_LABEL[user.role]} · {user.email}
            </p>
          </div>
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="mt-2 w-full justify-start"
          onClick={logout}
          disabled={busy}
        >
          <LogOutIcon />
          Keluar
        </Button>
      </div>
    </div>
  )
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const pathname = usePathname()
  const { data, error, isLoading, mutate } = useAuthStatus()
  const [menuOpen, setMenuOpen] = React.useState(false)

  React.useEffect(() => {
    if (!data) return
    if (data.needsSetup) router.replace("/setup")
    else if (!data.user)
      router.replace(`/login?next=${encodeURIComponent(pathname)}`)
  }, [data, router, pathname])

  if (error && !data) {
    return (
      <div className="relative z-10 flex min-h-dvh items-center justify-center p-6">
        <div className="max-w-md rounded-[1.75rem] border border-border bg-card p-8 text-center shadow-clay-lg">
          <span className="mx-auto mb-4 inline-flex size-14 items-center justify-center rounded-[1.4rem_1.6rem_1.3rem_1.7rem] bg-[color-mix(in_oklab,var(--danger),transparent_85%)] text-danger">
            <ServerCrashIcon className="size-6" />
          </span>
          <h1 className="text-lg font-semibold">
            Server API belum bisa dihubungi
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">{error.message}</p>
          <p className="mt-2 text-sm text-muted-foreground">
            Jalankan backend dengan{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
              npm run dev --prefix server
            </code>{" "}
            lalu coba lagi.
          </p>
          <Button className="mt-5" onClick={() => mutate()}>
            <RefreshCwIcon />
            Coba lagi
          </Button>
        </div>
      </div>
    )
  }

  if (isLoading || !data || !data.user) {
    return (
      <div className="relative z-10 flex min-h-dvh items-center justify-center text-muted-foreground">
        <Spinner className="size-6" />
      </div>
    )
  }

  const user = data.user
  return (
    <AuthProvider user={user} mutate={() => void mutate()}>
      <div className="relative z-10 min-h-dvh lg:pl-[17.5rem]">
        {/* desktop sidebar */}
        <aside className="fixed inset-y-0 left-0 hidden w-[17.5rem] p-4 lg:block">
          <div className="h-full rounded-[2rem] border border-border/70 bg-[color-mix(in_oklab,var(--card),transparent_30%)] p-4 shadow-clay backdrop-blur-sm">
            <Sidebar user={user} />
          </div>
        </aside>
        {/* mobile top bar */}
        <header className="sticky top-0 z-30 flex items-center justify-between border-b border-border/70 bg-background/90 px-4 py-3 backdrop-blur lg:hidden">
          <Link href="/">
            <Logo />
          </Link>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Buka menu"
            onClick={() => setMenuOpen(true)}
          >
            <MenuIcon />
          </Button>
        </header>
        {menuOpen && (
          <div className="fixed inset-0 z-40 lg:hidden">
            <div
              className="absolute inset-0 bg-[rgb(40_28_18/0.35)]"
              onClick={() => setMenuOpen(false)}
            />
            <div className="absolute inset-y-0 left-0 w-[min(20rem,85vw)] bg-background p-4 shadow-clay-lg">
              <button
                type="button"
                className="absolute top-4 right-4 inline-flex size-9 items-center justify-center rounded-full hover:bg-accent"
                aria-label="Tutup menu"
                onClick={() => setMenuOpen(false)}
              >
                <XIcon className="size-4.5" />
              </button>
              <Sidebar user={user} onNavigate={() => setMenuOpen(false)} />
            </div>
          </div>
        )}
        <main className="mx-auto w-full max-w-[1400px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          {children}
        </main>
      </div>
    </AuthProvider>
  )
}

export function PageHeader({
  title,
  description,
  actions,
  eyebrow,
  back,
}: {
  title: React.ReactNode
  description?: React.ReactNode
  actions?: React.ReactNode
  eyebrow?: React.ReactNode
  back?: { href: string; label: string }
}) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="min-w-0 flex-[1_1_22rem]">
        {back && (
          <Link
            href={back.href}
            className="mb-2 inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
          >
            ← {back.label}
          </Link>
        )}
        {eyebrow && (
          <div className="mb-1.5 text-sm font-medium text-muted-foreground">
            {eyebrow}
          </div>
        )}
        <h1 className="text-2xl leading-tight font-bold tracking-tight text-balance sm:text-[1.75rem]">
          {title}
        </h1>
        {description && (
          <p className="mt-1.5 max-w-2xl text-sm text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      {actions && (
        <div className="flex max-w-full flex-wrap items-center gap-2">
          {actions}
        </div>
      )}
    </div>
  )
}
