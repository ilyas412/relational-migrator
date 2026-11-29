"use client"

import * as React from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useSWRConfig } from "swr"
import { LogInIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import { useAuthStatus } from "@/lib/auth"
import { Button } from "@/components/ui/button"
import { Field, Input } from "@/components/ui/form"
import { Alert, Spinner } from "@/components/ui/misc"

function safeNext(next: string | null) {
  // only allow local paths (no open redirect)
  if (
    !next ||
    !next.startsWith("/") ||
    next.startsWith("//") ||
    next.startsWith("/login") ||
    next.startsWith("/setup")
  )
    return "/"
  return next
}

function LoginForm() {
  const router = useRouter()
  const params = useSearchParams()
  const { mutate } = useSWRConfig()
  const { data: status } = useAuthStatus()
  const [email, setEmail] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const next = safeNext(params.get("next"))

  React.useEffect(() => {
    if (status?.needsSetup) router.replace("/setup")
    else if (status?.user) router.replace(next)
  }, [status, router, next])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      await api("/api/auth/login", { body: { email, password } })
      await mutate(() => true, undefined, { revalidate: false })
      await mutate("/api/auth/status")
      router.replace(next)
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <div className="rounded-[2rem] border border-border/70 bg-card p-6 shadow-clay-lg sm:p-8">
      <h2 className="text-2xl font-bold tracking-tight">Masuk</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Gunakan akun yang dibuat oleh admin.
      </p>
      <form className="mt-6 space-y-4" onSubmit={submit} noValidate>
        {error && <Alert tone="danger">{error}</Alert>}
        <Field label="Email" htmlFor="email">
          <Input
            id="email"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            autoFocus
          />
        </Field>
        <Field label="Password" htmlFor="password">
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </Field>
        <Button
          type="submit"
          variant="ink"
          size="lg"
          className="w-full"
          disabled={busy || !email || !password}
        >
          {busy ? <Spinner /> : <LogInIcon />}
          {busy ? "Memeriksa…" : "Masuk"}
        </Button>
      </form>
      {params.get("reason") === "password" && (
        <p className="mt-4 text-center text-sm text-success">
          Password sudah diganti. Silakan masuk lagi.
        </p>
      )}
    </div>
  )
}

export default function LoginPage() {
  return (
    <React.Suspense fallback={<Spinner className="mx-auto size-6" />}>
      <LoginForm />
    </React.Suspense>
  )
}
