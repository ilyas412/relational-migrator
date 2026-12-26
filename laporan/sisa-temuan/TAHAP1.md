# Sisa temuan: Tahap 1

Cabang `fix/sisa-temuan` 19d241a, 26 Desember 2026, instance uji (kelima DB hidup; produksi tidak disentuh).

| Langkah | Hasil |
| --- | --- |
| 1 suite penuh | 452 lolos, **1 gagal**: `monitoring.test.ts` › "CDC under load with the walsender and the target cut: no change lost, lag is measured and recorded" |
| 1 ulang `monitoring.test.ts` 3× (diagnosis) | 6/6 lolos tiap run (jadi 1 gagal dari 4 run) |
| 2 Prasyarat CDC SQL Server | **LOLOS**: `max text repl size` 65536 → peringatan `max_text_repl_size` muncul; -1 → tidak muncul; dikembalikan ke -1 |
| 3 ketahanan `target_bentrok_unik` mg-sql | **LOLOS**: hanya baris bentrok yang masuk error records; baris lain tersalin |
| 3 ketahanan `target_bentrok_unik` pg-sql | **LOLOS** (sama) |
| 4 ketahanan `log_hilang_saat_jeda` ora-pg | **TERTANGANI**: kode ORA-01284 (termasuk yang ditangani: 01284, 00308, 27037; tidak ada kode lain) |

Langkah 2–4 dijalankan 27 Desember 2026 setelah pengguna memutuskan kegagalan langkah 1 dicatat sebagai butir terbuka
dan diselidiki sesudah Tahap 3.

Pesan job ora-pg (log ketahanan memotong pesan di 400 karakter; sisanya dari `server/src/connectors/oracle/cdc.ts:247`):

> File redo/archived log /opt/oracle/oradata/FREE/arch/1_334_1249586010.dbf untuk SCN 28871594 tidak bisa dibuka
> (ORA-01284: file /opt/oracle/oradata/FREE/arch/1_334_1249586010.dbf cannot be opened). Bila file itu sudah dihapus
> (retensi arsip/RMAN atau dihapus manual), CDC tidak bisa melanjutkan tanpa kehilangan perubahan: pilih "Ulangi
> snapshot". Bila file masih ada, perbaiki hak bacanya lalu pilih "Lanjutkan dari checkpoint".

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

Bukti: `hasil/langkah1-suite-penuh.txt`, `hasil/langkah1-monitoring-validasi-gagal.txt` (ringkasan validasi yang dibaca dari
database metadata tes sebelum dibuat ulang), `hasil/langkah1-monitoring-ulang-{1,2,3}.txt`; langkah 2–4: `hasil/langkah2-prasyarat-sqlserver.txt`,
`hasil/l3-*.log`, `hasil/l4-*.log`, `hasil/ketahanan/*.json`.
