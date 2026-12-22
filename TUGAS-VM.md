# Tugas Fase 4: disk penuh, driver MongoDB, keamanan lanjutan, TLS

Keputusan pemilik repo (user), dijawab langsung di chat pada 22 Des 2026:
- Peran `viewer` TIDAK boleh melihat isi baris data nyata (hanya struktur, jumlah, status).
- Pesan galat database di respons 500: TETAP seperti sekarang (jangan diubah).
- Pembersihan disk VM: BOLEH, hanya data uji yang aman (daftar di Tahap 1), tanpa menyentuh Oracle, SQL Server, `universal_migrator`, `migrasi_nyata`, `~/cadangan`, `~/backup`.
- TLS: BOLEH dipasang di VM (Nginx port 8443, sertifikat self-signed); port 3000 HTTP tetap jalan.
Keputusan lain tidak diberikan user; untuk hal di luar daftar ini jangan berasumsi, tulis di laporan sebagai butuh keputusan.

Kerjakan semua tahap berurutan tanpa berhenti bertanya, kecuali tindakan tidak bisa dibatalkan yang bisa dipilih dua arah. Tahap buntu: catat alasan, lanjut ke berikutnya.

## Aturan tetap
- Jangan merge ke `main`, jangan force-push, jangan buka atau merge PR. Satu cabang per tahap, dari `origin/main` terbaru. Verifikasi tiap push: `git ls-remote --heads origin <cabang>` = `git rev-parse HEAD`.
- Jangan mencetak isi `.env`, `~/rahasia.txt`, `~/mongo-rm.uri`, `~/sqlserver-rm.env`, `RM_SECRET_KEY`, atau password apa pun.
- MongoDB cluster bersama: hanya database `rm_*` sementara, jangan menyentuh konfigurasi replica set. PostgreSQL/MySQL: hanya `st_*`/`mx_*`. Oracle: `RM_*`. SQL Server: `rm_*`.
- Jangan me-restart `rm-api`/`rm-web` bila ada job `running`.
- Sebelum push: `npm run typecheck`, `npm run lint`, `cd server && npx vitest run test/unit` bersih.
- Laporan lengkap walau plugin hemat token aktif: tabel dan angka tidak boleh dipangkas.

## Tahap 1: Disk 99% penuh (cabang `fase4/operasional` untuk skrip pemantauan)
Sisa disk 2,0 GB. Pemakai terbesar: binlog MySQL (~4 GB), image dan volume Oracle.
1. Ukur dulu (`df -h`, `du -xh --max-depth=2` pada home, `/var/lib/mysql`, penyimpanan container; jangan mencetak isi berkas). Tulis tabel pemakai terbesar.
2. Boleh dikerjakan: `PURGE BINARY LOGS BEFORE NOW() - INTERVAL 1 DAY` di MySQL uji dan atur `binlog_expire_logs_seconds=172800` (cadangkan berkas konfigurasi dulu; restart MySQL hanya bila tidak ada job `running` atau uji berjalan); hapus `/tmp` dan folder hasil uji sementara milik `dev` yang lebih dari 3 hari; `podman image prune` hanya untuk image yang tidak dipakai container mana pun (periksa daftarnya, jangan `-a` buta); hapus database yatim `st_*`/`mx_*`/`rm_*` sisa uji (daftar dulu, hapus hanya yang polanya cocok dan tidak dipakai job); `journalctl --vacuum-size=200M`; `dnf clean all`.
3. DILARANG dihapus: volume Oracle dan SQL Server, `universal_migrator`, `migrasi_nyata`, `~/cadangan`, `~/backup`, berkas `.env` dan rahasia.
4. Bila sisa disk masih di bawah 8 GB setelah langkah 2: lapor pilihan ke user (pindahkan volume Oracle ke disk lain, atau hapus image Oracle dan unduh ulang saat perlu); jangan memilih sendiri.
5. Tambah pemantauan: `deploy/cek-disk.sh` + timer systemd yang menulis peringatan ke journal bila disk > 85%. Dokumentasikan di `docs/PEMASANGAN.md`. Push `fase4/operasional`.

## Tahap 2: Driver MongoDB 7.x (cabang `fase4/mongodb-driver`)
`npm audit` Fase 3 menandai driver `mongodb` (advisory kritis).
1. Baca catatan rilis driver 7.x (perubahan yang memecahkan kompatibilitas), nilai dampaknya ke `server/src/connectors/mongodb/` (change streams, resume token, opsi koneksi, tipe BSON/`Long`/`ObjectId`, timeout seleksi server). Cek versi server MongoDB cluster uji masih didukung driver 7.x; bila tidak, STOP tahap ini dan lapor.
2. Naikkan driver, perbaiki kode. Jalankan unit, integrasi MongoDB, `matrix.ts` untuk SEMUA arah yang melibatkan MongoDB (mg-pg, pg-mg, mg-my, my-mg, mg-ora, ora-mg, mg-sql, sql-mg, mg-mg), dan `ketahanan.ts` untuk mg-pg dan pg-mg (semua skenario). Uji juga melanjutkan job CDC dari resume token/checkpoint yang dibuat kode `main` (driver lama) setelah upgrade.
3. Lampirkan `npm audit --omit=dev` sebelum dan sesudah. Push dengan `laporan/mongodb-driver/LAPORAN.md`.

## Tahap 3: Keamanan lanjutan (cabang `fase4/keamanan-lanjutan`)
1. **Viewer tanpa isi baris nyata.** Tegakkan di API, bukan hanya UI: inventarisasi SEMUA rute yang mengembalikan isi baris sumber atau target (preview pipeline, contoh baris, error records, hasil validasi yang memuat nilai, ekspor). Peran `viewer` (juga viewer dengan cakupan terbatas) ditolak 403 atau mendapat versi tanpa nilai; operator dan admin tidak berubah. Tambahkan tes per rute dan UI yang menyembunyikan tombol/tab terkait untuk viewer dengan pesan jelas. Perbarui matriks rute × peran.
2. **Proxy tepercaya di mesin lain.** Variabel `RM_TRUSTED_PROXIES` (daftar IP/CIDR; kosong = hanya loopback seperti sekarang): `X-Forwarded-For` hanya dipercaya dari peminta di daftar. Uji: di luar daftar tidak bisa memalsukan; di dalam daftar dipercaya; format salah ditolak saat start dengan pesan jelas. Dokumentasikan di `.env.example` dan `docs/PEMASANGAN.md`.
3. **CSP berbasis nonce**: kerjakan hanya bila tidak mengubah perilaku UI di Next.js 16. BACA `node_modules/next/dist/docs/` (CSP dan nonce) dulu, jangan mengandalkan ingatan versi lama. Buktikan 0 pelanggaran CSP di 7 halaman (Playwright, login nyata). Bila butuh render dinamis penuh yang merusak performa atau fitur, jangan dipaksakan: tulis alasan di laporan dan lewati.
4. Jalankan ulang `server/scripts/audit-keamanan.ts` (instance uji port 4100), lampirkan sebelum/sesudah di `laporan/keamanan-lanjutan/LAPORAN.md`. Push.

## Tahap 4: TLS di VM (cabang `fase4/tls`)
1. Pasang Nginx sebagai reverse proxy TLS untuk `rm-web` dengan sertifikat self-signed, dengarkan di 8443. JANGAN mengganti port 3000. Teruskan header proxy dengan benar. `COOKIE_SECURE=true` hanya bila tidak memutus login lewat HTTP :3000; bila ia membuat login di :3000 gagal, jangan aktifkan global, jelaskan pilihan di laporan untuk user.
2. Uji nyata: login lewat `https://<host>:8443` (curl `-k` dan Playwright `ignoreHTTPSErrors`), cookie `Secure`, HSTS hanya di jalur HTTPS, SSE/WebSocket (bila dipakai halaman job) tetap hidup lewat proxy, `RM_TRUSTED_PROXIES` (Tahap 3) bekerja dengan Nginx lokal.
3. Perbarui bagian TLS di `docs/PEMASANGAN.md` dengan konfigurasi Nginx yang sudah diuji (dan petunjuk Let's Encrypt tanpa dijalankan). Push.

## Laporan akhir (di terminal)
Tabel: tahap, cabang, hasil, hash terakhir, tautan compare `https://github.com/ilyas412/relational-migrator/compare/main...<cabang>?expand=1`, sisa disk sebelum dan sesudah Tahap 1, dan daftar pendek yang butuh keputusan user. Lalu BERHENTI. Jangan merge apa pun.
