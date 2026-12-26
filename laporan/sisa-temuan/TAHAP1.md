# Sisa temuan: Tahap 1 berhenti di langkah 1 (suite penuh)

Cabang `fix/sisa-temuan` 19d241a, 26 Desember 2026, instance uji (kelima DB hidup; produksi tidak disentuh).

| Langkah | Hasil |
| --- | --- |
| 1 suite penuh | 452 lolos, **1 gagal**: `monitoring.test.ts` › "CDC under load with the walsender and the target cut: no change lost, lag is measured and recorded" |
| 1 ulang `monitoring.test.ts` 3× (diagnosis) | 6/6 lolos tiap run (jadi 1 gagal dari 4 run) |
| 2–4, Tahap 2, Tahap 3 | tidak dijalankan (berhenti sesuai tugas) |

## Kegagalan

Sumber PostgreSQL → target PostgreSQL. Penulis berhenti, walsender dan sesi target diputus, tes menunggu job
`running` dengan CDC `idle`, lalu menjalankan validasi full:

```
public.big failed: mismatched 141, missing 0, extra 0 (dari 150000)
contoh: id 79 kolom n target 79, sumber 80; id 80 target 80, sumber 81; … berurutan
```

- Ke-141 baris berurutan di target tertinggal tepat satu update (`UPDATE big SET n = n + 1`), yaitu satu batch.
- Sesudah tes selesai, sumber dan target `big` **sama** (150000 baris, `sum(n)` 11250075218 di keduanya): perubahan
  itu akhirnya diterapkan, tidak hilang permanen.
- Dugaan: job melaporkan CDC `idle` (sudah sinkron) sementara satu batch setelah sambung ulang belum diterapkan, sehingga
  validasi berjalan terlalu awal. Mungkin status idle yang terlalu dini di aplikasi, atau celah waktu tes; belum
  dipastikan. Bergantung waktu (1/4); suite penuh uji ulang A1 sebelumnya lolos.
- Tidak berhubungan dengan perubahan di cabang ini (konektor SQL Server/Oracle, skenario ketahanan, README).

Bukti: `hasil/langkah1-suite-penuh.txt`, `hasil/langkah1-monitoring-validasi-gagal.json` (hasil validasi lengkap dari
database metadata tes), `hasil/langkah1-monitoring-ulang-{1,2,3}.txt`.
