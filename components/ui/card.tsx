import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

const cardVariants = cva("relative rounded-2xl border border-border bg-card text-card-foreground shadow-panel", {
  variants: {
    padding: {
      none: "",
      sm: "p-4",
      md: "p-5 sm:p-6",
    },
    interactive: {
      true: "transition-[border-color,background-color] duration-150 hover:border-input hover:bg-accent/40",
      false: "",
    },
  },
  defaultVariants: { padding: "md", interactive: false },
})

function Card({
  className,
  padding,
  interactive,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof cardVariants>) {
  return (
    <div
      data-slot="card"
      className={cn(cardVariants({ padding, interactive }), className)}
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
        "text-[15px] leading-tight font-semibold tracking-tight",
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

/** Quiet icon in a card header: a landmark, not decoration. */
function CardIcon({
  className,
  children,
}: {
  className?: string
  children: React.ReactNode
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 text-muted-foreground [&_svg]:size-[1.125rem] [&_svg]:stroke-[1.75]",
        className
      )}
    >
      {children}
    </span>
  )
}

export { Card, CardHeader, CardTitle, CardDescription, CardIcon, cardVariants }
