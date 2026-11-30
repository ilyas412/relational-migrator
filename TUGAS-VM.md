# Tugas VM: uji semua arah database ke database, satu per satu

Kerjakan dari `~/rm` sebagai user `dev`, di cabang `main` yang sudah terpasang (`rm-api` dan `rm-web` aktif). Baca `AGENTS.md`, `README.md`, dan `HANDOFF.md` dulu.

## Tujuan
Membuktikan setiap pasangan database bisa dimigrasi dan diikuti perubahannya (CDC) dengan data identik, di kedua arah. Sembilan arah, dikerjakan berurutan, satu selesai baru lanjut ke berikutnya:

1. PostgreSQL → MySQL
2. MySQL → PostgreSQL
3. PostgreSQL → MongoDB
4. MongoDB → PostgreSQL
5. MySQL → MongoDB
6. MongoDB → MySQL
7. PostgreSQL → PostgreSQL
8. MySQL → MySQL
9. MongoDB → MongoDB

Satu arah yang gagal tidak menghentikan yang lain: catat kegagalannya lengkap, lalu lanjut ke arah berikutnya.

## Aturan
- Jangan cetak password, URI berisi password, atau isi `~/rahasia.txt` ke terminal, log, laporan, atau commit.
- Cluster MongoDB 192.168.0.180/181/184 dipakai bersama. Pakai hanya database sementara berawalan `rm_mx_`, jangan sentuh database lain, jangan stop anggota atau ubah konfigurasi replica set, dan hapus semua database `rm_mx_*` setelah selesai. Kredensial ada di `~/mongo-rm.uri`. Kalau file itu sudah tidak ada, berhenti di arah yang butuh MongoDB dan tanyakan kepada pengguna; jangan mencarinya di tempat lain.
- Volume kecil supaya cluster bersama tidak terbebani: maksimal 20.000 dokumen per koleksi MongoDB.
- Database PostgreSQL/MySQL uji berawalan `mx_` (buat dan hapus sendiri). Jangan sentuh `universal_migrator`, `migrasi_nyata`, atau database lain yang sudah ada.
- Jangan jalankan job lain selama uji berjalan. Satu arah pada satu waktu.
- Jangan push ke `main`. Skrip dan laporan di-push ke cabang `uji/matriks-db` (boleh push biasa, tanpa force).
- Bug yang ditemukan: jangan diperbaiki di cabang `uji/matriks-db`. Catat di laporan dengan log dan langkah mengulang. Bila perbaikannya jelas dan kecil, buat di cabang terpisah `perbaikan/<nama>` beserta tes, push, dan sebutkan di laporan; jangan menggabungkannya ke `main`.

## Data uji (sama untuk semua arah)
Dua tabel (di MongoDB: dua koleksi):
- `mx_customers`: `id` int (kunci), `name` text, `email` text nullable, `balance` decimal(12,2), `active` boolean, `score` double, `born` date, `created_at` timestamp, `notes` text.
- `mx_orders`: `id` int (kunci), `customer_id` int, `total` decimal(12,2), `status` text, `placed_at` timestamp.

Isi awal: 5.000 customer dan 15.000 order, ditambah baris tepi yang wajib ada:
- nilai NULL di `email` dan `notes`; string kosong; teks Unicode (aksara Jawa/Arab/emoji), tanda kutip, backslash, baris baru, tab; teks 10 KB;
- `balance` negatif, `0.00`, dan `9999999999.99`; `score` sangat kecil dan sangat besar; `id` mendekati batas int 32-bit;
- tanggal 1970-01-01, 2038-01-19, dan 2099-12-31; `born` pada 29 Februari.

Untuk arah dengan sumber MongoDB, isi koleksi dengan dokumen yang setara (tipe BSON: Int32, Decimal128, Date, Boolean, Double, String, null). Tulis satu skrip pembuat data per mesin; simpan di `server/scripts/matrix.ts` supaya bisa diulang.

## Langkah tiap arah
1. Buat database/koleksi sumber dan target baru (`mx_...`), isi sumber dengan data uji. Buat koneksi, draf pemetaan, pipeline, dan job `snapshot_cdc` lewat API (127.0.0.1:4000, login admin dari `~/rahasia.txt`) seperti pengguna melakukannya di UI.
2. **Snapshot**: tunggu sampai CDC berjalan. Jalankan validasi `full`. Hasil harus 0 perbedaan, dan jumlah baris sama persis.
3. **CDC**: saat job berjalan, ubah sumber:
   - 100 insert, 100 update (termasuk kolom bernilai NULL menjadi terisi dan sebaliknya), 50 delete, dan satu transaksi (atau batch) 2.000 perubahan sekaligus;
   - satu perubahan kunci utama (bila mesin sumbernya mengizinkan).
   Tunggu lag turun mendekati 0, lalu validasi `full` lagi: 0 perbedaan. Catat lag puncak dan waktu sampai lag turun.
4. **Jeda dan lanjutkan**: jeda job, ubah sumber (10 insert, 10 update, 5 delete), lanjutkan, tunggu lag ~0, validasi `full`: 0 perbedaan, tanpa baris ganda.
5. **Selesaikan** job (hentikan CDC). Pastikan sumber PostgreSQL tidak menyisakan replication slot atau publication, dan MySQL/MongoDB tidak menyisakan sisa pembacaan.
6. Catat per arah: lolos/gagal tiap langkah, waktu snapshot, baris per detik, lag puncak, jumlah error records (harus 0), peringatan atau error di log job dan di `journalctl -u rm-api`.
7. Bersihkan: hapus database/koleksi sementara dan job/pipeline/koneksi uji untuk arah itu sebelum lanjut ke arah berikutnya.

## Hal yang diperhatikan khusus
- Pemetaan tipe di setiap arah: decimal tidak boleh kehilangan presisi, tanggal tidak boleh bergeser zona waktu, boolean dan NULL harus tetap sama, teks Unicode harus utuh. Bila validator menganggap sama padahal berbeda kasat mata (mis. `0.10` vs `0.1`), laporkan sebagai temuan.
- Sumber MongoDB: dokumen dengan field yang hilang di sebagian dokumen harus menjadi NULL di target.
- Target MongoDB: tipe yang dihasilkan di koleksi (periksa dengan `typeof`/BSON type), bukan hanya nilainya.
- Perilaku bila jeda panjang melewati lease job (jangan dipaksakan; cukup catat bila terjadi).

## Laporan
Tulis `~/rm/laporan/matriks-db/LAPORAN.md`: satu tabel ringkas 9 arah × langkah (snapshot, validasi snapshot, CDC, validasi CDC, jeda/lanjutkan, bersih), lalu rincian per arah dan daftar temuan (bug, keanehan, saran). Push:

```
cd ~/rm && git checkout -b uji/matriks-db && git add server/scripts laporan/matriks-db && git commit -m "Uji matriks database ke database" && git push -u origin uji/matriks-db && git checkout main
```

Kerjakan dari satu arah ke arah lain tanpa menunggu persetujuan; tampilkan satu baris status setiap arah selesai. Di akhir, tampilkan ringkasan: berapa dari 9 arah yang lolos penuh, temuan terpenting, dan bahwa laporan sudah di-push.
