# Serah terima

Proyek: **Portage**, alat migrasi DB dua arah antar 5 database: PostgreSQL, MySQL, MongoDB, Oracle, SQL Server. Nama paket, service, dan database metadata tetap `universal-db-migrator` / `rm-*` / `universal_migrator`. Frontend Next.js 16 (:3000), backend Fastify/TypeScript (:4000) dengan worker. Baca `AGENTS.md` dan `README.md` dulu. Next.js di sini punya perubahan besar, jadi baca `node_modules/next/dist/docs/` sebelum mengubah kode frontend.

## Status (Desember 2026)

Fase 2: notifikasi, jadwal, hak akses, Oracle, dan SQL Server selesai dan terpasang di VM. Nama produk: Portage; 5 database (PostgreSQL, MySQL, MongoDB, Oracle, SQL Server).

- **Fase 1 (MVP):** snapshot + CDC dengan checkpoint, pipeline dan processor, Row Identity, validasi, error records, monitoring ala GoldenGate, peran pengguna.
- **Fase 2, sudah di `main`:**
  - Notifikasi: Telegram, email, webhook JSON/Slack/Teams/Discord.
  - Jadwal cron dengan zona waktu.
  - Cakupan akses per pengguna.
  - Perbaikan dari uji di VM: matriks 9 arah, ketahanan 297 kasus, stres, hak akses.
  - Konektor Oracle: snapshot `AS OF SCN`, CDC LogMiner, target `MERGE`; dua arah dengan PostgreSQL, MySQL, MongoDB. Hasil uji: `laporan/oracle/LAPORAN.md`.
  - Konektor SQL Server (PR #31): snapshot `SNAPSHOT` isolation dengan titik sambung lewat kunci tabel sesaat, CDC bawaan SQL Server (`cdc.fn_cdc_get_all_changes_*`, LSN), target `MERGE`; dua arah dengan PostgreSQL, MySQL, MongoDB, Oracle, SQL Server. Hasil uji: `laporan/sqlserver/LAPORAN.md`.
- Semua PR Fase 2 sudah digabung ke `main`. Ringkasan tiap uji dan temuannya ada di `laporan/*/LAPORAN.md`; daftar laporannya di bagian "Laporan uji" README.
- Tes: `npm run lint`, `npm run typecheck`, dan `npm test --prefix server` (unit + integrasi). Di VM pakai `TEST_SLOW_FACTOR` dari `server/.env`.

## Pemasangan dan cadangan

- Panduan memasang dari nol: `docs/PEMASANGAN.md` (diuji: clone baru, metadata `st_pasang`, port 4100/3100, job snapshot, cadangkan → hapus database → pulihkan).
- Cadangan: `deploy/cadangkan.sh` / `deploy/pulihkan.sh`, timer contoh `deploy/rm-cadangan.service` + `.timer` (belum dipasang di VM; VM masih memakai `~/bin/rm-backup.sh` via crontab, yang tidak menyalin `server/.env`).
- `API_URL` web ditetapkan saat build (`.next/routes-manifest.json`), bukan dari unit `rm-web`.

## VM uji (RHEL 9.5, user `dev`, 2 CPU, 7,8 GB RAM, disk lambat)

- Layanan systemd: `rm-api` (`server/dist`, 127.0.0.1:4000) dan `rm-web` (:3000), berjalan dari `~/rm` cabang `main`.
- Deploy:
  ```
  git pull && npm run build:all && sudo systemctl restart rm-api rm-web
  ```
  Migrasi database metadata diterapkan otomatis saat `rm-api` start. Cadangkan dulu dengan `pg_dump universal_migrator` ke `~/cadangan/`.
- Oracle uji: Oracle Free 23ai di podman (user `dev`, layanan systemd user `oracle-rm`, 127.0.0.1:1521, PDB `FREEPDB1`, CDB `FREE`), dikelola `server/scripts/oracle-uji.sh` (`status`, `mulai`, `henti`, `sql root|pdb`, `url`, `bersihkan-arsip`, `redo <MB>`). Hentikan saat tidak dipakai (`oracle-uji.sh henti`). Oracle XE 21c (`ORA_VERSI=21`, container `oracle-rm-21`) sudah diuji; volume datanya dihapus 19 Desember 2026 untuk ruang disk, image-nya masih ada. Untuk memakainya lagi: `ORA_VERSI=21 oracle-uji.sh pasang && ORA_VERSI=21 oracle-uji.sh konfigurasi && ORA_VERSI=21 oracle-uji.sh tls`. Password di `~/oracle-rm.env` (chmod 600); `oracle-uji.sh url` menulis `ORACLE_TEST_URL`/`ORACLE_ADMIN_URL` ke `server/.env` untuk `oracle.test.ts`.
- SQL Server uji: SQL Server 2022 Developer di podman (user `dev`, layanan systemd user `sqlserver-rm`, 127.0.0.1:1433, Agent aktif, `MSSQL_MEMORY_LIMIT_MB=2048`, `--memory=3g`), dikelola `server/scripts/sqlserver-uji.sh` (`status`, `mulai`, `henti`, `sql`, `db`, `url`). `mulai` menolak bila Oracle sedang hidup (RAM VM tidak cukup untuk keduanya; arah Oracle↔SQL Server diuji dengan keduanya hidup sebentar). Hentikan saat tidak dipakai. Password `sa`, `rm_cdc`, `rm_app` di `~/sqlserver-rm.env` (chmod 600); `sqlserver-uji.sh url` menulis `SQLSERVER_TEST_URL`/`SQLSERVER_ADMIN_URL` ke `server/.env` untuk tes integrasi SQL Server.
- `rm-api` dan `rm-web` di VM menjalankan `main` `c03e523` (merge PR #31 SQL Server, termasuk branding Portage), dipasang 21 Desember 2026. Migrasi sampai `008_sqlserver.sql` terpasang. Cadangan metadata sebelum pemasangan: `~/cadangan/metadata-20261221-0027.dump`.
- Kredensial ada di `~/rahasia.txt` dan `~/mongo-rm.uri` (chmod 600). Jangan dicetak ke log, chat, atau commit.
- Uji ujung ke ujung terhadap aplikasi yang berjalan. Semuanya membersihkan sisa ujinya sendiri.
  ```
  cd server
  npx tsx scripts/uji-hak-akses.ts            # cakupan akses (butuh PW_DIR berisi playwright-core untuk screenshot)
  npx tsx scripts/uji-jadwal-notifikasi.ts    # jadwal dan notifikasi (penerima webhook/SMTP lokal)
  npx tsx scripts/matrix.ts <arah>            # satu arah matriks, mis. pg-my; Oracle: ora-pg, pg-ora, ora-my, my-ora, ora-mg, mg-ora, ora-ora; SQL Server: sql-pg, pg-sql, sql-my, my-sql, sql-mg, mg-sql, sql-ora, ora-sql, sql-sql
  npx tsx scripts/ketahanan.ts <arah> all     # chaos; me-restart postgresql/mysqld, jangan bersamaan uji lain
  npx tsx scripts/stress.ts <tahap>           # uji stres; lihat laporan/stres
  ```

## Aturan

- Cluster MongoDB 192.168.0.180/181/184 dipakai bersama:
  - pakai hanya database sementara berawalan `rm_` (uji: `rm_st_*`, `rm_mx_*`) dan hapus setelah selesai;
  - jangan ubah database lain;
  - tanya pengguna sebelum menyentuh anggota cluster (stop, ubah konfigurasi replica set).
- Database uji PostgreSQL/MySQL berawalan `st_` (atau `mx_` untuk matriks) dan dihapus setelah selesai. Di Oracle hanya schema/user uji berawalan `RM_` di PDB uji. Jangan sentuh `universal_migrator` (metadata aplikasi) di luar aplikasi, dan jangan sentuh `migrasi_nyata`.
- Jangan force push dan jangan push langsung ke `main`; perubahan lewat cabang dan PR.
