"use client"

import * as React from "react"
import {
  AlertOctagonIcon,
  AlertTriangleIcon,
  CheckCircle2Icon,
} from "lucide-react"
import type { PlanResult } from "@/lib/types"
import { STRATEGY_LABEL, formatNumber } from "@/lib/format"
import { Badge } from "@/components/ui/badge"
import { Alert, CodeBlock, DataTable, Tabs } from "@/components/ui/misc"
import { PrerequisiteList } from "@/components/prerequisites"

export function PlanView({
  plan,
  onSelectTable,
}: {
  plan: PlanResult
  onSelectTable?: (key: string) => void
}) {
  const [tab, setTab] = React.useState<"issues" | "tables" | "ddl" | "prereq">(
    plan.errors.length || plan.warnings.length ? "issues" : "tables"
  )
  const failedPrereq = plan.prerequisites.filter(
    (p) => !p.ok && p.severity === "error"
  ).length
  return (
    <div className="space-y-4">
      {plan.errors.length === 0 ? (
        <Alert tone="success" title="Pipeline valid">
          {plan.warnings.length
            ? `${plan.warnings.length} peringatan perlu Anda baca.`
            : "Tidak ada peringatan."}
          {failedPrereq
            ? ` ${failedPrereq} prasyarat CDC belum terpenuhi.`
            : ""}
        </Alert>
      ) : (
        <Alert
          tone="danger"
          title={`${plan.errors.length} masalah harus diperbaiki sebelum job bisa dibuat`}
        />
      )}
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          {
            value: "issues",
            label: "Masalah",
            count: plan.errors.length + plan.warnings.length,
          },
          { value: "tables", label: "Tabel", count: plan.tables.length },
          { value: "ddl", label: "DDL target", count: plan.statements.length },
          {
            value: "prereq",
            label: "Prasyarat",
            count: plan.prerequisites.filter((p) => !p.ok).length,
          },
        ]}
      />
      {tab === "issues" && (
        <ul className="space-y-2">
          {plan.errors.map((e, i) => (
            <li
              key={`e${i}`}
              className="flex items-start gap-2.5 rounded-2xl border border-[color-mix(in_oklab,var(--danger),transparent_65%)] bg-[color-mix(in_oklab,var(--danger),transparent_93%)] p-3 text-sm"
            >
              <AlertOctagonIcon className="mt-0.5 size-4 shrink-0 text-danger" />
              <span className="min-w-0">
                {e.table && (
                  <button
                    type="button"
                    className="mr-1.5 font-mono text-xs font-semibold hover:underline"
                    onClick={() => onSelectTable?.(e.table!)}
                  >
                    {e.table}
                    {e.column ? `.${e.column}` : ""}
                  </button>
                )}
                {e.message}
              </span>
            </li>
          ))}
          {plan.warnings.map((w, i) => (
            <li
              key={`w${i}`}
              className="flex items-start gap-2.5 rounded-2xl border border-[color-mix(in_oklab,var(--warning),transparent_65%)] bg-[color-mix(in_oklab,var(--warning),transparent_93%)] p-3 text-sm"
            >
              <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" />
              <span className="min-w-0">
                {w.table && (
                  <button
                    type="button"
                    className="mr-1.5 font-mono text-xs font-semibold hover:underline"
                    onClick={() => onSelectTable?.(w.table!)}
                  >
                    {w.table}
                    {w.column ? `.${w.column}` : ""}
                  </button>
                )}
                {w.message}
              </span>
            </li>
          ))}
          {plan.errors.length + plan.warnings.length === 0 && (
            <li className="flex items-center gap-2 text-sm text-success">
              <CheckCircle2Icon className="size-4" /> Tidak ada masalah
            </li>
          )}
        </ul>
      )}
      {tab === "tables" && (
        <div className="space-y-3">
          {plan.tables.map((t) => (
            <details
              key={t.source}
              className="group rounded-2xl border border-border/70 bg-card"
            >
              <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 p-3 text-sm">
                <span className="font-mono font-semibold">{t.source}</span>
                <span className="text-muted-foreground">→</span>
                <span className="font-mono">{t.target}</span>
                <Badge variant="outline">
                  {STRATEGY_LABEL[t.strategy] ?? t.strategy}
                </Badge>
                <span className="tabular ml-auto text-xs text-muted-foreground">
                  ~{formatNumber(t.estimatedRows)} baris · {t.columns.length}{" "}
                  kolom
                </span>
              </summary>
              <div className="border-t border-border/60 p-3">
                <DataTable>
                  <thead>
                    <tr>
                      <th>Kolom</th>
                      <th>Tipe</th>
                      <th>Tipe native</th>
                      <th>Null</th>
                    </tr>
                  </thead>
                  <tbody>
                    {t.columns.map((c) => (
                      <tr key={c.name}>
                        <td className="font-mono text-[13px]">{c.name}</td>
                        <td>{c.type}</td>
                        <td className="font-mono text-xs">
                          {c.nativeType || "—"}
                        </td>
                        <td>{c.nullable ? "ya" : "tidak"}</td>
                      </tr>
                    ))}
                  </tbody>
                </DataTable>
              </div>
            </details>
          ))}
        </div>
      )}
      {tab === "ddl" &&
        (plan.statements.length ? (
          <CodeBlock code={plan.statements.join(";\n\n") + ";"} />
        ) : (
          <p className="text-sm text-muted-foreground">
            Tidak ada perintah DDL (target tidak butuh tabel baru atau berupa
            MongoDB tanpa index tambahan).
          </p>
        ))}
      {tab === "prereq" && (
        <>
          {plan.prerequisitesError && (
            <Alert tone="danger" title="Prasyarat tidak bisa diperiksa">
              {plan.prerequisitesError}
            </Alert>
          )}
          <PrerequisiteList checks={plan.prerequisites} />
        </>
      )}
    </div>
  )
}
