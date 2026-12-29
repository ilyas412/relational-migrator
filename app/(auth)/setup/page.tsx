"use client"

import * as React from "react"
import { useRouter } from "next/navigation"
import { useSWRConfig } from "swr"
import { SparklesIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import { useAuthStatus } from "@/lib/auth"
import { Button } from "@/components/ui/button"
import { Field, Input } from "@/components/ui/form"
import { Alert, Spinner } from "@/components/ui/misc"
import { passwordHint } from "@/lib/password"

export default function SetupPage() {
  const router = useRouter()
  const { mutate } = useSWRConfig()
  const { data: status, isLoading } = useAuthStatus()
  const [name, setName] = React.useState("")
  const [email, setEmail] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [confirm, setConfirm] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)

  React.useEffect(() => {
    if (status && !status.needsSetup)
      router.replace(status.user ? "/" : "/login")
  }, [status, router])

  const pwProblem = password ? passwordHint(password, { email, name }) : null
  const mismatch = confirm.length > 0 && confirm !== password

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (pwProblem || mismatch) return
    setError(null)
    setBusy(true)
    try {
      await api("/api/auth/setup", { body: { name, email, password } })
      await mutate("/api/auth/status")
      router.replace("/")
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  if (isLoading || !status?.needsSetup)
    return <Spinner className="mx-auto size-6" />

  return (
    <div className="rounded-[2rem] border border-border/70 bg-card p-6 shadow-clay-lg sm:p-8">
      <span className="mb-4 inline-flex size-12 items-center justify-center rounded-[1.1rem_1.3rem_1rem_1.4rem] bg-highlight text-highlight-foreground">
        <SparklesIcon className="size-5" />
      </span>
      <h2 className="text-2xl font-bold tracking-tight">Selamat datang!</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Buat akun admin pertama. Admin bisa menambahkan pengguna lain nanti di
        Pengaturan.
      </p>
      <form className="mt-6 space-y-4" onSubmit={submit} noValidate>
        {error && <Alert tone="danger">{error}</Alert>}
        <Field label="Nama" htmlFor="name">
          <Input
            id="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="name"
            required
            autoFocus
          />
        </Field>
        <Field label="Email" htmlFor="email">
          <Input
            id="email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="username"
            required
          />
        </Field>
        <Field
          label="Password"
          htmlFor="password"
          error={pwProblem}
          hint="Minimal 10 karakter, berisi huruf dan angka, tidak memuat email atau nama."
        >
          <Input
            id="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            aria-invalid={Boolean(pwProblem)}
            required
          />
        </Field>
        <Field
          label="Ulangi password"
          htmlFor="confirm"
          error={mismatch ? "Password tidak sama" : null}
        >
          <Input
            id="confirm"
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            autoComplete="new-password"
            aria-invalid={mismatch}
            required
          />
        </Field>
        <Button
          type="submit"
          variant="ink"
          size="lg"
          className="w-full"
          disabled={
            busy ||
            !name ||
            !email ||
            !password ||
            !confirm ||
            Boolean(pwProblem) ||
            mismatch
          }
        >
          {busy && <Spinner />}
          {busy ? "Membuat akun…" : "Buat akun admin"}
        </Button>
      </form>
    </div>
  )
}
