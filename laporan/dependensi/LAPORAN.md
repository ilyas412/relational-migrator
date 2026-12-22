# Fase 5 Tahap 1: mysql2 3.24.6 → 3.27.0 dan tar 7.5.24 → 8.1.12

Cabang `fase5/dependensi`, dibuat dari `origin/main` 9c892bf. Diuji 22 Desember 2026.

## Ringkasan

| Hal | Hasil |
| --- | --- |
| `npm audit --omit=dev` (di `server/`) | sebelum: **2 high** (mysql2, tar); sesudah: **0 kerentanan** |
| Versi | `mysql2` ^3.24.6 → **^3.27.0** (dependensi langsung; `@vlasky/zongji` ikut memakai salinan yang sama). `tar` 7.5.24 → **8.1.12**: tar hanya dipakai `re2 → node-gyp` saat instalasi, jadi cukup `node-gyp` 13.1.0 → 13.2.0 (yang meminta `tar ^8.0.2`) lewat `npm update`, tanpa `overrides` |
| Perubahan perilaku yang ditemukan | mysql2 ≥ 3.26 menolak mengambil kunci RSA server tanpa TLS. Tanpa perbaikan, **semua koneksi MySQL tanpa TLS gagal setelah MySQL di-restart** (`PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`). Diperbaiki, lihat §2 |
| Typecheck, lint, unit | bersih; unit 199/199 (termasuk 2 uji baru) |
| Integrasi MySQL (7 berkas, `TEST_SLOW_FACTOR=4`) | 18/18 lolos |
| Integrasi CDC PostgreSQL (4 berkas, karena §2b menyentuh `postgres/cdc.ts`) | 9/9 lolos |
| Bug lama yang ikut ditemukan | `unhandled rejection` saat CDC MySQL gagal start karena binlog sudah terhapus; diperbaiki (§2b), uji ulang: 0 |
| Matriks 9 arah MySQL | **9/9 LOLOS PENUH** (snapshot, validasi snapshot, CDC, validasi CDC, jeda, bersih) |
| Ketahanan my-pg | 33 skenario: LOLOS 30, TERTANGANI 3; **sama persis** dengan hasil di `main` (`laporan/ketahanan/hasil/my-pg.json`) |
| Ketahanan pg-my | 33 skenario: LOLOS 29, TERTANGANI 4; **sama persis** dengan hasil di `main` |

## 1. Advisori dan catatan rilis

**mysql2** (GHSA-f763-mv98-7rv9, high): nilai yang di-escape dengan backslash bisa menjadi SQL injection kalau sesi
memakai SQL mode `NO_BACKSLASH_ESCAPES`. Tertutup di 3.25.0. Aplikasi ini memakai parameter terikat (`?`) dan
`escapeId`, dan tidak mengubah SQL mode, jadi risikonya rendah; tetap dinaikkan.

Catatan rilis 3.25.0 sampai 3.27.0 dibaca seluruhnya. Yang berpengaruh atau perlu diperiksa:

| Perubahan | Dampak pada aplikasi |
| --- | --- |
| 3.26.0: **kunci RSA server tidak lagi diambil tanpa TLS** kecuali `allowPublicKeyRetrieval` atau `serverPublicKey` diisi | **berdampak**. MySQL 8 di VM memakai `caching_sha2_password` (bawaan MySQL 8) dan koneksi aplikasi tanpa TLS. Login cepat dari cache server tetap jalan, tetapi login penuh (pertama kali setelah MySQL restart, atau setelah password diganti) gagal. Dibuktikan di VM: setelah `systemctl restart mysqld`, koneksi tanpa opsi → `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED` dua kali berturut-turut; dengan `allowPublicKeyRetrieval` → OK; dengan TLS → OK |
| 3.25.0: `execute()` dengan parameter lebih banyak dari placeholder kini `RangeError` | aplikasi membentuk placeholder dari daftar nilai yang sama; integrasi, matriks dan ketahanan tidak memunculkan galat ini |
| 3.25.0: escape mengikuti `NO_BACKSLASH_ESCAPES` sesi; perbaikan pengikatan `Uint8Array`/typed array sebagai BLOB; pecahan detik DATE/TIME dipertahankan saat `execute` | perilaku lebih benar; tipe biner dan waktu tetap identik di matriks (validasi penuh) |
| 3.26.x: batas ukuran paket dari server (`maxAllowedPacket`, bawaan 1 GB), tolak paket yang melewati batasnya, tunggu `authCallback` | tidak berpengaruh pada ukuran baris yang didukung (batas bawaan = batas maksimum MySQL) |
| 3.26.1: `PoolCluster.query/execute` versi promise dihapus | tidak dipakai |
| 3.27.0: pipelining perintah (opt-in), perbaikan `changeUser`, pool | opt-in, tidak dipakai |

**tar** (≤ 8.0.1, 22 advisori high: lolos symlink keluar dari direktori ekstraksi, injeksi header PAX, DoS memori).
Paket ini tidak dipakai kode aplikasi; ia hanya dipanggil `node-gyp` ketika `re2` harus dikompilasi dari sumber saat
`npm ci` (biasanya `re2` memakai biner jadi dari GitHub). Catatan rilis 8.0 dan 8.1 dibaca: perubahan perilakunya
(opsi `bigint`, sparse file ditolak, aturan `unlink`) hanya menyangkut ekstraksi arsip dan tidak menyentuh cara
`node-gyp` memakainya. `re2` tetap termuat dan unit `keamanan.test.ts` (yang memakai `re2`) lolos.

Perubahan lockfile: `mysql2` 3.27.0, `sql-escaper` 1.9.1 → 1.10.5, `named-placeholders` dihapus (tidak lagi dipakai
mysql2), `node-gyp` 13.2.0, `tar` 8.1.12; `minipass`, `minizlib`, `chownr`, `yallist`, `@isaacs/fs-minipass` lama dihapus.

## 2. Perbaikan: `allowPublicKeyRetrieval` untuk koneksi MySQL tanpa TLS

`server/src/connectors/mysql/connector.ts` (`mysqlOptions`): `allowPublicKeyRetrieval: ssl === undefined`.
- Koneksi **tanpa TLS** (pilihan SSL "nonaktif", bawaan): perilaku mysql2 < 3.26 dipertahankan, yaitu kunci RSA
  diambil dari server. Risikonya sama seperti sebelum upgrade (penyerang di jalur jaringan bisa memalsukan kunci),
  dan sudah melekat pada koneksi tanpa TLS itu sendiri; saran tetap memakai SSL `require`/`verify` bila server MySQL
  berada di jaringan lain.
- Koneksi **dengan TLS**: opsi tidak diaktifkan (tidak perlu; kunci lewat saluran terenkripsi).
- CDC (`cdc.ts`, koneksi binlog `@vlasky/zongji`) meneruskan opsi yang sama.
- Uji unit baru `test/unit/mysql-options.test.ts`.
- Skrip uji dan helper integrasi yang membuka koneksi `root` ke `127.0.0.1` diberi `allowPublicKeyRetrieval: true`
  agar tetap jalan setelah mysqld di-restart oleh uji ketahanan.

Bukti di VM: skenario ketahanan `sumber_mati` (my-pg) dan `target_mati` (pg-my) me-restart `mysqld` saat CDC; job
pulih dan data identik (lihat §4). `kredensial_diganti` (password sumber diganti, memaksa login penuh) juga LOLOS.

## 2b. Perbaikan: unhandled rejection saat CDC gagal start

Journal API uji selama ketahanan my-pg memuat satu `unhandled rejection` pada skenario `log_hilang_saat_jeda`
(binlog posisi terakhir sudah terhapus). Ini bug lama, bukan akibat upgrade: kesalahan saat start memicu dua
pendengar `error` zongji. Yang sementara menggagalkan start (benar, ditangani mesin), yang tetap menolak promise
`done`, padahal `done` belum pernah diserahkan ke mesin karena start sudah melempar galat. Node melaporkannya sebagai
penolakan yang tidak ditangani (aplikasi mencatatnya lewat `process.on("unhandledRejection")`, jadi proses tidak mati,
tetapi lognya menyesatkan).

Perbaikan: `done.catch(() => {})` segera setelah promise dibuat, pola yang sudah dipakai konektor MongoDB, di
`mysql/cdc.ts` dan `postgres/cdc.ts` (struktur sama). Mesin tetap menerima penolakan saat menunggu `done`.

Uji ulang di instance uji baru: `log_hilang_saat_jeda` + `sumber_mati` untuk my-pg dan pg-my, hasil sama seperti
sebelumnya (TERTANGANI dan LOLOS), journal: `unhandled rejection` 0, `PUBLIC_KEY` 0
(`hasil/ketahanan-ulang/`, `hasil/log/ketahanan-ulang-*.log`).

## 3. Matriks 9 arah yang melibatkan MySQL

API uji dari kode cabang ini sebagai unit systemd sementara `rm-api-uji` di port 4100, database metadata
`st_dep_meta` (dihapus setelahnya). Fase A: SQL Server hidup, Oracle mati; fase B: Oracle hidup, SQL Server mati.

| Arah | Hasil | snapshot | val. snapshot | CDC | val. CDC | jeda/lanjut | bersih |
| --- | --- | --- | --- | --- | --- | --- | --- |
| my-pg | LOLOS PENUH | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| pg-my | LOLOS PENUH | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| my-my | LOLOS PENUH | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| my-mg | LOLOS PENUH | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| mg-my | LOLOS PENUH | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| my-sql | LOLOS PENUH | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| sql-my | LOLOS PENUH | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| my-ora | LOLOS PENUH | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| ora-my | LOLOS PENUH | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

Hasil per arah: `hasil/matriks/<arah>.json`. Log mentah tidak di-commit (`*.log` ada di `.gitignore`).

## 4. Ketahanan my-pg dan pg-my

Dijalankan sendiri (tidak bersamaan dengan uji lain), di instance uji yang sama.

| Arah | LOLOS | TERTANGANI | GAGAL | Dibanding `main` |
| --- | --- | --- | --- | --- |
| my-pg | 30 | 3 | 0 | sama persis per skenario |
| pg-my | 29 | 4 | 0 | sama persis per skenario |

Hasil: `hasil/ketahanan/my-pg.json`, `hasil/ketahanan/pg-my.json`. Pembanding: `laporan/ketahanan/hasil/`.

## 4b. Journal API uji

Selama seluruh uji utama: 32 baris level error dan 4 restart unit. Semuanya akibat skenario yang disengaja (kill API,
restart MySQL/PostgreSQL, putus replikasi, password diganti, tabel target dihapus, tabel tanpa primary key, binlog
dihapus), ditambah satu `unhandled rejection` yang diperbaiki di §2b. Tidak ada `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`.

## 5. Audit sebelum dan sesudah

`hasil/audit-sebelum.txt`:

```
mysql2  <=3.24.6   Severity: high   GHSA-f763-mv98-7rv9 (NO_BACKSLASH_ESCAPES SQL injection)
tar  <=8.0.1       Severity: high   22 advisori (GHSA-25mm-r35j-6hgm, GHSA-mhqm-9wj8-w7r4, ...)
2 high severity vulnerabilities
```

`hasil/audit-sesudah.txt`:

```
found 0 vulnerabilities
```

## 6. Cara mengulang

```bash
cd server
npm audit --omit=dev
npx vitest run test/unit
TEST_SLOW_FACTOR=4 npx vitest run test/integration/mysql-*.test.ts test/integration/cancel.test.ts
MATRIX_API=http://127.0.0.1:4100 npx tsx scripts/matrix.ts my-pg      # dst. untuk 9 arah
KETAHANAN_API=http://127.0.0.1:4100 npx tsx scripts/ketahanan.ts my-pg all
```

## 7. Untuk deploy

Setelah di-merge: `npm ci` di `server/` lalu restart `rm-api` (saat tidak ada job `running`). Tidak ada migrasi
database. Koneksi MySQL yang sudah tersimpan tidak perlu diubah.
