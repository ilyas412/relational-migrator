# Uji matriks database → database (9 arah)

VM RHEL 9.5 (2 vCPU, 7,8 GB RAM, disk lambat), 30 November 2026. Aplikasi: layanan `rm-api`/`rm-web` dari `main` (`376daa1`). PostgreSQL 16 dan MySQL 8.0.46 lokal; MongoDB 8.0.13 replica set bersama `myReplicaSet` (192.168.0.180/181/184).

Skrip: `server/scripts/matrix.ts` (satu arah per pemanggilan, bisa diulang). Hasil mentah per arah (sudah disensor): `laporan/matriks-db/hasil/<arah>.json`.

```
cd server && npx tsx scripts/matrix.ts <pg-my|my-pg|pg-mg|mg-pg|my-mg|mg-my|pg-pg|my-my|mg-mg> [--serial] [--keep] [--cleanup]
```

## Ringkasan

| # | Arah | Snapshot | Validasi snapshot | CDC | Validasi CDC | Jeda/lanjutkan | Bersih |
|---|---|---|---|---|---|---|---|
| 1 | PostgreSQL → MySQL | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 2 | MySQL → PostgreSQL (setelan default) | **✗ macet** (bug B1) | – | – | – | – | ✓ |
| 2 | MySQL → PostgreSQL (`tableParallelism: 1`) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 2 | MySQL → PostgreSQL (setelan default, setelah PR #7) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 3 | PostgreSQL → MongoDB | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 4 | MongoDB → PostgreSQL | ✓ | ✓ ¹ | ✓ | ✓ | ✓ | ✓ |
| 5 | MySQL → MongoDB (`tableParallelism: 1`) | ✓ | ✓ ² | ✓ | ✓ | ✓ | ✓ |
| 5 | MySQL → MongoDB (setelan default, setelah PR #7) | ✓ | ✓ ² | ✓ | ✓ | ✓ | ✓ |
| 6 | MongoDB → MySQL | ✓ | ✓ ¹ | ✓ | ✓ | ✓ | ✓ |
| 7 | PostgreSQL → PostgreSQL | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 8 | MySQL → MySQL (`tableParallelism: 1`) | ✓ | ✓ ² | ✓ | ✓ | ✓ | ✓ |
| 8 | MySQL → MySQL (setelan default, setelah PR #7) | ✓ | ✓ ² | ✓ | ✓ | ✓ | ✓ |
| 9 | MongoDB → MongoDB | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

**Hasil akhir: 9 dari 9 arah lolos penuh dengan setelan default** (setelah perbaikan B1 digabung lewat PR #7, `main` `6e45051`).

Pada putaran pertama (`main` `376daa1`) hanya 6 dari 9 yang lolos dengan setelan default. Ketiga arah bersumber MySQL (2, 5, 8) macet selamanya di snapshot karena deadlock pada pool koneksi sumber (B1); dengan `tableParallelism: 1` ketiganya sudah lolos semua langkah. Setelah PR #7 digabung, `rm-api` dibuild ulang dan di-restart, lalu ketiga arah itu dijalankan ulang dengan setelan default dan lolos penuh (lihat "Uji ulang setelah PR #7").

¹ Validator lolos dan nilainya identik, tetapi teks decimal berubah (T2).
² Validator lolos dan nilainya identik, tetapi boolean MySQL menjadi bilangan di target (T1).

Untuk semua run yang selesai:
- Jumlah baris sama persis: 20.000 setelah snapshot, 5.025 + 15.725 setelah CDC, 5.030 + 15.725 setelah jeda/lanjutkan.
- Error records 0, tanpa baris ganda.
- Tidak ada warn/error di log job maupun `journalctl -u rm-api` (selain peringatan deprecation `pgpass` dari node-pg).
- Tidak ada sisa replication slot/publication (PostgreSQL), thread `Binlog Dump` (MySQL), atau cursor change stream (MongoDB) setelah *Selesaikan CDC*.
- Semua DB `mx_*`/`rm_mx_*` serta job, pipeline, dan koneksi uji sudah dihapus.

### Angka per arah

| Arah | Snapshot (dtk) | Baris/dtk | Lag puncak CDC ³ | Identik setelah perubahan terakhir | Lag ≤ 1 dtk setelah | Jeda (dtk) | Identik setelah lanjut |
|---|---|---|---|---|---|---|---|
| PG → MySQL | 7,4 | 2.688 | 0,5 dtk | 3,6 dtk | 3,6 dtk | 6 | 3,4 dtk |
| MySQL → PG ⁴ | 1,1 | 18.382 | 4,0 dtk | 3,6 dtk | 5,6 dtk | 7 | 0,2 dtk |
| PG → MongoDB | 5,6 | 3.602 | 1,9 dtk | 4,1 dtk | 4,2 dtk | 7 | 4,0 dtk |
| MongoDB → PG | 2,0 | 10.101 | 0,7 dtk | 4,0 dtk | 4,0 dtk | 9 | 3,9 dtk |
| MySQL → MongoDB ⁴ | 5,6 | 3.584 | 3,3 dtk | 4,2 dtk | 6,2 dtk | 7 | 3,8 dtk |
| MongoDB → MySQL | 6,9 | 2.918 | 0,7 dtk | 4,2 dtk | 4,2 dtk | 10 | 4,0 dtk |
| PG → PG | 1,6 | 12.853 | 0,4 dtk | 3,6 dtk | 3,6 dtk | 7 | 3,6 dtk |
| MySQL → MySQL ⁴ | 7,0 | 2.862 | 3,9 dtk | 3,6 dtk | 6,6 dtk | 6 | 3,4 dtk |
| MySQL → PG ⁵ | 1,2 | 16.779 | 2,7 dtk | 3,7 dtk | 5,7 dtk | 6 | 3,5 dtk |
| MySQL → MongoDB ⁵ | 8,0 | 2.510 | 3,5 dtk | 4,1 dtk | 6,1 dtk | 7 | 0,4 dtk |
| MySQL → MySQL ⁵ | 8,7 | 2.303 | 5,2 dtk | 3,5 dtk | 7,6 dtk | 6 | 0,3 dtk |
| MongoDB → MongoDB | 6,1 | 3.264 | 2,0 dtk | 4,6 dtk | 4,6 dtk | 11 | 4,4 dtk |

³ Dari sampel `lagMs` tiap 1 detik selama fase CDC. Grafik per menit aplikasi (`lag_ms_max`) mencatat 5,7 dtk (MongoDB → PG) dan 9,7 dtk (MongoDB → MySQL) karena ember menitnya ikut mencakup akhir snapshot.
⁴ Dengan `tableParallelism: 1` (lihat B1), putaran pertama.
⁵ Setelan default, setelah PR #7 (`main` `6e45051`).

Waktu "identik" diukur dengan membandingkan seluruh isi sumber dan target tiap ±3 dtk, jadi resolusinya ±3 dtk. Pada run pertama PG → MySQL (VM masih dingin) snapshot butuh 27,5 dtk (726 baris/dtk). Run itu diulang karena pembanding skrip saat itu masih salah (lihat "Catatan metode").

## Yang diuji

**Data** (sama untuk semua arah, dibuat oleh `matrix.ts`):
- `mx_customers`: 5.000 baris. `mx_orders`: 15.000 baris.
- Baris tepi di `mx_customers`:
  - NULL di `email` dan `notes`; string kosong.
  - Aksara Jawa ꦲꦏ꧀ꦱꦫꦗꦮ, Arab, emoji (termasuk ZWJ dan bendera); kutip tunggal/ganda, backslash, `\n`, `\r\n`, tab; teks 10 KB.
  - `balance` −9999999999.99, 0.00, 9999999999.99, 0.10, 0.01, −0.50.
  - `score` 2.2250738585072014e−308, 1.7976931348623157e308, −1.5e−300.
  - `id` 2147483647, 2147483646, −2147483648.
  - Tanggal 1970-01-01, 2038-01-19 (dan `created_at` 2038-01-19 03:14:08, lewat batas TIMESTAMP 32-bit), 2099-12-31 23:59:59.999; `born` 2000-02-29 dan 2024-02-29.
- Di `mx_orders`: `total` 9999999999.99 dan 0.00, `placed_at` 1970-01-01 dan 2099-12-31.
- Tipe sumber:
  - PostgreSQL: `integer`, `text`, `numeric(12,2)`, `boolean`, `double precision`, `date`, `timestamp(3)`.
  - MySQL: `INT`, `TEXT`/`VARCHAR`, `DECIMAL(12,2)`, `BOOLEAN`, `DOUBLE`, `DATE`, `DATETIME(3)`, utf8mb4.
  - MongoDB: `_id` Int32, Decimal128, Date, Boolean, Double, String, null. Sebagian dokumen **tidak punya** field `email` (id kelipatan 97) atau `notes` (kelipatan 89).

**Alur per arah**, semuanya lewat API 127.0.0.1:4000 seperti di UI:
1. Buat koneksi dan tes, baca skema, cek prasyarat CDC.
2. Draf pemetaan default (hanya `targetNamespace` yang diisi), lalu cek rencana, pipeline, dan job `snapshot_cdc`.
3. Langkah uji:
   - **Snapshot**: tunggu fase CDC, lalu validasi `full`.
   - **CDC**:
     - 100 insert, 100 update, 50 delete. Update mencakup NULL → terisi dan terisi → NULL; di sumber MongoDB juga `$unset` di 5 dokumen.
     - Satu transaksi berisi 2.000 perubahan (1.000 insert, 700 update, 300 delete).
     - Ubah kunci `id` 3000 → 300000 di sumber PG/MySQL. MongoDB tidak bisa: `_id` immutable.
     - Tunggu sampai identik dan lag ≤ 1 dtk, lalu validasi `full`.
   - **Jeda**: 10 insert, 10 update, 5 delete selama dijeda. Pastikan target belum berubah, lanjutkan, tunggu identik, validasi `full`.
   - **Selesaikan CDC**: cek sisa di sumber, kumpulkan error records, log job, journal, dan throughput, lalu hapus semuanya.

**Pembanding independen.** Selain validator aplikasi, skrip membaca kedua sisi dengan driver native dan membandingkan setiap kolom setiap baris:
- decimal dibandingkan secara nilai **dan** teks persisnya;
- double dibandingkan secara bit (representasi terpendek);
- tanggal/waktu sampai mikrodetik dalam UTC, jadi pergeseran zona waktu pasti terlihat;
- field yang hilang dibandingkan dengan NULL;
- target MongoDB juga diperiksa tipe BSON per field (`$type`).

Semua arah: **0 beda nilai**. Tidak ada pergeseran zona waktu, tanggal tepi tetap utuh (termasuk 2099-12-31 dan 29 Februari), Unicode/emoji/teks 10 KB utuh, double tepi utuh, dan field yang hilang di sumber MongoDB menjadi NULL di target.

## Temuan

### B1. Bug: snapshot dari sumber MySQL macet selamanya (deadlock pool koneksi). Sudah diperbaiki (PR #7)

**Gejala** (arah 2, setelan default):
- Job berstatus *Berjalan* di fase snapshot. Kedua tabel *pending* dengan 0 chunk dan 0 baris selama 30 menit, tanpa error, tanpa retry, dan tanpa log setelah "Snapshot 2 tabel (paralel 2)".
- Di MySQL ada 6 koneksi aplikasi ke `mx_my_pg_src` berstatus `Sleep` selama 1.807 dtk, tanpa query dan tanpa kunci.
- *Selesaikan CDC* dan *Batalkan* tidak berpengaruh: `desiredState` tercatat, tetapi worker tidak pernah memeriksanya. Job baru berhenti setelah `systemctl restart rm-api`. Sebelumnya job sudah dibatalkan dulu, supaya setelah restart tidak diambil dan macet lagi.

**Penyebab** (`server/src/connectors/mysql/connector.ts`, `getPool` dan `openTableReader`):
- Pool sumber dibatasi `max(4, maxParallelReaders + 2)` = 6 koneksi.
- Runner menyalin 2 tabel paralel (`tableParallelism` 2). Tiap tabel membuka pembaca dengan 4 koneksi (`readersPerTable` 4, karena tabel ≥ 4.000 baris dipecah 4 chunk) plus 1 koneksi kontrol untuk `LOCK TABLES`, dan semuanya diambil satu per satu dengan `await pool.getConnection()`.
- Kedua tabel masing-masing mendapat 3 koneksi lalu saling menunggu. `waitForConnections: true` tanpa batas waktu, jadi tunggunya abadi.
- Tes integrasi yang ada tidak menangkapnya karena tabel MySQL di tes kecil (1 chunk, jadi 1 pembaca).
- Catatan: `readersPerTable` juga tidak dibatasi oleh `maxParallelReaders` koneksi, padahal README dan komentar di `definition.ts` menyebut dibatasi.

**Siapa yang terkena:** setiap job dari sumber MySQL dengan ≥ 2 tabel yang masing-masing cukup besar untuk dipecah (rentang kunci ≥ 4.000) dan setelan default. Kemungkinan besar ini mencakup hampir semua migrasi MySQL sungguhan.

**Cara mengakali sementara:** `tableParallelism: 1` di pengaturan job, atau `readersPerTable` ≤ 2.

**Cara mengulang:**
```
cd server && npx tsx scripts/matrix.ts my-pg      # macet; skrip menyerah setelah 5 menit tanpa kemajuan
# atau, tanpa aplikasi:
npx vitest run test/integration/mysql-readers.test.ts   # pada main: gagal "pool macet (deadlock)" setelah 30 dtk
```

**Perbaikan** (cabang `perbaikan/pool-mysql-snapshot`, sudah di-push, belum digabung ke `main`):
- `openTableReader` sekarang mengambil koneksinya satu pembaca pada satu waktu. Pembaca yang menunggu koneksi hanya menunggu pembaca lain yang sudah lengkap koneksinya dan pasti selesai.
- Jumlah pembaca dibatasi agar pembaca + koneksi kontrol muat di pool.
- Tes baru `test/integration/mysql-readers.test.ts` (2 tabel × 4 pembaca paralel, `consistent`): gagal pada `main`, lolos dengan perbaikan. Hasil regresi di bagian "Cabang perbaikan".

**Saran lanjutan** (keduanya sudah ditindaklanjuti, Desember 2026):
- Beri `getConnection` batas waktu, atau buat ia memperhatikan sinyal abort, agar job yang menunggu koneksi bisa dijeda/dibatalkan dan gagal dengan pesan jelas, bukan macet tanpa kabar.
  - **Status:** tes `mysql-pause-wait.test.ts` (PR #22) membuktikan Jeda dan Batalkan selesai dalam hitungan detik walau satu tabel masih menunggu koneksi.
  - Tes itu juga mengungkap kebuntuan lain: tabel yang pembacanya terbuka butuh koneksi tambahan untuk menghitung baris, sementara tabel berikutnya memegang koneksi terakhir. Diperbaiki di PR #23: pembaca snapshot MySQL memakai pool sendiri.
- Batasi `readersPerTable` dengan `maxParallelReaders` seperti yang dijanjikan README.
  - **Status:** diperbaiki di PR #22. Snapshot memakai min(pembaca per tabel job, maks pembaca paralel koneksi sumber).

### T1. MySQL `BOOLEAN` (`tinyint(1)`) dibaca sebagai bilangan, bukan boolean

Kolom `active BOOLEAN` di sumber MySQL menjadi:
- `smallint` di PostgreSQL (arah 2) dan di MySQL (arah 8);
- **Int32 0/1** di MongoDB (arah 5, 5.000 dokumen, BSON `int`, bukan `bool`).

Validator menganggap sama karena nilainya memang 0/1. Arah sebaliknya benar: boolean PostgreSQL menjadi `tinyint(1)` di MySQL dan `bool` di MongoDB. Sumber MySQL memang tidak membedakan `BOOLEAN` dari `TINYINT(1)`, tetapi konvensi umum (termasuk mysql2 dan kebanyakan alat migrasi) memperlakukan `tinyint(1)` sebagai boolean. Akibatnya bagi pengguna: kueri `WHERE active = true` di PostgreSQL target gagal (smallint vs boolean), dan dokumen MongoDB berisi angka.

Saran: petakan `tinyint(1)` ke `boolean` secara default (atau beri opsi di koneksi), dan tampilkan peringatan di *Cek rencana*. Tidak saya perbaiki karena mengubah tipe hasil untuk pipeline yang sudah ada, jadi butuh keputusan desain.

**Status (Desember 2026):** diperbaiki untuk pipeline baru (PR "TINYINT(1) MySQL menjadi boolean").
- Draft memberi kolom `tinyint(1)` tipe boolean, dan nilai selain 0/1 masuk error records.
- *Cek rencana* menjelaskannya.
- Pipeline lama tidak berubah, karena tabel targetnya sudah ada sebagai smallint.
- Tes integrasi `mysql-boolean.test.ts`: MySQL → PostgreSQL (snapshot, CDC, validasi full) dan MySQL → MySQL.

### T2. Decimal dari MongoDB kehilangan atau berubah skala di target relasional (validator: sama)

MongoDB tidak punya presisi/skala per field, jadi target dibuat tanpa skala yang tetap:
- **MongoDB → PostgreSQL**: kolom `numeric` tanpa presisi. Decimal128 `-4208.10` tersimpan `-4208.1`, dan `0.10` menjadi `0.1`. Terjadi di 2.002 baris (semua nilai dengan nol di belakang).
- **MongoDB → MySQL**: `DECIMAL(65,30)`. `-4920.81` tersimpan `-4920.810000000000000000000000000000` (20.000 baris), dan bagian bulat hanya muat 35 digit, padahal Decimal128 bisa jauh lebih besar. *Cek rencana* memang memperingatkan pembulatan di belakang koma, tetapi tidak menyebut batas 35 digit di depan koma.

Nilainya sama dan validator lolos, tetapi teks/skala yang dilihat pengguna berbeda (persis kasus "0.10 vs 0.1" di tugas).

**Status (Desember 2026):** skala tidak ditetapkan otomatis dari sampel, karena dokumen berikutnya dengan lebih banyak digit akan dibulatkan diam-diam.
- Inferensi skema kini mencatat digit terbanyak di depan dan di belakang koma di sampel.
- *Cek rencana* menjelaskan perilakunya dan menyarankan tipe asli (mis. `numeric(18,2)` / `DECIMAL(18,2)`) yang bisa diisi di pemetaan.
- Peringatan `DECIMAL(65,30)` kini menyebut batas 35 digit di depan koma. Saran: simpulkan presisi/skala dari sampel dokumen (mis. `numeric(12,2)` bila semua sampel 2 desimal), atau biarkan pengguna mengisinya di pemetaan dengan bawaan yang lebih masuk akal. Validator juga sebaiknya bisa melaporkan perbedaan skala sebagai peringatan.

### T3. Perubahan tipe yang wajar (bukan bug, dicatat)

- Sumber MongoDB → relasional: Date menjadi `timestamp with time zone` (PG) / `DATETIME(6)` (MySQL). `born` yang aslinya "tanggal" ikut menjadi timestamp pukul 00:00 UTC, karena BSON tidak punya tipe tanggal saja. Nilainya tepat dan tidak bergeser zona.
- Relasional → MongoDB: `timestamp(3)`/`DATETIME(3)` dianggap UTC dan menjadi Date (milidetik); `date` menjadi Date 00:00 UTC. Keduanya diperingatkan di *Cek rencana*. Data uji sengaja bermilidetik; nilai bermikrodetik pasti terpotong ke milidetik.
- Kunci dari relasional → MongoDB: dokumen berisi `_id` **dan** `id` (nilai sama, diperiksa di semua dokumen).
- Sumber MongoDB → relasional: kolom kunci bernama `_id` plus kolom `_extra` (JSON) yang di uji ini selalu NULL. Mengganti `_id` menjadi `id` harus dilakukan manual di pemetaan.
- Teks MySQL → MySQL: `TEXT` menjadi `longtext`. Dari PG `text` juga menjadi `longtext` di MySQL. `VARCHAR(255)` MySQL menjadi `character varying` tanpa panjang di PG.

### T4. Perilaku lain yang diamati

- Selama dijeda, target tidak berubah di semua arah. Setelah dilanjutkan, perubahan saat jeda tiba dalam ±4 dtk, tanpa baris ganda. Slot PostgreSQL tetap ada selama jeda, sesuai harapan.
- Jeda berlangsung 6–11 dtk, lebih pendek dari lease 30 dtk, jadi perilaku jeda yang melewati lease tidak teramati. Sesuai tugas, ini tidak dipaksakan. Job yang dijeda melepas worker, jadi lease sebenarnya tidak berlaku selama jeda.
- Ubah kunci utama (`UPDATE ... SET id = 300000 WHERE id = 3000`) diterapkan benar di PG dan MySQL: baris lama hilang, baris baru ada.
- Transaksi 2.000 perubahan diterapkan utuh dalam ±4 dtk di semua arah.
- Lag puncak terbesar 4,0 dtk (sumber MySQL). Lag selalu kembali ke 0 dalam ≤ 7 dtk setelah perubahan terakhir.
- Grafik lag per menit menggabungkan menit akhir snapshot dengan awal CDC, jadi puncaknya (5,7 dan 9,7 dtk pada sumber MongoDB) lebih besar daripada lag CDC sebenarnya (≤ 0,7 dtk). Bisa membingungkan saat dibaca.
  - **Status (Desember 2026):** angkanya benar, bukan salah gabung. Perubahan selama snapshot baru diterapkan setelah snapshot selesai, jadi data itu memang menunggu selama itu. Sejak PR #27, keterangan grafik "Riwayat lag" pada job Snapshot + CDC menjelaskan asal puncak itu.

### Catatan metode

- **Bug pembanding sendiri (sudah diperbaiki, bukan bug aplikasi):** run pertama PG → MySQL melaporkan 36 `score` berbeda (`91.79100000000001` vs `91.791`). MySQL menyimpan nilainya dengan benar; protokol teks `mysql2` yang membulatkan DOUBLE ke 15 digit. Aplikasi sudah mengakali hal ini dengan `typeCast` (`connector.ts`); pembanding sekarang memakai cara yang sama.
- Koneksi aplikasi: PostgreSQL memakai user `rm` (pemilik DB uji `mx_*`), MySQL memakai `root`, karena `rm` tidak punya hak tulis di `mx_*` dan grant sengaja tidak diubah. Kredensial MongoDB dikirim lewat kolom username/password (tersimpan terenkripsi), bukan di URI.
- Dua restart `rm-api`: pertama untuk membebaskan job yang macet (B1), kedua untuk memuat build `main` setelah PR #7. Keduanya saat tidak ada job lain yang berjalan.

## Cabang perbaikan

`perbaikan/pool-mysql-snapshot`: perubahan di `server/src/connectors/mysql/connector.ts` dan tes baru `server/test/integration/mysql-readers.test.ts`.

Commit `6f74894`. Hasil tes di VM:
- `mysql-readers.test.ts` pada kode `main`: **gagal** ("pool macet (deadlock)" setelah 30 dtk). Dengan perbaikan: **lolos**.
- `TEST_SLOW_FACTOR=3 npx vitest run test/integration/mysql-readers.test.ts test/integration/e2e.test.ts test/integration/recovery.test.ts`: **3 file, 16/16 tes lolos** (159 dtk).
- `npm run typecheck` (server): bersih. `npm run lint` tidak memeriksa folder `server/`.

Sudah digabung ke `main` lewat PR #7 (`6e45051`).

### Uji ulang setelah PR #7

`main` `6e45051` dibuild (`npm run build`), lalu `rm-api` di-restart saat tidak ada job aktif. Ketiga arah bersumber MySQL dijalankan berurutan dengan setelan default (tanpa `--serial`; `tableParallelism` 2, `readersPerTable` 4):

| Arah | Snapshot | Validasi snapshot | CDC | Validasi CDC | Jeda/lanjutkan | Bersih |
|---|---|---|---|---|---|---|
| MySQL → PostgreSQL | ✓ 20.000 baris, 1,2 dtk | ✓ 0 beda | ✓ | ✓ 5.025/15.725 | ✓ ganda 0 | ✓ |
| MySQL → MongoDB | ✓ 20.000 baris, 8,0 dtk | ✓ 0 beda | ✓ | ✓ 5.025/15.725 | ✓ ganda 0 | ✓ |
| MySQL → MySQL | ✓ 20.000 baris, 8,7 dtk | ✓ 0 beda | ✓ | ✓ 5.025/15.725 | ✓ ganda 0 | ✓ |

Tidak ada lagi macet di snapshot. Log `rm-api` sejak restart tanpa warn/error (selain deprecation `pgpass`); tidak ada sisa job aktif, slot, DB `mx_*`, atau thread `Binlog Dump`. Lag puncak CDC MySQL → MySQL 5,2 dtk (sebelumnya 3,9 dtk dengan `tableParallelism: 1`); target tetap identik 3,5 dtk setelah perubahan terakhir. Temuan T1 (boolean MySQL menjadi bilangan) tidak terpengaruh perbaikan ini dan masih berlaku.

Hasil mentah: `hasil/my-pg.json`, `hasil/my-mg.json`, `hasil/my-my.json`. Hasil putaran pertama dengan `tableParallelism: 1` dipindah ke `hasil/<arah>-serial.json`.
