# Tugas: buktikan MongoDB, Oracle, dan SQL Server (termasuk Oracle ↔ SQL Server)

Ini UJI, bukan perbaikan. Jangan mengubah kode aplikasi (`src/`, `server/src/`). Temuan dilaporkan apa adanya.
Kerjakan semua tahap berurutan tanpa berhenti bertanya; yang buntu dicatat lalu lanjut.

## Aturan
- Cabang kerja: `tugas/uji-3db` ini (kodenya = `main` 31c01df + skrip uji). Jangan merge, jangan buka PR, jangan force-push.
- Jangan mencetak rahasia atau isi `.env`, `~/rahasia.txt`, `~/mongo-rm.uri`, `~/*.env`.
- Database uji hanya `st_*`/`mx_*`/`rm_*`, Oracle hanya schema `RM_*`. Cluster MongoDB dipakai bersama: jangan sentuh database lain atau konfigurasi replica set.
- Produksi (:4000/:3000, `universal_migrator`, `migrasi_nyata`) tidak disentuh dan tidak di-restart. Bila ada job produksi aktif, jangan nyalakan Oracle dan SQL Server bersamaan; catat dan lewati tahap 4.
- Catat `free -h` sebelum tiap tahap. Bila memori habis (OOM) atau produksi terganggu, matikan container uji dan catat.

## Persiapan
`cd server && npm ci` bila perlu. Tulis URL uji dengan `scripts/oracle-uji.sh url` dan `scripts/sqlserver-uji.sh url`.
Skrip baru `server/qa/x.ts` memakai `QA_PG_*`/`QA_MY_*` (HOST, PORT, USER, PASSWORD; user superuser) dan `PGPASSWORD`
dari lingkungan; ambil dari tempat rahasia yang biasa tanpa mencetaknya. Jalankan dengan
`QA_HASIL=../laporan/uji-3db/hasil/<nama>.txt TEST_SLOW_FACTOR=4 npx tsx qa/x.ts <arah> ...` dari folder `server`.

`x.ts` sudah dicoba di PostgreSQL ↔ MySQL (16/16 lolos, dan terbukti menangkap satu sel yang dirusak), tetapi bagian
SQL Server, Oracle, dan MongoDB BELUM PERNAH dijalankan. Bila skripnya sendiri salah (sintaks dialek, hak akses,
penyiapan), boleh diperbaiki: tiap perbaikan satu commit dengan alasan. DILARANG melonggarkan pembanding, menghapus
kasus, atau menambah pengecualian supaya lolos. Bila ragu apakah salah skrip atau salah aplikasi, biarkan GAGAL dan
tulis buktinya.

## Tahap 1: SQL Server (Oracle mati)
`x.ts sql-pg pg-sql sql-my my-sql sql-mg mg-sql sql-sql`
Lalu tes integrasi `sqlserver*.test.ts` dan unit, serta `scripts/matrix.ts` ketujuh arah itu.

## Tahap 2: Oracle (SQL Server mati)
`x.ts ora-pg pg-ora ora-my my-ora ora-mg mg-ora ora-ora`
Lalu tes integrasi `oracle.test.ts` dan matrix ketujuh arah itu.

## Tahap 3: MongoDB tanpa Oracle/SQL Server
`x.ts mg-pg pg-mg my-mg mg-my mg-mg`, lalu tes integrasi `mongo-cdc-bulk.test.ts` dan matrix kelima arah itu.

## Tahap 4: Oracle ↔ SQL Server (keduanya hidup, seperti uji 19 Desember)
Nyalakan SQL Server dulu (`sqlserver-uji.sh mulai` menolak bila Oracle hidup), lalu `oracle-uji.sh mulai`.
`x.ts sql-ora ora-sql`, lalu matrix `sql-ora` dan `ora-sql`, lalu `scripts/ketahanan.ts` semua skenario untuk kedua arah.
Matikan container uji setelahnya sesuai keadaan sebelum tugas.

## Laporan
`laporan/uji-3db/LAPORAN.md`: tabel semua arah × kasus (LOLOS/GAGAL/dilewati) dengan jumlah, hasil tes dan matrix,
tiap GAGAL dengan kutipan hasil dan dugaan penyebab (aplikasi atau skrip), tiap perubahan pada `x.ts`, yang tidak
dijalankan dan alasannya, serta versi database. Commit beserta `hasil/*.txt` (periksa dulu tidak ada rahasia), push ke
`tugas/uji-3db`, verifikasi dengan `git ls-remote`. Bersihkan database/schema/slot uji. Lalu BERHENTI.
