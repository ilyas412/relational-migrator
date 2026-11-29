import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

const cardVariants = cva("relative rounded-[1.75rem] border shadow-clay", {
  variants: {
    tone: {
      default: "border-border/70 bg-card text-card-foreground",
      peach:
        "border-[color-mix(in_oklab,var(--peach),black_6%)] bg-peach text-peach-foreground",
      sage: "border-[color-mix(in_oklab,var(--sage),black_6%)] bg-sage text-sage-foreground",
      cream:
        "border-[color-mix(in_oklab,var(--cream),black_6%)] bg-cream text-cream-foreground",
      sky: "border-[color-mix(in_oklab,var(--sky),black_6%)] bg-sky text-sky-foreground",
      ink: "border-foreground bg-foreground text-background",
    },
    padding: {
      none: "",
      sm: "p-4",
      md: "p-5 sm:p-6",
    },
    interactive: {
      true: "transition-[transform,box-shadow] duration-150 ease-out hover:-translate-y-0.5 hover:shadow-clay-lg",
      false: "",
    },
  },
  defaultVariants: { tone: "default", padding: "md", interactive: false },
})

function Card({
  className,
  tone,
  padding,
  interactive,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof cardVariants>) {
  return (
    <div
      data-slot="card"
      className={cn(cardVariants({ tone, padding, interactive }), className)}
      {...props}
    />
  )
}

function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("mb-4 flex items-start justify-between gap-3", className)}
      {...props}
    />
  )
}

function CardTitle({ className, ...props }: React.ComponentProps<"h3">) {
  return (
    <h3
      className={cn(
        "text-base leading-tight font-semibold tracking-tight",
        className
      )}
      {...props}
    />
  )
}

function CardDescription({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      className={cn("mt-1 text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

/** Rounded "blob" behind an icon (cozy style). */
function IconBlob({
  className,
  tone = "peach",
  children,
}: {
  className?: string
  tone?: "peach" | "sage" | "cream" | "sky" | "ink"
  children: React.ReactNode
}) {
  const tones = {
    peach: "bg-highlight text-highlight-foreground",
    sage: "bg-soft text-soft-foreground",
    cream: "bg-secondary text-secondary-foreground",
    sky: "bg-[color-mix(in_oklab,var(--sky),var(--info)_18%)] text-sky-foreground",
    ink: "bg-foreground text-background",
  }
  return (
    <span
      className={cn(
        "inline-flex size-10 shrink-0 items-center justify-center rounded-[1rem_1.2rem_1rem_1.3rem] [&_svg]:size-5 [&_svg]:stroke-2",
        tones[tone],
        className
      )}
    >
      {children}
    </span>
  )
}

export { Card, CardHeader, CardTitle, CardDescription, IconBlob, cardVariants }
