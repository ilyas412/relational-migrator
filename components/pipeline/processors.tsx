"use client"

import * as React from "react"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  DatabaseIcon,
  HelpCircleIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
  ArrowRightLeftIcon,
  TargetIcon,
} from "lucide-react"
import {
  CANONICAL_TYPES,
  type CanonicalType,
  type ProcessorConfig,
  type ProcessorKind,
} from "@/lib/types"
import { TYPE_LABEL, formatNumber } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import {
  Checkbox,
  Field,
  Input,
  Select,
  Switch,
  Textarea,
} from "@/components/ui/form"
import { Dialog } from "@/components/ui/dialog"
import {
  EXPRESSION_HELP,
  PROCESSOR_META,
  PROCESSOR_ORDER,
  defaultProcessor,
  processorProblems,
  processorSummary,
} from "./processor-meta"

function FieldInput({
  value,
  onChange,
  fields,
  id,
  placeholder,
}: {
  value: string
  onChange: (v: string) => void
  fields: string[]
  id: string
  placeholder?: string
}) {
  return (
    <>
      <Input
        id={id}
        list={`${id}-list`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder ?? "nama_field"}
        className="font-mono text-[13px]"
        autoComplete="off"
      />
      <datalist id={`${id}-list`}>
        {fields.map((f) => (
          <option key={f} value={f} />
        ))}
      </datalist>
    </>
  )
}

export function ExpressionHelp() {
  const [open, setOpen] = React.useState(false)
  return (
    <div className="text-xs">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
      >
        <HelpCircleIcon className="size-3.5" />
        {open ? "Sembunyikan bantuan ekspresi" : "Bantuan ekspresi"}
      </button>
      {open && (
        <div className="mt-2 space-y-2 rounded-xl border border-border/70 bg-muted/50 p-3 text-muted-foreground">
          <p>
            <span className="font-semibold text-foreground">Operator:</span>{" "}
            <code className="font-mono">{EXPRESSION_HELP.operators}</code>
          </p>
          <p>
            <span className="font-semibold text-foreground">Fungsi:</span>{" "}
            <code className="font-mono leading-relaxed">
              {EXPRESSION_HELP.functions.join(" · ")}
            </code>
          </p>
          <p>
            <span className="font-semibold text-foreground">Contoh:</span>{" "}
            {EXPRESSION_HELP.examples.map((e) => (
              <code
                key={e}
                className="mr-2 inline-block rounded bg-card px-1.5 py-0.5 font-mono text-foreground"
              >
                {e}
              </code>
            ))}
          </p>
          <p>
            Teks pakai tanda kutip &apos;…&apos;. Field bertingkat pakai titik
            (address.city). Nama dengan spasi pakai backtick.
          </p>
        </div>
      )}
    </div>
  )
}

function ProcessorForm({
  p,
  onChange,
  fields,
  disabled,
}: {
  p: ProcessorConfig
  onChange: (p: ProcessorConfig) => void
  fields: string[]
  disabled: boolean
}) {
  const id = `proc-${p.id}`
  const up = (patch: Partial<ProcessorConfig>) => onChange({ ...p, ...patch })
  return (
    <fieldset disabled={disabled} className="space-y-4">
      <Field
        label="Label (opsional)"
        htmlFor={`${id}-label`}
        hint="Nama yang tampil di metrik job."
      >
        <Input
          id={`${id}-label`}
          value={p.label ?? ""}
          onChange={(e) => up({ label: e.target.value || undefined })}
          placeholder={PROCESSOR_META[p.kind].label}
          maxLength={100}
        />
      </Field>

      {(p.kind === "set" ||
        p.kind === "default" ||
        p.kind === "mask" ||
        p.kind === "replace" ||
        p.kind === "convert" ||
        p.kind === "lookup" ||
        p.kind === "flatten" ||
        p.kind === "parseJson") && (
        <Field
          label={
            p.kind === "set" ? "Field yang diisi (baru atau yang ada)" : "Field"
          }
          htmlFor={`${id}-field`}
        >
          <FieldInput
            id={`${id}-field`}
            value={p.field ?? ""}
            onChange={(v) => up({ field: v })}
            fields={fields}
          />
        </Field>
      )}

      {(p.kind === "filter" || p.kind === "set" || p.kind === "default") && (
        <Field
          label={
            p.kind === "filter"
              ? "Baris diteruskan jika"
              : p.kind === "default"
                ? "Nilai default (ekspresi)"
                : "Ekspresi"
          }
          htmlFor={`${id}-expr`}
        >
          <Textarea
            id={`${id}-expr`}
            value={p.expression ?? ""}
            onChange={(e) => up({ expression: e.target.value })}
            className="min-h-16 font-mono text-[13px]"
            placeholder={
              p.kind === "filter"
                ? "status == 'active'"
                : p.kind === "default"
                  ? "'tidak diketahui'"
                  : "concat(first_name, ' ', last_name)"
            }
            spellCheck={false}
          />
          <div className="mt-1.5">
            <ExpressionHelp />
          </div>
        </Field>
      )}

      {p.kind === "rename" && (
        <div className="space-y-2">
          {(p.renames ?? []).map((r, i) => (
            <div key={i} className="flex items-center gap-2">
              <FieldInput
                id={`${id}-from-${i}`}
                value={r.from}
                onChange={(v) =>
                  up({
                    renames: p.renames!.map((x, j) =>
                      j === i ? { ...x, from: v } : x
                    ),
                  })
                }
                fields={fields}
                placeholder="nama lama"
              />
              <ArrowRightLeftIcon className="size-4 shrink-0 text-muted-foreground" />
              <Input
                value={r.to}
                onChange={(e) =>
                  up({
                    renames: p.renames!.map((x, j) =>
                      j === i ? { ...x, to: e.target.value } : x
                    ),
                  })
                }
                placeholder="nama baru"
                className="font-mono text-[13px]"
                aria-label="Nama baru"
              />
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Hapus baris"
                onClick={() =>
                  up({ renames: p.renames!.filter((_, j) => j !== i) })
                }
                disabled={(p.renames?.length ?? 0) <= 1}
              >
                <XIcon />
              </Button>
            </div>
          ))}
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              up({ renames: [...(p.renames ?? []), { from: "", to: "" }] })
            }
          >
            <PlusIcon /> Tambah
          </Button>
        </div>
      )}

      {p.kind === "remove" && (
        <div>
          <p className="mb-2 text-sm font-medium">Field yang dibuang</p>
          <div className="flex flex-wrap gap-2">
            {fields.map((f) => (
              <label
                key={f}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 font-mono text-xs",
                  p.fields?.includes(f)
                    ? "border-danger/50 bg-[color-mix(in_oklab,var(--danger),transparent_88%)] text-danger"
                    : "border-border hover:bg-accent"
                )}
              >
                <input
                  type="checkbox"
                  className="sr-only"
                  checked={p.fields?.includes(f) ?? false}
                  onChange={(e) =>
                    up({
                      fields: e.target.checked
                        ? [...(p.fields ?? []), f]
                        : (p.fields ?? []).filter((x) => x !== f),
                    })
                  }
                />
                {f}
              </label>
            ))}
          </div>
          {fields.length === 0 && (
            <p className="text-sm text-muted-foreground">
              Tidak ada field yang tersedia.
            </p>
          )}
        </div>
      )}

      {p.kind === "mask" && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Cara masking" htmlFor={`${id}-mode`}>
            <Select
              id={`${id}-mode`}
              value={p.mode ?? "partial"}
              onChange={(e) =>
                up({ mode: e.target.value as ProcessorConfig["mode"] })
              }
            >
              <option value="partial">Sebagian (sisakan awal/akhir)</option>
              <option value="full">Penuh</option>
              <option value="email">Email (b****@domain.com)</option>
              <option value="hash">Hash SHA-256</option>
              <option value="null">Dikosongkan (null)</option>
            </Select>
          </Field>
          {(p.mode === "partial" ||
            p.mode === "full" ||
            p.mode === "email" ||
            !p.mode) && (
            <Field label="Karakter" htmlFor={`${id}-char`}>
              <Input
                id={`${id}-char`}
                value={p.maskChar ?? "*"}
                maxLength={1}
                onChange={(e) => up({ maskChar: e.target.value })}
              />
            </Field>
          )}
          {(p.mode === "partial" || !p.mode) && (
            <>
              <Field label="Sisakan di awal" htmlFor={`${id}-ks`}>
                <Input
                  id={`${id}-ks`}
                  inputMode="numeric"
                  value={String(p.keepStart ?? 0)}
                  onChange={(e) =>
                    up({
                      keepStart: Math.min(
                        64,
                        Number(e.target.value.replace(/\D/g, "") || 0)
                      ),
                    })
                  }
                />
              </Field>
              <Field label="Sisakan di akhir" htmlFor={`${id}-ke`}>
                <Input
                  id={`${id}-ke`}
                  inputMode="numeric"
                  value={String(p.keepEnd ?? 4)}
                  onChange={(e) =>
                    up({
                      keepEnd: Math.min(
                        64,
                        Number(e.target.value.replace(/\D/g, "") || 0)
                      ),
                    })
                  }
                />
              </Field>
            </>
          )}
        </div>
      )}

      {p.kind === "replace" && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Cari" htmlFor={`${id}-find`}>
              <Input
                id={`${id}-find`}
                value={p.find ?? ""}
                onChange={(e) => up({ find: e.target.value })}
                className="font-mono text-[13px]"
              />
            </Field>
            <Field
              label="Ganti dengan"
              htmlFor={`${id}-rep`}
              hint={
                p.regex ? "Bisa memakai $1, $2 untuk grup regex." : undefined
              }
            >
              <Input
                id={`${id}-rep`}
                value={p.replacement ?? ""}
                onChange={(e) => up({ replacement: e.target.value })}
                className="font-mono text-[13px]"
              />
            </Field>
          </div>
          <div className="flex flex-wrap gap-5">
            <Checkbox
              checked={p.regex ?? false}
              onChange={(e) => up({ regex: e.target.checked })}
              label="Regex"
            />
            <Checkbox
              checked={p.ignoreCase ?? false}
              onChange={(e) => up({ ignoreCase: e.target.checked })}
              label="Abaikan huruf besar/kecil"
            />
          </div>
        </>
      )}

      {p.kind === "convert" && (
        <Field
          label="Ubah ke tipe"
          htmlFor={`${id}-to`}
          hint="Nilai yang tidak bisa dikonversi membuat baris masuk daftar Baris gagal."
        >
          <Select
            id={`${id}-to`}
            value={p.to ?? "text"}
            onChange={(e) => up({ to: e.target.value as CanonicalType })}
          >
            {CANONICAL_TYPES.map((t) => (
              <option key={t} value={t}>
                {t} — {TYPE_LABEL[t]}
              </option>
            ))}
          </Select>
        </Field>
      )}

      {(p.kind === "lookup" || p.kind === "parseJson") && (
        <Field
          label="Simpan hasil ke field (opsional)"
          htmlFor={`${id}-tf`}
          hint="Kosong = menimpa field asal."
        >
          <Input
            id={`${id}-tf`}
            value={p.targetField ?? ""}
            onChange={(e) => up({ targetField: e.target.value || undefined })}
            className="font-mono text-[13px]"
            placeholder="field_baru"
          />
        </Field>
      )}

      {p.kind === "lookup" && (
        <>
          <div>
            <p className="mb-2 text-sm font-medium">Pasangan nilai</p>
            <div className="space-y-2">
              {(p.entries ?? []).map((en, i) => (
                <div key={i} className="flex items-center gap-2">
                  <Input
                    value={en.key}
                    onChange={(e) =>
                      up({
                        entries: p.entries!.map((x, j) =>
                          j === i ? { ...x, key: e.target.value } : x
                        ),
                      })
                    }
                    placeholder="nilai asal"
                    aria-label="Nilai asal"
                  />
                  <span className="text-muted-foreground">→</span>
                  <Input
                    value={en.value}
                    onChange={(e) =>
                      up({
                        entries: p.entries!.map((x, j) =>
                          j === i ? { ...x, value: e.target.value } : x
                        ),
                      })
                    }
                    placeholder="nilai baru"
                    aria-label="Nilai baru"
                  />
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Hapus"
                    onClick={() =>
                      up({ entries: p.entries!.filter((_, j) => j !== i) })
                    }
                    disabled={(p.entries?.length ?? 0) <= 1}
                  >
                    <XIcon />
                  </Button>
                </div>
              ))}
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="mt-2"
              onClick={() =>
                up({ entries: [...(p.entries ?? []), { key: "", value: "" }] })
              }
            >
              <PlusIcon /> Tambah pasangan
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Jika tidak ada di daftar" htmlFor={`${id}-fb`}>
              <Select
                id={`${id}-fb`}
                value={p.fallback ?? "keep"}
                onChange={(e) =>
                  up({
                    fallback: e.target.value as ProcessorConfig["fallback"],
                  })
                }
              >
                <option value="keep">Biarkan nilai asal</option>
                <option value="null">Jadikan null</option>
                <option value="value">Pakai nilai tertentu</option>
              </Select>
            </Field>
            {p.fallback === "value" && (
              <Field label="Nilai pengganti" htmlFor={`${id}-fbv`}>
                <Input
                  id={`${id}-fbv`}
                  value={p.fallbackValue ?? ""}
                  onChange={(e) => up({ fallbackValue: e.target.value })}
                />
              </Field>
            )}
          </div>
        </>
      )}

      {p.kind === "flatten" && (
        <div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-2">
          <Field label="Pemisah" htmlFor={`${id}-sep`}>
            <Input
              id={`${id}-sep`}
              value={p.separator ?? "_"}
              maxLength={5}
              onChange={(e) => up({ separator: e.target.value })}
            />
          </Field>
          <Checkbox
            checked={p.removeOriginal ?? true}
            onChange={(e) => up({ removeOriginal: e.target.checked })}
            label="Buang objek aslinya"
          />
        </div>
      )}
    </fieldset>
  )
}

export function ProcessorAddMenu({
  open,
  onOpenChange,
  onPick,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  onPick: (k: ProcessorKind) => void
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Tambah processor"
      description="Processor dijalankan berurutan untuk setiap baris, sebelum pemetaan kolom."
      size="lg"
    >
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {PROCESSOR_ORDER.map((k) => {
          const m = PROCESSOR_META[k]
          return (
            <button
              key={k}
              type="button"
              onClick={() => {
                onPick(k)
                onOpenChange(false)
              }}
              className="flex items-start gap-3 rounded-2xl border border-border p-3 text-left transition-colors duration-150 hover:border-primary/40 hover:bg-peach/60"
            >
              <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-[0.8rem] bg-highlight text-highlight-foreground">
                <m.icon className="size-4.5" />
              </span>
              <span>
                <span className="block text-sm font-semibold">{m.label}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {m.description}
                </span>
              </span>
            </button>
          )
        })}
      </div>
    </Dialog>
  )
}

function Connector({
  disabled,
  onAdd,
}: {
  disabled: boolean
  onAdd: () => void
}) {
  return (
    <div className="relative flex h-10 items-center justify-center">
      <div className="absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 rounded-full bg-border" />
      {!disabled && (
        <button
          type="button"
          onClick={onAdd}
          className="relative z-[1] inline-flex size-7 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-clay transition-colors duration-150 hover:border-primary hover:text-primary"
          aria-label="Sisipkan processor di sini"
          title="Sisipkan processor"
        >
          <PlusIcon className="size-4" />
        </button>
      )}
    </div>
  )
}

/** Vertical flow: source → processors → mapping → target. */
export function ProcessorCanvas({
  processors,
  onChange,
  fields,
  sourceLabel,
  sourceRows,
  targetLabel,
  mappedColumns,
  disabled,
  onProcessorAdded,
}: {
  processors: ProcessorConfig[]
  onChange: (p: ProcessorConfig[]) => void
  /** fields available before the first processor */
  fields: string[]
  sourceLabel: string
  sourceRows: number
  targetLabel: string
  mappedColumns: number
  disabled: boolean
  onProcessorAdded?: (p: ProcessorConfig) => void
}) {
  const [open, setOpen] = React.useState<string | null>(null)
  const [adding, setAdding] = React.useState<number | null>(null)

  const insert = (kind: ProcessorKind) => {
    const p = defaultProcessor(kind, processors)
    const at = adding ?? processors.length
    onChange([...processors.slice(0, at), p, ...processors.slice(at)])
    setOpen(p.id)
    onProcessorAdded?.(p)
  }
  const move = (i: number, d: -1 | 1) => {
    const j = i + d
    if (j < 0 || j >= processors.length) return
    const next = [...processors]
    ;[next[i], next[j]] = [next[j], next[i]]
    onChange(next)
  }

  // fields available at each step (source fields + fields written earlier)
  const fieldsAt = (i: number) => {
    const set = new Set(fields)
    for (const p of processors.slice(0, i)) {
      if (p.enabled === false) continue
      if ((p.kind === "set" || p.kind === "default") && p.field)
        set.add(p.field)
      if (p.kind === "rename")
        p.renames?.forEach((r) => {
          if (r.from) set.delete(r.from)
          if (r.to) set.add(r.to)
        })
      if (p.kind === "remove") p.fields?.forEach((f) => set.delete(f))
      if ((p.kind === "lookup" || p.kind === "parseJson") && p.targetField)
        set.add(p.targetField)
    }
    return [...set]
  }

  return (
    <div className="mx-auto max-w-2xl">
      <div className="flex items-center gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--sky),black_8%)] bg-sky p-3.5 text-sky-foreground">
        <span className="inline-flex size-9 items-center justify-center rounded-[0.8rem] bg-card/70">
          <DatabaseIcon className="size-4.5" />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-semibold">Sumber</p>
          <p className="truncate text-xs opacity-80">
            {sourceLabel} · ~{formatNumber(sourceRows)} baris · {fields.length}{" "}
            field
          </p>
        </div>
      </div>
      <Connector disabled={disabled} onAdd={() => setAdding(0)} />
      {processors.map((p, i) => {
        const m = PROCESSOR_META[p.kind]
        const problems = processorProblems(p)
        const expanded = open === p.id
        return (
          <React.Fragment key={p.id}>
            <div
              className={cn(
                "rounded-2xl border bg-card shadow-clay transition-opacity duration-150",
                problems.length
                  ? "border-[color-mix(in_oklab,var(--danger),transparent_55%)]"
                  : "border-border",
                p.enabled === false && "opacity-60"
              )}
            >
              <div className="flex items-center gap-3 p-3">
                <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-[0.8rem] bg-highlight text-highlight-foreground">
                  <m.icon className="size-4.5" />
                </span>
                <button
                  type="button"
                  className="min-w-0 flex-1 text-left"
                  onClick={() => setOpen(expanded ? null : p.id)}
                  aria-expanded={expanded}
                >
                  <p className="truncate text-sm font-semibold">
                    {p.label || m.label}
                    {p.enabled === false && (
                      <span className="ml-2 text-xs font-medium text-muted-foreground">
                        (nonaktif)
                      </span>
                    )}
                  </p>
                  <p className="truncate font-mono text-xs text-muted-foreground">
                    {processorSummary(p)}
                  </p>
                </button>
                <div className="flex shrink-0 items-center gap-0.5">
                  {!disabled && (
                    <>
                      <Switch
                        checked={p.enabled !== false}
                        aria-label={`Aktifkan processor ${p.label || m.label}`}
                        onCheckedChange={(v) =>
                          onChange(
                            processors.map((x) =>
                              x.id === p.id ? { ...x, enabled: v } : x
                            )
                          )
                        }
                      />
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Naikkan"
                        onClick={() => move(i, -1)}
                        disabled={i === 0}
                      >
                        <ArrowUpIcon />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Turunkan"
                        onClick={() => move(i, 1)}
                        disabled={i === processors.length - 1}
                      >
                        <ArrowDownIcon />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Hapus processor"
                        onClick={() =>
                          onChange(processors.filter((x) => x.id !== p.id))
                        }
                      >
                        <Trash2Icon className="text-danger" />
                      </Button>
                    </>
                  )}
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={expanded ? "Tutup" : "Buka"}
                    onClick={() => setOpen(expanded ? null : p.id)}
                  >
                    <ChevronDownIcon
                      className={cn(
                        "transition-transform duration-150",
                        expanded && "rotate-180"
                      )}
                    />
                  </Button>
                </div>
              </div>
              {problems.length > 0 && (
                <p className="border-t border-border/60 px-4 py-2 text-xs font-medium text-danger">
                  {problems.join(" · ")}
                </p>
              )}
              {expanded && (
                <div className="border-t border-border/60 p-4">
                  <p className="mb-4 text-xs text-muted-foreground">
                    {m.description}
                  </p>
                  <ProcessorForm
                    p={p}
                    fields={fieldsAt(i)}
                    disabled={disabled}
                    onChange={(np) =>
                      onChange(processors.map((x) => (x.id === p.id ? np : x)))
                    }
                  />
                </div>
              )}
            </div>
            <Connector disabled={disabled} onAdd={() => setAdding(i + 1)} />
          </React.Fragment>
        )
      })}
      {processors.length === 0 && (
        <p className="-mt-1 mb-2 text-center text-xs text-muted-foreground">
          Belum ada processor — data diteruskan apa adanya. Klik + untuk
          menambah.
        </p>
      )}
      <div className="flex items-center gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--cream),black_8%)] bg-cream p-3.5 text-cream-foreground">
        <span className="inline-flex size-9 items-center justify-center rounded-[0.8rem] bg-card/70">
          <ArrowRightLeftIcon className="size-4.5" />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-semibold">Pemetaan kolom</p>
          <p className="truncate text-xs opacity-80">
            {mappedColumns} kolom dibawa ke target (atur di tab Pemetaan)
          </p>
        </div>
      </div>
      <div className="relative h-8">
        <div className="absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 rounded-full bg-border" />
      </div>
      <div className="flex items-center gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--sage),black_8%)] bg-sage p-3.5 text-sage-foreground">
        <span className="inline-flex size-9 items-center justify-center rounded-[0.8rem] bg-card/70">
          <TargetIcon className="size-4.5" />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-semibold">Target</p>
          <p className="truncate text-xs opacity-80">{targetLabel}</p>
        </div>
      </div>
      <ProcessorAddMenu
        open={adding !== null}
        onOpenChange={(o) => !o && setAdding(null)}
        onPick={insert}
      />
    </div>
  )
}
