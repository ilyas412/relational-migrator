# Fase 4 Tahap 2: MongoDB Node.js driver 6.22.0 → 7.10.1

Cabang `fase4/mongodb-driver`, dari `origin/main` e9d3cea. Tanggal uji: 22 Desember 2026.

## Ringkasan

| Hal | Hasil |
| --- | --- |
| Versi | `mongodb` ^6.22.0 → **^7.10.1**, `bson` ^6.10.4 → **^7.4.0** (satu salinan bson di pohon dependensi) |
| Perubahan kode aplikasi | **tidak ada**; hanya `server/package.json`, lockfile, dan skrip uji |
| Typecheck, lint, unit | bersih; unit 175/175 |
| Integrasi MongoDB (`mongo-cdc-bulk`) | 5/5 lolos |
| Matriks 9 arah Mongo | **9/9 LOLOS PENUH** (snapshot, validasi snapshot, CDC, validasi CDC, jeda, bersih) |
| Ketahanan mg-pg | 33 skenario: LOLOS 28, TERTANGANI 2, LEWAT 3; **sama persis** dengan hasil driver 6 (14 Des) |
| Ketahanan pg-mg | 33 skenario: LOLOS 28, TERTANGANI 3, LEWAT 2; **sama persis** dengan hasil driver 6 |
| Lanjut CDC dari resume token buatan driver 6 | **LOLOS**: 0 selisih, validasi full lolos, tanpa snapshot ulang |
| `npm audit --omit=dev` | sebelum 3 (1 critical mongodb, 2 high); sesudah 2 high (mysql2, tar), **mongodb hilang** |

## 1. Catatan rilis 7.x dan dampaknya

Dibaca catatan rilis 7.0 sampai 7.10 dan advisori terkait.

| Perubahan 7.x | Dampak pada aplikasi |
| --- | --- |
| Node.js minimum 20.19 | VM memakai Node 22.23.5: aman |
| 7.6+ butuh server MongoDB ≥ 4.4 | cluster 8.0.13 (FCV 8.0, wire version 25): aman |
| bson 7 wajib; nilai dari bson 6 ditolak (`BSONVersionError`), `instanceof` gagal antar versi | aplikasi mengimpor `Long`, `Decimal128`, `ObjectId`, `Timestamp`, `Binary` dari paket `bson` sendiri, jadi `bson` ikut dinaikkan ke ^7.4.0. Dibuktikan di direktori uji terpisah: bson 6 + driver 7 menghasilkan `BSONVersionError` saat insert dan `instanceof Long` = false saat baca. Dengan bson 7 `npm ls bson` menunjukkan satu versi (deduped) |
| opsi `useNewUrlParser` / `useUnifiedTopology` dihapus | tidak dipakai |
| `cursor.stream({ transform })` dihapus | tidak dipakai |
| getMore tidak lagi memakai `batchSize` default 1000 | snapshot memanggil `.batchSize(batchSize)` eksplisit: tidak berubah |
| opsi `watch()` tidak lagi difilter driver | aplikasi hanya mengirim `fullDocument`, `maxAwaitTimeMS`, `resumeAfter`, `startAtOperationTime`: semuanya opsi server yang sah |
| `collection.drop()` pada koleksi yang tidak ada mengembalikan `false` (bukan error) | pemanggil sudah memakai `.catch(() => {})`: perilaku sama |
| MONGODB-CR dihapus | tidak dipakai (SCRAM) |
| CVE SRV validation (GHSA-qmhq-mh7j-xr7c), perbaikan 7.8.0 | tertutup |
| CVE OIDC ENVIRONMENT (GHSA-c5cf-gf4q-92vj), perbaikan 7.9.0 | tertutup |
| `timeoutMS` dari CVE 7.8.0 menjadi no-op di beberapa jalur | aplikasi tidak memakai `timeoutMS` |

## 2. Uji otomatis

| Uji | Hasil |
| --- | --- |
| `npm run typecheck` (root) | 0 galat |
| `npm run lint` | 0 galat |
| `cd server && npx vitest run test/unit` | 175/175 |
| `npx vitest run test/integration/mongo-cdc-bulk.test.ts` (`TEST_SLOW_FACTOR=4`) | 5/5 (log: `hasil/log/integrasi-mongo.log`) |

## 3. Matriks 9 arah (driver 7.10.1)

Instans uji di port 4100 (unit sementara `rm-api-uji`, meta DB `st_mg7_meta`, kunci acak), `server/scripts/matrix.ts` dengan `MATRIX_API` dan `MATRIX_OUT`. Oracle dan SQL Server tidak hidup bersamaan: arah Oracle dijalankan di fase B (SQL Server dimatikan, Oracle dihidupkan, lalu dikembalikan).

| Arah | Status | Snapshot | CDC identik setelah | Commit |
| --- | --- | --- | --- | --- |
| mg-pg | LOLOS PENUH | 1.8 dtk (10947 baris/dtk) | 0.6 dtk | e9d3cea+driver7 |
| pg-mg | LOLOS PENUH | 7.7 dtk (2593 baris/dtk) | 4.2 dtk | e9d3cea+driver7 |
| mg-my | LOLOS PENUH | 11.6 dtk (1731 baris/dtk) | 1.3 dtk | e9d3cea+driver7 |
| my-mg | LOLOS PENUH | 7.7 dtk (2610 baris/dtk) | 4.3 dtk | e9d3cea+driver7 |
| mg-sql | LOLOS PENUH | 14.8 dtk (1349 baris/dtk) | 6.1 dtk | e9d3cea+driver7 |
| sql-mg | LOLOS PENUH | 7.3 dtk (2750 baris/dtk) | 4.7 dtk | e9d3cea+driver7 |
| mg-mg | LOLOS PENUH | 10.6 dtk (1894 baris/dtk) | 4.8 dtk | e9d3cea+driver7 |
| mg-ora | LOLOS PENUH | 6.2 dtk (3232 baris/dtk) | 1.2 dtk | e9d3cea+driver7 |
| ora-mg | LOLOS PENUH | 8.0 dtk (2493 baris/dtk) | 5.6 dtk | e9d3cea+driver7 |

Setiap arah: snapshot ✓, validasi snapshot ✓, CDC ✓, validasi CDC ✓, jeda/lanjut ✓, bersih ✓. Bukti: `hasil/matriks/*.json`, `*.md`, log di `hasil/log/`.

## 4. Ketahanan (semua skenario)

`server/scripts/ketahanan.ts <arah> all` dengan `KETAHANAN_API=http://127.0.0.1:4100`, `KETAHANAN_API_UNIT=rm-api-uji` (skenario kill -9 mematikan instans uji, bukan produksi), dijalankan sendirian.

| Arah | Skenario | LOLOS | TERTANGANI | LEWAT | Beda status dengan driver 6 (14 Des) |
| --- | --- | --- | --- | --- | --- |
| mg-pg | 33 | 28 | 2 | 3 | tidak ada |
| pg-mg | 33 | 28 | 3 | 2 | tidak ada |

Skenario selain LOLOS (alasan sama seperti di driver 6):

| Arah | Skenario | Status | Catatan |
| --- | --- | --- | --- |
| mg-pg | target_kolom_dihapus | TERTANGANI | replikasi berhenti, ditandai: kolom `note` tidak ada |
| mg-pg | target_tabel_dihapus | TERTANGANI | ditandai: tabel target dihapus di luar aplikasi saat CDC |
| mg-pg | kredensial_diganti | LEWAT | user MongoDB cluster bersama tidak boleh diubah |
| mg-pg | log_hilang_saat_jeda | LEWAT | oplog cluster bersama tidak boleh diperkecil |
| mg-pg | tanpa_kunci_primer | LEWAT | koleksi MongoDB selalu punya `_id` |
| pg-mg | target_kolom_dihapus | LEWAT | target MongoDB tanpa skema kolom |
| pg-mg | target_terkunci | LEWAT | MongoDB tanpa kunci tabel eksplisit |
| pg-mg | target_tabel_dihapus | TERTANGANI | ditandai: koleksi target dihapus di luar aplikasi |
| pg-mg | log_hilang_saat_jeda | TERTANGANI | job berhenti dengan pesan jelas: slot replikasi hilang |
| pg-mg | tanpa_kunci_primer | TERTANGANI | job menolak dengan pesan jelas (REPLICA IDENTITY FULL) |

Journal `rm-api-uji` selama seluruh uji: 22 baris level error, 4 restart unit. Semuanya akibat skenario yang disengaja (kill -9, restart PostgreSQL "database system is shutting down", `pg_terminate_backend`, password diganti, slot dihapus, tabel target dihapus, tabel tanpa PK, "metadata pool error" saat PostgreSQL meta di-restart). Tidak ada galat yang berasal dari driver MongoDB. Bukti: `hasil/ketahanan/*.json`, `*.md`, `hasil/log/ketahanan-*.log`.

## 5. Melanjutkan CDC dari checkpoint buatan driver lama

Skrip baru `server/scripts/uji-lanjut-driver.ts` (langkah `siapkan`, `selama-mati`, `periksa`, `bersih`). Dua instans memakai meta DB yang sama (`st_drv_meta`, port 4100, `WORKER_ID=uji-drv`):

- A: build produksi `~/rm/server/dist` (main, **driver 6.22.0**)
- B: cabang ini (**driver 7.10.1**)

| Langkah | Hasil |
| --- | --- |
| A: job mg-pg (`rm_drv_src.items` 3.000 dokumen dengan `Long` dan `Decimal128` → PG `st_drv_tgt`) sampai fase CDC | sumber 3.050 = target 3.050, selisih 0 |
| Checkpoint A di meta DB | resume token `826B29CE1E000000052B…` (170 karakter) |
| A dimatikan `kill -9`; perubahan selama mati | 200 insert, 100 update, 50 delete (sumber 3.200 dokumen) |
| B start, membaca checkpoint lama | status `running`, token saat start `826B29CE2E0000000E2B…` (checkpoint dari driver 6, termasuk heartbeat terakhir sebelum mati) |
| Setelah lanjut | sumber 3.200 = target 3.200, selisih 0 (id, `n`, `label` dibandingkan) |
| Perubahan langsung setelah lanjut | 3.250 = 3.250, selisih 0 |
| Validasi full | `passed`: 3.250 dibandingkan, 0 tidak cocok |
| Error record / snapshot ulang | 0 / 0 |
| Checkpoint baru dari B | `826B29CE36000000142B…` (166 karakter), fase tetap `cdc` |
| Bersih | database `rm_drv_src`, `st_drv_tgt`, `st_drv_meta` dihapus; sisa Mongo 0 |

Format resume token (`_data` hex) dibuat oleh server, bukan driver, dan disimpan aplikasi sebagai JSON biasa, sehingga job CDC yang sedang berjalan di produksi dapat dilanjutkan setelah upgrade tanpa snapshot ulang. Bukti: `hasil/lanjut-driver.json`.

## 6. `npm audit --omit=dev` (server)

| | Critical | High | Paket |
| --- | --- | --- | --- |
| Sebelum (6.22.0) | 1 | 2 | mongodb (SRV validation, OIDC ENVIRONMENT), mysql2, tar |
| Sesudah (7.10.1) | 0 | 2 | mysql2, tar |

Keluaran lengkap: `hasil/npm-audit-sebelum.txt`, `hasil/npm-audit-sesudah.txt`. mysql2 (GHSA-f763-mv98-7rv9, hanya pada mode SQL `NO_BACKSLASH_ESCAPES`) dan tar (deretan advisori ekstraksi arsip) di luar cakupan tahap ini: **butuh keputusan** apakah dinaikkan di tahap terpisah.

## 7. Perubahan skrip uji

- `server/scripts/ketahanan.ts`: `KETAHANAN_API`, `KETAHANAN_API_UNIT`, `KETAHANAN_OUT`, `KETAHANAN_ADMIN_EMAIL`/`KETAHANAN_ADMIN_PASSWORD` (default tetap produksi lama: `http://127.0.0.1:4000`, `rm-api`).
- `server/scripts/matrix.ts`: `MATRIX_OUT`.
- `server/scripts/uji-lanjut-driver.ts`: baru (bagian 5).

## 8. Pemasangan

Setelah merge: `cd ~/rm/server && npm ci && npm run build`, lalu restart `rm-api` saat tidak ada job `running`. Job CDC MongoDB yang ada melanjutkan dari checkpoint-nya (bagian 5). Tidak ada migrasi skema.
