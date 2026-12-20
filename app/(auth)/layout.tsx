import { Logo } from "@/components/app-shell"

export default function AuthLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <div className="relative z-10 grid min-h-dvh grid-cols-1 lg:grid-cols-[1.05fr_1fr]">
      <section className="relative hidden overflow-hidden p-10 lg:flex lg:flex-col">
        <Logo />
        <div className="relative mt-auto mb-auto max-w-lg">
          <p className="mb-4 inline-flex rounded-full bg-highlight px-3 py-1 text-xs font-semibold text-highlight-foreground">
            PostgreSQL · MySQL · MongoDB · Oracle · SQL Server
          </p>
          <h1 className="text-4xl leading-[1.1] font-bold tracking-tight text-balance">
            Pindahkan data antar database, bolak-balik, tanpa drama.
          </h1>
          <p className="mt-4 text-base text-muted-foreground">
            Snapshot dan CDC dengan checkpoint, banyak job berjalan paralel,
            processor ala pipeline, dan validasi hasil — semuanya di satu
            tempat.
          </p>
          <div className="mt-10 grid grid-cols-3 gap-3">
            <div className="animate-float rounded-[1.5rem] border border-border/70 bg-peach p-4 shadow-clay">
              <p className="tabular text-2xl font-bold">4</p>
              <p className="text-xs text-peach-foreground/80">jenis database</p>
            </div>
            <div className="animate-float rounded-[1.5rem] border border-border/70 bg-sage p-4 shadow-clay [animation-delay:1.2s]">
              <p className="tabular text-2xl font-bold">∞</p>
              <p className="text-xs text-sage-foreground/80">job paralel</p>
            </div>
            <div className="animate-float rounded-[1.5rem] border border-border/70 bg-sky p-4 shadow-clay [animation-delay:2.4s]">
              <p className="tabular text-2xl font-bold">11</p>
              <p className="text-xs text-sky-foreground/80">processor</p>
            </div>
          </div>
        </div>
        <div
          aria-hidden
          className="pointer-events-none absolute -right-24 -bottom-24 size-96 rounded-full bg-highlight/40 blur-3xl"
        />
        <div
          aria-hidden
          className="pointer-events-none absolute top-20 -left-20 size-72 rounded-full bg-soft/60 blur-3xl"
        />
      </section>
      <section className="flex items-center justify-center p-4 sm:p-8">
        <div className="w-full max-w-md">
          <div className="mb-8 lg:hidden">
            <Logo />
          </div>
          {children}
        </div>
      </section>
    </div>
  )
}
