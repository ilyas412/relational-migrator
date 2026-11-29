import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

const badgeVariants = cva(
  "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap [&_svg]:size-3.5",
  {
    variants: {
      variant: {
        neutral: "bg-secondary text-secondary-foreground",
        peach: "bg-highlight text-highlight-foreground",
        sage: "bg-soft text-soft-foreground",
        outline: "border border-border bg-transparent text-muted-foreground",
        success:
          "bg-[color-mix(in_oklab,var(--success),transparent_86%)] text-success",
        warning:
          "bg-[color-mix(in_oklab,var(--warning),transparent_85%)] text-warning",
        danger:
          "bg-[color-mix(in_oklab,var(--danger),transparent_86%)] text-danger",
        info: "bg-[color-mix(in_oklab,var(--info),transparent_86%)] text-info",
      },
    },
    defaultVariants: { variant: "neutral" },
  }
)

function Badge({
  className,
  variant,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props} />
  )
}

/** Small coloured dot + label, e.g. for job status. */
function StatusDot({
  tone,
  pulse,
}: {
  tone: "success" | "warning" | "danger" | "info" | "muted"
  pulse?: boolean
}) {
  const colors = {
    success: "bg-success",
    warning: "bg-warning",
    danger: "bg-danger",
    info: "bg-info",
    muted: "bg-muted-foreground/60",
  }
  return (
    <span className="relative inline-flex size-2">
      {pulse && (
        <span
          className={cn(
            "absolute inline-flex size-full animate-ping rounded-full opacity-60",
            colors[tone]
          )}
        />
      )}
      <span
        className={cn("relative inline-flex size-2 rounded-full", colors[tone])}
      />
    </span>
  )
}

export { Badge, StatusDot, badgeVariants }
