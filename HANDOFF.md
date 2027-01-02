# Serah terima

Proyek: **Portage**, alat migrasi DB dua arah antar 5 database: PostgreSQL, MySQL, MongoDB, Oracle, SQL Server. Nama paket, service, dan database metadata tetap `universal-db-migrator` / `rm-*` / `universal_migrator`. Frontend Next.js 16 (:3000), backend Fastify/TypeScript (:4000) dengan worker. Baca `AGENTS.md` dan `README.md` dulu. Next.js di sini punya perubahan besar, jadi baca `node_modules/next/dist/docs/` sebelum mengubah kode frontend.

## Status (Desember 2026)

**Fase 5 selesai dan terpasang di VM**: `main` **bfe47f5** (merge PR #43–#45), dipasang 23 Desember 2026 pukul 14:11 WIB. Sesudahnya perbaikan QA dan CDC lewat PR #46–#58; lalu PR #59–#72 (28–29 Desember). Yang terpasang di VM per 29 Desember 2026: `main` **c95c740** (PR #72, dipasang 29 Desember 16:48 WIB; gabungannya lolos uji ulang: integrasi penuh 212/212, 0 slot tersisa). Bukti pemasangan: `laporan/deploy-fase5/LAPORAN.md`. Fase 4 terpasang 22 Desember (`laporan/deploy-fase4/LAPORAN.md`), Fase 3 terpasang 21 Desember (`laporan/deploy-fase3/LAPORAN.md`); Fase 2 (notifikasi, jadwal, hak akses, Oracle, SQL Server) sebelumnya. Nama produk: Portage.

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
- **Fase 4, sudah di `main`:**
  - `fase4/operasional` (PR #39): disk VM dibersihkan (hanya data uji; sisa 84 GB, 26%), binlog MySQL disimpan 2 hari, `deploy/cek-disk.sh` + `rm-cek-disk.timer` (peringatan di journal di atas 85%). Laporan: `laporan/operasional/LAPORAN.md`.
  - `fase4/mongodb-driver` (PR #40): driver MongoDB 6.22.0 → 7.10.1, bson 7.4.0, tanpa perubahan kode aplikasi; menutup advisori kritis. Matriks 9 arah MongoDB lolos penuh, ketahanan mg-pg/pg-mg sama dengan driver 6, CDC dilanjutkan dari resume token buatan driver 6 tanpa selisih. Laporan: `laporan/mongodb-driver/LAPORAN.md`.
  - `fase4/keamanan-lanjutan` (PR #41):
    - viewer tidak melihat nilai baris (contoh baris dan pratinjau 403; error record, validasi, log tanpa nilai), ditegakkan di API;
    - `RM_TRUSTED_PROXIES` untuk proxy di mesin lain;
    - CSP berbasis nonce (`proxy.ts`), tanpa `'unsafe-inline'` untuk script; semua halaman kini dinamis (+8 ms per muat halaman);
    - penerus `/api` sendiri (`app/api/[...path]/route.ts`) menggantikan rewrite Next.js, karena rewrite meneruskan `X-Forwarded-For` palsu dari klien yang membuka port 3000 langsung.

    Audit: 0 pelanggaran matriks, 0 kebocoran nilai ke viewer. Laporan: `laporan/keamanan-lanjutan/LAPORAN.md`.
  - `fase4/tls` (PR #42): Nginx TLS di 8443 dengan sertifikat self-signed, port 3000 tetap; diuji dengan curl dan Playwright. Laporan: `laporan/tls/LAPORAN.md`.
- **Fase 5, sudah di `main`:**
  - `fase5/dependensi` (PR #44): mysql2 3.24 → 3.27.0 (butuh `allowPublicKeyRetrieval` untuk `caching_sha2_password` tanpa TLS; diset otomatis bila koneksi tanpa TLS), tar 8.1.12. Audit server: 2 tinggi → 0. Satu *unhandled rejection* CDC ditemukan dan diperbaiki. Matrix 9/9, ketahanan my-pg/pg-my sama dengan sebelumnya. Laporan: `laporan/dependensi/LAPORAN.md`.
  - `fase5/panduan` (PR #45): uji sebagai pengguna baru di lebar 1440 dan 390; 20 hambatan, 18 diperbaiki (antara lain "Error records" → "Baris gagal", saran "Ulangi snapshot" yang konsisten, panel validasi yang diperbarui sendiri, progres snapshot 100%). Panduan bergambar `docs/PANDUAN-PENGGUNA.md`. Laporan: `laporan/panduan/LAPORAN.md`.
  - `fitur/sisa-handoff` (28 Desember): jadwal di daftar dan detail job dalam bahasa biasa ("Setiap hari 02.00 · berikutnya …", waktu di zona jadwal; cron mentah tetap di tooltip); tab Validasi memperingatkan bila job CDC dijeda atau lag > 0 dan tidak lagi menyarankan menjeda job; pencarian log operator/admin juga di `details`; `npm audit` dev 2 → 0.
  - `fitur/validasi-otomatis-cdc` (28 Desember, keputusan pemilik untuk panduan #13): job Snapshot + CDC menghitung jumlah baris otomatis sekali saat CDC pertama kali sinkron (idle, lag 0) setelah snapshot; tidak diulang saat jeda/lanjut atau restart worker, diulang setelah snapshot baru; "Tidak ada" mematikannya; job CDC saja tidak. Setelan bawaan job lama adalah "Jumlah baris", jadi job Snapshot + CDC yang sudah ada ikut menjalankannya sekali.
  - `uji/bocor-semua` (28 Desember): uji kebocoran 180 menit, 5 sumber Snapshot + CDC sekaligus (pg, my, mg, ora, sql → PG), 1,27 juta operasi, 5 siklus jeda/lanjut, beban `rm-web`. Tidak ada kebocoran di `rm-api` (+0,9 MB/jam); `rm-web` +2,7 MB/jam; fd dan koneksi kembali ke dasar; data 5 arah identik. Skrip `server/scripts/uji-bocor-semua.ts`, laporan `laporan/stabilitas/LAPORAN.md`.
  - `uji/bocor-web-24j` (29 Desember): uji kebocoran `rm-web` **12 jam** (rencana 24 jam; berhenti di jam ke-12 karena sesi skrip kedaluwarsa, data 12 jam dipakai atas keputusan pemilik). pg+my Snapshot + CDC, 4,2 juta operasi, 23 siklus jeda/lanjut: RSS `rm-web` 156 → 114 MB, `rm-api` 294 → 196 MB, fd stabil. Skrip kini login ulang saat sesi habis.
  - Alur DEVELOPMENT/Testing lewat `~/antrian/{siap-uji,lolos,gagal}` (29 Desember): batas ganti password 5×/15 menit per pengguna (PR #64); batas tes koneksi 30×/15 menit per pengguna (PR #65); kebijakan password: minimal 10 karakter, huruf dan angka, tolak kata umum dan password yang memuat email atau nama (PR #66); slot replikasi sisa tes integrasi dihapus (PR #67); form koneksi menampilkan "Tes koneksi tidak dijalankan" saat tes ditolak atau API tak terjangkau (PR #68); `uji-hak-akses.ts` bisa diarahkan ke instans uji (`UJI_API`, `UJI_WEB`, `UJI_OUT`, PR #69); CDC PostgreSQL tidak lagi tampil idle saat transaksi besar masih diterima (monitoring B2, PR #72).
- **Phase 1 (31 Desember, permintaan pemilik; rancangan di `docs/rancangan/`):**
  - `fitur/ulangi-tabel`: ulangi snapshot tabel terpilih dari tab Tabel (`POST /api/jobs/:id/resnapshot-tables`). Hanya tabel itu disalin ulang dengan titik konsisten baru; CDC lanjut dari checkpoint dan melewati perubahan tabel itu yang lebih tua dari salinannya. Embed MongoDB ikut induknya; tabel yang harus dikosongkan tetapi dirujuk FK ditolak. Migrasi `009_resnapshot_tables.sql`. Skenario ketahanan `ulangi_tabel`, `ulangi_tabel_jeda`, `ulangi_tabel_putus`, `ulangi_tabel_mati` untuk semua arah; integrasi `ulangi-tabel.test.ts`, `ulangi-tabel-embed.test.ts`.
  - `fitur/tabel-baru-cdc` (di atas `fitur/ulangi-tabel`): pengaturan job `newTables` {abaikan (bawaan), beri tahu, tambahkan otomatis; pola nama}.
    - Pemeriksaan tiap `RM_NEW_TABLE_POLL_SECONDS` (bawaan 60) selama CDC.
    - Garis dasar `jobs.new_tables` diambil saat pertama aktif.
    - Otomatis: definisi job ditambah pemetaan, lalu `resnapshot_tables` + restart, sehingga tabel dibuat, disalin, dan disambung lewat mekanisme ulangi tabel.
    - `addCdcTables`: publication milik job di PG; `addedAt` di SQL Server, supaya capture instance baru tidak dianggap pengganti instance yang dihapus.
    - Perintah DBA (prasyarat tingkat tabel, publication milik DBA) ditampilkan di log dan notifikasi `table.new`.
    - Migrasi `010_new_tables.sql`.
    - Skenario ketahanan `tabel_baru`, `tabel_baru_jeda`, `tabel_baru_putus`, `tabel_baru_mati`; integrasi `tabel-baru-cdc.test.ts`.
  - `fitur/aturan-massal` (di atas `fitur/tabel-baru-cdc`): `definition.rules`, yaitu `tableNames`, `columnNames`, `columnTypes`, `masks`.
    - `applyBulkRules` dipanggil di awal `compilePipeline`, jadi berlaku untuk rencana, pratinjau, job, kolom baru, dan tabel baru saat CDC.
    - Definisi tersimpan tidak ditulis ulang.
    - Hanya nilai bawaan yang diubah: pengaturan per tabel menang. Kolom kunci dan kolom non-teks (untuk masking) dilewati.
    - `POST /api/pipelines/rules-preview` dan dialog **Aturan massal** di editor (terapkan hanya sesudah pratinjau).
    - Skenario ketahanan `aturan_massal`, `aturan_massal_jeda`, `aturan_massal_putus`, `aturan_massal_mati`; integrasi `aturan-massal.test.ts`.
- **Phase 2 (1 Januari 2027, permintaan pemilik; rancangan di `docs/rancangan/`):**
  - Status 2 Januari 2027: keempat fitur di `main` dan terpasang di VM (`main` **9f179b2**, PR #93–#97). Tiap fitur lolos uji cabang dan cek terpasang lewat antrean `~/antrian` (bukti di `~/antrian/lolos/*-terpasang/`). Batasan dan yang belum diuji: bagian "Belum dikerjakan" di bawah, "Dari Phase 2".
  - `fitur/profil-data`: tab **Profil data** di editor pipeline dan `POST /api/pipelines/profile` (satu tabel per panggilan).
    - Sampel acak 1.000 baris (bawaan), atau seluruh tabel sampai `maxRows` (100 rb / 1 jt) dan 240 dtk.
    - Hanya membaca sumber: `sampleRandom`/`sampleRows` atau satu `readChunk`. Ikut `throttle` per koneksi, ember yang sama dengan job di proses ini.
    - `core/profile.ts` menjalankan prosesor dan `convertValue` yang sama dengan saat migrasi. Panjang/presisi dari tipe native eksplisit (`varchar(8)`, `number(10,2)`) ikut dicek; konversi aplikasi sendiri tidak memakainya.
    - Viewer: jumlah saja (`redactProfile`: min/maks dan contoh dibuang).
    - Tanpa migrasi. Skenario ketahanan `profil_data`, `profil_data_jeda`, `profil_data_putus`, `profil_data_mati`; integrasi `profil-data.test.ts`.
  - `fitur/aturan-kualitas` (di atas `fitur/profil-data`): `quality` per tabel di pipeline (opsional, jadi definisi lama tidak berubah) dengan {nama, syarat ekspresi, aksi catat saja/Baris gagal/jeda, ambang jumlah, ambang persen + minimal baris}.
    - Dinilai di `transformEvents` sesudah processor, sebelum pemetaan. Baris gagal tahap `kualitas`, yang tidak memicu pembacaan ulang tipe sumber.
    - Penghitung `kualitas:<id>` di metrik per tahap. `Runner.checkQuality`: saat ambang tercapai, log + notifikasi `quality.violated` (sekali per aturan per run, maks sekali per jam per job + aturan) + jeda (`desired_state`).
    - Migrasi `011_quality.sql` (langganan kanal `job.failed` + `quality.violated`). Tab **Kualitas** di editor pipeline.
    - Bench `scripts/bench-kualitas.ts`: tanpa aturan setara main. Skenario ketahanan `kualitas`, `kualitas_jeda`, `kualitas_putus`, `kualitas_mati`; integrasi `aturan-kualitas.test.ts`.
  - `fitur/riwayat-perubahan` (di atas `fitur/aturan-kualitas`): `history` per tabel {enabled, table, retentionDays} (opsional).
    - Rencana `<target>_riwayat` (`rm_id` PK, `rm_op`, `rm_commit_at`, `rm_key`, `rm_before`, `rm_after` JSON; huruf besar di Oracle; `_id` di MongoDB). Aksi selalu `create`.
    - `Runner` memberi `ev.rm = {id, commitMs}` di `take()`. Id = sha256(titik commit, urutan event di transaksi, tabel, op, kunci), jadi pembacaan ulang dari checkpoint menulis id yang sama (upsert/replaceDoc).
    - `transformEvents` menulis baris riwayat di `finally` hanya untuk event CDC yang diterapkan. before/after lewat processor + pemetaan (masking berlaku).
    - Masa simpan: `TargetConnector.deleteOlderThan` (5 konektor), saat CDC mulai dan tiap `RM_HISTORY_PURGE_MINUTES` (60).
    - Peringatan nilai sebelum per sumber di Cek rencana. Tab **Riwayat** di editor.
    - Tanpa migrasi. Skenario ketahanan `riwayat`, `riwayat_jeda`, `riwayat_putus`, `riwayat_mati`; integrasi `riwayat-perubahan.test.ts`.
  - `fitur/konversi-sql-ai` (di atas `fitur/riwayat-perubahan`): `server/src/ai/` (settings, convert, routes).
    - `SourceConnector.listSqlObjects`/`sqlObjectDefinition` di PG/MySQL/Oracle/SQL Server.
    - `app_settings.ai` {enabled, model, keySealed} (bawaan mati; kunci `encryptSecret`).
    - Rute: `/api/settings/ai` (admin), `/api/ai/status`, `/api/ai/objects`, `/api/ai/preview`, `/api/ai/convert` (operator). Convert butuh `approvedHash` = sha256 payload pratinjau.
    - SDK `@anthropic-ai/sdk` 1.25, model bawaan `claude-opus-5-5`, fallback sisi server. `RM_AI_BASE_URL` untuk server tiruan.
    - UI: Pengaturan → AI, kartu di halaman koneksi. Tanpa migrasi.
    - **Uji ke layanan asli belum dilakukan (belum ada kunci).**
  - Diagnosis MongoDB lokal (hanya baca), lalu atas permintaan pemilik MongoDB lokal dipensiunkan 23 Desember: lihat `laporan/deploy-fase5/LAPORAN.md`.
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

## Perubahan perilaku Fase 3–4 dan pengaturan di VM ini

| Perubahan | Dampak ke instalasi berjalan | Pengaturan di VM ini |
|---|---|---|
| Webhook dan SMTP ke alamat internal (127.0.0.1, 10/8, 172.16/12, 192.168/16, link-local, metadata cloud) diblokir bawaan | Kanal yang menuju alamat internal gagal permanen, dengan pesan yang menyebut `RM_NOTIFY_ALLOW_PRIVATE` | 0 kanal notifikasi, jadi `RM_NOTIFY_ALLOW_PRIVATE` tidak diset (bawaan `0`). Set `1` lalu restart `rm-api` bila nanti ada webhook/SMTP di jaringan lokal |
| Kredensial di connection string MongoDB dipindah ke user/password terenkripsi saat koneksi disimpan; yang lama disamarkan saat tampil dan dipindah saat start (`migrateUriCredentials`) | Tidak ada | 6 koneksi MongoDB, 0 dengan `user:password@` di URI |
| Batas login: 5 gagal per IP+akun, 20 gagal per akun, dan 100 gagal per IP (semua akun) dalam 15 menit (batas per IP: keputusan pemilik 31-12); `X-Forwarded-For` dipercaya dari loopback dan dari `RM_TRUSTED_PROXIES` (Fase 4) | Proxy di mesin lain perlu didaftarkan di `RM_TRUSTED_PROXIES`, selain itu semua pengguna tercatat dengan IP proxy dan berbagi batas 100 gagal per IP. Klien yang membuka port 3000 langsung tidak bisa lagi memalsukan IP | `RM_TRUSTED_PROXIES` kosong (Nginx di mesin yang sama = loopback). Diuji di produksi: login dari 192.168.0.62 dengan `X-Forwarded-For: 203.0.113.77` tercatat 192.168.0.62 |
| `API_URL` web dibaca saat `rm-web` start (Fase 4; dulu saat build) | Ubah port/host API cukup di unit `rm-web`, tanpa build ulang | `Environment=API_URL=http://127.0.0.1:4000` di `rm-web.service` |
| Viewer tidak melihat nilai baris (Fase 4) | Pengguna viewer tidak lagi punya tab Contoh data/Pratinjau; error record dan validasi tampil tanpa nilai | Tidak ada pengaturan |
| CSP berbasis nonce, halaman dirender dinamis (Fase 4) | Skrip inline sisipan diblokir; muat halaman penuh sekitar 8 ms lebih lambat | Tidak ada pengaturan |
| HTTPS lewat Nginx (Fase 4) | Tersedia `https://<server>:8443` selain `http://<server>:3000` | Nginx 1.20.1, `/etc/nginx/conf.d/rm-tls.conf` = `deploy/nginx/rm-tls.conf`, sertifikat self-signed `/etc/pki/tls/certs/rm-selfsigned.crt` (SAN 192.168.0.62, training3, localhost, 127.0.0.1; sampai Mar 2029), server port 80 bawaan dimatikan. `COOKIE_SECURE=false` (dengan `true`, login lewat HTTP 3000 dari jaringan gagal) |
| Pemantauan disk (Fase 4) | Peringatan `rm-cek-disk` di journal bila disk/inode di atas 85% | `rm-cek-disk.timer` tiap 15 menit; cek `journalctl -t rm-cek-disk -p warning` |

## Pemasangan dan cadangan

- Panduan memasang dari nol: `docs/PEMASANGAN.md` (diuji: clone baru, metadata `st_pasang`, port 4100/3100, job snapshot, cadangkan → hapus database → pulihkan).
- Cadangan harian di VM: timer sistem `rm-cadangan.timer` (pukul 02:30, acak ±10 menit, `Persistent=true`), dipasang 21 Desember 2026 sesuai `docs/PEMASANGAN.md` bagian 11.
  - Menjalankan `deploy/cadangkan.sh -d /home/dev/cadangan -n 14` lewat drop-in `/etc/systemd/system/rm-cadangan.service.d/folder.conf`; unit dari repo tidak diubah.
  - Isi tiap folder `~/cadangan/portage-YYYYmmdd-HHMMSS/`: `metadata.dump`, `env`, `INFO`. 14 cadangan terakhir disimpan.
  - Cek: `systemctl list-timers rm-cadangan.timer` dan `journalctl -u rm-cadangan.service -n 5`.
  - Cadangan manual dan sebelum pemasangan: `deploy/cadangkan.sh -d ~/cadangan-pasang -n 30` (folder terpisah sejak 28 Desember 2026, supaya tidak memangkas cadangan harian; jangan jalankan `cadangkan.sh -d ~/cadangan` manual, `-n` bawaannya 7).
  - Pemulihan: `deploy/pulihkan.sh -d ~/cadangan terbaru` (atau `-d ~/cadangan-pasang` untuk cadangan sebelum pemasangan), dengan `rm-api` dimatikan dulu.
  - Crontab lama `~/bin/rm-backup.sh` dicabut 29 Desember 2026 09:00 setelah cadangan timer malam itu (`portage-20261229-023713`) sukses; salinan crontab sebelumnya `~/cadangan/crontab-sebelum-cabut-20261229.txt`. `~/backup` dan `~/bin/rm-backup.sh` tidak dihapus. Unit sekali-jalan `rm-cabut-crontab-lama` sudah dihapus. Cadangan harian kini hanya dari `rm-cadangan.timer`.
- `API_URL` web dibaca dari unit `rm-web` saat start (sejak Fase 4).

## VM uji (RHEL 9.5, user `dev`, 2 CPU, 7,8 GB RAM, disk lambat)

- Layanan systemd: `rm-api` (`server/dist`, 127.0.0.1:4000), `rm-web` (:3000), dan `nginx` (HTTPS :8443 → :3000), berjalan dari `~/rm` cabang `main`. Timer: `rm-cadangan.timer`, `rm-cek-disk.timer`.
- Deploy:
  ```
  git pull && npm ci && npm ci --prefix server && npm run build:all && sudo systemctl restart rm-api rm-web
  ```
  Migrasi database metadata diterapkan otomatis saat `rm-api` start. Pastikan tidak ada job `running`, lalu cadangkan dulu dengan `deploy/cadangkan.sh -d ~/cadangan-pasang -n 30`.
- Oracle uji: Oracle Free 23ai di podman (user `dev`, layanan systemd user `oracle-rm`, 127.0.0.1:1521, PDB `FREEPDB1`, CDB `FREE`), dikelola `server/scripts/oracle-uji.sh` (`status`, `mulai`, `henti`, `sql root|pdb`, `url`, `bersihkan-arsip`, `redo <MB>`). Hentikan saat tidak dipakai (`oracle-uji.sh henti`). Oracle XE 21c (`ORA_VERSI=21`, container `oracle-rm-21`) sudah diuji; volume datanya dihapus 19 Desember 2026 untuk ruang disk, image-nya masih ada. Untuk memakainya lagi: `ORA_VERSI=21 oracle-uji.sh pasang && ORA_VERSI=21 oracle-uji.sh konfigurasi && ORA_VERSI=21 oracle-uji.sh tls`. Password di `~/oracle-rm.env` (chmod 600); `oracle-uji.sh url` menulis `ORACLE_TEST_URL`/`ORACLE_ADMIN_URL` ke `server/.env` untuk `oracle.test.ts`.
- SQL Server uji: SQL Server 2022 Developer di podman (user `dev`, layanan systemd user `sqlserver-rm`, 127.0.0.1:1433, Agent aktif, `MSSQL_MEMORY_LIMIT_MB=2048`, `--memory=3g`), dikelola `server/scripts/sqlserver-uji.sh` (`status`, `mulai`, `henti`, `sql`, `db`, `url`). `mulai` menolak bila Oracle sedang hidup (RAM VM tidak cukup untuk keduanya). Untuk arah Oracle↔SQL Server, nyalakan Oracle dulu lalu `systemctl --user start sqlserver-rm` langsung; sisa RAM saat keduanya hidup ±2,5 GB. Varian lain lewat `SQLSERVER_VERSI=2019` / `SQLSERVER_EDISI=Express` (container terpisah; sudah dihapus setelah uji Fase 3). Hentikan saat tidak dipakai. Password `sa`, `rm_cdc`, `rm_app` di `~/sqlserver-rm.env` (chmod 600); `sqlserver-uji.sh url` menulis `SQLSERVER_TEST_URL`/`SQLSERVER_ADMIN_URL` ke `server/.env` untuk tes integrasi SQL Server.
- `rm-api` dan `rm-web` di VM menjalankan `main` **c95c740**, dipasang 29 Desember 2026 pukul 16:48 WIB. Migrasi sampai `008_sqlserver.sql` terpasang (Fase 3–5 dan PR sesudahnya tidak menambah migrasi). Cadangan sebelum pemasangan: `~/cadangan-pasang/portage-20261229-164652/`.
- MongoDB lokal (agent Ops Manager, mongod 28018, `mongod.service` 29019) dimatikan dan di-disable 23 Desember; data dan paket masih ada. Nyalakan lagi dengan `sudo systemctl enable --now mongodb-mms-automation-agent`.
- Kredensial ada di `~/rahasia.txt` dan `~/mongo-rm.uri` (chmod 600). Jangan dicetak ke log, chat, atau commit.
- Uji ujung ke ujung terhadap aplikasi yang berjalan. Semuanya membersihkan sisa ujinya sendiri.
  ```
  cd server
  npx tsx scripts/uji-hak-akses.ts            # cakupan akses (butuh PW_DIR berisi playwright-core untuk screenshot); instans uji: UJI_API, UJI_WEB, UJI_OUT
  UJI_API=http://127.0.0.1:4100 npx tsx scripts/uji-jadwal-notifikasi.ts   # jadwal dan notifikasi; penerima lokal 127.0.0.1, jadi jalankan terhadap instance uji dengan RM_NOTIFY_ALLOW_PRIVATE=1 (produksi menolaknya), lihat laporan/deploy-fase3
  npx tsx scripts/matrix.ts <arah>            # satu arah matriks, mis. pg-my; Oracle: ora-pg, pg-ora, ora-my, my-ora, ora-mg, mg-ora, ora-ora; SQL Server: sql-pg, pg-sql, sql-my, my-sql, sql-mg, mg-sql, sql-ora, ora-sql, sql-sql
  npx tsx scripts/ketahanan.ts <arah> all     # chaos; me-restart postgresql/mysqld, jangan bersamaan uji lain
                                              # instans uji: KETAHANAN_API, KETAHANAN_API_UNIT, KETAHANAN_OUT; matrix.ts: MATRIX_API, MATRIX_API_LOG, MATRIX_OUT
  npx tsx scripts/audit-keamanan.ts <api> <web> <out.json> <log-api>   # audit keamanan, hanya terhadap instans uji (memicu batas login)
  npx tsx scripts/stress.ts <tahap>           # uji stres; lihat laporan/stres; instans uji: STRESS_API, STRESS_API_UNIT, STRESS_META_DB
                                              # beban-oracle.ts / beban-sqlserver.ts instans uji: BEBAN_API, BEBAN_API_UNIT
  ```

## Aturan

- Cluster MongoDB 192.168.0.180/181/184 dipakai bersama:
  - pakai hanya database sementara berawalan `rm_` (uji: `rm_st_*`, `rm_mx_*`) dan hapus setelah selesai;
  - jangan ubah database lain;
  - tanya pengguna sebelum menyentuh anggota cluster (stop, ubah konfigurasi replica set).
- Database uji PostgreSQL/MySQL berawalan `st_` (atau `mx_` untuk matriks) dan dihapus setelah selesai. Di Oracle hanya schema/user uji berawalan `RM_` di PDB uji. Jangan sentuh `universal_migrator` (metadata aplikasi) di luar aplikasi, dan jangan sentuh `migrasi_nyata`.
- Jangan force push dan jangan push langsung ke `main`; perubahan lewat cabang dan PR.

## Belum dikerjakan dan butuh keputusan

**Dari Phase 2 (batasan yang dinyatakan dan yang belum diuji):**
- Konversi SQL dengan AI: **uji ke layanan Claude asli belum dilakukan** (tidak ada kunci API di VM; semua uji memakai server tiruan `RM_AI_BASE_URL`). Di produksi hanya pratinjau, 409, hak akses, dan penyimpanan kunci yang dicek. Tidak mendukung MongoDB, trigger, dan tipe buatan pengguna. Pengecualian objek ekstensi PG tidak teruji (hanya `plpgsql` di VM). Draf tidak disimpan.
- Profil data: hasil hanya di layar (tidak disimpan); tidak ada profil tabel array/embed MongoDB; dibatasi `maxRows` dan 240 dtk. Min/maks kolom angka MongoDB kosong (usulan Testing).
- Aturan kualitas: hanya aturan satu baris; penghitung per run; UPDATE CDC yang ditolak meninggalkan versi lama di target, dan validasi sampel tidak bisa mendeteksinya. Evaluator peka huruf besar/kecil (Oracle: `QTY`, bukan `qty`). Pipeline dengan galat rencana tetap bisa disimpan sebagai draf; pembuatan job yang menolak.
- Riwayat perubahan: tanpa nilai sebelum untuk PostgreSQL tanpa `REPLICA IDENTITY FULL`, MongoDB, dan Oracle. Oracle mencatat efek bersih per transaksi dan tabel riwayat dibaca per transaksi (lebih lambat). Throughput transform turun sekitar 56% saat riwayat dinyalakan, tanpa riwayat setara main (bench pengembang `scripts/bench-kualitas.ts`, tidak diulang sesi uji). Baris snapshot tidak dicatat.
- Usulan Testing yang belum dikerjakan: pesan "socket hang up" saat koneksi putus di profil terlalu teknis; nama aturan kualitas ikut disamarkan untuk viewer (padahal bukan nilai baris); nama tabel riwayat tidak dibatasi; hitungan Baris gagal bisa ganda sesudah coba ulang; pesan validasi penuh untuk update yang ditolak aturan.

**Dari Fase 5:**
- Ops Manager (192.168.0.198) dan agent di 192.168.0.60 masih merujuk mongod `training3:28018` yang kini mati (backup oplog datastore). Admin Ops Manager perlu menghapusnya dari konfigurasi.

**Dari Fase 4:**
- `COOKIE_SECURE`: keputusan pemilik 29 Desember: mode `auto` (cabang `fitur/cookie-secure-otomatis`). Cookie `Secure` hanya untuk permintaan HTTPS, port 3000 tetap jalan. `docs/PEMASANGAN.md` 7.4.
- HSTS `max-age=86400` selama port 3000 dibuka dengan nama host yang sama; port 8443 atau 443; domain untuk Let's Encrypt (petunjuk di `docs/PEMASANGAN.md` 7.2, belum dijalankan).
- Database uji lama yang tidak berawalan `st_`/`mx_`/`rm_` (PostgreSQL: `bool_tgt cancel_src cancel_tgt mon_other mon_src mon_tgt mywait_tgt notif_src notif_tgt readers_src readers_tgt rec_pg_tgt rec_src slot_release src_pg tgt_pg uji_sumber uji_target`; MySQL: `uji_mysql mon_my rec_my_src rec_tgt src_my tgt_my mywait_src cancel_my bool_src bool_tgt_my`) dan image Oracle XE 21c (5,14 GB) dibiarkan.

**Dari Fase 3, masih berlaku** (yang sudah diselesaikan Fase 4 dihapus dari daftar: viewer dan contoh baris, driver MongoDB, CSP `'unsafe-inline'`, TLS/Nginx, proxy di mesin lain):

**Stabilitas** (`laporan/stabilitas/LAPORAN.md`, "Yang tidak diuji"):
- Kebocoran lebih dari 12 jam: uji 24 jam dihentikan di jam ke-12 (sesi skrip kedaluwarsa, lalu keputusan pemilik memakai data 12 jam). `rm-web` tidak bocor dalam 12 jam (156 → 114 MB). Target selain PostgreSQL tidak diuji untuk kebocoran.
- Throughput berulang hanya skenario `throughput_cdc`; 12 skenario ketahanan lain tidak diulang 15×.
- Suite integrasi dijalankan di VM ini saja; perilaku di mesin lain dengan disk cepat tidak diukur.

**Keamanan** (`laporan/keamanan/LAPORAN.md`, `laporan/keamanan-lanjutan/LAPORAN.md`):
- Pesan galat 500 memuat teks dari driver database (mis. `password authentication failed for user "postgres"`). Keputusan pemilik di Fase 4: tetap seperti ini.
- Rate limit kini juga di ganti password dan tes koneksi baru (PR #64, #65); tes koneksi yang tersimpan (`POST /api/connections/:id/test`) dan endpoint lain belum dibatasi. Kebijakan password diperketat di PR #66.
- Tidak diuji: injeksi tanda kutip di nama tabel untuk MySQL, Oracle, SQL Server, MongoDB secara end-to-end (dicakup tes unit escape dan skenario `nama_aneh`); Telegram sebagai tujuan SSRF (`TELEGRAM_API_BASE` diatur admin lewat env).

**SQL Server 2019** (`laporan/sqlserver-2019/LAPORAN.md`, "Yang tidak diuji"):
- SQL Server 2019 Standard/Enterprise sungguhan, Windows, dan Azure SQL; hanya image Linux Developer dan Express.
- Ketahanan 2019 di luar 13 skenario inti, uji beban/soak 2019, dan arah 2019 ke MySQL, MongoDB, Oracle.
- sql-pg dan pg-sql 2019 tidak diulang dengan kode cabang perbaikan (keduanya lolos di main; temuan 17 hanya menyentuh penulisan ke target SQL Server).
- Express 2019 (yang diuji Express 2022; pemeriksaannya memakai `EngineEdition`, sama untuk semua versi).

**Regresi** (`laporan/regresi/LAPORAN.md`, "Yang tidak diuji"):
- Varian Oracle 21c dan TLS tidak diulang (bukti lama tetap di `laporan/matriks-db/hasil/*-21c*.json` dan `*-tls.json`); regresi hanya Oracle Free 23ai tanpa TLS.
- SQL Server 2019 dan Express: lihat `laporan/sqlserver-2019`.
- Ketahanan dan beban tidak diulang untuk 25 arah; regresi hanya matriks. Fase 4 mengulang 9 arah MongoDB (driver 7) dan ketahanan mg-pg/pg-mg; 16 arah lain tidak diulang setelah Fase 4.

**Pemasangan:**
- `deploy/pulihkan.sh` tidak dijalankan di VM produksi (diuji di instance `st_pasang`).
