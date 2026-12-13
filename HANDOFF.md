# Serah terima

Proyek: alat migrasi DB dua arah (PostgreSQL, MySQL, MongoDB). Frontend Next.js 16 (:3000), backend Fastify/TypeScript (:4000) dengan worker. Baca `AGENTS.md` dan `README.md` dulu. Next.js di sini punya perubahan besar, jadi baca `node_modules/next/dist/docs/` sebelum mengubah kode frontend.

## Status (Desember 2026): Fase 2 selesai

- **Fase 1 (MVP):** snapshot + CDC dengan checkpoint, pipeline dan processor, Row Identity, validasi, error records, monitoring ala GoldenGate, peran pengguna.
- **Fase 2:**
  - Notifikasi: Telegram, email, webhook JSON/Slack/Teams/Discord.
  - Jadwal cron dengan zona waktu.
  - Cakupan akses per pengguna.
  - Perbaikan dari uji di VM: matriks 9 arah, ketahanan 297 kasus, stres, hak akses.
- Semua PR digabung ke `main`. Ringkasan tiap uji dan temuannya ada di `laporan/*/LAPORAN.md`; daftar laporannya di bagian "Laporan uji" README.
- Tes: `npm run lint`, `npm run typecheck`, dan `npm test --prefix server` (unit + integrasi). Di VM pakai `TEST_SLOW_FACTOR` dari `server/.env`.

## VM uji (RHEL 9.5, user `dev`, 2 CPU, 7,8 GB RAM, disk lambat)

- Layanan systemd: `rm-api` (`server/dist`, 127.0.0.1:4000) dan `rm-web` (:3000), berjalan dari `~/rm` cabang `main`.
- Deploy:
  ```
  git pull && npm run build:all && sudo systemctl restart rm-api rm-web
  ```
  Migrasi database metadata diterapkan otomatis saat `rm-api` start. Cadangkan dulu dengan `pg_dump universal_migrator` ke `~/cadangan/`.
- Kredensial ada di `~/rahasia.txt` dan `~/mongo-rm.uri` (chmod 600). Jangan dicetak ke log, chat, atau commit.
- Uji ujung ke ujung terhadap aplikasi yang berjalan. Semuanya membersihkan sisa ujinya sendiri.
  ```
  cd server
  npx tsx scripts/uji-hak-akses.ts            # cakupan akses (butuh PW_DIR berisi playwright-core untuk screenshot)
  npx tsx scripts/uji-jadwal-notifikasi.ts    # jadwal dan notifikasi (penerima webhook/SMTP lokal)
  npx tsx scripts/matrix.ts <arah>            # satu arah matriks, mis. pg-my
  npx tsx scripts/ketahanan.ts <arah> all     # chaos; me-restart postgresql/mysqld, jangan bersamaan uji lain
  npx tsx scripts/stress.ts <tahap>           # uji stres; lihat laporan/stres
  ```

## Aturan

- Cluster MongoDB 192.168.0.180/181/184 dipakai bersama:
  - pakai hanya database sementara berawalan `rm_` (uji: `rm_st_*`, `rm_mx_*`) dan hapus setelah selesai;
  - jangan ubah database lain;
  - tanya pengguna sebelum menyentuh anggota cluster (stop, ubah konfigurasi replica set).
- Database uji PostgreSQL/MySQL berawalan `st_` (atau `mx_` untuk matriks) dan dihapus setelah selesai. Jangan sentuh `universal_migrator` (metadata aplikasi) di luar aplikasi, dan jangan sentuh `migrasi_nyata`.
- Jangan force push dan jangan push langsung ke `main`; perubahan lewat cabang dan PR.
