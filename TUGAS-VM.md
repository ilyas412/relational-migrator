# Tugas VM: ulangi tes jeda/lanjutkan setelah perbaikan tes

Kerjakan dari `~/rm` sebagai user `dev`. Jangan mengubah kode aplikasi; tugas ini hanya menjalankan tes dan melaporkan.

## Latar belakang
Setelah perbaikan slot replikasi (di `main`, `78129cb`), tes `e2e.test.ts` "pause keeps the replication slot; ..." sudah lolos sampai perubahan tabel `customers`, tetapi gagal di asersi berikutnya (baris `order_items` 2000/9 belum ada di target). Dugaan: tes hanya menunggu perubahan pertama lalu langsung memeriksa yang kedua, padahal keduanya transaksi terpisah. Cabang `perbaikan/tes-jeda` membuat tes menunggu keduanya. Tugasmu membuktikan dugaan itu.

## Langkah
1. `cd ~/rm && git fetch origin && git checkout perbaikan/tes-jeda` (tes dijalankan dari sumber; layanan `rm-api` dan `rm-web` memakai build dari `main` dan tidak terpengaruh).
2. `cd ~/rm/server && TEST_SLOW_FACTOR=3 npx vitest run test/integration/e2e.test.ts test/integration/slot-release.test.ts 2>&1 | tail -40`. Jangan jalankan job lain di VM selama tes berjalan.
3. Kalau semuanya lolos, ulangi sekali lagi untuk memastikan hasilnya stabil (dua kali lolos berturut-turut).
4. Kalau tes itu masih gagal, jangan diperbaiki. Kumpulkan bukti dan laporkan:
   - pesan error lengkap dan asersi mana yang gagal;
   - apakah baris `order_items` 2000/9 akhirnya muncul di target (cek `tgt_my` beberapa detik setelah tes gagal, dan di log job);
   - status job A, jumlah error records, dan baris log job menjelang kegagalan (`SELECT ... FROM job_logs`/`job_error_records` di database `universal_migrator`; sesuaikan nama tabel dengan skemanya).
5. Selesai: `git checkout main` supaya VM kembali ke `main`.

## Aturan
- Jangan cetak password atau isi `~/rahasia.txt`.
- Jangan push apa pun dan jangan ubah `main`.
- Tampilkan ringkasan singkat ke pengguna: tes yang lolos/gagal (angka), apakah dugaan terbukti, dan langkah berikutnya yang disarankan.
