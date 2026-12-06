# Tugas VM: perbaiki sisa temuan uji stres (B2, B4, B9, B10)

Kerjakan sebagai user `dev` di `~/rm`. Mulai dari `main` terbaru (`git checkout main && git pull`). Baca `AGENTS.md`, `HANDOFF.md`, dan bagian "Temuan" di `git show origin/uji/stres:laporan/stres/LAPORAN.md`.

Target: selesai minggu ini. Kerjakan langsung tanpa menunggu persetujuan, satu temuan satu cabang, berurutan B10 → B2 → B4 → B9. Satu temuan yang buntu tidak menghentikan yang lain: catat lalu lanjut.

Sisa temuan B7 dan B8 dikerjakan terpisah di cabang `perbaikan/slot-cdc-ui` dan `perbaikan/editor-banyak-tabel`; jangan kerjakan keduanya.

## Aturan
- Sama seperti tugas sebelumnya: jangan cetak password atau isi `~/rahasia.txt`/`~/mongo-rm.uri`/`.env`; Mongo hanya database `rm_st_*`/`rm_mx_*`, batas 200 rb dokumen, jangan ubah replica set; PG/MySQL uji hanya `st_*`; bersihkan semuanya di akhir.
- Jangan push ke `main` dan jangan gabungkan PR. Push tiap cabang (tanpa force) dan siapkan judul + deskripsi PR (bahasa Indonesia) di akhir laporan supaya pengguna tinggal membuat PR lewat link compare.
- Tiap perbaikan wajib: tes yang gagal di kode lama dan lolos di kode baru, `npm run typecheck`, `npm run lint`, tes unit + integrasi lolos (pakai `TEST_SLOW_FACTOR` bila perlu), dan uji ulang skenario aslinya dengan `server/scripts/stress.ts` (ambil dari `origin/uji/stres`). Bandingkan angka sebelum/sesudah.
- Setelah tiap cabang selesai dan diuji, kembalikan `rm-api` ke `main` (build + restart) sebelum cabang berikutnya, supaya tiap uji ulang hanya memuat satu perbaikan.

## B10 — CDC ke target MongoDB lambat (±650 peristiwa/dtk, CPU 3–8%)
Cabang `perbaikan/cdc-mongo-bulk`.
- Penerapan CDC ke Mongo harus dikelompokkan: satu `bulkWrite` per batch (dan per koleksi), bukan satu round-trip per peristiwa. Urutan per kunci (`_id`) harus tetap terjaga: peristiwa untuk kunci yang sama tetap berurutan; boleh `ordered: false` hanya bila sudah dipastikan tiap kunci muncul sekali per bulk (mis. ringkas dulu per kunci: event terakhir menang, delete+insert menjadi replace). Pastikan perilaku idempoten dan aman bila batch diulang dari checkpoint.
- Periksa juga pengelompokan bulk yang sudah ada dari perbaikan ketahanan (#8, "pengelompokan bulk per jenis perintah") — jangan merusak jaminan urutannya.
- Ukur write concern yang dipakai dan catat.
- Target: PG→Mongo kejar backlog `t3b --dirs=pg-mg` jauh di atas 492/dtk (sasaran ≥ 3.000/dtk), `t8 --dirs=pg-mg` selesai dan validasi `full` 0 beda, T2 pg-mg 500/dtk tetap stabil.

## B2 — Lag 0 dan status `idle` menyesatkan
Cabang `perbaikan/lag-posisi-sumber`.
- Lag/status harus memperhitungkan posisi sumber, bukan hanya peristiwa yang sudah diterima:
  - PostgreSQL: byte tertahan `pg_current_wal_lsn() - confirmed_flush_lsn` slot job. Bila byte tertahan bertambah atau > 0 sementara tidak ada peristiwa masuk, status menjadi "menunggu decode/membaca" (bukan `idle`), dan lag tidak dilaporkan 0.
  - MySQL: bandingkan posisi binlog terbaru (`SHOW BINARY LOG STATUS` / `SHOW MASTER STATUS`) dengan posisi yang sudah diterapkan.
  - MongoDB: bandingkan `operationTime`/cluster time terbaru dengan resume token terakhir yang diterapkan.
- Tampilkan byte tertahan (PG) di halaman job bila mudah; minimal tersedia di API metrik.
- Notifikasi `cdc.lag` harus ikut memakai lag baru ini.
- Target: `t3a --dirs=pg-pg` dan `t5` tidak lagi menampilkan lag 0 / `idle` dalam jeda 30-an dtk setelah commit besar; tes integrasi yang membuktikan status tidak `idle` saat ada WAL tertahan.

## B4 — Batalkan tidak selesai dalam 180 dtk saat mesin sibuk
Cabang `perbaikan/batalkan-cepat`.
- Telusuri jalur Batalkan: pastikan sinyal abort sampai ke query yang sedang berjalan (snapshot, validasi, CDC apply), mis. `pg_cancel_backend`/`KILL QUERY`/membatalkan cursor Mongo, dan loop memeriksa abort di antara batch.
- Tampilkan status "sedang membatalkan" (UI + API) sejak tombol ditekan sampai job benar-benar berhenti.
- Target: dengan beban seperti T6 (load ±20) Batalkan selesai < 30 dtk; tes integrasi untuk pembatalan saat query panjang berjalan.

## B9 — Katalog MySQL lambat untuk banyak tabel (17,9 dtk / 200 tabel, 129 dtk / 2.000 tabel)
Cabang `perbaikan/katalog-mysql`.
- Di sandbox ini TIDAK terulang: 2.000 tabel (5 kolom, PK + unique) dibaca `introspect()` dalam 0,4–2 dtk, dan tiap kueri `information_schema` (COLUMNS+TABLES, STATISTICS, KEY_COLUMN_USAGE) < 100 ms, termasuk setelah MySQL di-restart. `introspectAll` di `server/src/connectors/mysql/connector.ts` sudah tiga kueri per skema, bukan per tabel. Jadi dugaan "kueri per tabel" di laporan kemungkinan keliru.
- Ukur dulu di VM, jangan menebak: buat ulang `st_*` dengan 200 dan 2.000 tabel, lalu catat waktu tiap kueri di `introspectAll` (jalankan sendiri dengan `mysql`, sesudah `systemctl restart mysqld` dan sesudah pemanasan), `SHOW VARIABLES LIKE 'information_schema_stats_expiry'`, serta waktu `getCatalog` lewat API dan waktu menulis `schema_cache`. Kandidat: `TABLE_ROWS`/`STATISTICS` memicu pembukaan tiap tabel di disk lambat, `KEY_COLUMN_USAGE` di MySQL 8, atau penulisan `schema_cache` jsonb yang besar.
- Perbaiki bagian yang terbukti lambat (mis. estimasi baris dari `mysql.innodb_table_stats` dengan cadangan ke `TABLES.TABLE_ROWS` bila tak ada izin). Bila ternyata lambatnya dari disk VM/konfigurasi MySQL, tidak perlu perubahan kode: tulis temuannya dan saran konfigurasinya.
- Target: katalog 2.000 tabel < 5 dtk di VM.

## Laporan
Tambahkan hasil ke `laporan/stres/LAPORAN.md` di cabang `uji/stres` (bagian B2, B4, B9, B10: perbaikan, tes, angka uji ulang sebelum/sesudah) dan push. Di akhir tampilkan: cabang yang di-push, link compare tiap PR (`https://github.com/ilyas412/relational-migrator/compare/main...<cabang>?expand=1`) dengan judul dan deskripsinya, serta temuan baru bila ada.
