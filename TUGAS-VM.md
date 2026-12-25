# Tugas: buktikan perbaikan A1 (data CDC hilang saat koneksi putus), lalu pasang

Cabang `fix/a1-cdc-checkpoint` (= `main` + perbaikan di `server/src/engine/runner.ts` + hasil `tugas/uji-3db`).
Sudah diuji peninjau di sandbox: tes baru gagal sebelum perbaikan (target 110 dari 410 baris) dan lolos sesudahnya;
suite PostgreSQL/MySQL 384 lolos, 1 gagal lama (`mysql-rowsize`). SQL Server, Oracle, MongoDB belum diuji dengan perbaikan.

## Aturan
Sama dengan `tugas/uji-3db`: jangan mencetak rahasia; hanya database `st_*`/`mx_*`/`rm_*` dan schema `RM_*`;
jangan force-push. Jangan mengubah kode atau melonggarkan tes supaya lolos; bila ada yang gagal, BERHENTI dan laporkan.
Jangan merge atau memasang kecuali pengguna memintanya langsung di prompt.

## Tahap 1: bukti (pada cabang ini, instance uji; produksi tidak disentuh)
1. `npx vitest run test/integration/cdc-write-failure.test.ts`, lalu suite penuh.
2. `server/qa/x.ts mg-sql ora-my`, TIGA kali masing-masing (A1 bergantung waktu), semua 8 kasus.
3. `server/qa/x.ts` sekali untuk: pg-sql sql-pg sql-ora ora-sql ora-pg mg-pg pg-mg.
4. `scripts/ketahanan.ts` semua skenario untuk pg-pg, mg-sql, ora-my.
Oracle + SQL Server bersamaan boleh seperti tugas sebelumnya, hanya bila tidak ada job produksi aktif.
Tulis `laporan/uji-3db/ULANG-A1.md` beserta hasil mentah, push ke cabang ini, verifikasi dengan `git ls-remote`.

## Tahap 2: pasang (hanya bila pengguna memintanya dan Tahap 1 bersih)
Buat PR ke `main`, merge, lalu pasang seperti pemasangan sebelumnya (`laporan/deploy-qa/LAPORAN.md`): backup dulu,
tidak ada job aktif, periksa health. Lalu periksa log semua job CDC produksi: job yang pernah mencatat
"Koneksi terputus / gangguan sementara" saat CDC bisa sudah kehilangan data. Daftarkan job itu; untuk yang targetnya
masih dipakai, jalankan validasi full dan laporkan selisihnya (jangan menghapus atau menyalin ulang apa pun).
Akhiri dengan hash yang berjalan dan hasil pemeriksaan, lalu BERHENTI.
