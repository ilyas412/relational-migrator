# Tugas VM: pasang dan uji Fase 2 (notifikasi dan jadwal)

Kerjakan dari `~/rm` sebagai user `dev`. Baca `AGENTS.md` dan bagian "Notifikasi" dan "Jadwal job" di `README.md` dulu.

## Aturan
- Jangan cetak password, token, URI berisi password, atau isi `~/rahasia.txt` ke terminal, log, laporan, atau commit.
- Cluster Mongo 192.168.0.x hanya dibaca; tugas ini tidak perlu menyentuhnya.
- Jangan buat kanal Telegram atau email: token bot dan password SMTP akan diisi pengguna sendiri lewat UI.
- Jangan push ke `main`. Laporan boleh di-push ke cabang `laporan/fase2` (pengguna sudah mengizinkan); isinya tidak boleh memuat rahasia atau isi data nasabah.

## 1. Pasang
1. `git -C ~/rm checkout main && git -C ~/rm pull`. Pastikan `git log --oneline -3` memuat merge cabang `fase2/notifikasi-jadwal`. Kalau belum ada, berhenti dan laporkan bahwa PR-nya belum di-merge.
2. `cd ~/rm && npm run setup` (ada dependensi baru: `nodemailer`), lalu `npm run build:all` dan `sudo systemctl restart rm-api rm-web`.
3. Pastikan `systemctl is-active rm-api rm-web` = active, dan migrasi `003_notifications.sql` tercatat di tabel `schema_migrations` database `universal_migrator`.

## 2. Tes otomatis
`cd ~/rm && npm run typecheck && npm run lint && TEST_SLOW_FACTOR=3 npm test --prefix server`. Catat jumlah lolos/gagal. Kalau ada yang gagal, ulangi file yang gagal sekali lagi untuk membedakan gagal sungguhan dari kelambatan disk.

## 3. Uji di aplikasi yang berjalan (lewat API di 127.0.0.1:4000, login admin dari `~/rahasia.txt`)
1. Cek zona waktu server (`timedatectl`). `PUT /api/settings/app`: `publicUrl` = `http://192.168.0.62:3000`, `scheduleTimezone` = `Asia/Jakarta`, `lagThresholdSeconds` = 300, `lagSustainMinutes` = 5.
2. `POST /api/schedule/preview` dengan `{"cron":"0 2 * * *"}`: lima run berikutnya harus jam 02:00 WIB (19:00 UTC).
3. Jalankan penerima webhook sementara di `127.0.0.1:4999` (skrip Node kecil yang mencatat body ke `/tmp/hook.log`). Buat kanal webhook "uji-fase2" format `json` ke penerima itu, untuk semua kejadian. Kirim uji lewat `POST /api/notifications/test` dengan `channelId`; pastikan masuk.
4. Buat job snapshot kecil PostgreSQL `uji_sumber` → `uji_target` (tabel uji yang sudah ada atau tabel baru 1.000 baris di `uji_sumber`). Jalankan; pastikan penerima mendapat `job.completed` dengan `link` mengarah ke `http://192.168.0.62:3000/jobs/<id>`.
5. Hapus beberapa baris di target, jalankan validasi `count`; pastikan `validation.failed` masuk.
6. Matikan penerima sebentar, jalankan job itu lagi, pastikan riwayat (`GET /api/notifications/history`) menunjukkan pengiriman tertunda dengan error yang jelas; hidupkan penerima, `POST /api/notifications/deliveries/<id>/retry`, pastikan terkirim.
7. Buka UI dengan Playwright (Chromium headless, login lewat `/login`), Pengaturan → "Notifikasi & jadwal": screenshot 1440 px dan 390 px ke `~/rm/laporan/fase2/`. Catat error konsol, dan pastikan tidak ada geseran horizontal di 390 px.
8. Bersihkan: hapus kanal "uji-fase2", job dan pipeline uji yang dibuat di langkah ini, hentikan penerima webhook. Pengaturan umum dari langkah 1 dibiarkan.

## 4. Laporan
Tulis `~/rm/laporan/fase2/LAPORAN.md`: tabel tiap langkah (lolos/gagal, angka, catatan) dan screenshot. Lalu:

```
cd ~/rm && git checkout -b laporan/fase2 && git add laporan/fase2 && git commit -m "Laporan uji Fase 2" && git push -u origin laporan/fase2 && git checkout main
```

Kalau menemukan bug, jangan diperbaiki di cabang laporan; jelaskan di laporan beserta log-nya. Terakhir, tampilkan ringkasan singkat ke pengguna dan sebutkan bahwa kanal Telegram/email bisa ia tambahkan sendiri di Pengaturan → Notifikasi & jadwal.
