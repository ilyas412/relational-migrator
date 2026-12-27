# Gladi migrasi di Portage terpasang

27 Desember 2026. Semua gladi dijalankan di Portage produksi (API :4000, worker `rm-api-1`) satu per satu, dengan
data sintetis di database/schema baru `rm_gladi_<n>`. Koneksi, pipeline, dan job bernama `gladi-<n>…`. Oracle dan
SQL Server tidak pernah hidup bersamaan selama gladi.

Versi Portage: **hasil di tabel ini dari b3e4b18**, versi terpasang terakhir; kelima gladi diulang 10:17–10:38 WIB.
Riwayat versi:

- Gladi 2 pertama kali berjalan di 6d1106f.
- Gladi 4 gagal di 6d1106f, lalu diperbaiki (PR #55, terpasang 6519c19 pukul 08:02:49 WIB). Di 6519c19 kelima gladi
  LOLOS; hasilnya ada di `hasil/6519c19/`.
- Perbaikan status CDC "idle" (PR #56, terpasang b3e4b18 pukul 10:16:43 WIB) mengubah perilaku CDC semua sumber,
  jadi kelima gladi diulang lagi di b3e4b18.

## Hasil

| # | Arah | Hasil | Durasi | Lag tertinggi | Data awal | Aplikasi di sumber | Validasi full | Banding langsung (4 tabel) | Siap pindah | Aplikasi di target 1 menit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | MySQL → PostgreSQL | **LOLOS** | 159 dtk | 1,1 dtk | 102.000 baris | 565 operasi, 0 galat | passed | jumlah + checksum sama | 23 pernyataan, berhasil | 719 operasi, 0 galat, id baru > id lama |
| 2 | PostgreSQL → MySQL | **LOLOS** | 201 dtk | 8,4 dtk | 102.000 | 773, 0 galat | passed | sama | 14 pernyataan, berhasil (43 dtk) | 708, 0 galat, id tidak bentrok |
| 3 | SQL Server → PostgreSQL | **LOLOS** | 282 dtk | 7,5 dtk | 102.000 | 288, 0 galat | passed | sama | 26 pernyataan, berhasil | 719, 0 galat, id tidak bentrok |
| 4 | Oracle → PostgreSQL | **LOLOS** | 166 dtk | 2,1 dtk | 102.000 | 590, 0 galat | passed | sama | 30 pernyataan, berhasil (13 dtk) | 719, 0 galat, id tidak bentrok |
| 5 | MongoDB → PostgreSQL | **LOLOS** | 184 dtk | 0,9 dtk | 102.000 dokumen | 52, 0 galat (cluster MongoDB bersama sedang lambat; di 6519c19: 295) | passed | sama | tanpa pernyataan (lihat catatan) | 722, 0 galat, id tidak bentrok |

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
5. **Gladi 2: Siap pindah di MySQL butuh 41–43 detik.** Pembuatan foreign key dan indeks unik pada 60 rb baris
   memakan waktu, dan selama itu tabel terkunci. Ini perlu diperhitungkan di jendela pindah.
6. **Bug di skrip gladi sendiri, bukan aplikasi.** Run pertama gladi 1 gagal karena skrip memanggil `POST /stop`
   tanpa isi, sementara API menolak body kosong dengan content-type JSON (400). Job yang tertinggal aktif
   dihentikan dan dihapus lewat API, lalu gladi 1 diulang. Skrip gladi sekarang selalu mengirim `{}`, dan sisa
   objek `gladi-<n>` dari run gagal dihapus lewat API sebelum gladi diulang.
7. **SQL Server dan Oracle.** `sqlserver-uji.sh mulai` menolak berjalan bila Oracle hidup (RAM VM), dan hanya bisa
   bila SQL Server dinyalakan lebih dulu. Satu run suite penuh sempat berjalan tanpa SQL Server karena urutannya
   terbalik; 13 berkas SQL Server-nya diulang.
8. **CDC SQL Server gladi 3.** CDC database/tabel `rm_gladi_3` diaktifkan oleh skrip gladi sebagai penyiapan.
   Sesudah gladi terakhir, CDC itu dimatikan (`sp_cdc_disable_db`) agar tidak ada job capture yang tertinggal.
9. **Lag tertinggi 6–8 detik di gladi 2 dan 3.** Puncaknya tepat setelah sesi target diputus. Di luar itu lag di
   bawah 1–2 detik.

## Keadaan sesudah gladi

- Job `gladi-1` … `gladi-5`: `completed`. Tidak ada job aktif di Portage.
- Tidak ada slot replikasi sama sekali di server PostgreSQL (slot sisa suite tes di `rm_qa_*` juga dihapus). CDC SQL
  Server `rm_gladi_3` mati, tanpa job capture/cleanup.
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

Butir terbuka dari Tahap 1 sisa temuan: `monitoring.test.ts` gagal 1 dari 4 run. Sesudah walsender dan target
diputus, job menampilkan CDC "idle" padahal satu batch belum masuk target, dan validasi full saat itu menemukan
141 baris tertinggal satu update.

**Akar masalah, dibuktikan dengan jejak runner.** Jejak dibuat dengan instrumentasi sementara yang tidak di-commit;
`monitoring.test.ts` diulang sampai gagal lagi (143 baris):

| Waktu (UTC) | Kejadian |
| --- | --- |
| 02:02:24.424 | Run ke-3 sesudah gangguan: "CDC dilanjutkan dari checkpoint LSN 2C/F30A9F50" |
| 02:02:24.444 | Keepalive pertama walsender membawa posisi awal (2C/F30A9F90), sebelum apa pun didekode. Belum ada yang terbaca, dan probe log sumber pertama belum melihat walsender (`caughtUp: null`). Tidak ada yang menahan, dan job menandai idle. |
| 02:02:25.433 | Status "idle", log "CDC idle, sudah sinkron dengan sumber" |
| 02:02:26.049 | Backlog (143 update) baru terbaca; "CDC mengejar ketertinggalan · lag 32,5 dtk" |
| 02:02:26.457 | Validasi tes dimulai: 143 baris tertinggal |

Datanya tidak hilang: perubahan itu masuk sedetik kemudian. Yang salah adalah tanda "sudah sinkron", yaitu tanda
yang ditunggu operator sebelum validasi atau pindah. Kegagalan hanya 1 dari 4 karena status yang dibaca API
disimpan tiap 2 detik, sedangkan jendela idle palsu sekitar 1 detik.

**Perbaikan** (PR #56, c7083bc, merge b3e4b18, terpasang 10:16:43 WIB):

- Runner: sumber yang punya probe log baru boleh "idle" sesudah probe dari stream ini selesai. Hasil probe
  sambungan sebelumnya tidak dihitung.
- Konektor PostgreSQL: slot yang belum dipegang walsender (`active_pid` kosong) berarti pembaca belum mulai, jadi
  `caughtUp` bernilai `false`. Nilai `null` (tidak diketahui) hanya bila walsender ada tetapi posisinya tidak
  terlihat oleh akun koneksi.

**Tes** `server/test/integration/qa-cdc-idle-reconnect.test.ts` membuat jendela itu dengan sengaja: transaksi
terbuka menahan `restart_lsn`, ada noise WAL di luar pipeline, backlog kecil dibuat saat job dijeda, lalu job
dilanjutkan. Tidak boleh ada log "CDC idle" sebelum backlog sampai di target. Tes ini gagal 2/2 di main dan lolos
2/2 dengan perbaikan. Suite penuh dengan kelima DB hidup lolos 81/81 berkas, 459/459 tes. Kelima gladi diulang
di b3e4b18 dan LOLOS (tabel di atas).

Dua upaya reproduksi sebelumnya tidak memunculkan kegagalan, dan dicatat apa adanya:

- 8 putaran putus walsender+target: jendelanya terlalu sempit untuk snapshot 2 detikan.
- Jeda + transaksi besar: backlog di atas 1 MB sudah ditahan aturan "jauh tertinggal" milik probe.

**Temuan sampingan, tidak diperbaiki.** Di jejak yang sama, job yang diam di server dengan WAL dari database lain
bergantian menampilkan "stalled" dan "idle" setiap 15–20 detik. Ini kosmetik selama datanya benar, tetapi "stalled"
(macet) yang muncul di job sehat bisa membingungkan operator. Dicatat untuk ditangani terpisah.
