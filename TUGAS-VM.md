# Tugas Fase 5: rapikan menjelang rilis

Kerjakan semua tahap berurutan tanpa berhenti bertanya. Tahap buntu: catat alasan, lanjut ke berikutnya. Keputusan yang belum diberikan pemilik (mis. `COOKIE_SECURE`, HSTS, port 443, menghapus database lama atau image Oracle, mengubah anggota cluster MongoDB) JANGAN diambil; cukup tulis di laporan.

## Aturan tetap
- Jangan merge ke `main`, jangan force-push, jangan buka atau merge PR. Satu cabang per tahap dari `origin/main` terbaru; verifikasi tiap push dengan `git ls-remote --heads origin <cabang>` = `git rev-parse HEAD`.
- Jangan mencetak atau memuat ke screenshot/commit: isi `.env`, `~/rahasia.txt`, `~/mongo-rm.uri`, `~/sqlserver-rm.env`, `RM_SECRET_KEY`, password, atau IP publik.
- Database uji hanya `st_*`/`mx_*`/`rm_*` (Oracle `RM_*`). Instance uji di port 4100/3100 dengan database metadata `st_*`; produksi 4000/3000 tidak disentuh.
- Sebelum push: `npm run typecheck`, `npm run lint`, `cd server && npx vitest run test/unit` bersih.
- Laporan lengkap walau plugin hemat token aktif.

## Tahap 1: Dependensi (cabang `fase5/dependensi`)
1. Naikkan `mysql2` dan `tar` ke versi yang menutup advisory tinggi (`npm audit --omit=dev` di `server/`). Baca catatan rilisnya dulu.
2. Uji: unit, integrasi MySQL, `matrix.ts` semua 9 arah yang melibatkan MySQL, `ketahanan.ts` my-pg dan pg-my. Lampirkan audit sebelum/sesudah di `laporan/dependensi/LAPORAN.md`. Push.

## Tahap 2: Uji sebagai pengguna baru + panduan pengguna (cabang `fase5/panduan`)
1. Di instance uji dengan data contoh toko (pelanggan, produk, pesanan), lakukan alur lengkap HANYA lewat UI (Playwright), seperti orang yang belum pernah memakai aplikasi: buat admin, buat koneksi, tes koneksi, buat pipeline dengan processor mask dan filter, jalankan snapshot+CDC, pantau lag, jeda/lanjut, validasi, jadwal, notifikasi, buat pengguna operator dan viewer dan masuk sebagai masing-masing. Lakukan di lebar 1440 dan 390.
2. Catat setiap hambatan: teks membingungkan atau berbahasa campur, pesan galat tanpa petunjuk, tombol yang tidak jelas, tata letak rusak di 390, keadaan kosong tanpa arahan, galat konsol. Perbaiki yang jelas bug atau teks (BACA `node_modules/next/dist/docs/` sebelum mengubah frontend). Perubahan fitur atau desain besar jangan dikerjakan, cukup usulkan di laporan.
3. Tulis `docs/PANDUAN-PENGGUNA.md` (bahasa Indonesia sederhana, untuk orang non-DBA): langkah demi langkah alur di atas dengan screenshot asli (data contoh saja) di `docs/gambar/`, arti setiap status job, arti lag, apa yang dilakukan saat job gagal. Setiap langkah harus sudah benar-benar dicoba. Tautkan dari README.
4. `laporan/panduan/LAPORAN.md`: tabel hambatan (gejala, diperbaiki atau diusulkan). Push.

## Tahap 3: Diagnosis MongoDB lokal (HANYA BACA, tanpa cabang)
Sejak disk penuh 22 Des: `mongod.service` (29019) mati dan rotasi `/data/mongodb.log` (anggota 28018, dikelola Ops Manager) gagal. Jangan me-restart, mengubah konfigurasi, menghapus atau memotong berkas apa pun. Kumpulkan: status layanan, baris galat terakhir di log dan journal (samarkan host, user, dan URI), kepemilikan/izin berkas log, ukuran dan laju tumbuhnya, sisa disk. Tulis di laporan akhir: penyebab yang paling mungkin, apa yang perlu dilakukan pengelola cluster, dan risikonya.

## Laporan akhir (di terminal)
Tabel: tahap, cabang, hasil, hash terakhir, tautan compare `https://github.com/ilyas412/relational-migrator/compare/main...<cabang>?expand=1`, hasil diagnosis Tahap 3, dan daftar keputusan yang dibutuhkan. Lalu BERHENTI. Jangan merge apa pun.
