# Konektor SQL Server: snapshot + CDC bawaan, dua arah dengan PostgreSQL, MySQL, MongoDB, Oracle, dan SQL Server

Tanggal: 2026-12-19 · cabang `fase2/sqlserver` (**dalam review, belum di-merge ke `main`**) · VM uji RHEL 9.5 (2 CPU, 7,8 GB RAM, disk dengan fsync lambat)

## Ringkasan

| | Hasil |
|---|---|
| Matriks 9 arah × 6 langkah | **9 arah lolos penuh** (sql-pg, pg-sql, sql-my, my-sql, sql-mg, mg-sql, sql-ora, ora-sql, sql-sql) |
| Ketahanan sql-pg (33 skenario) | **29 LOLOS, 3 TERTANGANI, 1 LEWAT** |
| Ketahanan pg-sql (33 skenario) | **29 LOLOS, 4 TERTANGANI** |
| Ketahanan 7 arah lain (13 skenario inti tiap arah) | **90 LOLOS, 1 LEWAT** (sql-my, my-sql, sql-mg, sql-sql, sql-ora, ora-sql 13/13; mg-sql 12 + 1 LEWAT: koleksi MongoDB selalu punya `_id`) |
| Uji beban sql-pg / pg-sql | snapshot 1 jt baris identik (sql-pg 57 dtk, pg-sql 420 dtk); soak 40 mnt ±300 op/dtk dengan jeda 10 mnt: tabel identik baris per baris di kedua arah. Putaran pertama sql-pg menemukan temuan 16 (baris hilang di snapshot kunci `bigint`) |
| Uji UI nyata (Playwright, 1440 dan 390 px) | **LOLOS**: koneksi, pipeline, dan job dibuat lewat UI; 11 screenshot tanpa error console atau scroll horizontal; CDC sampai ke target 6 dtk; validasi penuh lolos |
| Tes unit | baru (`test/unit/sqlserver.test.ts`, 11 tes): pemetaan tipe dua arah, ekspresi SELECT, nilai kanonik, tipe DDL target, ekspresi bind, LSN dan posisi, titik waktu tengah (presisi 100 ns), `__$update_mask`, konfigurasi koneksi (instance bernama, TLS), galat sementara |
| Tes integrasi | `sqlserver.test.ts` (4 tes) dan `sqlserver-cdc.test.ts` (7 tes) lewat API; dilewati bila `SQLSERVER_TEST_URL` tidak ada |
| Tes lama | `npm run typecheck` ✓, `npm run lint` ✓; `TEST_SLOW_FACTOR=4 npx vitest run` (server): **269/269 lolos** (40 file, 34 mnt; SQL Server hidup, Oracle mati). `oracle.test.ts` dijalankan terpisah (Oracle hidup, SQL Server mati, RAM VM tidak cukup untuk keduanya plus tes): 3/3. Matriks sql-pg, pg-sql, sql-sql diulang setelah perbaikan terakhir: lolos penuh |

## Lingkungan uji

- **SQL Server 2022 Developer Edition 16.0.4335.5** (image `mcr.microsoft.com/mssql/server:2022-latest`, 1,69 GB), podman rootless 5.8.2, unit systemd user (quadlet `sqlserver-rm.service`), hanya di `127.0.0.1:1433`, volume `sqlserver-rm-data`.
- SQL Server Agent aktif (`MSSQL_AGENT_ENABLED=true`, dibutuhkan job capture/cleanup CDC). `MSSQL_MEMORY_LIMIT_MB=2048`, container `--memory=3g`; pemakaian nyata ±1,5 GB.
- Dikelola `server/scripts/sqlserver-uji.sh` (`pasang`, `mulai`, `henti`, `status`, `sql`, `db`, `url`). `mulai` menolak bila container Oracle hidup (RAM tidak cukup untuk keduanya). Untuk arah sql-ora dan ora-sql kedua container dihidupkan bersamaan sebentar (sisa RAM ±2 GB, swap 6 GB; berjalan, tetapi lambat).
- Login `sa`, `rm_cdc` (pembaca CDC dengan hak minimum: `db_datareader`, `SELECT ON SCHEMA::cdc`, `VIEW DATABASE STATE`, `VIEW DEFINITION`), `rm_app` (target, `db_owner` di database target). Password acak di `~/sqlserver-rm.env` (chmod 600), tidak dicetak, tidak di-commit.
- Hanya database uji berawalan `rm_` yang dibuat dan dihapus; database sistem tidak diubah (selain `msdb` yang dipakai SQL Server Agent untuk job CDC yang dibuat `sp_cdc_enable_db`).
- Driver `mssql` 12.8.9 / `tedious` 20.6.0 (JavaScript murni, tanpa ODBC).
- **Edisi produksi:** CDC butuh SQL Server Agent, jadi sumber CDC harus **Standard atau Enterprise** (atau Azure SQL Managed Instance). **Express tidak bisa** (tanpa Agent); Developer hanya untuk uji. Snapshot saja bisa dari edisi apa pun.
- `rm-api` dan `rm-web` di VM menjalankan build cabang `fase2/oracle` sampai deploy Tahap 3 SQL Server (19 Desember 2026), setelah itu build cabang `fase2/sqlserver` (migrasi `008_sqlserver.sql`: hanya memperluas constraint tipe koneksi).

## Cara kerja singkat

- **Snapshot**: tiap pembaca membuka transaksi `SNAPSHOT` (butuh `ALLOW_SNAPSHOT_ISOLATION ON`; tanpa kunci baca). Titik sambung ke CDC per tabel: kunci tabel bersama sesaat (`TABLOCK, HOLDLOCK`, `LOCK_TIMEOUT` 5 dtk). Saat kunci dipegang tidak ada transaksi tulis terbuka di tabel, jadi `SYSDATETIME()` di tengah kunci memisahkan persis isi snapshot dan perubahan yang dibaca CDC: transaksi dengan waktu commit (`tran_end_time` di `cdc.lsn_time_mapping`) setelah titik itu diterapkan dari CDC, yang sebelumnya sudah ada di snapshot. Bila kunci tidak didapat dalam 3 percobaan (transaksi panjang), tabel ber-kunci memakai titik 1 detik lebih awal (diterapkan ulang, idempotent); tabel tanpa kunci gagal dengan pesan jelas.
- **CDC**: `cdc.fn_cdc_get_all_changes_<instance>(…, N'all update old')` per jendela LSN (maks 2.000 transaksi), digabung antar tabel menurut `__$start_lsn`, `__$seqval`, `__$operation`. Posisi = LSN commit (hex 20). Daftar capture instance dibaca ulang sebelum dan sesudah tiap jendela; bila berubah, jendela dibaca ulang tanpa memajukan posisi.
- **Target**: `MERGE … WITH (HOLDLOCK)` per batch (≤ 2.100 parameter, ≤ 1.000 baris per `VALUES`), `SET IDENTITY_INSERT` untuk kolom IDENTITY, collation biner untuk kolom kunci teks.
- Aplikasi tidak membuat objek apa pun di sumber; hak yang dibutuhkan dan langkah DBA ada di README bagian *SQL Server*.

## Matriks 9 arah

`server/scripts/matrix.ts <arah>`: dua tabel, 20 rb baris (5.000 pelanggan termasuk kasus tepi — teks Unicode/emoji, `''` vs `NULL`, desimal, boolean, float, tanggal — dan 15.000 pesanan). Enam langkah: snapshot, validasi snapshot, CDC (insert/update/delete, set `NULL`), validasi CDC, jeda/lanjut, bersih (tidak ada sesi/slot tertinggal). Hasil di `laporan/matriks-db/hasil/<arah>.json`.

| Arah | Hasil | Catatan |
|---|---|---|
| sql-pg | LOLOS PENUH | snapshot 20 rb baris 1,9 dtk; CDC identik 3,8 dtk setelah perubahan terakhir |
| pg-sql | LOLOS PENUH | |
| sql-my, my-sql | LOLOS PENUH | |
| sql-mg, mg-sql | LOLOS PENUH | cluster MongoDB bersama, database `rm_mx_*` |
| sql-ora, ora-sql | LOLOS PENUH | dua container hidup bersamaan |
| sql-sql | LOLOS PENUH | |

## Ketahanan

`server/scripts/ketahanan.ts <arah> <skenario|all>`: job sungguhan di rm-api, gangguan nyata (restart SQL Server/PostgreSQL/MySQL, `kill -9` rm-api, KILL sesi pembaca, DDL, cleanup CDC, nilai ekstrem). Hasil di `laporan/ketahanan/hasil/<arah>.json`. Vonis: **LOLOS** (data identik, job jalan), **TERTANGANI** (job berhenti atau menandai masalah dengan pesan jelas; tidak ada data hilang diam-diam), **LEWAT** (tidak berlaku untuk mesin ini), **GAGAL**.

### sql-pg (33 skenario): 29 LOLOS, 3 TERTANGANI, 1 LEWAT

- **LEWAT** `ddl_ganti_nama_kolom`: SQL Server menolak `sp_rename` kolom pada tabel ber-CDC (Msg 4928).
- **TERTANGANI** `target_kolom_dihapus`, `target_tabel_dihapus`: kolom/tabel target dihapus di luar aplikasi; job berhenti dengan pesan jelas (sama seperti semua arah lain).
- **TERTANGANI** `log_hilang_saat_jeda`: perubahan dihapus job cleanup CDC selama job dijeda (`sp_cdc_cleanup_change_table` dengan low water mark terbaru); job berhenti dengan pesan "sudah dihapus job cleanup CDC SQL Server … Ulangi snapshot" (padanan slot/binlog hilang di arah lain).
- `ddl_truncate` LOLOS dengan jalur SQL Server: `TRUNCATE` ditolak SQL Server (Msg 4711, diperiksa skenario), DBA memakai `DELETE`, target ikut kosong.
- `ddl_tambah_kolom`, `ddl_saat_snapshot`, `ddl_saat_jeda` LOLOS dengan prosedur DBA yang didokumentasikan (capture instance kedua setelah `ADD COLUMN`).
- `ddl_hapus_tabel`, `ddl_ganti_nama_tabel`, `sumber_mati` LOLOS setelah perbaikan temuan 10–12 (pertama kali: TERTANGANI, TERTANGANI, GAGAL).
- `throughput_cdc`: 1 transaksi 3.000 baris identik 4,5 dtk setelah commit (±500 baris/dtk termasuk jeda polling); 3.000 transaksi kecil dibatasi laju tulis sumber di disk lambat (±12 commit/dtk, bukan CDC). `backlog_setelah_jeda`: 6.000 transaksi tertunda diterapkan dalam 6,6 dtk (±900 transaksi/dtk).
- `nilai_ekstrem`: 10 sama, 2 error record (teks berisi `\u0000`: PostgreSQL tidak bisa menyimpan NUL; sama seperti pg-pg), 0 beda/hilang tanpa error.

### pg-sql (33 skenario)

29 LOLOS, 4 TERTANGANI. Keempatnya juga TERTANGANI di arah pg-* lain (job berhenti atau menolak dengan pesan jelas):

- `target_kolom_dihapus` ("Invalid column name 'note'"), `target_tabel_dihapus`: kolom/tabel target SQL Server dihapus di luar aplikasi.
- `log_hilang_saat_jeda`: slot replikasi PostgreSQL dihapus selama jeda.
- `tanpa_kunci_primer`: tabel PostgreSQL tanpa PK tanpa `REPLICA IDENTITY FULL` ditolak sebelum CDC.

Catatan:

- `target_mati` (restart container SQL Server target, ±40 dtk mati): pulih dan identik 4 dtk setelah target kembali.
- `nilai_ekstrem`: 8 sama, 6 error record — `infinity`/`-infinity` (timestamp) dan `NaN` (numeric) PostgreSQL tidak punya padanan di SQL Server. Pesannya kini menyebut nilainya (temuan 14). Tidak ada yang beda/hilang tanpa error.
- Laju: 3.000 insert kecil ±680 baris/dtk; 1 transaksi 3.000 baris identik 2,3 dtk setelah commit; 6.000 transaksi tertunda diterapkan dalam 5,5 dtk (±1.100 transaksi/dtk).

### Arah lain (≥ 12 skenario inti)

Skenario: `ddl_tambah_kolom`, `ddl_hapus_kolom`, `ddl_truncate`, `backlog_setelah_jeda`, `target_mati`, `sumber_mati`, `putus_replikasi`, `api_mati_cdc`, `api_mati_snapshot`, `tulis_saat_snapshot`, `transaksi_terbuka`, `nilai_ekstrem`, `tanpa_kunci_primer`.

| Arah | Hasil |
|---|---|
| sql-my | 13 LOLOS |
| my-sql | 13 LOLOS |
| sql-mg | 13 LOLOS (cluster MongoDB bersama, `rm_mx_*`) |
| mg-sql | 12 LOLOS, 1 LEWAT (`tanpa_kunci_primer`: koleksi MongoDB selalu punya `_id`) |
| sql-sql | 13 LOLOS |
| sql-ora | 13 LOLOS (Oracle dan SQL Server hidup bersamaan) |
| ora-sql | 13 LOLOS (Oracle dan SQL Server hidup bersamaan) |

Putaran pertama sql-ora dan ora-sql masing-masing punya kegagalan yang diulang setelah diperiksa:

- **ora-sql `nilai_ekstrem`**: baris dengan `note` 400 emoji dari kolom Oracle `VARCHAR2(400 CHAR)` ditolak target `nvarchar(400)` ("String or binary data would be truncated"; masuk error records). Diperbaiki di temuan 15. Skrip juga mencocokkan error record dengan kunci Oracle `ID` (huruf besar). Setelah perbaikan: 14 sama.
- **sql-ora `putus_replikasi`, `tulis_saat_snapshot`**: satu sesi `rm_cdc` masih terlihat tepat setelah koneksi dihapus, saat RAM VM hampir habis (dua container). Diulang dengan pemeriksaan sisa yang memberi tenggang 10 dtk dan mencatat rincian sesi: 0 sesi di kedua skenario. Jadi itu sesi yang masih ditutup, bukan pool yang bocor (pool yang bocor tetap terbuka lebih lama dari tenggang ini). Kedua skenario LOLOS.

## Uji beban

`server/scripts/beban-sqlserver.ts <snap|soak> <sql-pg|pg-sql>`; hasil di `laporan/sqlserver/hasil/beban-*.json` (sampel tiap 10 dtk: RSS/CPU rm-api, lag, log transaksi SQL Server, baris tabel perubahan CDC).

Tabel `bb_items` (kunci `bigint`, nama, qty, harga `decimal(12,2)`, catatan, `datetime2(6)`); penulis 2 sesi, transaksi 20 operasi, campuran 60% insert / 30% update / 10% delete. Perbandingan akhir: seluruh tabel, baris per baris.

| Uji | sql-pg | pg-sql |
|---|---|---|
| Snapshot 1 jt baris (`readersPerTable 4`) | 57 dtk (17.671 baris/dtk), **identik** | 420 dtk (2.379 baris/dtk; ditulis lewat `MERGE` ke SQL Server di disk lambat), **identik** |
| RSS rm-api saat snapshot | 181 → 520 MB | 255 → 486 MB |
| Soak 40 mnt, laju diminta 300 op/dtk | 579.160 operasi (rata-rata 240 op/dtk; penulis SQL Server dibatasi disk), **identik** (489.792 baris) | 766.400 operasi (317 op/dtk), **identik** (583.848 baris) |
| Jeda 10 mnt di menit 15, sumber tetap ditulis | backlog 148.300 operasi tersusul dalam 30 dtk | backlog 191.680 operasi tersusul dalam 110 dtk |
| Lag di luar jeda | 1–7 dtk (job capture SQL Server memindai log tiap ±5 dtk, ditambah polling 1 dtk) | 0–1 dtk |
| RSS rm-api selama soak | maks 604 MB, akhir 293 MB | maks 506 MB, akhir 288 MB |
| Log transaksi SQL Server terpakai | maks 32 MB (recovery SIMPLE, dibebaskan setelah dipindai job capture) | maks 27 MB |
| Baris tabel perubahan CDC (`cdc.*_CT`) | 751 rb di akhir soak (retensi bawaan 3 hari; dihapus job cleanup) | — |

Putaran pertama sql-pg (snapshot dan soak) **tidak lolos**: 99.895 dan 4.376 baris hilang tanpa galat. Penyebabnya temuan 16; setelah perbaikan keduanya diulang dan identik. pg-sql lolos di putaran pertama.

## Uji UI

`PW_DIR=<folder playwright-core> npx tsx server/scripts/uji-ui-sqlserver.ts` (Chromium headless). Koneksi SQL Server dibuat lewat form (pilih SQL Server, isi host/port/database/user/password, TLS *Wajib TLS*, schema `dbo`, **Tes koneksi**, simpan), halaman koneksi dengan *Prasyarat CDC*, pipeline lewat wizard (pilih `dbo.pelanggan`, pemetaan awal, simpan), job *Snapshot + CDC* dibuat dan dijalankan dari dialog job. Saat fase CDC: insert/update/delete di sumber, target dibandingkan persis, lalu validasi penuh lewat aplikasi. Screenshot di `laporan/sqlserver/ui/`, ringkasan di `laporan/sqlserver/hasil/ui.json`.

**LOLOS** (`laporan/sqlserver/hasil/ui.json`):

- 1440 px: form koneksi SQL Server dengan *Koneksi berhasil* (`1-form-koneksi-sqlserver`), daftar koneksi (`2-daftar-koneksi`), halaman koneksi dengan kolom dan tipe kanonik serta semua prasyarat CDC hijau: edisi, snapshot isolation, CDC database, CDC tabel, job capture, retensi (`3-koneksi-prasyarat-cdc`), wizard pilih tabel (`4-pipeline-pilih-tabel`, label "Schema target"), pemetaan (`5-pipeline-pemetaan`), job di fase CDC *Idle · sinkron* (`6-job-cdc`).
- 390 px: halaman yang sama (kecuali wizard pilih tabel). Tidak ada scroll horizontal.
- 0 error console di semua 11 screenshot.
- Data: snapshot 500 baris (tinyint, bit, uniqueidentifier, decimal, `nvarchar(max)` dengan `''` dan `NULL`, date, datetime, datetime2) identik di PostgreSQL. Insert/update/delete saat CDC identik 6 dtk kemudian. Validasi penuh lewat aplikasi: *passed*.
- Uji ini menemukan dua hal di skrip ujinya sendiri (nama aksesibel tombol jenis database memuat teks ikon; prasyarat baru dicek setelah klik **Periksa**), bukan di aplikasi.

## Temuan

Bernomor baru untuk SQL Server (temuan Oracle 1–21 di `laporan/oracle/LAPORAN.md` tidak diulang). Semua yang berstatus *diperbaiki* punya tes atau skenario yang membuktikannya.

1. **Perubahan hilang setelah capture instance lama dihapus** (diperbaiki). Daftar capture instance di-cache; setelah DBA membuat instance kedua (`ADD COLUMN`) lalu menghapus yang lama, satu jendela LSN dibaca dengan daftar basi dan dilewati. Sekarang daftar instance dibaca ulang sebelum dan sesudah tiap jendela berisi perubahan; bila berbeda, jendela dibaca ulang tanpa memajukan posisi. (`sqlserver.test.ts` › ADD COLUMN, instance lama dihapus, update tetap sampai.)
2. **Galat "instance lama dihapus terlalu cepat" palsu** (diperbaiki). Pemeriksaan celah juga mengenai instance yang sudah ada sebelum job dibuat. Sekarang hanya instance yang dibuat setelah `prepareCdc` (waktu server dicatat di resources) yang diperiksa. (`sqlserver-cdc.test.ts` › instance lama dihapus terlalu cepat: pesan jelas, pulih lewat snapshot ulang.)
3. **`DROP COLUMN` di sumber menimpa nilai target dengan NULL** (diperbaiki). Capture instance tetap memuat kolom yang dihapus dan mengisinya NULL. Kolom yang sudah tidak ada di tabel sumber sekarang dikirim sebagai "tidak berubah" (nilai target tetap); `cdc.ddl_history` memicu baca ulang skema. (`sqlserver-cdc.test.ts` › DDL.)
4. **Status "CDC macet" palsu tiap ±5 menit di sumber sepi** (diperbaiki). Job capture menulis entri penanda kosong (`tran_id = 0x00`) ke `cdc.lsn_time_mapping`; kepala backlog sekarang mengabaikannya.
5. **Pesan prasyarat menyesatkan tepat setelah CDC diaktifkan** (diperbaiki). Sebelum sesi scan log pertama, pemeriksaan *job capture* menyebut "butuh VIEW DATABASE STATE"; sekarang "Belum ada sesi scan log …, tunggu beberapa detik".
6. **Titik sambung snapshot meleset ±100 ns** (diperbaiki). Waktu tengah dihitung dengan `double`; sekarang tick 100 ns dengan BigInt (presisi `datetime2(7)`).
7. **Idle palsu saat job capture CDC mati** (diperbaiki). Job tampak *Idle · sinkron* padahal perubahan tidak lagi dipindai. Sekarang *berjalan* = sesi scan log ≤ 60 dtk, *sinkron* = berjalan dan sesi kosong ≤ 15 dtk; peringatan "Job capture CDC tidak berjalan" di log, lag terus naik. (`sqlserver-cdc.test.ts` › job capture dihentikan.)
8. **Snapshot paralel macet: "Failed to acquire a connection from the pool"** (diperbaiki). Pembaca beberapa tabel berbagi satu pool dan saling menunggu (deadlock antar transaksi SNAPSHOT yang terbuka). Tiap pembaca tabel sekarang punya pool sendiri (jumlah pembaca + 1), ditutup bersama pembacanya. Ditemukan di matriks sql-pg (`readersPerTable 4`, `tableParallelism 2`).
9. **Form koneksi Oracle tidak pernah mengirim "Schema yang dibaca"** (diperbaiki, bug lama cabang Oracle). Kolom schema hanya dikirim untuk PostgreSQL; sekarang juga untuk Oracle dan SQL Server.
10. **`DROP TABLE` satu tabel sumber menghentikan seluruh job** (diperbaiki). Capture instance ikut terhapus bersama tabel, dan job berhenti ("capture instance tidak ada lagi"), padahal arah lain tetap mereplikasi tabel yang tersisa. Sekarang tabel yang benar-benar tidak ada lagi dikeluarkan dari stream, dicatat di log job, dan tabel lain jalan terus. Instance yang dinonaktifkan sementara tabelnya masih ada tetap menghentikan job (kalau tidak, perubahannya hilang diam-diam). (`ketahanan sql-pg ddl_hapus_tabel`, `sqlserver-cdc.test.ts` › tabel lain di-DROP.)
11. **Ganti nama tabel sumber (`sp_rename`) menghentikan job** (diperbaiki). SQL Server tetap menangkap tabel itu ke capture instance yang sama dengan nama baru. Job sekarang terus membaca instance itu untuk tabel pipeline (tabel target lama), tanpa kehilangan perubahan, dan mencatat nama barunya di log; pipeline perlu diubah sebelum snapshot ulang atau validasi. (`ketahanan sql-pg ddl_ganti_nama_tabel`, `sqlserver-cdc.test.ts` › tabel diganti nama.)
12. **Job gagal permanen setelah SQL Server sumber restart** (diperbaiki). Selama ±20 dtk setelah menerima koneksi, SQL Server yang baru start menjawab "Login failed for user …" (tedious `ELOGIN`, 18456 tanpa alasan) — pesan yang sama dengan password salah — dan job langsung *Gagal*. `ELOGIN` sekarang dicoba ulang dengan jeda biasa; password yang benar-benar salah tetap membuat job gagal setelah percobaan habis (pesannya tampil selama mencoba ulang), dan tes koneksi tetap langsung melaporkannya. (`ketahanan sql-pg sumber_mati` dan `kredensial_diganti` LOLOS.)
13. **Wizard pipeline menyebut "Database target" untuk SQL Server dan Oracle** (diperbaiki). Di kedua mesin isinya schema; sekarang "Schema target", petunjuk "Kosong = dbo" (SQL Server) / "schema user koneksi target" (Oracle). Teks halaman koneksi kosong dan deskripsi aplikasi kini menyebut kelima database.
14. **Pesan galat tidak jelas untuk tanggal `infinity` PostgreSQL ke SQL Server** (diperbaiki). SQL Server menjawab "Conversion failed when converting date and/or time from character string" tanpa nama kolom atau nilai. Sekarang: "SQL Server tidak bisa menyimpan tanggal/waktu infinity …" (tetap error record, seperti ke MySQL/Oracle). (tes unit; `ketahanan pg-sql nilai_ekstrem`.)
15. **Teks dengan karakter di luar BMP (emoji, aksara Jawa, dll.) tidak muat di kolom target SQL Server** (diperbaiki). Kolom sumber n karakter dibuat `nvarchar(n)`, padahal `nvarchar` menghitung unit UTF-16: emoji butuh dua. 400 emoji dari `VARCHAR2(400 CHAR)` Oracle masuk error records. Sekarang `string(n)` → `nvarchar(2n)` (n ≤ 2.000; lebih → `nvarchar(max)`), kunci `nvarchar(min(2n, 450))`. (tes unit; `ketahanan ora-sql nilai_ekstrem`.)
16. **Snapshot SQL Server kehilangan baris pada kunci `bigint`** (diperbaiki; **temuan paling berat**, ditemukan uji beban). Kolom `bigint`/desimal/tanggal di-SELECT sebagai teks dengan nama kolomnya sendiri (`CONVERT(varchar, [id]) AS [id]`, agar presisi 64-bit utuh), dan `ORDER BY [id]` di T-SQL merujuk alias SELECT lebih dulu, jadi tiap batch diurutkan sebagai teks (`'10' < '9'`). `TOP (n)` mengambil baris yang salah dan keyset numerik `id > terakhir` melompati sisanya. Snapshot 1 jt baris (`readersPerTable 4`) tiba 900.105 baris: hilang id 2–9, 11–99, 101–999, 1.001–9.999, 10.100–99.999, tanpa galat. Hanya terjadi untuk kunci `bigint` (atau desimal/tanggal) dengan lebih dari satu batch per rentang yang jumlah digitnya berbeda; tabel matriks (kunci `int`) tidak kena. Soak 40 mnt pertama kehilangan 4.376 baris dengan sebab yang sama (rentang pertama snapshot 200 rb baris; sebagian baris yang hilang kembali lewat update CDC). Sekarang tabel diberi alias dan diurutkan `ORDER BY t.[id]` (kolom tabel, bukan alias). Tes integrasi baru (kunci `bigint`, 3.000 baris, batch 500) gagal tanpa perbaikan (2.005 baris) dan lolos dengannya; snapshot 1 jt baris diulang: identik, 57 dtk (sebelumnya 144 dtk, karena separuh kerja terbuang). Validasi penuh aplikasi (jumlah baris) akan menemukannya, tetapi uji beban `autoValidate: none`.
17. **Pola yang sama di konektor Oracle** (diperbaiki, pencegahan). Kolom `DATE`/`TIMESTAMP` dibaca lewat `TO_CHAR(...) AS kolom` dan Oracle juga merujuk alias di `ORDER BY`. Untuk kunci `NUMBER` aman (tidak diubah ke teks) dan teks tanggal berformat ISO berurut sama, tetapi kunci `TIMESTAMP WITH TIME ZONE` dengan offset berbeda berurutan lain sebagai teks. Snapshot dan pratinjau Oracle sekarang juga mengurutkan `t.kolom`. Belum ada uji yang menunjukkan kehilangan di Oracle (tidak diuji dengan kunci TSTZ).

**Perilaku SQL Server yang memengaruhi pemakai** (bukan bug aplikasi; didokumentasikan di README):

- `TRUNCATE TABLE` ditolak untuk tabel ber-CDC (Msg 4711); ganti nama kolom ditolak (Msg 4928 "Cannot alter column … because it is 'REPLICATED'").
- `ADD COLUMN` tidak tertangkap capture instance yang ada; butuh instance kedua (maks 2 per tabel). Nilai yang ditulis ke kolom baru sebelum instance kedua dibuat tidak tertangkap — validasi penuh menemukannya (dibuktikan di `sqlserver.test.ts`).
- `UPDATE` yang tidak mengubah nilai (`SET a = a`) tidak dicatat CDC.
- `ALTER COLUMN` melebar diikuti (target diperlebar); `DROP COLUMN` diizinkan.
- Job capture menulis penanda kosong ke `lsn_time_mapping` tiap ±5 menit (temuan 4).

## Batasan

- Edisi Express tidak bisa menjadi sumber CDC (tanpa SQL Server Agent).
- `sql_variant` (dibaca sebagai teks, tipe per nilai hilang), `geography`/`geometry` (WKT, SRID hilang), `hierarchyid` (teks `/1/2/`).
- Kolom computed tidak direplikasi; `rowversion` dibaca sebagai biner tetapi tidak ditulis ke target.
- Kunci teks di target maks `nvarchar(450)` (batas indeks 900 byte), kunci biner `varbinary(900)`.

## Yang belum diuji

- SQL Server 2019 (kode tidak memakai fitur khusus 2022; `json` asli SQL Server 2025 dipetakan tetapi belum diuji), Azure SQL Database / Managed Instance, edisi Standard/Enterprise (hanya Developer, yang fiturnya sama dengan Enterprise).
- Instance bernama (`server\INSTANCE`, lewat SQL Server Browser), Windows authentication / Kerberos / Entra ID (hanya login SQL), Always On availability group (CDC di replika/failover).
- TLS dengan sertifikat dari CA (*verifikasi*): hanya *Wajib TLS* dengan sertifikat self-signed bawaan container.
- Tabel dengan kolom `FILESTREAM`, tabel partisi, tabel memory-optimized, tabel temporal.
- Beban di atas yang tercatat di bagian *Uji beban* (disk VM lambat).
