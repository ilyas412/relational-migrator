"use client"

import * as React from "react"
import { cn } from "@/lib/utils"

const fieldBase =
  "w-full rounded-2xl border border-input bg-card px-3.5 text-sm text-foreground shadow-[inset_0_1px_2px_rgb(74_46_22/0.06)] transition-[border-color,box-shadow] duration-150 outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-60 aria-invalid:border-danger"

function Input({
  className,
  type = "text",
  ...props
}: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      className={cn(fieldBase, "h-10", className)}
      {...props}
    />
  )
}

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      className={cn(fieldBase, "min-h-24 py-2.5 leading-relaxed", className)}
      {...props}
    />
  )
}

function Select({
  className,
  children,
  ...props
}: React.ComponentProps<"select">) {
  return (
    <select
      className={cn(
        fieldBase,
        "field-select h-10 cursor-pointer appearance-none pr-9",
        className
      )}
      {...props}
    >
      {children}
    </select>
  )
}

function Label({ className, ...props }: React.ComponentProps<"label">) {
  return (
    <label
      className={cn(
        "mb-1.5 block text-sm font-medium text-foreground",
        className
      )}
      {...props}
    />
  )
}

function Field({
  label,
  hint,
  error,
  htmlFor,
  className,
  children,
}: {
  label?: React.ReactNode
  hint?: React.ReactNode
  error?: React.ReactNode
  htmlFor?: string
  className?: string
  children: React.ReactNode
}) {
  return (
    <div className={cn("min-w-0", className)}>
      {label && <Label htmlFor={htmlFor}>{label}</Label>}
      {children}
      {error ? (
        <p className="mt-1.5 text-xs font-medium text-danger">{error}</p>
      ) : hint ? (
        <p className="mt-1.5 text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  )
}

function Checkbox({
  className,
  label,
  ...props
}: Omit<React.ComponentProps<"input">, "type"> & { label?: React.ReactNode }) {
  const input = (
    <input
      type="checkbox"
      className={cn(
        "field-checkbox size-4.5 shrink-0 cursor-pointer appearance-none rounded-[5px] border border-input bg-card transition-colors duration-150 checked:border-primary checked:bg-primary focus-visible:ring-3 focus-visible:ring-ring/30 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
  if (!label) return input
  return (
    <label className="inline-flex cursor-pointer items-center gap-2 text-sm select-none">
      {input}
      <span>{label}</span>
    </label>
  )
}

function Switch({
  checked,
  onCheckedChange,
  disabled,
  label,
  id,
  "aria-label": ariaLabel,
}: {
  checked: boolean
  onCheckedChange: (v: boolean) => void
  disabled?: boolean
  label?: React.ReactNode
  id?: string
  /** name for screen readers when the switch has no visible label */
  "aria-label"?: string
}) {
  const button = (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors duration-150 focus-visible:ring-3 focus-visible:ring-ring/30 focus-visible:outline-none disabled:opacity-50",
        checked ? "border-primary bg-primary" : "border-input bg-muted"
      )}
    >
      <span
        className={cn(
          "inline-block size-4.5 rounded-full bg-white shadow transition-transform duration-150",
          checked ? "translate-x-[1.3rem]" : "translate-x-[0.15rem]"
        )}
      />
    </button>
  )
  if (!label) return button
  return (
    <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm select-none">
      {button}
      <span>{label}</span>
    </label>
  )
}

export { Input, Textarea, Select, Label, Field, Checkbox, Switch }
