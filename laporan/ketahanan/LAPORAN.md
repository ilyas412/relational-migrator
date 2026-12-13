# Uji ketahanan (chaos) migrator — 9 arah PostgreSQL / MySQL / MongoDB

Tanggal: 2026-12-01 · VM uji RHEL (PostgreSQL 16, MySQL 8, replica set MongoDB bersama) · aplikasi: branch `perbaikan/ketahanan` (`348051d`)

## Ringkasan

| | LOLOS | TERTANGANI | GAGAL | LEWAT |
|---|---|---|---|---|
| Sebelum perbaikan (baseline, `main` @ `6e45051`) | 157 | 24 | **66** | 15 |
| Setelah perbaikan | 258 | 24 | **0** | 15 |

33 skenario × 9 arah = 297 kasus. Setiap kasus memakai database baru (`mx_kt_*`, Mongo `rm_mx_kt_*`), 2.000 baris `kt_items` + 100 baris `kt_logs`, job dibuat lewat API, lalu isi sumber dan target dibandingkan baris per baris oleh pembanding independen (bukan oleh aplikasi).

- **LOLOS** — data target identik dengan sumber (tanpa hilang/ganda), job tetap berjalan atau pulih sendiri.
- **TERTANGANI** — kondisi yang memang tidak bisa dipulihkan otomatis; job berhenti/menolak dengan pesan yang jelas dan langkah perbaikannya, tanpa kehilangan data diam-diam.
- **GAGAL** — data beda/hilang tanpa tanda, job macet, atau pesan tidak jelas.
- **LEWAT** — tidak berlaku untuk arah itu (mis. target MongoDB tidak punya kolom/kunci baris; user/oplog cluster MongoDB bersama tidak boleh diubah).

Catatan jujur tentang angka baseline: 66 GAGAL di baseline adalah campuran bug aplikasi nyata dan cacat skrip uji (tumpang tindih ID uji, izin superuser PostgreSQL, penulisan ke sumber saat jaringan Mongo diputus, cursor Mongo yatim dihitung sisa, indeks unik di kolom TEXT/varchar MySQL, `_extra` tidak dibaca pembanding, nama kolom target pada `nama_aneh`). Cacat skrip sudah diperbaiki dan semua kasus dijalankan ulang; daftar bug aplikasi nyata ada di bawah.

## Skenario

**Perubahan struktur (DDL) di sumber saat CDC:** tambah kolom, hapus kolom, ganti nama kolom, int → bigint lalu diisi nilai > int32, varchar(100) → varchar(400), TRUNCATE (Mongo: `deleteMany({})`), drop tabel lain, tabel baru, rename tabel lain, DDL di tengah snapshot, DDL saat job dijeda.

**Gangguan di target:** tabel/koleksi target di-drop, kolom target di-drop, baris target dihapus manual, indeks unik tambahan yang bentrok, tabel target dikunci (`LOCK TABLES` / `ACCESS EXCLUSIVE`), server target mati 12 dtk.

**Gangguan sumber/infrastruktur:** server sumber mati 45 dtk, koneksi replikasi diputus paksa (terminate walsender / KILL binlog dump / jaringan Mongo diputus iptables), proses aplikasi di-`kill -9` saat CDC dan saat snapshot, sumber terus ditulis selama snapshot, transaksi terbuka lama saat job dimulai, satu transaksi 12.000 insert + 2.000 update, baris panas (300 update beruntun, hapus+sisip kunci sama, ubah kunci, sisip+hapus dalam satu transaksi), password user sumber diganti, slot replikasi di-drop / binlog di-purge saat dijeda, backlog 6.000 transaksi setelah jeda.

**Data dan konfigurasi:** nilai ekstrem khas tiap mesin (NUL dalam teks, tanggal nol MySQL, emoji/4-byte UTF-8, angka batas, tipe campuran di Mongo), tabel tanpa primary key, nama tabel/kolom aneh (spasi, huruf besar, non-ASCII, kata kunci SQL), dua job dari satu sumber, throughput CDC.

## Bug aplikasi yang ditemukan dan diperbaiki

| # | Bug (perilaku sebelum) | Arah | Perbaikan | Commit |
|---|---|---|---|---|
| 1 | `ADD COLUMN` di sumber relasional tidak ikut ke target; `RENAME COLUMN` membuat kolom lama di target terisi NULL — **data hilang diam-diam** | pg/my → semua | Evolusi skema: perubahan terdeteksi dari kolom di event CDC (dan saat job dilanjutkan), skema sumber dibaca ulang, pemetaan job diperbarui dan disimpan, kolom ditambahkan ke target; kolom yang hilang dinonaktifkan tanpa menghapus data target; dicatat di log job | `bf649a3` |
| 2 | `TRUNCATE` di sumber tidak diterapkan ke target | pg/my → semua | Event `truncate` dari pgoutput dan binlog (query event) diterapkan berurutan dengan perubahan lain | `bf649a3` |
| 3 | Target MySQL dengan indeks unik tambahan: `ON DUPLICATE KEY UPDATE` **menimpa baris lain** yang memegang nilai bentrok | * → my | Jalur upsert aman (SELECT … FOR UPDATE, UPDATE per kunci, INSERT biasa) → bentrok masuk error records | `bf649a3` |
| 4 | Lanjutan #3: status "tidak ada indeks unik lain" di-cache 60 dtk, sehingga indeks yang dibuat saat job berjalan tidak terlihat dan baris lain tetap tertimpa (ditemukan ulang di mg-my) | * → my | Hanya hasil positif yang di-cache; setiap batch memeriksa ulang | `348051d` |
| 5 | Teks berisi karakter NUL menggagalkan **seluruh snapshot** (metadata jsonb menolak `\u0000`) | pg/my → * | Penyimpanan aman NUL untuk error records dan log | `bf649a3` |
| 6 | Field Mongo bertipe campuran yang dipetakan ke json: 2.000 baris normal masuk error records | mg → pg/my | String diteruskan apa adanya untuk kolom json | `bf649a3` |
| 7 | Tanggal nol / tanggal tidak valid MySQL tergeser diam-diam (mis. `2021-02-30` → `2021-03-02`) | my → * | Tanggal nol → NULL; tanggal tidak valid → error record | `bf649a3` |
| 8 | Mongo: bulk berurutan dengan jenis operasi bergantian dipecah menjadi satu perintah per operasi → snapshot dengan tulisan bersamaan menyusul sangat lambat di cluster berlatensi tinggi | * → mg | Pengelompokan bulk per jenis perintah tanpa mengubah urutan per dokumen | `bf649a3` |
| 9 | Pesan mentah saat binlog sudah di-purge | my → * | Pesan jelas + saran "Ulangi snapshot" (kode `BINLOG_GONE`) | `bf649a3` |
| 10 | `int → bigint` / varchar diperlebar di sumber: nilai baru masuk error records karena perubahan tipe tidak terlihat dari event | pg/my → pg/my | Saat nilai tidak cocok dengan pemetaan, skema sumber dibaca ulang (maks. tiap 30 dtk) dan kolom target diperbesar | `6cc9750` |
| 11 | Tabel/koleksi target di-drop di luar aplikasi: dibuat ulang kosong diam-diam, data lama hilang tanpa tanda | semua | Deteksi identitas tabel (OID / information_schema / UUID koleksi) saat CDC dan saat job dilanjutkan → job berhenti dengan saran "Ulangi snapshot" | `72f276b` |
| 12 | Sumber Mongo: field Int32 mulai berisi Long/Double > int32 → masuk error records | mg → pg/my | Tipe kolom diperbesar dari nilai dokumen bila pelebaran tanpa rugi (Int32 → int64/float64), lalu batch diulang | `73a82ac` |

Unit test baru: `server/test/unit/ketahanan.test.ts` (evolusi skema, pengelompokan bulk Mongo, NUL, tanggal tidak valid, parsing TRUNCATE binlog, tipe kolom dari table map, pelebaran tipe Mongo).

## Hasil setelah perbaikan

✅ LOLOS · 🟡 TERTANGANI · ❌ GAGAL · – LEWAT

| Skenario | pg-pg | pg-my | pg-mg | my-pg | my-my | my-mg | mg-pg | mg-my | mg-mg |
|---|---|---|---|---|---|---|---|---|---|
| `ddl_tambah_kolom` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_hapus_kolom` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_ganti_nama_kolom` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_ubah_tipe` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_perlebar_teks` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_truncate` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_hapus_tabel` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_tabel_baru` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_ganti_nama_tabel` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_saat_snapshot` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `throughput_cdc` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `backlog_setelah_jeda` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `target_kolom_dihapus` | 🟡 | 🟡 | – | 🟡 | 🟡 | – | 🟡 | 🟡 | – |
| `target_baris_dihapus` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `target_bentrok_unik` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `target_terkunci` | ✅ | ✅ | – | ✅ | ✅ | – | ✅ | ✅ | – |
| `target_mati` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_saat_jeda` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `target_tabel_dihapus` | 🟡 | 🟡 | 🟡 | 🟡 | 🟡 | 🟡 | 🟡 | 🟡 | 🟡 |
| `nama_aneh` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `dua_job_satu_sumber` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `sumber_mati` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `putus_replikasi` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `api_mati_cdc` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `api_mati_snapshot` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `tulis_saat_snapshot` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `transaksi_terbuka` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `transaksi_besar` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `baris_panas` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `kredensial_diganti` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | – | – | – |
| `log_hilang_saat_jeda` | 🟡 | 🟡 | 🟡 | 🟡 | 🟡 | 🟡 | – | – | – |
| `nilai_ekstrem` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `tanpa_kunci_primer` | 🟡 | 🟡 | 🟡 | ✅ | ✅ | ✅ | – | – | – |

### Yang TERTANGANI (disengaja, bukan bug)

- `target_tabel_dihapus` (9 arah) — tabel/koleksi target di-drop orang lain saat CDC. Data yang sudah tersalin hilang di target, jadi job berhenti dengan pesan "dihapus atau dibuat ulang di luar aplikasi… pilih Ulangi snapshot". Sebelum perbaikan #11 aplikasi diam-diam membuat tabel kosong dan melanjutkan.
- `target_kolom_dihapus` (6 arah relasional) — kolom target di-drop orang lain. Replikasi berhenti dengan pesan dari database (`column "note" … does not exist` / `Unknown column 'note'`). Sengaja tidak dibuat ulang otomatis karena isi kolom yang sudah ada sudah hilang; operator perlu memutuskan.
- `log_hilang_saat_jeda` (6 arah bersumber pg/my) — slot replikasi di-drop / binlog di-purge saat job dijeda. Perubahan di antaranya tidak bisa diambil lagi; job berhenti dengan pesan jelas dan saran "Ulangi snapshot".
- `tanpa_kunci_primer` (sumber PostgreSQL) — tabel tanpa primary key harus diberi `REPLICA IDENTITY FULL`; job menolak dengan pesan berisi perintah `ALTER TABLE` yang tepat, dan UPDATE/DELETE aplikasi sumber tidak terganggu. (Sumber MySQL: berhasil, isi dibandingkan sebagai multiset.)

### LEWAT

- `kredensial_diganti`, `log_hilang_saat_jeda` untuk sumber MongoDB — user dan oplog cluster MongoDB bersama tidak boleh diubah.
- `tanpa_kunci_primer` untuk sumber MongoDB — koleksi selalu punya `_id`.
- `target_kolom_dihapus`, `target_terkunci` untuk target MongoDB — tidak ada kolom/kunci tabel.

## Keterbatasan yang tersisa (diketahui, tidak diubah)

- Tanggal di MongoDB hanya presisi milidetik; timestamp mikrodetik dari PG/MySQL dibulatkan ke ms (dianggap sama oleh pembanding).
- Sumber MongoDB: nilai yang tidak bisa diperbesar tanpa rugi (mis. teks di field angka yang dipetakan ke int) tetap masuk error records; baris lain tidak terpengaruh.
- Penyempitan tipe di sumber (mis. bigint → int, varchar(400) → varchar(100)) tidak diterapkan ke target; dicatat di log job.
- Throughput CDC pada cluster MongoDB bersama dibatasi latensi ~300–700 ms per perintah tulis (di sisi skrip penulis sumber maupun target); transaksi besar tetap ±900–1.000 baris/dtk.

## Cara menjalankan ulang

```
cd server
npx tsx scripts/ketahanan.ts <arah> [skenario,..|all] [--keep]   # arah: pg-pg pg-my pg-mg my-pg my-my my-mg mg-pg mg-my mg-mg
```

Hasil per arah: `laporan/ketahanan/hasil/<arah>.json` (setelah perbaikan) dan `hasil-baseline/<arah>.json` (sebelum). Skrip me-restart postgresql/mysqld dan memutus jaringan ke Mongo (iptables, hanya untuk user `dev`), jadi jangan dijalankan bersamaan dengan tes integrasi. Satu arah ±15–40 menit (arah MongoDB paling lama karena latensi cluster).

## Lampiran: baseline (sebelum perbaikan)

Sel kosong (·) = skenario ditambahkan setelah baseline dijalankan untuk arah itu.

| Skenario | pg-pg | pg-my | pg-mg | my-pg | my-my | my-mg | mg-pg | mg-my | mg-mg |
|---|---|---|---|---|---|---|---|---|---|
| `ddl_tambah_kolom` | ✅ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ | ❌ | ✅ |
| `ddl_hapus_kolom` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_ganti_nama_kolom` | ✅ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ | ❌ | ✅ |
| `ddl_ubah_tipe` | 🟡 | ✅ | 🟡 | ✅ | 🟡 | 🟡 | 🟡 | 🟡 | ✅ |
| `ddl_perlebar_teks` | 🟡 | ✅ | ✅ | ✅ | 🟡 | ✅ | ✅ | ✅ | ✅ |
| `ddl_truncate` | ✅ | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | ✅ | ✅ |
| `ddl_hapus_tabel` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_tabel_baru` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_ganti_nama_tabel` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ddl_saat_snapshot` | ✅ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ | ❌ | ✅ |
| `target_kolom_dihapus` | 🟡 | 🟡 | – | 🟡 | 🟡 | – | 🟡 | 🟡 | – |
| `target_baris_dihapus` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `target_bentrok_unik` | ✅ | ❌ | ✅ | ✅ | ❌ | ✅ | ✅ | ❌ | ✅ |
| `target_terkunci` | ✅ | ✅ | – | ✅ | ✅ | – | ✅ | ✅ | – |
| `target_mati` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| `sumber_mati` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| `putus_replikasi` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| `api_mati_cdc` | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| `api_mati_snapshot` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| `tulis_saat_snapshot` | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| `transaksi_terbuka` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| `transaksi_besar` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| `baris_panas` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| `kredensial_diganti` | ❌ | ❌ | ❌ | ✅ | ✅ | ✅ | – | – | – |
| `log_hilang_saat_jeda` | 🟡 | 🟡 | 🟡 | 🟡 | 🟡 | 🟡 | – | – | – |
| `nilai_ekstrem` | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| `tanpa_kunci_primer` | ❌ | ❌ | ❌ | ✅ | ✅ | ✅ | – | – | – |
| `throughput_cdc` | ✅ | · | ✅ | · | · | · | · | · | · |
| `backlog_setelah_jeda` | ✅ | · | ✅ | · | · | ✅ | · | · | · |
| `ddl_saat_jeda` | ✅ | · | · | · | · | ✅ | · | ✅ | · |
| `target_tabel_dihapus` | 🟡 | · | · | · | · | 🟡 | · | 🟡 | 🟡 |
| `nama_aneh` | ✅ | · | · | · | · | ✅ | · | ✅ | ✅ |
| `dua_job_satu_sumber` | ✅ | · | · | · | · | ✅ | · | ✅ | · |
