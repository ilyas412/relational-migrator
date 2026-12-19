"use client"

import * as React from "react"
import {
  ArrowRightIcon,
  KeyRoundIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react"
import {
  CANONICAL_TYPES,
  type CanonicalType,
  type ColumnDef,
  type ColumnMapping,
  type DbType,
  type TableMapping,
  type TableSchema,
} from "@/lib/types"
import { TYPE_LABEL } from "@/lib/format"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Checkbox, Field, Input, Select, Switch } from "@/components/ui/form"
import { Alert, DataTable } from "@/components/ui/misc"

/** Finds a (possibly dotted) column path in a table schema. */
export function findColumn(
  table: TableSchema,
  path: string
): ColumnDef | undefined {
  const parts = path.split(".")
  let cols: ColumnDef[] | undefined = table.columns
  let found: ColumnDef | undefined
  for (const part of parts) {
    found = cols?.find((c) => c.name === part)
    if (!found) return undefined
    cols = found.children
  }
  return found
}

/** All leaf + object paths of a table (MongoDB documents are nested). */
export function columnPaths(
  cols: ColumnDef[],
  prefix = "",
  depth = 0
): string[] {
  const out: string[] = []
  for (const c of cols) {
    const path = prefix ? `${prefix}.${c.name}` : c.name
    out.push(path)
    if (c.children?.length && depth < 4)
      out.push(...columnPaths(c.children, path, depth + 1))
  }
  return out
}

function sanitizeName(s: string, target: DbType) {
  if (target === "mongodb") return s.replace(/^\$+/, "").replace(/\./g, "_")
  return s
    .replace(/\./g, "_")
    .replace(/[^A-Za-z0-9_]/g, "_")
    .slice(0, target === "oracle" || target === "sqlserver" ? 128 : 63)
}

export function ColumnGrid({
  mapping,
  table,
  sourceType,
  targetType,
  keyColumns,
  extraFields,
  onChange,
  disabled,
}: {
  mapping: TableMapping
  table: TableSchema
  sourceType: DbType
  targetType: DbType
  keyColumns: string[]
  /** fields produced by processors (can be mapped too) */
  extraFields: string[]
  onChange: (cols: ColumnMapping[]) => void
  disabled: boolean
}) {
  const [advanced, setAdvanced] = React.useState(
    mapping.columns.some((c) => c.nativeType)
  )
  const [newSource, setNewSource] = React.useState("")
  const cols = mapping.columns
  const update = (i: number, patch: Partial<ColumnMapping>) =>
    onChange(cols.map((c, j) => (j === i ? { ...c, ...patch } : c)))
  const mongoToMongo = sourceType === "mongodb" && targetType === "mongodb"
  const known = new Set(cols.map((c) => c.source))
  const candidates = [
    ...new Set([...columnPaths(table.columns), ...extraFields]),
  ].filter((p) => !known.has(p))
  const allIncluded = cols.length > 0 && cols.every((c) => c.include)
  const targetCounts = new Map<string, number>()
  for (const c of cols)
    if (c.include)
      targetCounts.set(c.target, (targetCounts.get(c.target) ?? 0) + 1)

  const add = (source: string) => {
    const s = source.trim()
    if (!s || known.has(s)) return
    onChange([
      ...cols,
      { source: s, target: sanitizeName(s, targetType), include: true },
    ])
    setNewSource("")
  }

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <Checkbox
          checked={allIncluded}
          disabled={disabled}
          onChange={() =>
            onChange(
              cols.map((c) => ({
                ...c,
                include: keyColumns.includes(c.source) ? true : !allIncluded,
              }))
            )
          }
          label="Bawa semua kolom"
        />
        <Switch
          checked={advanced}
          onCheckedChange={setAdvanced}
          label="Tipe native (lanjutan)"
        />
      </div>
      {mongoToMongo && (
        <p className="mb-3 text-xs text-muted-foreground">
          MongoDB → MongoDB: tipe dibiarkan apa adanya kecuali Anda memilih tipe
          lain. Field yang tidak ada di daftar ikut dibawa jika &quot;Bawa field
          lain&quot; aktif.
        </p>
      )}
      <DataTable>
        <thead>
          <tr>
            <th className="w-10" aria-label="Dibawa" />
            <th>Sumber</th>
            <th className="w-6" aria-hidden />
            <th>Kolom target</th>
            <th>Tipe target</th>
            {advanced && <th>Tipe native</th>}
            <th className="w-10" aria-label="Aksi" />
          </tr>
        </thead>
        <tbody>
          {cols.map((c, i) => {
            const src = findColumn(table, c.source)
            const isKey = keyColumns.includes(c.source)
            const dup = c.include && (targetCounts.get(c.target) ?? 0) > 1
            return (
              <tr
                key={`${c.source}-${i}`}
                className={cn(!c.include && "opacity-55")}
              >
                <td>
                  <Checkbox
                    checked={c.include}
                    disabled={disabled || (isKey && c.include)}
                    onChange={(e) => update(i, { include: e.target.checked })}
                    aria-label={`Bawa ${c.source}`}
                    title={isKey ? "Kolom kunci wajib dibawa" : undefined}
                  />
                </td>
                <td className="min-w-40">
                  <span className="inline-flex items-center gap-1.5 font-mono text-[13px]">
                    {c.source}
                    {isKey && (
                      <KeyRoundIcon
                        className="size-3.5 text-primary"
                        aria-label="Kolom kunci"
                      />
                    )}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {src ? `${src.sourceType} · ${src.type}` : "dari processor"}
                  </span>
                </td>
                <td className="text-muted-foreground">
                  <ArrowRightIcon className="size-4" />
                </td>
                <td className="min-w-44">
                  <Input
                    value={c.target}
                    disabled={disabled || !c.include}
                    onChange={(e) => update(i, { target: e.target.value })}
                    className={cn(
                      "h-9 font-mono text-[13px]",
                      dup && "border-danger"
                    )}
                    aria-label={`Nama target untuk ${c.source}`}
                    aria-invalid={dup || !c.target.trim()}
                  />
                  {dup && (
                    <span className="mt-1 block text-xs text-danger">
                      Nama dipakai lebih dari sekali
                    </span>
                  )}
                </td>
                <td className="min-w-44">
                  <Select
                    value={c.type ?? ""}
                    disabled={disabled || !c.include}
                    onChange={(e) =>
                      update(i, {
                        type: (e.target.value || undefined) as
                          CanonicalType | undefined,
                      })
                    }
                    className="h-9"
                    aria-label={`Tipe target untuk ${c.source}`}
                  >
                    <option value="">
                      {src
                        ? `Sama (${src.type})`
                        : mongoToMongo
                          ? "Apa adanya"
                          : "Otomatis (text)"}
                    </option>
                    {CANONICAL_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t} — {TYPE_LABEL[t]}
                      </option>
                    ))}
                  </Select>
                </td>
                {advanced && (
                  <td className="min-w-36">
                    <Input
                      value={c.nativeType ?? ""}
                      disabled={
                        disabled || !c.include || targetType === "mongodb"
                      }
                      onChange={(e) =>
                        update(i, { nativeType: e.target.value || undefined })
                      }
                      placeholder={targetType === "mongodb" ? "—" : "otomatis"}
                      className="h-9 font-mono text-[13px]"
                      aria-label={`Tipe native untuk ${c.source}`}
                    />
                  </td>
                )}
                <td>
                  {!src && !disabled && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Hapus ${c.source}`}
                      onClick={() => onChange(cols.filter((_, j) => j !== i))}
                    >
                      <XIcon />
                    </Button>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </DataTable>
      {!disabled && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Input
            list={`cand-${mapping.source}`}
            value={newSource}
            onChange={(e) => setNewSource(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                add(newSource)
              }
            }}
            placeholder={
              sourceType === "mongodb"
                ? "path field, mis. address.city"
                : "kolom dari processor / kolom lain"
            }
            className="h-9 max-w-xs font-mono text-[13px]"
            aria-label="Tambah kolom"
          />
          <datalist id={`cand-${mapping.source}`}>
            {candidates.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
          <Button
            variant="outline"
            size="sm"
            onClick={() => add(newSource)}
            disabled={!newSource.trim() || known.has(newSource.trim())}
          >
            <PlusIcon /> Tambah kolom
          </Button>
          {candidates.length > 0 && (
            <span className="text-xs text-muted-foreground">
              {candidates.length} field lain tersedia
            </span>
          )}
        </div>
      )}
    </div>
  )
}

export function TargetSettings({
  mapping,
  targetType,
  sourceType,
  parents,
  parentKeyColumns,
  table,
  onChange,
  disabled,
}: {
  mapping: TableMapping
  targetType: DbType
  sourceType: DbType
  /** other mappings that can be an embed parent (collection mode) */
  parents: TableMapping[]
  /** identity columns of the selected parent */
  parentKeyColumns: string[]
  table: TableSchema
  onChange: (patch: Partial<TableMapping>) => void
  disabled: boolean
}) {
  const toMongo = targetType === "mongodb"
  const embed = mapping.mode === "embed"
  return (
    <fieldset disabled={disabled} className="space-y-4">
      {toMongo && sourceType !== "mongodb" && (
        <div>
          <p className="mb-2 text-sm font-medium">Bentuk di MongoDB</p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {[
              {
                v: "collection" as const,
                t: "Koleksi sendiri",
                d: "Setiap baris menjadi satu dokumen.",
              },
              {
                v: "embed" as const,
                t: "Sisipkan ke dokumen induk",
                d: "Baris anak masuk sebagai array/objek di dokumen tabel induk (relasi 1:N / 1:1).",
              },
            ].map((o) => (
              <button
                key={o.v}
                type="button"
                onClick={() => {
                  if (o.v === "collection")
                    onChange({ mode: "collection", embed: undefined })
                  else
                    onChange({
                      mode: "embed",
                      embed: mapping.embed ?? {
                        parent: parents[0]?.source ?? "",
                        field: table.name,
                        kind: "array",
                        foreignKey: [],
                      },
                    })
                }}
                aria-pressed={mapping.mode === o.v}
                disabled={o.v === "embed" && parents.length === 0}
                title={
                  o.v === "embed" && parents.length === 0
                    ? "Butuh tabel lain di pipeline ini yang dipetakan sebagai koleksi"
                    : undefined
                }
                className={cn(
                  "rounded-2xl border p-3 text-left transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50",
                  mapping.mode === o.v
                    ? "border-primary bg-peach ring-2 ring-primary/20"
                    : "border-border hover:bg-accent"
                )}
              >
                <span className="block text-sm font-semibold">{o.t}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {o.d}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {!embed && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field
            label={toMongo ? "Nama koleksi target" : "Nama tabel target"}
            htmlFor={`tn-${mapping.source}`}
          >
            <Input
              id={`tn-${mapping.source}`}
              value={mapping.target.name}
              onChange={(e) =>
                onChange({
                  target: { ...mapping.target, name: e.target.value },
                })
              }
              className="font-mono text-[13px]"
              aria-invalid={!mapping.target.name.trim()}
            />
          </Field>
          {!toMongo && (
            <Field
              label={
                targetType === "postgresql"
                  ? "Schema target"
                  : "Database target"
              }
              htmlFor={`ns-${mapping.source}`}
              hint={
                targetType === "postgresql"
                  ? "Kosong = public"
                  : "Kosong = database koneksi target"
              }
            >
              <Input
                id={`ns-${mapping.source}`}
                value={mapping.target.namespace ?? ""}
                onChange={(e) =>
                  onChange({
                    target: {
                      ...mapping.target,
                      namespace: e.target.value || undefined,
                    },
                  })
                }
                className="font-mono text-[13px]"
              />
            </Field>
          )}
        </div>
      )}

      {embed && mapping.embed && (
        <div className="space-y-4 rounded-2xl border border-border/70 bg-muted/40 p-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Field label="Tabel induk" htmlFor={`ep-${mapping.source}`}>
              <Select
                id={`ep-${mapping.source}`}
                value={mapping.embed.parent}
                onChange={(e) =>
                  onChange({
                    embed: {
                      ...mapping.embed!,
                      parent: e.target.value,
                      foreignKey: [],
                    },
                  })
                }
              >
                {!parents.some((p) => p.source === mapping.embed!.parent) && (
                  <option value="">— pilih —</option>
                )}
                {parents.map((p) => (
                  <option key={p.source} value={p.source}>
                    {p.source} → {p.target.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Nama field di induk" htmlFor={`ef-${mapping.source}`}>
              <Input
                id={`ef-${mapping.source}`}
                value={mapping.embed.field}
                onChange={(e) =>
                  onChange({
                    embed: { ...mapping.embed!, field: e.target.value },
                  })
                }
                className="font-mono text-[13px]"
              />
            </Field>
            <Field label="Bentuk" htmlFor={`ek-${mapping.source}`}>
              <Select
                id={`ek-${mapping.source}`}
                value={mapping.embed.kind}
                onChange={(e) =>
                  onChange({
                    embed: {
                      ...mapping.embed!,
                      kind: e.target.value as "array" | "object",
                    },
                  })
                }
              >
                <option value="array">Array (1:N)</option>
                <option value="object">Objek (1:1)</option>
              </Select>
            </Field>
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">
              Relasi: kolom anak → kunci induk
            </p>
            {parentKeyColumns.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Tabel induk belum punya kunci. Atur identitas baris tabel induk
                dulu.
              </p>
            ) : (
              <div className="space-y-2">
                {parentKeyColumns.map((pk) => {
                  const current = mapping.embed!.foreignKey.find(
                    (f) => f.parent === pk
                  )
                  return (
                    <div
                      key={pk}
                      className="flex flex-wrap items-center gap-2 text-sm"
                    >
                      <Select
                        value={current?.child ?? ""}
                        onChange={(e) => {
                          const others = mapping.embed!.foreignKey.filter(
                            (f) => f.parent !== pk
                          )
                          onChange({
                            embed: {
                              ...mapping.embed!,
                              foreignKey: e.target.value
                                ? [
                                    ...others,
                                    { child: e.target.value, parent: pk },
                                  ]
                                : others,
                            },
                          })
                        }}
                        className="h-9 max-w-56"
                        aria-label={`Kolom anak untuk ${pk}`}
                      >
                        <option value="">— kolom di {table.name} —</option>
                        {table.columns.map((c) => (
                          <option key={c.name} value={c.name}>
                            {c.name}
                          </option>
                        ))}
                      </Select>
                      <ArrowRightIcon className="size-4 text-muted-foreground" />
                      <span className="font-mono">{pk}</span>
                      <span className="text-xs text-muted-foreground">
                        (induk)
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}

      <Field
        label="Jika tabel target sudah ada saat snapshot pertama"
        htmlFor={`ta-${mapping.source}`}
      >
        <Select
          id={`ta-${mapping.source}`}
          value={mapping.targetAction}
          onChange={(e) =>
            onChange({
              targetAction: e.target.value as TableMapping["targetAction"],
            })
          }
          disabled={disabled || embed}
          className="max-w-md"
        >
          <option value="create">Pakai yang ada (buat jika belum ada)</option>
          <option value="truncate">Kosongkan isinya dulu</option>
          <option value="recreate">Hapus lalu buat ulang</option>
        </Select>
      </Field>
      {mapping.targetAction === "recreate" && !embed && (
        <Alert tone="warning">
          Tabel target akan di-DROP dan dibuat ulang saat snapshot pertama. Data
          lama di target hilang.
        </Alert>
      )}

      {sourceType === "mongodb" && !toMongo && (
        <Field
          label="Kolom sisa (JSON)"
          htmlFor={`ex-${mapping.source}`}
          hint="Field dokumen yang tidak dipetakan disimpan di kolom JSON ini. Kosongkan untuk membuangnya."
          className="max-w-md"
        >
          <Input
            id={`ex-${mapping.source}`}
            value={mapping.extraColumn ?? ""}
            onChange={(e) =>
              onChange({ extraColumn: e.target.value || undefined })
            }
            className="font-mono text-[13px]"
            placeholder="_extra"
          />
        </Field>
      )}
      {sourceType === "mongodb" && toMongo && (
        <Switch
          checked={mapping.keepUnmapped}
          onCheckedChange={(v) => onChange({ keepUnmapped: v })}
          disabled={disabled}
          label="Bawa juga field lain yang tidak ada di daftar kolom"
        />
      )}
    </fieldset>
  )
}

export function ArrayTablesEditor({
  mapping,
  table,
  onChange,
  disabled,
}: {
  mapping: TableMapping
  table: TableSchema
  onChange: (arr: TableMapping["arrayTables"]) => void
  disabled: boolean
}) {
  const arrays = columnPaths(table.columns).filter(
    (p) => findColumn(table, p)?.type === "array"
  )
  const used = new Set(mapping.arrayTables.map((a) => a.field))
  const addFor = (field: string) => {
    const col = findColumn(table, field)
    const elementCols = col?.elementChildren?.length
      ? col.elementChildren.map((c) => ({
          source: c.name,
          target: sanitizeName(c.name, "postgresql"),
          include: true,
        }))
      : [{ source: "$value", target: "value", include: true }]
    onChange([
      ...mapping.arrayTables,
      {
        field,
        table:
          `${mapping.target.name}_${sanitizeName(field, "postgresql")}`.slice(
            0,
            63
          ),
        parentKeyColumn: `${mapping.target.name}_id`.slice(0, 63),
        indexColumn: "idx",
        columns: elementCols,
      },
    ])
  }
  const update = (
    i: number,
    patch: Partial<TableMapping["arrayTables"][number]>
  ) =>
    onChange(
      mapping.arrayTables.map((a, j) => (j === i ? { ...a, ...patch } : a))
    )

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Array di dokumen bisa dipecah menjadi tabel anak (satu baris per elemen)
        dengan kolom penghubung ke dokumen induk dan posisi elemen. Array yang
        tidak dipecah disimpan sebagai JSON.
      </p>
      {arrays.length === 0 && (
        <Alert tone="info">
          Tidak ada field array yang terlihat di sampel dokumen koleksi ini.
        </Alert>
      )}
      {mapping.arrayTables.map((a, i) => (
        <div key={a.field} className="rounded-2xl border border-border p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <p className="font-mono text-sm font-semibold">{a.field}[]</p>
            {!disabled && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  onChange(mapping.arrayTables.filter((_, j) => j !== i))
                }
              >
                <Trash2Icon className="text-danger" /> Hapus
              </Button>
            )}
          </div>
          <fieldset
            disabled={disabled}
            className="grid grid-cols-1 gap-4 sm:grid-cols-3"
          >
            <Field label="Tabel anak" htmlFor={`at-${i}`}>
              <Input
                id={`at-${i}`}
                value={a.table}
                onChange={(e) => update(i, { table: e.target.value })}
                className="font-mono text-[13px]"
              />
            </Field>
            <Field label="Kolom ID induk" htmlFor={`ap-${i}`}>
              <Input
                id={`ap-${i}`}
                value={a.parentKeyColumn}
                onChange={(e) => update(i, { parentKeyColumn: e.target.value })}
                className="font-mono text-[13px]"
              />
            </Field>
            <Field label="Kolom posisi" htmlFor={`ai-${i}`}>
              <Input
                id={`ai-${i}`}
                value={a.indexColumn}
                onChange={(e) => update(i, { indexColumn: e.target.value })}
                className="font-mono text-[13px]"
              />
            </Field>
          </fieldset>
          <div className="mt-4 space-y-2">
            <p className="text-sm font-medium">Kolom elemen</p>
            {a.columns.map((c, j) => (
              <div
                key={`${c.source}-${j}`}
                className="flex flex-wrap items-center gap-2"
              >
                <Checkbox
                  checked={c.include}
                  disabled={disabled}
                  onChange={(e) =>
                    update(i, {
                      columns: a.columns.map((x, k) =>
                        k === j ? { ...x, include: e.target.checked } : x
                      ),
                    })
                  }
                  aria-label={`Bawa ${c.source}`}
                />
                <span className="w-36 truncate font-mono text-[13px]">
                  {c.source === "$value" ? "(nilai elemen)" : c.source}
                </span>
                <ArrowRightIcon className="size-4 text-muted-foreground" />
                <Input
                  value={c.target}
                  disabled={disabled}
                  onChange={(e) =>
                    update(i, {
                      columns: a.columns.map((x, k) =>
                        k === j ? { ...x, target: e.target.value } : x
                      ),
                    })
                  }
                  className="h-9 max-w-48 font-mono text-[13px]"
                  aria-label={`Nama kolom untuk ${c.source}`}
                />
                <Select
                  value={c.type ?? ""}
                  disabled={disabled}
                  onChange={(e) =>
                    update(i, {
                      columns: a.columns.map((x, k) =>
                        k === j
                          ? {
                              ...x,
                              type: (e.target.value || undefined) as
                                CanonicalType | undefined,
                            }
                          : x
                      ),
                    })
                  }
                  className="h-9 max-w-44"
                  aria-label={`Tipe untuk ${c.source}`}
                >
                  <option value="">Otomatis</option>
                  {CANONICAL_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </Select>
              </div>
            ))}
          </div>
        </div>
      ))}
      {!disabled && arrays.some((f) => !used.has(f)) && (
        <div className="flex flex-wrap gap-2">
          {arrays
            .filter((f) => !used.has(f))
            .map((f) => (
              <Button
                key={f}
                variant="outline"
                size="sm"
                onClick={() => addFor(f)}
              >
                <PlusIcon /> Pecah {f}[]
              </Button>
            ))}
        </div>
      )}
    </div>
  )
}
