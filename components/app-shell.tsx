"use client"

import Image from "next/image"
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

export function Logo({
  className,
  onDark = false,
}: {
  className?: string
  /** on the dark sidebar / sign-in panel */
  onDark?: boolean
}) {
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <Image
        src="/brand/portage-icon.svg"
        width={32}
        height={32}
        alt=""
        unoptimized
        priority
        className="size-8"
      />
      <span className="leading-tight">
        <span className="block text-base font-semibold tracking-tight">
          Portage
        </span>
        <span
          className={cn(
            "block text-xs",
            onDark ? "text-sidebar-muted" : "text-muted-foreground"
          )}
        >
          Migrasi database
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
        "inline-flex size-9 items-center justify-center rounded-md text-sidebar-muted transition-colors duration-150 hover:bg-sidebar-accent hover:text-sidebar-foreground",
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
  inDrawer = false,
}: {
  user: User
  onNavigate?: () => void
  /** the phone drawer puts its close button top right; keep the theme toggle clear of it */
  inDrawer?: boolean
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
      <div className={cn("flex items-center justify-between px-2 pb-6", inDrawer && "pr-11")}>
        <Link href="/" onClick={onNavigate}>
          <Logo onDark />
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
                "group relative flex h-10 items-center gap-3 rounded-md px-3 text-sm font-medium transition-colors duration-150",
                active
                  ? "bg-sidebar-accent text-sidebar-foreground before:absolute before:inset-y-2.5 before:left-0 before:w-0.5 before:rounded-full before:bg-brand"
                  : "text-sidebar-muted hover:bg-sidebar-accent/60 hover:text-sidebar-foreground"
              )}
            >
              <Icon
                className={cn(
                  "size-4.5 stroke-[1.75]",
                  active ? "text-brand" : "text-current"
                )}
              />
              {item.label}
            </Link>
          )
        })}
      </nav>
      <div className="mt-auto flex items-center gap-3 border-t border-sidebar-border px-2 pt-4">
        <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-md bg-sidebar-accent text-xs font-semibold text-sidebar-foreground">
          {initials || "?"}
        </span>
        <div className="min-w-0 flex-1" title={user.email}>
          <p className="truncate text-sm font-medium">{user.name}</p>
          <p className="truncate text-xs text-sidebar-muted">
            {ROLE_LABEL[user.role]}
          </p>
        </div>
        <button
          type="button"
          onClick={logout}
          disabled={busy}
          aria-label="Keluar"
          title="Keluar"
          className="inline-flex size-9 shrink-0 items-center justify-center rounded-md text-sidebar-muted transition-colors duration-150 hover:bg-sidebar-accent hover:text-sidebar-foreground disabled:opacity-50"
        >
          <LogOutIcon className="size-4.5 stroke-[1.75]" />
        </button>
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
        <div className="max-w-md rounded-2xl border border-border bg-card p-8 text-center shadow-overlay">
          <span className="mx-auto mb-4 inline-flex size-14 items-center justify-center rounded-lg bg-[color-mix(in_oklab,var(--danger),transparent_85%)] text-danger">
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
      <div className="relative z-10 min-h-dvh lg:pl-60">
        {/* desktop sidebar */}
        <aside className="fixed inset-y-0 left-0 hidden w-60 overflow-y-auto border-r border-sidebar-border bg-sidebar px-3 py-5 text-sidebar-foreground lg:block">
          <Sidebar user={user} />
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
              className="absolute inset-0 bg-black/45"
              onClick={() => setMenuOpen(false)}
            />
            <div className="absolute inset-y-0 left-0 w-[min(18rem,85vw)] bg-sidebar px-3 py-5 text-sidebar-foreground shadow-overlay">
              <button
                type="button"
                className="absolute top-5 right-3 inline-flex size-9 items-center justify-center rounded-md text-sidebar-muted hover:bg-sidebar-accent hover:text-sidebar-foreground"
                aria-label="Tutup menu"
                onClick={() => setMenuOpen(false)}
              >
                <XIcon className="size-4.5" />
              </button>
              <Sidebar user={user} onNavigate={() => setMenuOpen(false)} inDrawer />
            </div>
          </div>
        )}
        <main className="mx-auto w-full max-w-[1360px] px-4 py-6 sm:px-6 lg:px-10 lg:py-8">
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
        <h1 className="text-2xl leading-tight font-semibold tracking-tight text-balance">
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
