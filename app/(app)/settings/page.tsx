"use client"

import * as React from "react"
import { useRouter } from "next/navigation"
import useSWR, { useSWRConfig } from "swr"
import { useTheme } from "next-themes"
import {
  KeyRoundIcon,
  MonitorIcon,
  MoonIcon,
  PencilIcon,
  PlusIcon,
  SunIcon,
  UserPlusIcon,
} from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import { ROLE_HELP, ROLE_LABEL, useUser } from "@/lib/auth"
import { passwordHint } from "@/lib/password"
import { useMounted, useNow } from "@/lib/hooks"
import type { AccessScope, AuditEntry, ManagedUser, Role, Worker } from "@/lib/types"
import { formatDateTime, formatRelative } from "@/lib/format"
import { cn } from "@/lib/utils"
import { PageHeader } from "@/components/app-shell"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Badge, StatusDot } from "@/components/ui/badge"
import { Dialog, DialogBody, DialogFooter } from "@/components/ui/dialog"
import { Checkbox, Field, Input, Select } from "@/components/ui/form"
import { Alert, DataTable, Skeleton, Spinner, Tabs } from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"
import { NotificationsTab } from "@/components/settings/notifications"
import { AiSettingsTab } from "@/components/settings/ai"
import { UserAccessFields, accessLabel } from "@/components/settings/user-access"

type Tab = "profile" | "users" | "notifications" | "ai" | "audit" | "workers"

function ProfileTab() {
  const user = useUser()
  const router = useRouter()
  const { mutate } = useSWRConfig()
  const { theme, setTheme } = useTheme()
  const [current, setCurrent] = React.useState("")
  const [next, setNext] = React.useState("")
  const [confirm, setConfirm] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const mounted = useMounted()
  const problem = next ? passwordHint(next, user ?? {}) : null
  const mismatch = confirm.length > 0 && confirm !== next

  const change = async (e: React.FormEvent) => {
    e.preventDefault()
    if (problem || mismatch || !current || !next) return
    setBusy(true)
    setError(null)
    try {
      await api("/api/auth/password", {
        body: { currentPassword: current, newPassword: next },
      })
      await mutate(() => true, undefined, { revalidate: false })
      router.replace("/login?reason=password")
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>Akun</CardTitle>
            <CardDescription>
              Nama, email, dan peran diatur oleh admin.
            </CardDescription>
          </div>
        </CardHeader>
        <dl className="space-y-3 text-sm">
          <div>
            <dt className="text-xs text-muted-foreground">Nama</dt>
            <dd className="font-medium">{user.name}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Email</dt>
            <dd className="font-medium">{user.email}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Peran</dt>
            <dd>
              <Badge variant="peach">{ROLE_LABEL[user.role]}</Badge>
              <span className="ml-2 text-muted-foreground">
                {ROLE_HELP[user.role]}
              </span>
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Cakupan akses</dt>
            <dd className="text-sm">
              {user.role !== "admin" && user.scope === "limited"
                ? "Terbatas: hanya koneksi yang diberikan admin, beserta pipeline dan job di antaranya."
                : "Semua koneksi, pipeline, dan job."}
            </dd>
          </div>
        </dl>
        <div className="mt-6 border-t border-border/70 pt-5">
          <p className="mb-2 text-sm font-semibold">Tampilan</p>
          <div className="inline-flex gap-1 rounded-full border border-border/70 bg-muted/70 p-1">
            {[
              { v: "light", label: "Terang", icon: SunIcon },
              { v: "dark", label: "Gelap", icon: MoonIcon },
              { v: "system", label: "Ikuti sistem", icon: MonitorIcon },
            ].map((o) => (
              <button
                key={o.v}
                type="button"
                onClick={() => setTheme(o.v)}
                aria-pressed={mounted && theme === o.v}
                className={cn(
                  "inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-sm font-medium transition-colors duration-150",
                  mounted && theme === o.v
                    ? "bg-card shadow-clay"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <o.icon className="size-4" />
                {o.label}
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Tekan tombol D di mana saja untuk berganti terang/gelap.
          </p>
        </div>
      </Card>
      <Card>
        <CardHeader>
          <div>
            <CardTitle>Ganti password</CardTitle>
            <CardDescription>
              Semua sesi Anda akan keluar dan Anda perlu masuk lagi.
            </CardDescription>
          </div>
          <KeyRoundIcon className="size-5 text-muted-foreground" />
        </CardHeader>
        <form className="space-y-4" onSubmit={change} noValidate>
          {error && <Alert tone="danger">{error}</Alert>}
          <Field label="Password saat ini" htmlFor="pw-cur">
            <Input
              id="pw-cur"
              type="password"
              autoComplete="current-password"
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </Field>
          <Field
            label="Password baru"
            htmlFor="pw-new"
            error={problem}
            hint="Minimal 10 karakter, berisi huruf dan angka, tidak memuat email atau nama."
          >
            <Input
              id="pw-new"
              type="password"
              autoComplete="new-password"
              value={next}
              onChange={(e) => setNext(e.target.value)}
              aria-invalid={Boolean(problem)}
            />
          </Field>
          <Field
            label="Ulangi password baru"
            htmlFor="pw-conf"
            error={mismatch ? "Password tidak sama" : null}
          >
            <Input
              id="pw-conf"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              aria-invalid={mismatch}
            />
          </Field>
          <Button
            type="submit"
            variant="ink"
            disabled={
              busy ||
              !current ||
              !next ||
              !confirm ||
              Boolean(problem) ||
              mismatch
            }
          >
            {busy && <Spinner />}
            Ganti password
          </Button>
        </form>
      </Card>
    </div>
  )
}

function UserDialog({
  open,
  onOpenChange,
  user,
  onSaved,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  user: ManagedUser | null
  onSaved: () => void
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={user ? `Ubah ${user.name}` : "Pengguna baru"}
      size="md"
      bare
    >
      <UserDialogBody
        key={user?.id ?? "new"}
        user={user}
        onSaved={onSaved}
        onClose={() => onOpenChange(false)}
      />
    </Dialog>
  )
}

function UserDialogBody({
  user,
  onSaved,
  onClose,
}: {
  user: ManagedUser | null
  onSaved: () => void
  onClose: () => void
}) {
  const toast = useToast()
  const me = useUser()
  const [name, setName] = React.useState(user?.name ?? "")
  const [email, setEmail] = React.useState(user?.email ?? "")
  const [role, setRole] = React.useState<Role>(user?.role ?? "operator")
  const [active, setActive] = React.useState(user?.active ?? true)
  const [scope, setScope] = React.useState<AccessScope>(user?.scope ?? "all")
  const [connectionIds, setConnectionIds] = React.useState<string[]>(user?.connectionIds ?? [])
  const [password, setPassword] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)

  const pwProblem = password ? passwordHint(password, { email, name }) : null
  const submit = async () => {
    setError(null)
    if (!name.trim()) return setError("Nama wajib diisi")
    if (!user && !email.trim()) return setError("Email wajib diisi")
    if (!user && !password) return setError("Password awal wajib diisi")
    if (pwProblem) return setError(pwProblem)
    setBusy(true)
    try {
      if (user) {
        const body: Record<string, unknown> = {}
        if (name.trim() !== user.name) body.name = name.trim()
        if (role !== user.role) body.role = role
        if (active !== user.active) body.active = active
        if (password) body.password = password
        if (role !== "admin") {
          if (scope !== user.scope) body.scope = scope
          const before = [...user.connectionIds].sort().join(",")
          if (scope === "limited" && [...connectionIds].sort().join(",") !== before) body.connectionIds = connectionIds
        }
        if (!Object.keys(body).length) {
          onClose()
          return
        }
        await api(`/api/users/${user.id}`, { method: "PATCH", body })
        toast({
          tone: "success",
          title: "Pengguna diperbarui",
          description:
            body.password || body.role || body.active === false
              ? "Sesi pengguna ini dikeluarkan."
              : undefined,
        })
      } else {
        await api("/api/users", {
          body: {
            name: name.trim(),
            email: email.trim(),
            role,
            password,
            scope: role === "admin" ? "all" : scope,
            connectionIds: role !== "admin" && scope === "limited" ? connectionIds : [],
          },
        })
        toast({
          tone: "success",
          title: "Pengguna dibuat",
          description: `${email.trim()} bisa masuk dengan password awal.`,
        })
      }
      onSaved()
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const self = user?.id === me.id
  return (
    <>
      <DialogBody>
        <div className="space-y-4">
          {error && <Alert tone="danger">{error}</Alert>}
          <Field label="Nama" htmlFor="u-name">
            <Input
              id="u-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={100}
            />
          </Field>
          <Field
            label="Email"
            htmlFor="u-email"
            hint={user ? "Email tidak bisa diubah." : undefined}
          >
            <Input
              id="u-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={Boolean(user)}
              autoComplete="off"
            />
          </Field>
          <Field label="Peran" htmlFor="u-role" hint={ROLE_HELP[role]}>
            <Select
              id="u-role"
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
              disabled={self}
            >
              {(["admin", "operator", "viewer"] as Role[]).map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </Select>
          </Field>
          {role === "admin" ? (
            <p className="text-xs text-muted-foreground">Admin selalu melihat dan mengelola semua koneksi, pipeline, dan job.</p>
          ) : (
            <UserAccessFields
              scope={scope}
              onScopeChange={setScope}
              connectionIds={connectionIds}
              onConnectionIdsChange={setConnectionIds}
            />
          )}
          <Field
            label={user ? "Reset password (opsional)" : "Password awal"}
            htmlFor="u-pass"
            error={pwProblem}
            hint="Minimal 10 karakter, berisi huruf dan angka, tidak memuat email atau nama."
          >
            <Input
              id="u-pass"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
            />
          </Field>
          {user && (
            <Checkbox
              checked={active}
              onChange={(e) => setActive(e.target.checked)}
              disabled={self}
              label="Akun aktif (bisa masuk)"
            />
          )}
          {self && (
            <p className="text-xs text-muted-foreground">
              Anda tidak bisa mengubah peran atau menonaktifkan akun sendiri.
            </p>
          )}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          Batal
        </Button>
        <Button variant="ink" onClick={submit} disabled={busy}>
          {busy && <Spinner />}
          {user ? "Simpan" : "Buat pengguna"}
        </Button>
      </DialogFooter>
    </>
  )
}

function UsersTab() {
  const { data, error, mutate } = useSWR<{ users: ManagedUser[] }>("/api/users")
  const [open, setOpen] = React.useState(false)
  const [editing, setEditing] = React.useState<ManagedUser | null>(null)
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>Pengguna</CardTitle>
          <CardDescription>
            Admin mengelola akun. Peran menentukan apa yang boleh dilakukan; cakupan akses menentukan koneksi, pipeline, dan job mana yang terlihat.
          </CardDescription>
        </div>
        <Button
          variant="ink"
          onClick={() => {
            setEditing(null)
            setOpen(true)
          }}
        >
          <UserPlusIcon /> Pengguna baru
        </Button>
      </CardHeader>
      {error && <Alert tone="danger">{error.message}</Alert>}
      {!data && !error && <Skeleton className="h-40" />}
      {data && (
        <DataTable>
          <thead>
            <tr>
              <th>Nama</th>
              <th>Email</th>
              <th>Peran</th>
              <th>Akses</th>
              <th>Status</th>
              <th>Terakhir masuk</th>
              <th className="w-10" aria-label="Aksi" />
            </tr>
          </thead>
          <tbody>
            {data.users.map((u) => (
              <tr key={u.id}>
                <td className="font-medium">{u.name}</td>
                <td>{u.email}</td>
                <td>
                  <Badge
                    variant={
                      u.role === "admin"
                        ? "peach"
                        : u.role === "operator"
                          ? "sage"
                          : "neutral"
                    }
                  >
                    {ROLE_LABEL[u.role]}
                  </Badge>
                </td>
                <td className="text-sm">
                  <span className={u.role !== "admin" && u.scope === "limited" ? "font-medium" : "text-muted-foreground"}>
                    {accessLabel(u)}
                  </span>
                </td>
                <td>
                  {u.active ? (
                    <span className="inline-flex items-center gap-1.5 text-sm">
                      <StatusDot tone="success" /> Aktif
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
                      <StatusDot tone="muted" /> Nonaktif
                    </span>
                  )}
                </td>
                <td className="text-xs text-muted-foreground">
                  {u.last_login_at
                    ? formatRelative(u.last_login_at)
                    : "belum pernah"}
                </td>
                <td>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Ubah ${u.name}`}
                    onClick={() => {
                      setEditing(u)
                      setOpen(true)
                    }}
                  >
                    <PencilIcon />
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}
      <UserDialog
        open={open}
        onOpenChange={setOpen}
        user={editing}
        onSaved={() => mutate()}
      />
    </Card>
  )
}

const ACTION_LABEL: Record<string, string> = {
  setup_admin: "Membuat admin pertama",
  login: "Masuk",
  change_password: "Mengganti password",
  create_user: "Membuat pengguna",
  update_user: "Mengubah pengguna",
  create_connection: "Membuat koneksi",
  update_connection: "Mengubah koneksi",
  delete_connection: "Menghapus koneksi",
  create_pipeline: "Membuat pipeline",
  update_pipeline: "Mengubah pipeline",
  delete_pipeline: "Menghapus pipeline",
  create_job: "Membuat job",
  update_job: "Mengubah job",
  delete_job: "Menghapus job",
  job_start: "Menjalankan job",
  job_pause: "Menjeda job",
  job_resume: "Melanjutkan job",
  job_cancel: "Membatalkan job",
  job_stop: "Menyelesaikan CDC",
  "job_restart-snapshot": "Mengulang snapshot",
  "job_use-latest-pipeline": "Memakai versi pipeline terbaru",
  retry_errors: "Mencoba ulang baris gagal",
  ignore_errors: "Mengabaikan baris gagal",
  run_validation: "Menjalankan validasi",
  notification_channel_create: "Membuat kanal notifikasi",
  notification_channel_update: "Mengubah kanal notifikasi",
  notification_channel_delete: "Menghapus kanal notifikasi",
  notification_test: "Menguji kanal notifikasi",
  notification_retry: "Mengirim ulang notifikasi",
  app_settings_update: "Mengubah pengaturan notifikasi & jadwal",
}

function AuditTab() {
  const [limit, setLimit] = React.useState(100)
  const { data, error } = useSWR<{ entries: AuditEntry[] }>(
    `/api/audit?limit=${limit}`,
    { refreshInterval: 15000 }
  )
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>Audit log</CardTitle>
          <CardDescription>
            Siapa melakukan apa dan kapan. Password tidak pernah dicatat.
          </CardDescription>
        </div>
      </CardHeader>
      {error && <Alert tone="danger">{error.message}</Alert>}
      {!data && !error && <Skeleton className="h-40" />}
      {data && (
        <>
          <DataTable>
            <thead>
              <tr>
                <th>Waktu</th>
                <th>Pengguna</th>
                <th>Aksi</th>
                <th>Objek</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {data.entries.map((e) => (
                <tr key={e.id}>
                  <td className="text-xs whitespace-nowrap">
                    {formatDateTime(e.created_at)}
                  </td>
                  <td className="text-sm">{e.user_email ?? "—"}</td>
                  <td className="text-sm">
                    {ACTION_LABEL[e.action] ?? e.action}
                  </td>
                  <td className="font-mono text-xs text-muted-foreground">
                    {e.entity_type ?? ""}
                    {e.entity_id ? ` ${e.entity_id.slice(0, 8)}` : ""}
                  </td>
                  <td className="max-w-md">
                    {e.details && Object.keys(e.details).length > 0 && (
                      <code className="font-mono text-xs break-all text-muted-foreground">
                        {JSON.stringify(
                          Object.fromEntries(
                            Object.entries(e.details).filter(
                              ([, v]) => v !== undefined && v !== null
                            )
                          )
                        )}
                      </code>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
          {data.entries.length >= limit && limit < 500 && (
            <div className="mt-3 flex justify-center">
              <Button variant="ghost" size="sm" onClick={() => setLimit(500)}>
                <PlusIcon /> Tampilkan lebih banyak
              </Button>
            </div>
          )}
        </>
      )}
    </Card>
  )
}

function WorkersTab() {
  const now = useNow()
  const { data, error } = useSWR<{ workers: Worker[] }>("/api/workers", {
    refreshInterval: 5000,
  })
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>Worker</CardTitle>
          <CardDescription>
            Proses backend yang menjalankan job. Jalankan beberapa backend
            (WORKER_ID berbeda) untuk menambah kapasitas; job yang worker-nya
            mati diambil alih otomatis.
          </CardDescription>
        </div>
      </CardHeader>
      {error && <Alert tone="danger">{error.message}</Alert>}
      {!data && !error && <Skeleton className="h-32" />}
      {data && (
        <DataTable>
          <thead>
            <tr>
              <th>Worker</th>
              <th>Host</th>
              <th>Slot</th>
              <th>Detak terakhir</th>
              <th>Mulai</th>
            </tr>
          </thead>
          <tbody>
            {data.workers.map((w) => {
              const alive = now - new Date(w.heartbeat_at).getTime() < 60_000
              return (
                <tr key={w.id}>
                  <td>
                    <span className="inline-flex items-center gap-2 font-mono text-xs">
                      <StatusDot
                        tone={alive ? "success" : "muted"}
                        pulse={alive && w.running > 0}
                      />
                      {w.id}
                    </span>
                  </td>
                  <td>
                    {w.hostname}
                    {w.pid ? (
                      <span className="text-xs text-muted-foreground">
                        {" "}
                        · pid {w.pid}
                      </span>
                    ) : null}
                  </td>
                  <td className="tabular" title="Job snapshot / slot snapshot · job CDC / slot CDC">
                    {w.running - w.running_cdc}/{w.slots} · CDC {w.running_cdc}/{w.cdc_slots}
                  </td>
                  <td className={cn("text-xs", !alive && "text-warning")}>
                    {formatRelative(w.heartbeat_at, now)}
                  </td>
                  <td className="text-xs">{formatDateTime(w.started_at)}</td>
                </tr>
              )
            })}
            {data.workers.length === 0 && (
              <tr>
                <td
                  colSpan={5}
                  className="py-6 text-center text-sm text-muted-foreground"
                >
                  Belum ada worker terdaftar.
                </td>
              </tr>
            )}
          </tbody>
        </DataTable>
      )}
    </Card>
  )
}

export default function SettingsPage() {
  const user = useUser()
  const isAdmin = user.role === "admin"
  const [tab, setTab] = React.useState<Tab>("profile")
  const items: { value: Tab; label: string }[] = [
    { value: "profile", label: "Profil" },
    ...(isAdmin
      ? [
          { value: "users" as Tab, label: "Pengguna" },
          { value: "notifications" as Tab, label: "Notifikasi & jadwal" },
          { value: "ai" as Tab, label: "AI" },
          { value: "audit" as Tab, label: "Audit log" },
        ]
      : []),
    { value: "workers", label: "Worker" },
  ]
  return (
    <>
      <PageHeader
        title="Pengaturan"
        description="Akun, pengguna, notifikasi, AI, audit, dan worker."
      />
      <Tabs value={tab} onChange={setTab} items={items} className="mb-5" />
      {tab === "profile" && <ProfileTab />}
      {tab === "users" && isAdmin && <UsersTab />}
      {tab === "notifications" && isAdmin && <NotificationsTab />}
      {tab === "ai" && isAdmin && <AiSettingsTab />}
      {tab === "audit" && isAdmin && <AuditTab />}
      {tab === "workers" && <WorkersTab />}
    </>
  )
}
