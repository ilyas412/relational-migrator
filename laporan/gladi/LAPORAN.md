# Gladi migrasi di Portage terpasang

27 Desember 2026. Semua gladi dijalankan di Portage produksi (API :4000, worker `rm-api-1`) satu per satu, dengan
data sintetis di database/schema baru `rm_gladi_<n>`. Koneksi, pipeline, dan job bernama `gladi-<n>…`. Oracle dan
SQL Server tidak pernah hidup bersamaan selama gladi.

Versi Portage: gladi 2 berjalan di **6d1106f**. Gladi 4 gagal di 6d1106f, lalu diperbaiki (PR #55, terpasang
**6519c19** pukul 08:02:49 WIB). Gladi 1, 3, 4, dan 5 dijalankan atau diulang di 6519c19. Gladi 2 tidak diulang:
targetnya MySQL dengan kunci bilangan bulat, dan untuk itu skrip Siap pindah tidak berubah di 6519c19.

## Hasil

| # | Arah | Hasil | Durasi | Lag tertinggi | Data awal | Aplikasi di sumber | Validasi full | Banding langsung (4 tabel) | Siap pindah | Aplikasi di target 1 menit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | MySQL → PostgreSQL | **LOLOS** | 179 dtk | 0,7 dtk | 102.000 baris | 592 operasi, 0 galat | passed | jumlah + checksum sama | 23 pernyataan, berhasil | 719 operasi, 0 galat, id baru > id lama |
| 2 | PostgreSQL → MySQL | **LOLOS** | 197 dtk | 6,2 dtk | 102.000 | 797, 0 galat | passed | sama | 14 pernyataan, berhasil (41 dtk) | 702, 0 galat, id tidak bentrok |
| 3 | SQL Server → PostgreSQL | **LOLOS** | 205 dtk | 6,8 dtk | 102.000 | 295, 0 galat | passed | sama | 26 pernyataan, berhasil | 719, 0 galat, id tidak bentrok |
| 4 | Oracle → PostgreSQL | **LOLOS** (percobaan 2) | 168 dtk | 2,4 dtk | 102.000 | 642, 0 galat | passed | sama | 30 pernyataan, berhasil | 719, 0 galat, id tidak bentrok |
| 5 | MongoDB → PostgreSQL | **LOLOS** | 147 dtk | 1,3 dtk | 102.000 dokumen | 295, 0 galat | passed | sama | tanpa pernyataan (lihat catatan) | 723, 0 galat, id tidak bentrok |

Durasi dihitung dari pembuatan data sampai aplikasi selesai 1 menit di target. Lag tertinggi diambil dari
`lagMs` job yang dipantau tiap 2 detik, termasuk saat koneksi target diputus. Angka rinci, pemetaan kolom,
hasil prasyarat, dan id baru per tabel ada di `hasil/gladi-<n>.json`, log langkah di `hasil/gladi-<n>.log`, dan
skrip Siap pindah yang dijalankan di `hasil/gladi-<n>-siap-pindah.sql`.

Setiap gladi menjalankan langkah yang sama (skrip `server/qa/gladi.mts`):

1. Data toko di sumber: pelanggan (10 rb), produk (2 rb), pesanan (30 rb), item_pesanan (60 rb), dengan PK, FK,
   unique (email, sku), default (waktu, status, stok, total), dan identity/AUTO_INCREMENT. Untuk sumber SQL Server,
   CDC database/tabel diaktifkan; untuk Oracle, supplemental logging per tabel.
2. "Aplikasi toko" menulis ke sumber terus-menerus, sekitar 12 operasi per detik: pelanggan baru, pesanan
   baru dengan itemnya, ubah harga/stok, ubah status, hapus pesanan.
3. Prasyarat CDC diperiksa lewat API, lalu job snapshot+CDC dibuat lewat API (draft → pipeline → job) dan ditunggu
   sampai lag < 5 detik.
4. Di tengah CDC, sesi database milik job di target diputus sekali (lihat catatan 1).
5. Aplikasi toko dihentikan, lalu ditunggu sampai lag < 1 detik. Job diselesaikan dan divalidasi full.
6. Skrip Siap pindah diambil dari API dan dijalankan di target.
7. Aplikasi toko diarahkan ke target selama 1 menit.
8. Jumlah baris dan checksum per tabel dibaca langsung dari sumber dan target dengan driver masing-masing.
   Langkah ini dijalankan **sebelum** langkah 6–7, karena sesudahnya aplikasi toko menambah baris di target dan
   sumber tidak lagi sama.

## Yang gagal dan diperbaiki

**Gladi 4, percobaan 1 (6d1106f): skrip Siap pindah gagal.** Pesannya `identity column type must be smallint,
integer, or bigint`. Oracle `NUMBER(19)` tersalin sebagai `numeric(19,0)`, dan skrip mencoba menjadikannya
IDENTITY. Target MySQL punya celah yang sama: kunci `DECIMAL` ditolak untuk AUTO_INCREMENT. Bukti ada di
`hasil/gladi-4-percobaan-1-gagal.txt`.

- Perbaikan PR #55 (a10972c, merge 6519c19):
  - Untuk PostgreSQL, kunci bukan bilangan bulat diberi sequence `OWNED BY` sebagai default, dengan
    `setval(max::bigint)`.
  - Untuk MySQL, kunci DECIMAL diubah ke `BIGINT AUTO_INCREMENT`, dan kolom yang merujuknya ikut diubah ke `BIGINT`.
- Tes `server/test/integration/cutover-numeric-identity.test.ts` menjalankan skripnya di PostgreSQL dan MySQL hidup.
  Tes ini gagal 4/5 di main dan lolos dengan perbaikan.
- Suite penuh lolos 80/80 berkas (`hasil/suite-penuh-perbaikan-cutover.txt`).
- Sesudah pemasangan, gladi 4 diulang dan LOLOS. Gladi 1 dan 3 (target PostgreSQL) juga diulang karena baris
  `setval` berubah; keduanya LOLOS. Hasil gladi 1 dan 3 sebelum perbaikan disimpan di `hasil/sebelum-perbaikan/`.

## Catatan dan langkah yang harus diakali

1. **Target tidak di-restart.** PostgreSQL target adalah server yang sama dengan database metadata Portage
   produksi, dan MySQL dipakai bersama. Yang diputus hanya sesi database milik job di target: PostgreSQL lewat
   `pg_terminate_backend` dengan `application_name = 'universal-db-migrator'`, MySQL lewat `KILL` pada sesi di
   database gladi. Catatan otomatis di log gladi 2 menyebut "server yang sama dengan database metadata produksi";
   untuk MySQL kalimat itu tidak tepat, alasannya adalah server bersama.
2. **Pemutusan tidak tampak di log job.** Kelima job tetap `running` dan tidak menulis pesan gangguan. Pool
   koneksi membuka koneksi baru tanpa ada penulisan yang gagal, dan datanya tetap tepat (validasi dan banding
   langsung sama). Untuk operator, pemutusan sesaat seperti ini tidak terlihat sama sekali.
3. **Prasyarat MySQL (gladi 1).** Ada peringatan `binlog_row_metadata = MINIMAL` (disarankan FULL untuk ALTER
   TABLE saat CDC). Ini bukan penghalang, dan konfigurasi server MySQL bersama tidak diubah.
4. **Siap pindah dari MongoDB tidak berisi pernyataan.** MongoDB tidak punya identity/FK/default, jadi skripnya
   hanya berisi komentar. Aplikasi toko versi MongoDB memberi id sendiri (max+1), dan tetap begitu saat diarahkan
   ke target. Untuk aplikasi sungguhan yang pindah dari MongoDB, pembuatan id di target harus diputuskan sendiri.
5. **Gladi 2: Siap pindah di MySQL butuh 41 detik.** Pembuatan foreign key dan indeks unik pada 60 rb baris
   memakan waktu, dan selama itu tabel terkunci. Ini perlu diperhitungkan di jendela pindah.
6. **Bug di skrip gladi sendiri, bukan aplikasi.** Run pertama gladi 1 gagal karena skrip memanggil `POST /stop`
   tanpa isi, sementara API menolak body kosong dengan content-type JSON (400). Job yang tertinggal aktif
   dihentikan dan dihapus lewat API, lalu gladi 1 diulang. Skrip gladi sekarang selalu mengirim `{}`, dan sisa
   objek `gladi-<n>` dari run gagal dihapus lewat API sebelum gladi diulang.
7. **SQL Server dan Oracle.** `sqlserver-uji.sh mulai` menolak berjalan bila Oracle hidup (RAM VM), dan hanya bisa
   bila SQL Server dinyalakan lebih dulu. Satu run suite penuh sempat berjalan tanpa SQL Server karena urutannya
   terbalik; 13 berkas SQL Server-nya diulang.
8. **CDC SQL Server gladi 3.** CDC database/tabel `rm_gladi_3` diaktifkan oleh skrip gladi sebagai penyiapan.
   Sesudah gladi, CDC itu dimatikan (`sp_cdc_disable_db`) agar tidak ada job capture yang tertinggal.

## Keadaan sesudah gladi

- Job `gladi-1` … `gladi-5`: `completed`. Tidak ada job aktif di Portage.
- Tidak ada slot replikasi di database `rm_gladi_*`. CDC SQL Server `rm_gladi_3` mati, tanpa job capture/cleanup.
- Database dan job gladi dibiarkan.
- Container: SQL Server hidup, Oracle mati (seperti sebelum tugas).

## Cara menghapus objek gladi

1. Di Portage (UI atau API, sebagai admin): hapus job `gladi-1` … `gladi-5`, lalu pipeline `gladi-1` …
   `gladi-5`, lalu koneksi `gladi-<n>-sumber` dan `gladi-<n>-target`, dengan urutan itu (`DELETE /api/jobs/:id`,
   `DELETE /api/pipelines/:id`, `DELETE /api/connections/:id`).
2. Database uji:
   - PostgreSQL: `DROP DATABASE rm_gladi_1; DROP DATABASE rm_gladi_2; DROP DATABASE rm_gladi_3; DROP DATABASE rm_gladi_4; DROP DATABASE rm_gladi_5;`
     (rm_gladi_2 sumber, yang lain target). Sebelumnya, pastikan `SELECT * FROM pg_replication_slots WHERE database LIKE 'rm_gladi%'` kosong.
   - MySQL: `DROP DATABASE rm_gladi_1; DROP DATABASE rm_gladi_2;`
   - SQL Server (container hidup): `DROP DATABASE [rm_gladi_3];`
   - Oracle (container hidup, sebagai admin): `DROP USER RM_GLADI_4 CASCADE;`
   - MongoDB: `use rm_gladi_5; db.dropDatabase()`. Hanya database ini; cluster dipakai bersama.

## Penyelidikan status CDC "idle" terlalu dini

Butir terbuka dari Tahap 1 sisa temuan (`monitoring.test.ts` gagal 1 dari 4 run). Dikerjakan sesudah kelima gladi;
hasilnya ada di bagian akhir laporan ini.
