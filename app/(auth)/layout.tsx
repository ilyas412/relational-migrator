import { Logo } from "@/components/app-shell"

const POINTS = [
  {
    title: "Tanpa menghentikan sistem",
    text: "Snapshot lalu CDC: perubahan di sumber terus diterapkan ke target.",
  },
  {
    title: "Dapat dilanjutkan",
    text: "Setiap job mencatat checkpoint dan meneruskan dari posisi terakhir.",
  },
  {
    title: "Dapat dibuktikan",
    text: "Validasi jumlah baris, sampel, atau seluruh data sebelum dialihkan.",
  },
]

/** Source streams converging on one target: the product in one picture. */
function StreamLines() {
  const ys = [40, 110, 180, 250, 320]
  return (
    <svg
      aria-hidden
      viewBox="0 0 720 360"
      preserveAspectRatio="xMidYMid slice"
      className="pointer-events-none absolute inset-x-0 top-24 h-[42%] w-full"
      fill="none"
    >
      <defs>
        <linearGradient id="auth-stream" x1="0" x2="720" y1="0" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--brand)" stopOpacity="0" />
          <stop offset="0.55" stopColor="var(--brand)" stopOpacity="0.55" />
          <stop offset="1" stopColor="var(--brand)" />
        </linearGradient>
      </defs>
      {ys.flatMap((y) =>
        [-18, -9, 0, 9, 18].map((o) => (
          <path
            key={`${y}${o}`}
            d={`M-10 ${y + o} C 260 ${y + o}, 300 ${180 + (y - 180) * 0.12 + o * 0.35}, 730 ${180 + (y - 180) * 0.12 + o * 0.35}`}
            stroke="url(#auth-stream)"
            strokeWidth={o === 0 ? 1.5 : 0.75}
            strokeOpacity={o === 0 ? 1 : 0.45}
          />
        ))
      )}
    </svg>
  )
}

export default function AuthLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <div className="relative z-10 grid min-h-dvh grid-cols-1 lg:grid-cols-[1.1fr_1fr]">
      <section className="relative hidden overflow-hidden bg-sidebar p-12 text-sidebar-foreground lg:flex lg:flex-col">
        <StreamLines />
        <Logo onDark className="relative" />
        <div className="relative mt-auto">
          <h1 className="max-w-lg text-[2.5rem] leading-[1.1] font-semibold tracking-tight text-balance">
            Migrasi database yang terkendali dan dapat diaudit.
          </h1>
          <dl className="mt-10 grid grid-cols-3 gap-8 border-t border-sidebar-border pt-6">
            {POINTS.map((p) => (
              <div key={p.title}>
                <dt className="text-sm font-medium">{p.title}</dt>
                <dd className="mt-1.5 text-sm text-sidebar-muted">{p.text}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-8 text-sm text-sidebar-muted">
            PostgreSQL, MySQL, MongoDB, Oracle, dan SQL Server
          </p>
        </div>
      </section>
      <section className="flex items-center justify-center bg-card p-6 sm:p-10">
        <div className="w-full max-w-sm">
          <div className="mb-10 lg:hidden">
            <Logo />
          </div>
          {children}
        </div>
      </section>
    </div>
  )
}
