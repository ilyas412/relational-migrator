# Serah terima

Proyek: **Portage**, alat migrasi DB dua arah antar 5 database: PostgreSQL, MySQL, MongoDB, Oracle, SQL Server. Nama paket, service, dan database metadata tetap `universal-db-migrator` / `rm-*` / `universal_migrator`. Frontend Next.js 16 (:3000), backend Fastify/TypeScript (:4000) dengan worker. Baca `AGENTS.md` dan `README.md` dulu. Next.js di sini punya perubahan besar, jadi baca `node_modules/next/dist/docs/` sebelum mengubah kode frontend.

## Status (Desember 2026)

**Fase 3 selesai dan terpasang di VM**: `main` **f21af3d** (merge PR #33–#37), dipasang 21 Desember 2026 pukul 21:51 WIB. Bukti pemasangan: `laporan/deploy-fase3/LAPORAN.md`. Fase 2 (notifikasi, jadwal, hak akses, Oracle, SQL Server) sudah terpasang sebelumnya. Nama produk: Portage.

- **Fase 1 (MVP):** snapshot + CDC dengan checkpoint, pipeline dan processor, Row Identity, validasi, error records, monitoring ala GoldenGate, peran pengguna.
- **Fase 2, sudah di `main`:**
  - Notifikasi: Telegram, email, webhook JSON/Slack/Teams/Discord.
  - Jadwal cron dengan zona waktu.
  - Cakupan akses per pengguna.
  - Perbaikan dari uji di VM: matriks 9 arah, ketahanan 297 kasus, stres, hak akses.
  - Konektor Oracle: snapshot `AS OF SCN`, CDC LogMiner, target `MERGE`; dua arah dengan PostgreSQL, MySQL, MongoDB. Hasil uji: `laporan/oracle/LAPORAN.md`.
  - Konektor SQL Server (PR #31): snapshot `SNAPSHOT` isolation dengan titik sambung lewat kunci tabel sesaat, CDC bawaan SQL Server (`cdc.fn_cdc_get_all_changes_*`, LSN), target `MERGE`; dua arah dengan PostgreSQL, MySQL, MongoDB, Oracle, SQL Server. Hasil uji: `laporan/sqlserver/LAPORAN.md`.
- Semua PR Fase 2 sudah digabung ke `main`. Ringkasan tiap uji dan temuannya ada di `laporan/*/LAPORAN.md`; daftar laporannya di bagian "Laporan uji" README.
- **Fase 3, sudah di `main`:**
  - `fase3/pemasangan` (PR #33): `docs/PEMASANGAN.md` diuji dari clone baru, `deploy/cadangkan.sh` / `pulihkan.sh`, timer cadangan harian.
  - `fase3/stabilitas` (PR #34): akar tes recovery yang tidak stabil. Jeda atau batal tepat saat CDC baru mulai sempat hilang (B12), kini diperbaiki. Hasil: 105/105 run `throughput_cdc`, uji kebocoran 60 menit. Laporan: `laporan/stabilitas/LAPORAN.md`.
  - `fase3/keamanan` (PR #35), temuan K1–K5:
    - SSRF notifikasi;
    - kredensial di URI MongoDB;
    - bypass batas login lewat `X-Forwarded-For`;
    - timing login;
    - header keamanan.

    Matriks 59 rute × 6 peran: 0 pelanggaran. Laporan: `laporan/keamanan/LAPORAN.md`.
  - `fase3/sqlserver-2019` (PR #36): SQL Server 2019 dan Express. Express menolak CDC dengan pesan "CDC butuh SQL Server Agent (Standard/Enterprise)"; snapshot tetap jalan. Perbaikan pool target SQL Server (temuan 17). Laporan: `laporan/sqlserver-2019/LAPORAN.md`.
  - `fase3/regresi` (PR #37): matriks 25 arah, `npm test --prefix server` 272/272. Laporan: `laporan/regresi/LAPORAN.md`.
- Tes: `npm run lint`, `npm run typecheck`, dan `npm test --prefix server` (unit + integrasi). Di VM pakai `TEST_SLOW_FACTOR=4`. Oracle dan SQL Server tidak hidup bersamaan, jadi `oracle.test.ts` dijalankan terpisah saat Oracle hidup.

## Database yang didukung (regresi 5×5)

Semua 25 arah lolos penuh uji matriks (snapshot, validasi, CDC, validasi CDC, jeda/lanjut, tanpa sisa) pada `main` 6d73947, isi kode yang sama dengan f21af3d kecuali perbaikan Fase 3. Rincian: [`laporan/regresi/LAPORAN.md`](laporan/regresi/LAPORAN.md). Versi yang diuji: PostgreSQL 16, MySQL 8.0, MongoDB replica set, Oracle Free 23ai (juga XE 21c), SQL Server 2022 Developer (juga 2019 dan Express).

| Sumber ↓ / Target → | PostgreSQL | MySQL | MongoDB | Oracle | SQL Server |
|---|---|---|---|---|---|
| **PostgreSQL** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |
| **MySQL** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |
| **MongoDB** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |
| **Oracle** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |
| **SQL Server** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |

## Perubahan perilaku Fase 3 dan pengaturan di VM ini

| Perubahan | Dampak ke instalasi berjalan | Pengaturan di VM ini |
|---|---|---|
| Webhook dan SMTP ke alamat internal (127.0.0.1, 10/8, 172.16/12, 192.168/16, link-local, metadata cloud) diblokir bawaan | Kanal yang menuju alamat internal gagal permanen, dengan pesan yang menyebut `RM_NOTIFY_ALLOW_PRIVATE` | 0 kanal notifikasi, jadi `RM_NOTIFY_ALLOW_PRIVATE` tidak diset (bawaan `0`). Set `1` lalu restart `rm-api` bila nanti ada webhook/SMTP di jaringan lokal |
| Kredensial di connection string MongoDB dipindah ke user/password terenkripsi saat koneksi disimpan; yang lama disamarkan saat tampil dan dipindah saat start (`migrateUriCredentials`) | Tidak ada | 6 koneksi MongoDB, 0 dengan `user:password@` di URI |
| Batas login: 5 gagal per IP+akun dan 20 gagal per akun dalam 15 menit; `X-Forwarded-For` hanya dipercaya dari loopback | Proxy di mesin lain membuat semua pengguna tercatat dengan IP proxy (`docs/PEMASANGAN.md` bagian 7); belum ada variabel untuk mempercayai proxy lain | Tanpa proxy: `rm-web` langsung di `0.0.0.0:3000`, API di `127.0.0.1:4000`. Diuji: percobaan salah ke-21 ke satu akun → 429 |
| `API_URL` web ditetapkan saat `npm run build` | Ubah port/host API berarti build ulang web | Build tanpa `API_URL`, jadi `http://127.0.0.1:4000` (dicek di `.next/routes-manifest.json`) |

## Pemasangan dan cadangan

- Panduan memasang dari nol: `docs/PEMASANGAN.md` (diuji: clone baru, metadata `st_pasang`, port 4100/3100, job snapshot, cadangkan → hapus database → pulihkan).
- Cadangan harian di VM: timer sistem `rm-cadangan.timer` (pukul 02:30, acak ±10 menit, `Persistent=true`), dipasang 21 Desember 2026 sesuai `docs/PEMASANGAN.md` bagian 11.
  - Menjalankan `deploy/cadangkan.sh -d /home/dev/cadangan -n 14` lewat drop-in `/etc/systemd/system/rm-cadangan.service.d/folder.conf`; unit dari repo tidak diubah.
  - Isi tiap folder `~/cadangan/portage-YYYYmmdd-HHMMSS/`: `metadata.dump`, `env`, `INFO`. 14 cadangan terakhir disimpan.
  - Cek: `systemctl list-timers rm-cadangan.timer` dan `journalctl -u rm-cadangan.service -n 5`.
  - Cadangan manual: `deploy/cadangkan.sh -d ~/cadangan`.
  - Pemulihan: `deploy/pulihkan.sh -d ~/cadangan terbaru`, dengan `rm-api` dimatikan dulu.
  - Crontab lama `~/bin/rm-backup.sh` (ke `~/backup`, tanpa `server/.env`) masih aktif sampai pemilik memutuskan mencabutnya.
- `API_URL` web ditetapkan saat build (`.next/routes-manifest.json`), bukan dari unit `rm-web`.

## VM uji (RHEL 9.5, user `dev`, 2 CPU, 7,8 GB RAM, disk lambat)

- Layanan systemd: `rm-api` (`server/dist`, 127.0.0.1:4000) dan `rm-web` (:3000), berjalan dari `~/rm` cabang `main`.
- Deploy:
  ```
  git pull && npm run build:all && sudo systemctl restart rm-api rm-web
  ```
  Migrasi database metadata diterapkan otomatis saat `rm-api` start. Pastikan tidak ada job `running`, lalu cadangkan dulu dengan `deploy/cadangkan.sh -d ~/cadangan`.
- Oracle uji: Oracle Free 23ai di podman (user `dev`, layanan systemd user `oracle-rm`, 127.0.0.1:1521, PDB `FREEPDB1`, CDB `FREE`), dikelola `server/scripts/oracle-uji.sh` (`status`, `mulai`, `henti`, `sql root|pdb`, `url`, `bersihkan-arsip`, `redo <MB>`). Hentikan saat tidak dipakai (`oracle-uji.sh henti`). Oracle XE 21c (`ORA_VERSI=21`, container `oracle-rm-21`) sudah diuji; volume datanya dihapus 19 Desember 2026 untuk ruang disk, image-nya masih ada. Untuk memakainya lagi: `ORA_VERSI=21 oracle-uji.sh pasang && ORA_VERSI=21 oracle-uji.sh konfigurasi && ORA_VERSI=21 oracle-uji.sh tls`. Password di `~/oracle-rm.env` (chmod 600); `oracle-uji.sh url` menulis `ORACLE_TEST_URL`/`ORACLE_ADMIN_URL` ke `server/.env` untuk `oracle.test.ts`.
- SQL Server uji: SQL Server 2022 Developer di podman (user `dev`, layanan systemd user `sqlserver-rm`, 127.0.0.1:1433, Agent aktif, `MSSQL_MEMORY_LIMIT_MB=2048`, `--memory=3g`), dikelola `server/scripts/sqlserver-uji.sh` (`status`, `mulai`, `henti`, `sql`, `db`, `url`). `mulai` menolak bila Oracle sedang hidup (RAM VM tidak cukup untuk keduanya). Untuk arah Oracle↔SQL Server, nyalakan Oracle dulu lalu `systemctl --user start sqlserver-rm` langsung; sisa RAM saat keduanya hidup ±2,5 GB. Varian lain lewat `SQLSERVER_VERSI=2019` / `SQLSERVER_EDISI=Express` (container terpisah; sudah dihapus setelah uji Fase 3). Hentikan saat tidak dipakai. Password `sa`, `rm_cdc`, `rm_app` di `~/sqlserver-rm.env` (chmod 600); `sqlserver-uji.sh url` menulis `SQLSERVER_TEST_URL`/`SQLSERVER_ADMIN_URL` ke `server/.env` untuk tes integrasi SQL Server.
- `rm-api` dan `rm-web` di VM menjalankan `main` **f21af3d** (Fase 3 lengkap), dipasang 21 Desember 2026 pukul 21:51 WIB. Migrasi sampai `008_sqlserver.sql` terpasang (Fase 3 tidak menambah migrasi). Cadangan sebelum pemasangan: `~/cadangan/portage-20261221-214941/`.
- Kredensial ada di `~/rahasia.txt` dan `~/mongo-rm.uri` (chmod 600). Jangan dicetak ke log, chat, atau commit.
- Uji ujung ke ujung terhadap aplikasi yang berjalan. Semuanya membersihkan sisa ujinya sendiri.
  ```
  cd server
  npx tsx scripts/uji-hak-akses.ts            # cakupan akses (butuh PW_DIR berisi playwright-core untuk screenshot)
  UJI_API=http://127.0.0.1:4100 npx tsx scripts/uji-jadwal-notifikasi.ts   # jadwal dan notifikasi; penerima lokal 127.0.0.1, jadi jalankan terhadap instance uji dengan RM_NOTIFY_ALLOW_PRIVATE=1 (produksi menolaknya), lihat laporan/deploy-fase3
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

## Belum dikerjakan (dari laporan Fase 3, apa adanya)

**Stabilitas** (`laporan/stabilitas/LAPORAN.md`, "Yang tidak diuji"):
- Kebocoran untuk arah selain pg-pg (MySQL, MongoDB, Oracle, SQL Server sebagai sumber) dan durasi lebih dari 60 menit; RSS diukur untuk proses `rm-api` saja (`rm-web` tidak).
- Throughput berulang hanya skenario `throughput_cdc`; 12 skenario ketahanan lain tidak diulang 15×.
- Arah throughput di luar 7 arah yang diminta (mis. my-my, sql-ora, ora-sql).
- Suite integrasi dijalankan di VM ini saja; perilaku di mesin lain dengan disk cepat tidak diukur.

**Keamanan, tidak diperbaiki dengan sengaja (perlu keputusan)** (`laporan/keamanan/LAPORAN.md`):
1. Pesan galat 500 memuat teks dari driver database (mis. `password authentication failed for user "postgres"`). Bila ingin disembunyikan: jawab pesan umum + kode, detail hanya di log.
2. Viewer boleh membaca contoh baris tabel, pratinjau pipeline, skema, dan menjalankan "tes koneksi" dengan password tersimpan. Bila data sumber sensitif, contoh baris bisa dibatasi ke operator.
3. `npm audit --omit=dev`:
   - mongodb 6.22.0 kritis (validasi SRV, kebingungan OIDC ENVIRONMENT); satu-satunya perbaikan driver 7.x (versi mayor), disarankan cabang tersendiri dengan uji penuh semua arah MongoDB;
   - tar (tinggi), hanya dari `node-gyp` saat instalasi;
   - cross-spawn (kritis, khusus Windows) dan minimatch (rendah), dari CLI `shadcn`.
4. CSP memakai `'unsafe-inline'` untuk script dan style (Next.js App Router menyisipkan script inline; nonce memaksa semua halaman dinamis).
5. Pemasangan VM ini: web melayani HTTP biasa di `0.0.0.0:3000` dan `COOKIE_SECURE=false`. Untuk pemakaian di luar jaringan uji: Nginx dengan TLS lalu `COOKIE_SECURE=true` (`docs/PEMASANGAN.md` bagian 7).

**Keamanan, yang tidak diuji:**
- Serangan lewat jaringan nyata dari mesin lain, termasuk TLS/Nginx: instance uji hanya di 127.0.0.1.
- Rate limit untuk endpoint selain login.
- Kekuatan kebijakan password: hanya panjang minimum yang ada; kebocoran password lewat layanan pihak ketiga juga tidak diuji.
- Injeksi dengan tanda kutip di nama tabel untuk MySQL, Oracle, SQL Server, dan MongoDB secara end-to-end (dicakup tes unit escape dan skenario `nama_aneh`).
- Telegram sebagai tujuan SSRF: alamatnya tetap `TELEGRAM_API_BASE` yang diatur admin lewat env.

**SQL Server 2019** (`laporan/sqlserver-2019/LAPORAN.md`, "Yang tidak diuji"):
- SQL Server 2019 Standard/Enterprise sungguhan, Windows, dan Azure SQL; hanya image Linux Developer dan Express.
- Ketahanan 2019 di luar 13 skenario inti, uji beban/soak 2019, dan arah 2019 ke MySQL, MongoDB, Oracle.
- sql-pg dan pg-sql 2019 tidak diulang dengan kode cabang perbaikan (keduanya lolos di main; temuan 17 hanya menyentuh penulisan ke target SQL Server).
- Express 2019 (yang diuji Express 2022; pemeriksaannya memakai `EngineEdition`, sama untuk semua versi).

**Regresi** (`laporan/regresi/LAPORAN.md`, "Yang tidak diuji"):
- Varian Oracle 21c dan TLS tidak diulang (bukti lama tetap di `laporan/matriks-db/hasil/*-21c*.json` dan `*-tls.json`); regresi hanya Oracle Free 23ai tanpa TLS.
- SQL Server 2019 dan Express: lihat `laporan/sqlserver-2019`.
- Ketahanan dan beban tidak diulang untuk 25 arah; regresi hanya matriks.
- Regresi berjalan pada 6d73947, sebelum perbaikan B12, keamanan, dan temuan 17 digabung. Sesudah penggabungan (f21af3d) yang diulang hanya pg-pg, hak akses, jadwal/notifikasi (`laporan/deploy-fase3`).

**Pemasangan** (`laporan/deploy-fase3/LAPORAN.md`):
- Belum ada variabel untuk mempercayai proxy di mesin lain (nilai `loopback` tetap di kode).
- `deploy/pulihkan.sh` tidak dijalankan di VM produksi (diuji di instance `st_pasang`).

