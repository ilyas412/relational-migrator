# Tugas: pasang tiga perbaikan kecil, lalu gladi migrasi satu per satu di Portage yang terpasang

Cabang `fix/sisa-temuan`. Kerjakan berurutan. Rahasia tidak dicetak; jangan force-push; jangan menyentuh
`migrasi_nyata`, database pengguna di `universal_migrator` (selain lewat aplikasi), atau database MongoDB lain.
Jangan mengubah kode aplikasi atau melonggarkan pemeriksaan; bila ada yang GAGAL, BERHENTI dan laporkan.
Merge dan pasang hanya bila pengguna memintanya di prompt.

## Tahap 1: uji perbaikan (instance uji)
Perubahan: peringatan prasyarat `max text repl size` (SQL Server), pesan file log hilang (Oracle), sintaks skenario
`target_bentrok_unik` untuk target SQL Server, README. Peninjau hanya bisa menjalankan typecheck, lint, unit (254/254).
1. Suite penuh.
2. SQL Server: dengan `max text repl size` 65536, Prasyarat CDC menampilkan peringatan itu; dengan -1 tidak. Kembalikan ke -1.
3. `ketahanan.ts` skenario `target_bentrok_unik` untuk mg-sql dan pg-sql.
4. `ketahanan.ts` skenario `log_hilang_saat_jeda` untuk ora-pg; kutip pesan yang muncul. Bila kodenya ORA lain dari
   yang ditangani (01284, 00308, 27037), catat.

## Tahap 2: merge dan pasang
PR ke `main` tanpa `TUGAS-VM.md`, merge, pasang seperti sebelumnya (backup dulu, tidak ada job aktif, health 200).

## Tahap 3: gladi migrasi di Portage terpasang (data buatan), SATU PER SATU
Urutan: (1) MySQL→PostgreSQL, (2) PostgreSQL→MySQL, (3) SQL Server→PostgreSQL, (4) Oracle→PostgreSQL,
(5) MongoDB→PostgreSQL. Database/schema baru `rm_gladi_<n>` di sumber dan target (kredensial uji yang biasa);
nama koneksi, pipeline, dan job diawali `gladi-<n>` supaya pengguna bisa melihatnya di UI. Jalankan Oracle dan
SQL Server bergantian, bukan bersamaan.

Tiap gladi, seperti migrasi sungguhan:
1. Data toko: pelanggan, produk, pesanan, item pesanan (PK, FK, unik, default, identity/AUTO_INCREMENT), ±100 ribu baris.
2. Jalankan skrip kecil "aplikasi toko" yang terus menulis ke sumber (insert, update, delete) selama seluruh proses.
3. Periksa Prasyarat CDC, buat job snapshot + CDC lewat API/UI, tunggu lag mendekati 0.
4. Di tengah CDC, putus koneksi ke target sekali (restart target hanya bila tidak mengganggu produksi; kalau tidak,
   matikan sesi database milik job itu saja).
5. Hentikan aplikasi toko, tunggu lag 0, selesaikan job, jalankan validasi **full**.
6. Jalankan skrip "Siap pindah" di target.
7. Arahkan aplikasi toko ke target dan jalankan 1 menit: tanpa galat, id baru tidak bentrok.
8. Bandingkan jumlah baris dan checksum per tabel dengan pembacaan langsung, bukan hanya hasil validasi aplikasi.
Gladi yang GAGAL: catat buktinya, lalu BERHENTI. Catat juga tiap langkah yang membingungkan atau harus diakali.

Biarkan job dan database gladi ada (pengguna mau melihatnya), tetapi pastikan tidak ada job aktif atau slot
replikasi/CDC yang tertinggal. Tulis `laporan/gladi/LAPORAN.md` (tabel 5 gladi, durasi, lag tertinggi, hasil, dan
cara menghapus objek gladi), push ke cabang `tugas/gladi`, verifikasi dengan `git ls-remote`. Lalu BERHENTI.
