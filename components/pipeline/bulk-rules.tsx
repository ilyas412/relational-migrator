"use client"

// Aturan massal (docs/rancangan/aturan-massal.md): rename tables/columns, change types and mask columns by name pattern
// for every table at once. The rules only take effect after a preview of what they do; a value set for one table wins.
import * as React from "react"
import { PlusIcon, Trash2Icon } from "lucide-react"
import { api, errorMessage } from "@/lib/api"
import {
  CANONICAL_TYPES,
  type BulkRules,
  type PipelineDefinition,
  type RuleChange,
} from "@/lib/types"
import { Button } from "@/components/ui/button"
import { Dialog } from "@/components/ui/dialog"
import { Checkbox, Input, Select } from "@/components/ui/form"
import { Alert, Spinner } from "@/components/ui/misc"

export const EMPTY_RULES: BulkRules = {
  tableNames: [],
  columnNames: [],
  columnTypes: [],
  masks: [],
}
export const ruleCount = (r?: BulkRules) =>
  r
    ? r.tableNames.length +
      r.columnNames.length +
      r.columnTypes.length +
      r.masks.length
    : 0

const RENAME = {
  tables: "*",
  find: "",
  replace: "",
  regex: false,
  prefix: "",
  suffix: "",
}
const KIND_LABEL: Record<RuleChange["kind"], string> = {
  tableName: "Nama tabel",
  columnName: "Nama kolom",
  columnType: "Tipe",
  mask: "Masking",
}

interface Preview {
  changes: RuleChange[]
  errors: { table?: string; column?: string; message: string }[]
}

/** Remounted on every open (key in the editor), so it starts from the pipeline's current rules. */
export function BulkRulesDialog({
  open,
  onOpenChange,
  definition,
  sourceConnectionId,
  targetConnectionId,
  canEdit,
  onApply,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  definition: PipelineDefinition
  sourceConnectionId: string
  targetConnectionId: string
  canEdit: boolean
  onApply: (rules: BulkRules | undefined) => void
}) {
  const [rules, setRules] = React.useState<BulkRules>(
    definition.rules ?? EMPTY_RULES
  )
  const [preview, setPreview] = React.useState<Preview | null>(null)
  /** the rules the preview was made for: applying needs a preview of exactly these */
  const [previewed, setPreviewed] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const update = (fn: (r: BulkRules) => BulkRules) => setRules((r) => fn(r))
  const key = JSON.stringify(rules)
  const upToDate = previewed === key

  async function runPreview() {
    setBusy(true)
    setError(null)
    try {
      const r = await api<Preview>("/api/pipelines/rules-preview", {
        body: {
          sourceConnectionId,
          targetConnectionId,
          definition: { ...definition, rules },
        },
      })
      setPreview(r)
      setPreviewed(key)
    } catch (err) {
      setError(errorMessage(err))
      setPreview(null)
    } finally {
      setBusy(false)
    }
  }

  const applied = preview?.changes.filter((c) => !c.skipped) ?? []
  const skipped = preview?.changes.filter((c) => c.skipped) ?? []

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="xl"
      title="Aturan massal"
      description="Berlaku untuk semua tabel yang cocok, termasuk tabel yang ditambahkan nanti dan tabel baru saat CDC. Pola memakai * dan ? (tanpa beda huruf besar/kecil). Pengaturan yang diubah sendiri di satu tabel selalu menang."
      footer={
        <>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Tutup
          </Button>
          <Button variant="outline" onClick={runPreview} disabled={busy}>
            {busy && <Spinner />}
            Pratinjau
          </Button>
          {canEdit && (
            <Button
              variant="ink"
              disabled={!upToDate || (preview?.errors.length ?? 0) > 0}
              onClick={() => {
                onApply(ruleCount(rules) ? rules : undefined)
                onOpenChange(false)
              }}
            >
              Terapkan ke pipeline
            </Button>
          )}
        </>
      }
    >
      <fieldset disabled={!canEdit} className="space-y-6">
        <Section
          title="Ganti nama tabel target"
          onAdd={() =>
            update((r) => ({
              ...r,
              tableNames: [...r.tableNames, { ...RENAME }],
            }))
          }
        >
          {rules.tableNames.map((rule, i) => (
            <RuleRow
              key={i}
              onRemove={() =>
                update((r) => ({
                  ...r,
                  tableNames: r.tableNames.filter((_, j) => j !== i),
                }))
              }
            >
              <Small
                label="Tabel"
                value={rule.tables}
                onChange={(v) =>
                  update((r) => ({
                    ...r,
                    tableNames: r.tableNames.map((x, j) =>
                      j === i ? { ...x, tables: v } : x
                    ),
                  }))
                }
              />
              <RenameFields
                rule={rule}
                onChange={(patch) =>
                  update((r) => ({
                    ...r,
                    tableNames: r.tableNames.map((x, j) =>
                      j === i ? { ...x, ...patch } : x
                    ),
                  }))
                }
              />
            </RuleRow>
          ))}
        </Section>

        <Section
          title="Ganti nama kolom target"
          onAdd={() =>
            update((r) => ({
              ...r,
              columnNames: [...r.columnNames, { ...RENAME, columns: "*" }],
            }))
          }
        >
          {rules.columnNames.map((rule, i) => {
            const set = (patch: Partial<typeof rule>) =>
              update((r) => ({
                ...r,
                columnNames: r.columnNames.map((x, j) =>
                  j === i ? { ...x, ...patch } : x
                ),
              }))
            return (
              <RuleRow
                key={i}
                onRemove={() =>
                  update((r) => ({
                    ...r,
                    columnNames: r.columnNames.filter((_, j) => j !== i),
                  }))
                }
              >
                <Small
                  label="Tabel"
                  value={rule.tables}
                  onChange={(v) => set({ tables: v })}
                />
                <Small
                  label="Kolom"
                  value={rule.columns}
                  onChange={(v) => set({ columns: v })}
                />
                <RenameFields rule={rule} onChange={set} />
              </RuleRow>
            )
          })}
        </Section>

        <Section
          title="Ganti tipe kolom"
          onAdd={() =>
            update((r) => ({
              ...r,
              columnTypes: [
                ...r.columnTypes,
                { tables: "*", columns: "*", sourceType: "", type: "text" },
              ],
            }))
          }
        >
          {rules.columnTypes.map((rule, i) => {
            const set = (patch: Partial<typeof rule>) =>
              update((r) => ({
                ...r,
                columnTypes: r.columnTypes.map((x, j) =>
                  j === i ? { ...x, ...patch } : x
                ),
              }))
            return (
              <RuleRow
                key={i}
                onRemove={() =>
                  update((r) => ({
                    ...r,
                    columnTypes: r.columnTypes.filter((_, j) => j !== i),
                  }))
                }
              >
                <Small
                  label="Tabel"
                  value={rule.tables}
                  onChange={(v) => set({ tables: v })}
                />
                <Small
                  label="Kolom"
                  value={rule.columns}
                  onChange={(v) => set({ columns: v })}
                />
                <Small
                  label="Tipe asal (opsional)"
                  placeholder="varchar*"
                  value={rule.sourceType ?? ""}
                  onChange={(v) => set({ sourceType: v || undefined })}
                />
                <label className="grid gap-1 text-xs text-muted-foreground">
                  Tipe target
                  <Select
                    value={rule.type}
                    onChange={(e) => set({ type: e.target.value })}
                  >
                    {CANONICAL_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </Select>
                </label>
                <Small
                  label="Tipe native (opsional)"
                  placeholder="varchar(80)"
                  value={rule.nativeType ?? ""}
                  onChange={(v) => set({ nativeType: v || undefined })}
                />
              </RuleRow>
            )
          })}
        </Section>

        <Section
          title="Masking berdasarkan nama kolom"
          onAdd={() =>
            update((r) => ({
              ...r,
              masks: [
                ...r.masks,
                {
                  tables: "*",
                  columns: "*email*",
                  mode: "partial",
                  keepStart: 0,
                  keepEnd: 4,
                  maskChar: "*",
                },
              ],
            }))
          }
        >
          {rules.masks.map((rule, i) => {
            const set = (patch: Partial<typeof rule>) =>
              update((r) => ({
                ...r,
                masks: r.masks.map((x, j) =>
                  j === i ? { ...x, ...patch } : x
                ),
              }))
            return (
              <RuleRow
                key={i}
                onRemove={() =>
                  update((r) => ({
                    ...r,
                    masks: r.masks.filter((_, j) => j !== i),
                  }))
                }
              >
                <Small
                  label="Tabel"
                  value={rule.tables}
                  onChange={(v) => set({ tables: v })}
                />
                <Small
                  label="Kolom"
                  value={rule.columns}
                  onChange={(v) => set({ columns: v })}
                />
                <label className="grid gap-1 text-xs text-muted-foreground">
                  Cara
                  <Select
                    value={rule.mode}
                    onChange={(e) =>
                      set({ mode: e.target.value as typeof rule.mode })
                    }
                  >
                    <option value="partial">Sebagian</option>
                    <option value="full">Penuh</option>
                    <option value="email">Email</option>
                    <option value="hash">Hash SHA-256</option>
                    <option value="null">Dikosongkan</option>
                  </Select>
                </label>
                {rule.mode === "partial" && (
                  <>
                    <Small
                      label="Sisakan awal"
                      value={String(rule.keepStart)}
                      onChange={(v) =>
                        set({
                          keepStart: Math.min(
                            64,
                            Number(v.replace(/\D/g, "")) || 0
                          ),
                        })
                      }
                    />
                    <Small
                      label="Sisakan akhir"
                      value={String(rule.keepEnd)}
                      onChange={(v) =>
                        set({
                          keepEnd: Math.min(
                            64,
                            Number(v.replace(/\D/g, "")) || 0
                          ),
                        })
                      }
                    />
                  </>
                )}
              </RuleRow>
            )
          })}
        </Section>
      </fieldset>

      <div className="mt-6 space-y-3">
        {error && (
          <Alert tone="danger" title="Pratinjau gagal">
            {error}
          </Alert>
        )}
        {!preview && !error && (
          <p className="text-sm text-muted-foreground">
            Klik <b>Pratinjau</b> untuk melihat hasil aturan pada setiap tabel
            sebelum diterapkan.
          </p>
        )}
        {preview && !upToDate && (
          <Alert tone="warning" title="Aturan berubah sesudah pratinjau">
            Klik Pratinjau lagi sebelum menerapkan.
          </Alert>
        )}
        {preview && preview.errors.length > 0 && (
          <Alert tone="danger" title="Hasil aturan tidak valid">
            <ul className="list-disc pl-5">
              {preview.errors.slice(0, 10).map((e, i) => (
                <li key={i}>
                  {[e.table, e.column].filter(Boolean).join(".")}
                  {e.table || e.column ? ": " : ""}
                  {e.message}
                </li>
              ))}
            </ul>
          </Alert>
        )}
        {preview && (
          <div className="overflow-x-auto rounded-2xl border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">Tabel</th>
                  <th className="px-3 py-2">Aturan</th>
                  <th className="px-3 py-2">Kolom</th>
                  <th className="px-3 py-2">Sebelum</th>
                  <th className="px-3 py-2">Sesudah</th>
                </tr>
              </thead>
              <tbody>
                {[...applied, ...skipped].map((c, i) => (
                  <tr
                    key={i}
                    className={c.skipped ? "text-muted-foreground" : undefined}
                  >
                    <td className="px-3 py-1.5 font-mono text-xs">{c.table}</td>
                    <td className="px-3 py-1.5">{KIND_LABEL[c.kind]}</td>
                    <td className="px-3 py-1.5 font-mono text-xs">
                      {c.column ?? "–"}
                    </td>
                    <td className="px-3 py-1.5 font-mono text-xs">
                      {c.before}
                    </td>
                    <td className="px-3 py-1.5 font-mono text-xs">
                      {c.skipped ? (
                        <span>tidak diterapkan: {c.skipped}</span>
                      ) : (
                        c.after
                      )}
                    </td>
                  </tr>
                ))}
                {!preview.changes.length && (
                  <tr>
                    <td colSpan={5} className="px-3 py-3 text-muted-foreground">
                      Tidak ada tabel atau kolom yang cocok dengan aturan.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Dialog>
  )
}

function Section({
  title,
  onAdd,
  children,
}: {
  title: string
  onAdd: () => void
  children: React.ReactNode
}) {
  return (
    <section>
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-semibold">{title}</h3>
        <Button variant="ghost" size="sm" onClick={onAdd}>
          <PlusIcon /> Aturan
        </Button>
      </div>
      <div className="space-y-2">{children}</div>
    </section>
  )
}

function RuleRow({
  onRemove,
  children,
}: {
  onRemove: () => void
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-wrap items-end gap-2 rounded-2xl border p-3">
      {children}
      <Button
        variant="ghost"
        size="sm"
        onClick={onRemove}
        aria-label="Hapus aturan"
      >
        <Trash2Icon className="text-danger" />
      </Button>
    </div>
  )
}

function Small({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string
  value: string
  onChange: (v: string) => void
  placeholder?: string
}) {
  return (
    <label className="grid w-36 gap-1 text-xs text-muted-foreground">
      {label}
      <Input
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="font-mono text-[13px]"
      />
    </label>
  )
}

function RenameFields({
  rule,
  onChange,
}: {
  rule: {
    find: string
    replace: string
    regex: boolean
    prefix: string
    suffix: string
  }
  onChange: (patch: Partial<typeof rule>) => void
}) {
  return (
    <>
      <Small
        label="Cari"
        value={rule.find}
        onChange={(v) => onChange({ find: v })}
      />
      <Small
        label="Ganti dengan"
        value={rule.replace}
        onChange={(v) => onChange({ replace: v })}
      />
      <Checkbox
        label="Regex"
        checked={rule.regex}
        onChange={(e) => onChange({ regex: e.target.checked })}
      />
      <Small
        label="Awalan"
        value={rule.prefix}
        onChange={(v) => onChange({ prefix: v })}
      />
      <Small
        label="Akhiran"
        value={rule.suffix}
        onChange={(v) => onChange({ suffix: v })}
      />
    </>
  )
}
