import Link from "next/link"

export default function NotFound() {
  return (
    <div className="relative z-10 flex min-h-dvh items-center justify-center p-6">
      <div className="max-w-md rounded-[1.75rem] border border-border bg-card p-8 text-center shadow-clay-lg">
        <p className="text-5xl font-bold tracking-tight text-primary">404</p>
        <h1 className="mt-3 text-lg font-semibold">Halaman tidak ditemukan</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Alamat ini tidak ada atau sudah dipindahkan.
        </p>
        <Link
          href="/"
          className="mt-6 inline-flex h-10 items-center rounded-full bg-foreground px-5 text-sm font-semibold text-background hover:bg-foreground/85"
        >
          Kembali ke beranda
        </Link>
      </div>
    </div>
  )
}
