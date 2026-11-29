# Tugas VM: hentikan job `nyata` dan verifikasi daftar koleksi ringan

Kerjakan dari `~/rm` sebagai user `dev`. Kode yang harus berjalan adalah `main` (`d7f29c2` atau lebih baru), yang sudah dipasang dan di-restart pengguna. Baca `AGENTS.md`, `README.md`, dan `HANDOFF.md` dulu.

## Aturan
- Jangan cetak password, URI berisi password, atau isi `~/rahasia.txt` ke terminal, log, laporan, atau commit.
- Cluster Mongo 192.168.0.180/181/184 dipakai bersama. Hanya baca. Jangan ubah database lain, jangan stop anggota, jangan ubah konfigurasi replica set.
- Jangan push ke `main`. Laporan di-push ke cabang `laporan/verifikasi-katalog`.
- Kalau ada langkah yang gagal, catat apa adanya di laporan (perintah, keluaran, log). Jangan menutupi kegagalan.

## 1. Pastikan versi yang berjalan
- `git -C ~/rm log --oneline -1` harus menunjukkan `d7f29c2` atau lebih baru.
- `systemctl is-active rm-api rm-web` harus `active` untuk keduanya.

## 2. Hentikan job CDC `nyata` (keputusan pengguna: selesaikan)
- Login ke API `http://127.0.0.1:4000` memakai akun admin dari `~/rahasia.txt`. Baca nilainya ke variabel shell, jangan dicetak.
- Cari job bernama `nyata` (`GET /api/jobs`). Catat status, lag, dan jumlah baris sebelum dihentikan.
- Hentikan dengan `POST /api/jobs/<id>/stop` (sama dengan tombol "Selesaikan CDC").
- Tunggu sampai statusnya `completed` (maksimal 2 menit). Catat status akhir dan baris log terakhir job.
- Jangan hapus database `migrasi_nyata` maupun kolom `nasabah_*`. Pengguna memutuskan data itu dipertahankan.

## 3. Verifikasi daftar koleksi ringan pada koneksi MongoDB jamkrindo
Cari id koneksi jamkrindo lewat `GET /api/connections`.

a. Katalog: ukur `time` untuk `GET /api/connections/<id>/schema`.
   - Harapan: selesai dalam hitungan detik (sebelumnya lebih dari 25 menit).
   - Hitung jumlah koleksi. Harapan: 77, tanpa `system.*`.
   - Hitung berapa entri yang punya `light: true`. Koleksi yang sudah dipakai pipeline `nyata` (3 koleksi) harus punya kolom lengkap, tidak `light`.

b. Muat ulang: ukur `time` untuk `GET /api/connections/<id>/schema?refresh=1`. Harapan: tetap cepat, karena hanya daftar dan 3 koleksi tadi yang dibaca ulang.

c. Satu koleksi yang belum pernah dibaca: pilih koleksi kecil dari katalog. Ukur `GET /api/connections/<id>/schema?tables=<nama>`. Harapan: kolom dan kunci koleksi itu terbaca. Setelah itu, panggil katalog lagi: koleksi itu sekarang tidak `light`.

d. UI dengan Playwright (Chromium headless, login lewat form `/login` di `http://127.0.0.1:3000`):
   - Halaman Koneksi jamkrindo: daftar muncul dan entri ringan bertuliskan "koleksi". Klik koleksi dari langkah c dan pastikan kolomnya tampil.
   - Editor pipeline `nyata`: buka dialog tambah tabel. Daftar koleksi muncul cepat.
   - Simpan screenshot ke `~/rm/laporan/` (format png, lebar 1440).
   - Cek konsol browser dan catat error-nya, kalau ada.

e. Stabilitas: `journalctl -u rm-api --since "-30 min" --no-pager | grep -iE "error|warn|fatal"` dan `systemctl show rm-api -p NRestarts`. Catat hasilnya.

## 4. Laporan
Tulis `~/rm/laporan/VERIFIKASI-KATALOG.md` berisi tabel tiap langkah (lolos/gagal, angka waktu, catatan) dan screenshot dari langkah 3d. Lalu:

```
cd ~/rm && git checkout -b laporan/verifikasi-katalog && git add laporan && git commit -m "Laporan verifikasi daftar koleksi ringan" && git push -u origin laporan/verifikasi-katalog && git checkout main
```

Kalau menemukan bug, jangan memperbaikinya di cabang laporan. Jelaskan di laporan beserta log-nya. Perbaikan dikerjakan terpisah.

Terakhir, tampilkan ringkasan singkat ke pengguna: apa yang lolos, apa yang gagal, dan bahwa laporannya sudah di-push.
