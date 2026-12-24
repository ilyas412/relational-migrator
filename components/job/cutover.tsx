"use client"

import useSWR from "swr"
import { errorMessage } from "@/lib/api"
import { Alert, CopyButton, Skeleton } from "@/components/ui/misc"

interface Cutover {
  targetType: string
  sql: string
  unsupported?: string
  tables: { table: string; target: string; statements: string[]; notes: string[] }[]
}

// QA Q11: the copy carries rows only; this tab generates the target SQL the application needs at cutover.
export function JobCutover({ jobId }: { jobId: string }) {
  const { data, error } = useSWR<Cutover>(`/api/jobs/${jobId}/cutover`, { revalidateOnFocus: false })
  if (error) return <Alert tone="danger" title="Skrip tidak bisa dibuat">{errorMessage(error)}</Alert>
  if (!data) return <Skeleton className="h-64" />
  const count = data.tables.reduce((n, t) => n + t.statements.length, 0)
  return (
    <div className="space-y-4">
      <Alert tone="warning" title="Data sudah pindah, aplikasi belum tentu siap">
        Portage hanya menyalin baris dan kunci utama. Indeks, unik, foreign key, default, check, dan
        sequence/identity/AUTO_INCREMENT <strong>tidak</strong> dibuat di target, jadi insert aplikasi
        tanpa id akan gagal. Skrip di bawah dibuat dari struktur sumber. Portage{" "}
        <strong>tidak menjalankannya</strong>: periksa, lalu jalankan sendiri di target setelah snapshot
        selesai dan sebelum aplikasi dialihkan (jalankan lagi bagian sequence tepat sebelum pengalihan
        bila CDC masih berjalan).
      </Alert>
      {data.unsupported ? (
        <Alert tone="info">{data.unsupported}</Alert>
      ) : (
        <div className="rounded-xl border bg-card">
          <div className="flex items-center justify-between border-b px-4 py-2 text-sm">
            <span>
              {count} perintah untuk {data.tables.length} tabel · dialek {data.targetType}
            </span>
            <CopyButton text={data.sql} />
          </div>
          <pre className="max-h-[36rem] overflow-auto p-4 font-mono text-xs leading-relaxed whitespace-pre">
            {data.sql}
          </pre>
        </div>
      )}
    </div>
  )
}
