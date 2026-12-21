# Laporan regresi 5×5 (Fase 3 Tahap 5)

Cabang `fase3/regresi`, dari `origin/main` **6d73947**. Tanggal 2026-12-21.

Kode yang diuji adalah layanan produksi `rm-api`. Build-nya dibandingkan dengan hasil `tsc` dari `origin/main`
6d73947: **70 berkas JS identik**. Skrip uji: `server/scripts/matrix.ts <arah>` (snapshot, validasi snapshot, CDC,
validasi CDC, jeda/lanjut, bersih). Sejak tahap ini skrip itu mencatat commit kode yang diuji di tiap hasil
(`commit`). Tabel dibuat oleh `server/scripts/regresi-tabel.ts`.

## Hasil: 25/25 arah lolos penuh

| Sumber ↓ / Target → | PostgreSQL | MySQL | MongoDB | Oracle | SQL Server |
|---|---|---|---|---|---|
| **PostgreSQL** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |
| **MySQL** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |
| **MongoDB** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |
| **Oracle** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |
| **SQL Server** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |

Semua sel adalah **bukti baru** (dibuat ulang hari ini dari 6d73947). Tidak ada bukti lama yang dipakai, karena kode
berubah sejak bukti lama dibuat: Oracle dan SQL Server, serta perbaikan bersama yang menyentuh semua arah.

## Bukti lama sebelum regresi (untuk perbandingan)

Commit di sel lama adalah commit terakhir yang menyentuh berkas hasilnya (`git log`), karena `matrix.ts` dulu
belum mencatat commit kode.

| Sumber ↓ / Target → | PostgreSQL | MySQL | MongoDB | Oracle | SQL Server |
|---|---|---|---|---|---|
| **PostgreSQL** | ✅ 2026-11-30 `826528b` (lama) | ✅ 2026-11-30 `826528b` (lama) | ✅ 2026-11-30 `826528b` (lama) | ✅ 2026-12-15 `07f3c34` (lama) | ✅ 2026-12-19 `8cf25d8` (lama) |
| **MySQL** | ✅ 2026-11-30 `52b788d` (lama) | ✅ 2026-11-30 `52b788d` (lama) | ✅ 2026-11-30 `52b788d` (lama) | ✅ 2026-12-15 `07f3c34` (lama) | ✅ 2026-12-19 `89b4c3d` (lama) |
| **MongoDB** | ✅ 2026-12-14 `a0138e8` (lama) | ✅ 2026-12-14 `a0138e8` (lama) | ✅ 2026-12-14 `a0138e8` (lama) | ✅ 2026-12-15 `07f3c34` (lama) | ✅ 2026-12-19 `89b4c3d` (lama) |
| **Oracle** | ✅ 2026-12-16 `c7980d6` (lama) | ✅ 2026-12-15 `07f3c34` (lama) | ✅ 2026-12-15 `07f3c34` (lama) | ✅ 2026-12-15 `07f3c34` (lama) | ✅ 2026-12-19 `89b4c3d` (lama) |
| **SQL Server** | ✅ 2026-12-19 `8cf25d8` (lama) | ✅ 2026-12-19 `89b4c3d` (lama) | ✅ 2026-12-19 `89b4c3d` (lama) | ✅ 2026-12-19 `89b4c3d` (lama) | ✅ 2026-12-19 `8cf25d8` (lama) |

## Urutan dan lingkungan

Oracle dan SQL Server bergantian, kecuali untuk ora↔sql:

| Fase | Container hidup | Arah |
|---|---|---|
| A | SQL Server 2022 (Oracle mati) | 16 arah tanpa Oracle: pg/my/mg/sql × pg/my/mg/sql |
| B | Oracle Free 23ai (SQL Server mati) | ora-pg, ora-my, ora-mg, ora-ora, pg-ora, my-ora, mg-ora |
| C | keduanya | ora-sql, sql-ora |

Catatan fase C:

- `sqlserver-uji.sh mulai` di main menolak menyalakan SQL Server selama Oracle hidup (penjaga RAM), sehingga
  percobaan pertama ora-sql/sql-ora tidak berjalan.
- Unit SQL Server lalu dinyalakan langsung (`systemctl --user start sqlserver-rm`). RAM yang tersisa dengan
  keduanya hidup 2,5 GB.
- Kedua arah lolos penuh. Log percobaan yang tertolak tertimpa oleh run ulang, dan run ulang itulah buktinya.

MongoDB: cluster bersama, database `rm_mx_*` sementara (20 rb dokumen), dihapus di langkah "bersih".

## Rincian per arah

| Arah | Commit | Selesai (UTC) | Durasi total (dtk) | Snapshot 20.000 baris | CDC identik setelah perubahan terakhir |
|---|---|---|---|---|---|
| pg-pg | 6d73947 | 10:28 | 38 | 2.8 dtk (7145 baris/dtk) | 3.6 dtk |
| pg-my | 6d73947 | 10:29 | 45 | 9.5 dtk (2103 baris/dtk) | 3.6 dtk |
| pg-mg | 6d73947 | 10:30 | 41 | 7.2 dtk (2784 baris/dtk) | 4.0 dtk |
| pg-ora | 6d73947 | 10:57 | 44 | 5.6 dtk (3602 baris/dtk) | 4.7 dtk |
| pg-sql | 6d73947 | 10:31 | 53 | 13.0 dtk (1539 baris/dtk) | 3.9 dtk |
| my-pg | 6d73947 | 10:32 | 52 | 2.3 dtk (8857 baris/dtk) | 3.8 dtk |
| my-my | 6d73947 | 10:33 | 57 | 10.2 dtk (1962 baris/dtk) | 3.7 dtk |
| my-mg | 6d73947 | 10:34 | 60 | 6.8 dtk (2941 baris/dtk) | 4.2 dtk |
| my-ora | 6d73947 | 10:58 | 62 | 9.1 dtk (2190 baris/dtk) | 1.3 dtk |
| my-sql | 6d73947 | 10:35 | 67 | 15.7 dtk (1272 baris/dtk) | 4.7 dtk |
| mg-pg | 6d73947 | 10:36 | 59 | 1.4 dtk (14368 baris/dtk) | 4.1 dtk |
| mg-my | 6d73947 | 10:37 | 74 | 8.7 dtk (2291 baris/dtk) | 4.4 dtk |
| mg-mg | 6d73947 | 10:39 | 71 | 8.3 dtk (2410 baris/dtk) | 4.6 dtk |
| mg-ora | 6d73947 | 10:59 | 72 | 4.2 dtk (4794 baris/dtk) | 1.2 dtk |
| mg-sql | 6d73947 | 10:40 | 80 | 13.2 dtk (1517 baris/dtk) | 5.2 dtk |
| ora-pg | 6d73947 | 10:53 | 69 | 3.4 dtk (5841 baris/dtk) | 4.6 dtk |
| ora-my | 6d73947 | 10:54 | 59 | 11.5 dtk (1742 baris/dtk) | 4.7 dtk |
| ora-mg | 6d73947 | 10:55 | 57 | 8.0 dtk (2506 baris/dtk) | 4.9 dtk |
| ora-ora | 6d73947 | 10:56 | 59 | 7.0 dtk (2876 baris/dtk) | 4.9 dtk |
| ora-sql | 6d73947 | 11:08 | 148 | 26.9 dtk (742 baris/dtk) | 5.3 dtk |
| sql-pg | 6d73947 | 10:42 | 107 | 1.8 dtk (11344 baris/dtk) | 3.8 dtk |
| sql-my | 6d73947 | 10:44 | 112 | 7.4 dtk (2706 baris/dtk) | 7.2 dtk |
| sql-mg | 6d73947 | 10:45 | 103 | 5.6 dtk (3557 baris/dtk) | 8.2 dtk |
| sql-ora | 6d73947 | 11:10 | 112 | 4.1 dtk (4859 baris/dtk) | 5.6 dtk |
| sql-sql | 6d73947 | 10:47 | 118 | 13.3 dtk (1503 baris/dtk) | 7.4 dtk |

Log tiap arah: `laporan/regresi/log/<arah>.log`. JSON lengkap: `laporan/matriks-db/hasil/<arah>.json`.

## Suite tes server

`npm test --prefix server` (`vitest run`: unit + integrasi) dengan `TEST_SLOW_FACTOR=4`. Faktor 4 dipakai karena
disk VM ini lambat untuk fsync, sama dengan suite penuh di `laporan/stabilitas`.

| Putaran | Container hidup | Hasil |
|---|---|---|
| Suite penuh (41 berkas) | SQL Server (Oracle mati, sesuai aturan bergantian) | 40 berkas lolos; **269 lolos**, 3 dilewati, 2.140 dtk. Satu berkas gagal: \`oracle.test.ts\` tidak bisa terhubung (\`ECONNREFUSED 127.0.0.1:1521\`) karena Oracle sengaja mati |
| \`oracle.test.ts\` saja | Oracle (SQL Server mati) | **3/3 lolos**, 58 dtk |

Total: **272/272 tes lolos** (269 + 3; ketiga tes yang dilewati di putaran pertama adalah tes Oracle yang sama).
Log: \`laporan/regresi/log/npm-test.log\` dan \`npm-test-oracle.log\`.

## Catatan untuk cabang lain

**sql-sql lolos di sini** dengan kode main, padahal bug pool target SQL Server (temuan 17,
`laporan/sqlserver-2019`) ada di main.

- Bug itu hanya muncul bila penulisan pertama yang paralel sebanyak isi pool bertemu di awal snapshot; di container
  2022 yang sudah "hangat" urutan itu tidak terjadi.
- Perbaikannya ada di cabang `fase3/sqlserver-2019`.
- Perbaikan B12 (`fase3/stabilitas`) dan perbaikan keamanan (`fase3/keamanan`) juga belum ada di main, jadi tidak
  tercakup di regresi ini.

## Yang tidak diuji

- Varian Oracle 21c dan TLS: bukti lamanya tetap di `laporan/matriks-db/hasil/*-21c*.json` dan `*-tls.json`.
  Regresi ini hanya Oracle Free 23ai tanpa TLS.
- SQL Server 2019 dan Express: lihat `laporan/sqlserver-2019` di cabangnya.
- Ketahanan dan beban tidak diulang untuk 25 arah; regresi ini hanya matriks.
