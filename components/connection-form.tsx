"use client"

import * as React from "react"
import { CheckCircle2Icon, PlugZapIcon, XCircleIcon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import type { Connection, DbType } from "@/lib/types"
import { DB_LABEL } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Dialog, DialogBody, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Checkbox, Field, Input, Select, Switch } from "@/components/ui/form"
import { Alert, Spinner } from "@/components/ui/misc"
import { DbIcon } from "@/components/db"

const DEFAULT_PORT: Record<DbType, number> = {
  postgresql: 5432,
  mysql: 3306,
  mongodb: 27017,
  oracle: 1521,
  sqlserver: 1433,
}

interface FormState {
  name: string
  type: DbType
  host: string
  port: string
  database: string
  username: string
  password: string
  clearPassword: boolean
  ssl: "disable" | "require" | "verify"
  schemas: string
  useUri: boolean
  uri: string
  authSource: string
  replicaSet: string
  directConnection: boolean
  sampleSize: string
  cdbService: string
  maxConcurrentJobs: string
  maxParallelReaders: string
  rowsPerSecond: string
}

function initialState(c?: Connection | null): FormState {
  return {
    name: c?.name ?? "",
    type: c?.type ?? "postgresql",
    host: c?.host ?? "localhost",
    port: c ? String(c.port) : "",
    database: c?.database ?? "",
    username: c?.username ?? "",
    password: "",
    clearPassword: false,
    ssl: c?.options.ssl ?? "disable",
    schemas: c?.options.schemas?.join(", ") ?? "",
    useUri: Boolean(c?.options.uri),
    uri: c?.options.uri ?? "",
    authSource: c?.options.authSource ?? "",
    replicaSet: c?.options.replicaSet ?? "",
    directConnection: c?.options.directConnection ?? false,
    sampleSize: c?.options.sampleSize ? String(c.options.sampleSize) : "",
    cdbService: c?.options.cdbService ?? "",
    maxConcurrentJobs: String(c?.maxConcurrentJobs ?? 2),
    maxParallelReaders: String(c?.maxParallelReaders ?? 4),
    rowsPerSecond: String(c?.rowsPerSecond ?? 0),
  }
}

/** Host part of a MongoDB URI (the API needs a host value even when a URI is used). */
function hostFromUri(uri: string) {
  const m = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/.exec(uri.trim())
  return m ? m[1].slice(0, 255) : ""
}

/** "PostgreSQL 16.15 on x86_64-redhat-linux-gnu, compiled by gcc ..." → "PostgreSQL 16.15"; the full text stays in the tooltip. */
function shortVersion(v: string) {
  return v.split(/ on |, compiled by |\n/)[0].trim() || v
}

function intOrUndefined(s: string) {
  if (s.trim() === "") return undefined
  const n = Number(s)
  return Number.isInteger(n) ? n : NaN
}

export function ConnectionFormDialog({
  open,
  onOpenChange,
  connection,
  onSaved,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  connection?: Connection | null
  onSaved: (c: Connection) => void
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      bare
      title={connection ? `Ubah koneksi ${connection.name}` : "Koneksi baru"}
      description="Koneksi dipakai bersama oleh semua pipeline dan job. Password disimpan terenkripsi."
    >
      <ConnectionFormBody
        key={connection?.id ?? "new"}
        connection={connection}
        onSaved={onSaved}
        onClose={() => onOpenChange(false)}
      />
    </Dialog>
  )
}

function ConnectionFormBody({
  connection,
  onSaved,
  onClose,
}: {
  connection?: Connection | null
  onSaved: (c: Connection) => void
  onClose: () => void
}) {
  const [f, setF] = React.useState<FormState>(() => initialState(connection))
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const [saveError, setSaveError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [testing, setTesting] = React.useState(false)
  // the result is shown above the form; on a phone the user is at the bottom next to the buttons, so bring it into view
  const resultRef = React.useRef<HTMLDivElement>(null)
  const [test, setTest] = React.useState<
    | { ok: true; version: string; latencyMs: number }
    // notRun: the app refused the request (rate limit, invalid data, no access), the database was not contacted
    | { ok: false; error: string; notRun?: boolean }
    | null
  >(null)
  React.useEffect(() => {
    if (test || saveError) resultRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" })
  }, [test, saveError])

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setF((s) => ({ ...s, [k]: v }))
    setTest(null)
  }

  const isMongo = f.type === "mongodb"
  const isOracle = f.type === "oracle"
  const isSqlServer = f.type === "sqlserver"
  const usingUri = isMongo && f.useUri

  const build = (): {
    body: Record<string, unknown> | null
    errs: Record<string, string>
  } => {
    const errs: Record<string, string> = {}
    if (!f.name.trim()) errs.name = "Nama koneksi wajib diisi"
    const host = usingUri ? hostFromUri(f.uri) : f.host.trim()
    if (usingUri) {
      if (!/^mongodb(\+srv)?:\/\//.test(f.uri.trim()))
        errs.uri = "URI harus diawali mongodb:// atau mongodb+srv://"
    } else if (!host) errs.host = "Host wajib diisi"
    const port = intOrUndefined(f.port)
    if (port !== undefined && (Number.isNaN(port) || port < 1 || port > 65535))
      errs.port = "Port 1–65535"
    if (!f.database.trim())
      errs.database = isOracle
        ? "Service name wajib diisi (mis. FREEPDB1 atau ORCLPDB1)"
        : "Nama database wajib diisi"
    const mcj = intOrUndefined(f.maxConcurrentJobs)
    if (mcj === undefined || Number.isNaN(mcj) || mcj < 1 || mcj > 100)
      errs.maxConcurrentJobs = "1–100"
    const mpr = intOrUndefined(f.maxParallelReaders)
    if (mpr === undefined || Number.isNaN(mpr) || mpr < 1 || mpr > 64)
      errs.maxParallelReaders = "1–64"
    const rps = intOrUndefined(f.rowsPerSecond)
    if (rps === undefined || Number.isNaN(rps) || rps < 0 || rps > 10_000_000)
      errs.rowsPerSecond = "0–10.000.000"
    const sample = intOrUndefined(f.sampleSize)
    if (
      isMongo &&
      sample !== undefined &&
      (Number.isNaN(sample) || sample < 10 || sample > 50000)
    )
      errs.sampleSize = "10–50.000"
    if (Object.keys(errs).length) return { body: null, errs }

    const options: Record<string, unknown> = { ssl: f.ssl }
    if (f.type === "postgresql" || isOracle || isSqlServer) {
      const schemas = f.schemas
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
      if (schemas.length) options.schemas = schemas
    }
    if (isOracle && f.cdbService.trim()) options.cdbService = f.cdbService.trim()
    if (isMongo) {
      if (usingUri) options.uri = f.uri.trim()
      if (f.authSource.trim()) options.authSource = f.authSource.trim()
      if (f.replicaSet.trim()) options.replicaSet = f.replicaSet.trim()
      if (f.directConnection) options.directConnection = true
      if (sample !== undefined) options.sampleSize = sample
    }
    const body: Record<string, unknown> = {
      name: f.name.trim(),
      type: f.type,
      host: host || "localhost",
      port: usingUri ? undefined : port,
      database: f.database.trim(),
      username: f.username.trim() || null,
      options,
      maxConcurrentJobs: mcj,
      maxParallelReaders: mpr,
      rowsPerSecond: rps,
    }
    if (f.password) body.password = f.password
    else if (!connection) body.password = null
    return { body, errs }
  }

  const runTest = async () => {
    const { body, errs } = build()
    setErrors(errs)
    if (!body) return
    setTesting(true)
    setTest(null)
    try {
      const payload = { ...body }
      if (connection) {
        payload.id = connection.id
        // empty password field while editing = keep the stored one (unless it is being cleared)
        if (!f.password) payload.password = f.clearPassword ? "" : null
      }
      const res = await api<
        | { ok: true; version: string; latencyMs: number }
        | { ok: false; error: string }
      >("/api/connections/test", { body: payload })
      setTest(res)
    } catch (err) {
      setTest({ ok: false, error: errorMessage(err), notRun: true })
    } finally {
      setTesting(false)
    }
  }

  const save = async () => {
    const { body, errs } = build()
    setErrors(errs)
    if (!body) return
    setBusy(true)
    setSaveError(null)
    try {
      const res = connection
        ? await api<{ connection: Connection }>(
            `/api/connections/${connection.id}`,
            {
              method: "PUT",
              body: { ...body, keepPassword: !f.clearPassword },
            }
          )
        : await api<{ connection: Connection }>("/api/connections", { body })
      onSaved(res.connection)
      onClose()
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <DialogBody>
        <div className="space-y-5">
          <div ref={resultRef} className="space-y-5 empty:hidden">
          {saveError && <Alert tone="danger">{saveError}</Alert>}
          {test &&
            (test.ok ? (
              <Alert tone="success" title="Koneksi berhasil">
                <span className="inline-flex items-center gap-1.5" title={test.version}>
                  <CheckCircle2Icon className="size-4 text-success" />{" "}
                  {shortVersion(test.version)} · {test.latencyMs} ms
                </span>
              </Alert>
            ) : (
              <Alert tone="danger" title={test.notRun ? "Tes koneksi tidak dijalankan" : "Koneksi gagal"}>
                <span className="inline-flex items-start gap-1.5 break-words">
                  <XCircleIcon className="mt-0.5 size-4 shrink-0 text-danger" />{" "}
                  {test.error}
                </span>
              </Alert>
            ))}
          </div>

          <div>
            <p className="mb-2 text-sm font-medium">Jenis database</p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {(Object.keys(DB_LABEL) as DbType[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => {
                    setF((s) => ({
                      ...s,
                      type: t,
                      port:
                        s.port && Number(s.port) !== DEFAULT_PORT[s.type]
                          ? s.port
                          : "",
                    }))
                    setTest(null)
                  }}
                  aria-pressed={f.type === t}
                  className={cn(
                    "flex items-center gap-2.5 rounded-2xl border p-3 text-left text-sm font-semibold transition-colors duration-150",
                    f.type === t
                      ? "border-primary bg-peach ring-2 ring-primary/25"
                      : "border-border bg-card hover:bg-accent"
                  )}
                >
                  <DbIcon type={t} size="sm" />
                  {DB_LABEL[t]}
                </button>
              ))}
            </div>
          </div>

          <Field
            label="Nama koneksi"
            htmlFor="c-name"
            error={errors.name}
            hint="Contoh: Postgres produksi, MySQL laporan"
          >
            <Input
              id="c-name"
              value={f.name}
              onChange={(e) => set("name", e.target.value)}
              aria-invalid={Boolean(errors.name)}
            />
          </Field>

          {isMongo && (
            <Switch
              checked={f.useUri}
              onCheckedChange={(v) => set("useUri", v)}
              label="Pakai connection string (URI) — misalnya mongodb+srv:// untuk cluster Atlas"
            />
          )}

          {usingUri ? (
            <Field
              label="Connection string"
              htmlFor="c-uri"
              error={errors.uri}
              hint="Username/password boleh di URI atau di kolom di bawah (password di kolom tetap terenkripsi)."
            >
              <Input
                id="c-uri"
                value={f.uri}
                onChange={(e) => set("uri", e.target.value)}
                placeholder="mongodb+srv://cluster0.example.net/?retryWrites=true"
                className="font-mono text-[13px]"
                aria-invalid={Boolean(errors.uri)}
              />
            </Field>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_8rem]">
              <Field label="Host" htmlFor="c-host" error={errors.host}>
                <Input
                  id="c-host"
                  value={f.host}
                  onChange={(e) => set("host", e.target.value)}
                  placeholder={
                    isSqlServer
                      ? "localhost atau server\\INSTANCE"
                      : "localhost"
                  }
                  aria-invalid={Boolean(errors.host)}
                />
              </Field>
              <Field label="Port" htmlFor="c-port" error={errors.port}>
                <Input
                  id="c-port"
                  inputMode="numeric"
                  value={f.port}
                  onChange={(e) =>
                    set("port", e.target.value.replace(/[^0-9]/g, ""))
                  }
                  placeholder={String(DEFAULT_PORT[f.type])}
                  aria-invalid={Boolean(errors.port)}
                />
              </Field>
            </div>
          )}

          <Field
            label={isOracle ? "Service name" : "Database"}
            htmlFor="c-db"
            error={errors.database}
            hint={
              isOracle
                ? "Service PDB tempat tabel berada, mis. FREEPDB1. Untuk database non-CDB isi service database."
                : isSqlServer
                  ? "Satu database per koneksi. Instance bernama: isi host sebagai server\\INSTANCE (port dari SQL Server Browser, port di atas diabaikan)."
                  : undefined
            }
          >
            <Input
              id="c-db"
              value={f.database}
              onChange={(e) => set("database", e.target.value)}
              aria-invalid={Boolean(errors.database)}
            />
          </Field>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Username" htmlFor="c-user">
              <Input
                id="c-user"
                value={f.username}
                onChange={(e) => set("username", e.target.value)}
                autoComplete="off"
              />
            </Field>
            <Field
              label="Password"
              htmlFor="c-pass"
              hint={
                connection?.hasPassword
                  ? f.clearPassword
                    ? "Password lama akan dihapus."
                    : "Kosongkan untuk tetap memakai password yang tersimpan."
                  : undefined
              }
            >
              <Input
                id="c-pass"
                type="password"
                value={f.password}
                onChange={(e) => set("password", e.target.value)}
                autoComplete="new-password"
                placeholder={connection?.hasPassword ? "••••••••" : ""}
                disabled={f.clearPassword}
              />
            </Field>
          </div>
          {connection?.hasPassword && (
            <Checkbox
              checked={f.clearPassword}
              onChange={(e) => set("clearPassword", e.target.checked)}
              label="Hapus password yang tersimpan (koneksi tanpa password)"
            />
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="TLS / SSL" htmlFor="c-ssl">
              <Select
                id="c-ssl"
                value={f.ssl}
                onChange={(e) => set("ssl", e.target.value as FormState["ssl"])}
              >
                <option value="disable">Tidak pakai TLS</option>
                <option value="require">
                  {isOracle
                    ? "Wajib TLS (cek CA, tanpa cek nama host)"
                    : isSqlServer
                      ? "Wajib TLS (trust server certificate, tanpa cek)"
                      : "Wajib TLS (tanpa cek sertifikat)"}
                </option>
                <option value="verify">
                  Wajib TLS + verifikasi sertifikat
                </option>
              </Select>
            </Field>
            {(f.type === "postgresql" || isOracle || isSqlServer) && (
              <Field
                label="Schema yang dibaca"
                htmlFor="c-schemas"
                hint="Pisahkan dengan koma. Kosong = semua schema non-sistem."
              >
                <Input
                  id="c-schemas"
                  value={f.schemas}
                  onChange={(e) => set("schemas", e.target.value)}
                  placeholder={
                    isOracle
                      ? "HR, SALES"
                      : isSqlServer
                        ? "dbo, sales"
                        : "public, sales"
                  }
                />
              </Field>
            )}
            {isOracle && (
              <Field
                label="Service CDB (untuk CDC)"
                htmlFor="c-cdb"
                hint="Service CDB$ROOT, mis. FREE atau ORCLCDB. LogMiner berjalan di root; user CDC harus user umum (C##…). Kosongkan bila database bukan CDB."
              >
                <Input
                  id="c-cdb"
                  value={f.cdbService}
                  onChange={(e) => set("cdbService", e.target.value)}
                  placeholder="FREE"
                />
              </Field>
            )}
            {isMongo && (
              <Field
                label="Sampel dokumen untuk skema"
                htmlFor="c-sample"
                error={errors.sampleSize}
                hint="Default 1.000 dokumen per koleksi."
              >
                <Input
                  id="c-sample"
                  inputMode="numeric"
                  value={f.sampleSize}
                  onChange={(e) =>
                    set("sampleSize", e.target.value.replace(/[^0-9]/g, ""))
                  }
                  placeholder="1000"
                />
              </Field>
            )}
          </div>

          {isMongo && !usingUri && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="authSource" htmlFor="c-auth" hint="Biasanya admin">
                <Input
                  id="c-auth"
                  value={f.authSource}
                  onChange={(e) => set("authSource", e.target.value)}
                  placeholder="admin"
                />
              </Field>
              <Field
                label="Replica set"
                htmlFor="c-rs"
                hint="Wajib untuk CDC (change streams)"
              >
                <Input
                  id="c-rs"
                  value={f.replicaSet}
                  onChange={(e) => set("replicaSet", e.target.value)}
                  placeholder="rs0"
                />
              </Field>
              <Checkbox
                checked={f.directConnection}
                onChange={(e) => set("directConnection", e.target.checked)}
                label="directConnection (hubungkan ke satu node saja)"
              />
            </div>
          )}

          <div className="rounded-2xl border border-border/70 bg-muted/40 p-4">
            <p className="text-sm font-semibold">Kuota & batas beban</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Melindungi database dari terlalu banyak job sekaligus. Job yang
              melebihi kuota menunggu di antrean.
            </p>
            <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Field
                label="Maks job bersamaan"
                htmlFor="c-mcj"
                error={errors.maxConcurrentJobs}
              >
                <Input
                  id="c-mcj"
                  inputMode="numeric"
                  value={f.maxConcurrentJobs}
                  onChange={(e) =>
                    set(
                      "maxConcurrentJobs",
                      e.target.value.replace(/[^0-9]/g, "")
                    )
                  }
                />
              </Field>
              <Field
                label="Maks pembaca paralel"
                htmlFor="c-mpr"
                error={errors.maxParallelReaders}
                hint="Per tabel"
              >
                <Input
                  id="c-mpr"
                  inputMode="numeric"
                  value={f.maxParallelReaders}
                  onChange={(e) =>
                    set(
                      "maxParallelReaders",
                      e.target.value.replace(/[^0-9]/g, "")
                    )
                  }
                />
              </Field>
              <Field
                label="Batas baris/detik"
                htmlFor="c-rps"
                error={errors.rowsPerSecond}
                hint="0 = tanpa batas"
              >
                <Input
                  id="c-rps"
                  inputMode="numeric"
                  value={f.rowsPerSecond}
                  onChange={(e) =>
                    set("rowsPerSecond", e.target.value.replace(/[^0-9]/g, ""))
                  }
                />
              </Field>
            </div>
          </div>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button
          variant="outline"
          onClick={runTest}
          disabled={testing || busy}
          className="mr-auto"
        >
          {testing ? <Spinner /> : <PlugZapIcon />}
          Tes koneksi
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Batal
        </Button>
        <Button variant="ink" onClick={save} disabled={busy}>
          {busy && <Spinner />}
          {connection ? "Simpan perubahan" : "Simpan koneksi"}
        </Button>
      </DialogFooter>
    </>
  )
}
