# Konektor Oracle: snapshot + CDC LogMiner, dua arah dengan PostgreSQL, MySQL, MongoDB

Tanggal: 2026-12-14 (uji beban besar 2026-12-17, uji redo dan CDC penulis cepat 2026-12-18, soak redo 1 GB dan Oracle ↔ MongoDB 2026-12-19) · cabang `fase2/oracle` (**dalam review, belum di-merge ke `main`**) · VM uji RHEL 9 (2 CPU, 7,8 GB RAM, disk dengan fsync lambat)

## Ringkasan

| | Hasil |
|---|---|
| Matriks 7 arah × 6 langkah | **7 arah lolos penuh** (mg-ora lolos penuh setelah perbaikan temuan 12) |
| Ketahanan ora-pg (13 skenario) | **13 LOLOS** |
| Ketahanan pg-ora (13 skenario) | **12 LOLOS, 1 TERTANGANI** (slot PostgreSQL dihapus saat jeda: job berhenti dengan pesan jelas, perilaku yang sama seperti arah pg-* lain) |
| Uji beban besar Oracle ↔ PostgreSQL / MySQL | 4 arah: snapshot 1 jt dan 5 jt baris identik; soak 500 op/dtk selama 2 jam (ora-pg, ora-my) dan 1 jam (pg-ora, my-ora), termasuk jeda 10 mnt: tabel identik baris per baris, lag ≤ 4,2 dtk di luar jeda, RSS datar. Laju snapshot ke Oracle dibatasi checkpoint/redo instance uji |
| Tes unit | baru: parser SQL_REDO, dekoder format internal Oracle (NUMBER, DATE, TIMESTAMP, BINARY_FLOAT/DOUBLE, NVARCHAR), galat sementara Oracle, nama kolom hasil evolusi skema |
| Tes integrasi (`test/integration/oracle.test.ts`) | PG → Oracle dan Oracle → PG lewat API: snapshot, validasi penuh, CDC, jeda/lanjut, lag kembali ≤ 2 dtk saat sumber sepi, selesai, sesi LogMiner bersih (dilewati bila `ORACLE_TEST_URL` tidak ada) |
| Tes lama | `npm run typecheck` ✓, `npm run lint` ✓; `TEST_SLOW_FACTOR=4 npm test` (43 mnt): 239/240 lolos. Satu gagal: `recovery.test.ts` › *MySQL source: pause during snapshot…* (timeout menunggu status `paused`, tidak menyentuh kode Oracle). Saat file itu dijalankan ulang sendiri: 3/3 lolos, jadi dicatat sebagai tes yang tidak stabil di bawah beban VM. |

## Lingkungan uji

- **Oracle Database 23ai Free 23.26.4** (image `docker.io/gvenzl/oracle-free:23-slim-faststart`), podman rootless 5.8.2, dijalankan sebagai unit systemd user (quadlet `oracle-rm.service`), hanya di `127.0.0.1:1521`.
- CDB `FREE`, PDB `FREEPDB1`. SGA 1,2 GB + PGA 300 MB (batas ≤ 2 GB), container `--memory=3g`; pemakaian nyata saat uji ±1,9 GB.
- ARCHIVELOG aktif, arsip di volume (`/opt/oracle/oradata/FREE/arch`), redo 3 × 200 MB, supplemental logging minimal di database.
- User CDC umum `C##RM_CDC` (LogMiner, `SELECT ANY TABLE`, `FLASHBACK ANY TABLE`, `SELECT_CATALOG_ROLE`, tabel `RM_FLUSH`); schema uji hanya `RM_*`.
- Password dibuat acak, disimpan di `~/oracle-rm.env` (chmod 600), tidak dicetak dan tidak di-commit.
- Driver `oracledb` 6.10 mode *thin* (tanpa Oracle Instant Client).
- Volume data ±4,1 GB, image ±5,1 GB.
- Semua langkah dapat diulang dengan `server/scripts/oracle-uji.sh` (`pasang`, `konfigurasi`, `mulai`, `henti`, `status`, `sql root|pdb`, `bersihkan-arsip`, `redo`, `url`, `hapus`).
- Aplikasi yang diuji: build cabang `fase2/oracle` dipasang di `rm-api` (migrasi `007_oracle.sql`: tipe koneksi `oracle`).

## Cara kerja singkat

- **Snapshot (sumber)**: `SELECT … AS OF SCN :s` per tabel. Bila PK berupa bilangan bulat, tabel dipecah per rentang kunci; pembaca memakai keyset (`ORDER BY pk FETCH FIRST n`), jadi job yang terputus melanjutkan dari kunci terakhir. SCN snapshot diambil sesudah DDL terakhir tabel berumur ≥ 6 dtk (temuan 7).
- **CDC (sumber)**: LogMiner `DBMS_LOGMNR` di `CDB$ROOT` dengan katalog online. Tiap poll (1 dtk saat sepi) menambang satu jendela SCN; `COMMITTED_DATA_ONLY` tidak dipakai karena transaksi yang melewati dua jendela akan hilang.
  - Transaksi dirakit sendiri per XID dan diteruskan saat COMMIT, berurutan menurut SCN commit.
  - Isi baris dibaca ulang dari tabel `AS OF SCN` commit lewat ROWID (lebih tahan untuk LOB dan redo posisional).
  - Posisi = `{scn, commitScn, xids, minedScn}`: resume tanpa hilang dan tanpa ganda (transaksi yang sudah diterapkan dilewati menurut XID).
  - Bila redo yang dibutuhkan sudah dihapus, job memulihkan diri dengan snapshot ulang (skenario `log_hilang_saat_jeda`).
- **Target**: `MERGE` per batch (upsert), `DELETE … WHERE pk IN (…)` (dipecah per 1.000), DDL `CREATE TABLE` / `ALTER TABLE ADD` / `MODIFY` saat skema sumber berubah. LOB kecil di-bind sebagai string/buffer, LOB besar sebagai LOB.

Persiapan DBA, pemetaan tipe, dan batasan lengkap ada di `README.md` bagian **Oracle**.

## Matriks 7 arah

Data dan langkah sama untuk semua arah (`server/scripts/matrix.ts`):
- **Data uji**: 5.000 pelanggan + 15.000 pesanan, termasuk baris tepi (batas int32, NULL, string kosong, emoji/aksara Jawa/Arab, kutip dan baris baru, teks ±10 KB, tanggal 1970/2038/2099 dan 29 Februari, desimal ±9.999.999.999,99, double ekstrem).
- **Langkah**: snapshot → validasi (validator aplikasi + pembanding independen) → CDC (250 operasi kecil + batch 2.000 + perubahan kunci) → validasi → jeda/lanjut dengan perubahan selama jeda → bersihkan (tanpa sisa sesi LogMiner/slot/publication).

Satu arah dijalankan dalam satu waktu. Hasil mentah ada di `laporan/matriks-db/hasil/<arah>.json`. Angka di tabel berasal dari run ulang ketujuh arah setelah perbaikan 16 dan 17 (semua LOLOS PENUH).

| Arah | Snapshot | Baris/dtk | Validasi snapshot | CDC identik setelah perubahan terakhir | Lag puncak | Validasi CDC | Jeda → identik | Ganda | Bersih | Status |
|---|---|---|---|---|---|---|---|---|---|---|
| ora-pg | ✓ 3,0 dtk | 6.564 | ✓ | ✓ 4,9 dtk | 2,8 dtk | ✓ | ✓ 4,9 dtk | 0 | ✓ | **LOLOS PENUH** |
| pg-ora | ✓ 6,0 dtk | 3.306 | ✓ | ✓ 4,9 dtk | < 1 dtk | ✓ | ✓ 4,7 dtk | 0 | ✓ | **LOLOS PENUH** |
| ora-my | ✓ 10,5 dtk | 1.898 | ✓ | ✓ 5,8 dtk | 3,3 dtk | ✓ | ✓ 5,4 dtk | 0 | ✓ | **LOLOS PENUH** |
| my-ora | ✓ 8,6 dtk | 2.316 | ✓ | ✓ 1,3 dtk | 3,2 dtk | ✓ | ✓ 0,8 dtk | 0 | ✓ | **LOLOS PENUH** |
| ora-mg | ✓ 13,2 dtk | 1.512 | ✓ | ✓ 4,9 dtk | 3,1 dtk | ✓ | ✓ 4,9 dtk | 0 | ✓ | **LOLOS PENUH** |
| mg-ora | ✓ 6,8 dtk | 2.943 | ✓ | ✓ 1,4 dtk | 1,5 dtk | ✓ | ✓ 4,9 dtk | 0 | ✓ | **LOLOS PENUH** (sebelum perbaikan 12: data identik, penghitung +500) |
| ora-ora | ✓ 6,9 dtk | 2.879 | ✓ | ✓ 4,9 dtk | 3,0 dtk | ✓ | ✓ 4,8 dtk | 0 | ✓ | **LOLOS PENUH** |

Pembanding arah lama pada VM yang sama (hasil 30 November): pg-pg 12.853 baris/dtk, my-pg 16.779, pg-my 2.688, pg-mg 3.602; CDC identik 3,6–4,1 dtk. Kecepatan ke MySQL/MongoDB naik-turun menurut beban saat itu; perbandingan yang adil dijalankan bergantian pada waktu yang sama (temuan 13).

Catatan:
- CDC dengan sumber Oracle ±1–2 dtk lebih lambat dari sumber PG/MySQL. Ini bawaan polling LogMiner: interval baca 1 dtk, ditambah waktu `DBMS_LOGMNR.START_LOGMNR` untuk tiap jendela SCN.
- Run awal ora-my/ora-mg tampak 3–8× lebih lambat dari pg-my/pg-mg. Setelah diselidiki, ternyata bukan karena Oracle (temuan 13).
- Baris "kosmetik decimal" di log matriks: `NUMBER(12,2)` → `numeric(12,2)` / `DECIMAL(12,2)` menampilkan `1.50` vs `1.5`. Nilainya sama, dan validator menganggapnya sama.

## Ketahanan (7 arah: Oracle ↔ PostgreSQL, MySQL, MongoDB, dan Oracle → Oracle)

`server/scripts/ketahanan.ts <arah> all`. Kategori hasil sama dengan `laporan/ketahanan/LAPORAN.md`. Ke-33 skenario sudah diadaptasi untuk Oracle. Regresi penuh terakhir (setelah perbaikan 16 dan 17): **ora-pg 31 LOLOS + 2 TERTANGANI, pg-ora 29 LOLOS + 4 TERTANGANI, 0 GAGAL**. Semua yang TERTANGANI juga TERTANGANI di arah PG/MySQL; tidak ada yang lebih buruk dari arah lama. Hasil mentah: `laporan/ketahanan/hasil/ora-pg.json`, `pg-ora.json`.

| Skenario | ora-pg | pg-ora |
|---|---|---|
| `ddl_tambah_kolom` — ADD COLUMN di sumber saat CDC | LOLOS (setelah perbaikan 9) | LOLOS |
| `ddl_truncate` — TRUNCATE sumber saat CDC | LOLOS | LOLOS |
| `throughput_cdc` — 3.000 transaksi kecil vs 1 transaksi 3.000 baris | LOLOS; identik 2,6–2,8 dtk setelah tulisan terakhir (laju dibatasi commit Oracle di disk lambat: ±55 commit/dtk) | LOLOS; identik 2,6–3,0 dtk |
| `backlog_setelah_jeda` — 6.000 transaksi tertunda | LOLOS, 4,8–4,9 dtk (±1.230–1.250 transaksi/dtk; sebelum perbaikan 14: 28,8 dtk, ±208/dtk) | LOLOS, 2,6 dtk (±2.306 transaksi/dtk) |
| `target_mati` — server target restart | LOLOS, pulih 15 dtk | LOLOS (restart Oracle 168 dtk), pulih 3 dtk |
| `sumber_mati` — server sumber restart (container Oracle `henti` + `mulai`) | LOLOS setelah perbaikan 10 (run terakhir: restart 227 dtk, identik 9 dtk kemudian) | LOLOS |
| `putus_replikasi` — sesi CDC diputus paksa (`ALTER SYSTEM KILL SESSION` / terminate walsender) | LOLOS | LOLOS |
| `api_mati_cdc` — `kill -9` rm-api saat CDC | LOLOS, tanpa hilang/ganda | LOLOS |
| `api_mati_snapshot` — `kill -9` rm-api saat snapshot | LOLOS | LOLOS |
| `tulis_saat_snapshot` — tulisan terus-menerus selama snapshot | LOLOS | LOLOS |
| `transaksi_besar` — satu transaksi besar | LOLOS | LOLOS |
| `kredensial_diganti` — password user CDC/replikasi diganti saat CDC | LOLOS: masalah autentikasi ditandai; setelah koneksi diperbarui job menyusul tanpa hilang | LOLOS |
| `log_hilang_saat_jeda` — log yang dibutuhkan dihapus saat job dijeda | LOLOS: redo/arsip dihapus (`SWITCH LOGFILE` ×4 + RMAN `DELETE ARCHIVELOG`); job snapshot ulang otomatis tanpa kehilangan data | TERTANGANI: slot PG dihapus; job berhenti dengan pesan "pilih Ulangi snapshot" |
| `ddl_hapus_kolom` — DROP COLUMN di sumber saat CDC | LOLOS | LOLOS |
| `ddl_ganti_nama_kolom` — RENAME COLUMN di sumber saat CDC | LOLOS: nilai kolom yang diganti nama tetap sampai | LOLOS |
| `ddl_ubah_tipe` — `NUMBER(10)` → `NUMBER(19)` (PG: int → bigint), lalu nilai > int32 | LOLOS | LOLOS |
| `ddl_perlebar_teks` — `VARCHAR2(100)` → `VARCHAR2(400)`, lalu teks 300 karakter | LOLOS | LOLOS |
| `ddl_hapus_tabel` — tabel lain dalam pipeline di-DROP | LOLOS (tabel lain jalan terus; drop tidak ditandai, sama dengan arah lama) | LOLOS |
| `ddl_tabel_baru` — tabel baru di luar pipeline | LOLOS | LOLOS |
| `ddl_ganti_nama_tabel` — tabel lain dalam pipeline diganti nama | LOLOS (sama: rename tidak ditandai) | LOLOS |
| `ddl_saat_snapshot` — ADD + DROP COLUMN saat snapshot | LOLOS setelah perbaikan 16 (run pertama: snapshot gagal, ORA-00904) | LOLOS |
| `ddl_saat_jeda` — ADD + DROP COLUMN saat job dijeda | LOLOS | LOLOS |
| `target_kolom_dihapus` — DBA menghapus kolom target | TERTANGANI: replikasi berhenti dengan pesan jelas (sama dengan pg-pg/my-pg) | TERTANGANI: ORA-00904 ditandai |
| `target_baris_dihapus` — baris dihapus manual di target | LOLOS: dipulihkan dari update | LOLOS |
| `target_bentrok_unik` — indeks unik tambahan di target | LOLOS: hanya baris bentrok ke error records | LOLOS |
| `target_terkunci` — tabel target dikunci 30 dtk (PG `LOCK … ACCESS EXCLUSIVE` / Oracle `LOCK TABLE … IN EXCLUSIVE MODE`) | LOLOS | LOLOS |
| `target_tabel_dihapus` — DBA menghapus tabel target | TERTANGANI: job berhenti, minta "Ulangi snapshot" (sama dengan arah lama) | TERTANGANI |
| `nama_aneh` — nama dengan spasi, huruf besar/kecil, kata kunci, tanda minus, huruf non-ASCII; kunci gabungan | LOLOS (tabel `"kt Pesanan-Ä"`) | LOLOS |
| `dua_job_satu_sumber` — dua job CDC dari tabel sumber yang sama | LOLOS (dua sesi LogMiner) | LOLOS |
| `transaksi_terbuka` — transaksi sumber terbuka saat job dimulai, commit 30 dtk kemudian | LOLOS setelah perbaikan 17 (run pertama: GAGAL, isi transaksi hilang tanpa tanda) | LOLOS |
| `baris_panas` — 300 update beruntun, hapus+sisip kunci sama, ubah kunci, sisip+hapus dalam satu transaksi | LOLOS | LOLOS |
| `nilai_ekstrem` — nilai ekstrem khas mesin sumber, snapshot dan CDC | LOLOS: 14/14 sama (tahun 0001 dan 9999, ±2³¹, desimal batas, aksara Jawa + emoji 1.600 byte, tab/CR/LF) | LOLOS: 8 sama, 6 error record (`infinity`, `-infinity`, `NaN` tidak ada padanannya di Oracle), 0 hilang tanpa tanda. `''` sampai sebagai NULL (sifat Oracle, temuan 8) |
| `tanpa_kunci_primer` — tabel tanpa PK, UPDATE/DELETE saat CDC | LOLOS: isi sama (multiset). Tabel diberi `SUPPLEMENTAL LOG DATA (ALL) COLUMNS` | TERTANGANI: job menolak dengan perintah `REPLICA IDENTITY FULL` (sama dengan pg-pg/pg-my) |

Run pertama ora-pg (13 skenario): 10 LOLOS, 1 TERTANGANI, 2 GAGAL. Ketiga kasus itu dijalankan ulang setelah perbaikan 9, 10, dan perbaikan skrip uji (temuan 15). Run pertama 20 skenario tambahan: ora-pg 1 GAGAL (`transaksi_terbuka`, temuan 17) dan `ddl_saat_snapshot` gagal (temuan 16); pg-ora 1 GAGAL (`nilai_ekstrem`, perbandingan skrip: `''` vs NULL, lihat di bawah).

Adaptasi skrip: perintah SQL skenario diterjemahkan ke dialek Oracle (`ADD (…)`, `VARCHAR2(n CHAR)`, placeholder `:n`). Tabel sumber yang dibuat di tengah skenario diberi supplemental logging (PK, atau ALL untuk tabel tanpa PK), seperti yang diminta pemeriksaan prasyarat aplikasi. Pembanding hasil menganggap `''` di sumber sama dengan NULL di target Oracle; ini aturan yang sama dengan validator aplikasi (temuan 8). Dari 6 baris pg-ora yang terkena aturan ini, tidak ada yang berbeda selain `''`→NULL.

### Oracle ↔ MySQL dan MongoDB

Ke-33 skenario yang sama dijalankan untuk `ora-my`, `my-ora`, `ora-mg`, `mg-ora` (`ketahanan.ts <arah> all`, satu arah dalam satu waktu):

| Arah | LOLOS | TERTANGANI | LEWAT | GAGAL | Pembanding (arah lama, target/sumber sama) |
|---|---|---|---|---|---|
| ora-my | 31 | 2 | 0 | 0 | sama dengan pg-my |
| my-ora | 30 | 3 | 0 | 0 | sama dengan my-pg |
| ora-mg | 30 | 1 | 2 | 0 | sama dengan pg-mg |
| mg-ora | 28 | 2 | 3 | 0 | sama dengan mg-pg |

Isi kolom TERTANGANI dan LEWAT:
- **TERTANGANI:** kolom target dihapus DBA (job berhenti dengan pesan jelas), tabel target dihapus (job minta "Ulangi snapshot"), dan pada my-ora binlog MySQL terhapus saat jeda (job berhenti dengan pesan).
- **LEWAT:** target MongoDB tidak punya kolom atau kunci tabel. Pada mg-ora: user dan oplog cluster MongoDB bersama tidak boleh diubah, dan koleksi selalu punya `_id`.

Setiap skenario yang tidak LOLOS mendapat hasil yang persis sama di arah pembandingnya.

Angka utama:

| Skenario | ora-my | my-ora | ora-mg | mg-ora |
|---|---|---|---|---|
| `backlog_setelah_jeda` (6.000 transaksi) | 7,0 dtk (±854/dtk) | 2,7 dtk (±2.203/dtk) | 7,2 dtk (±828/dtk) | 5,1 dtk (±1.177/dtk) |
| `sumber_mati` | identik 22 dtk setelah Oracle kembali (gangguan 220 dtk) | 30 dtk (gangguan 21 dtk) | 59 dtk (gangguan 169 dtk) | 3 dtk (gangguan 45 dtk) |
| `target_mati` | identik 50 dtk setelah MySQL kembali | 2 dtk setelah Oracle kembali (gangguan 239 dtk) | 2 dtk | 1 dtk (gangguan 165 dtk) |
| `transaksi_besar` | identik 5 dtk setelah commit | 3 dtk | 6 dtk | 3 dtk |

Backlog Oracle → MySQL/MongoDB (±830–850/dtk) lebih rendah dari Oracle → PG (±1.250/dtk). Ini sejalan dengan latensi tulis target MySQL/MongoDB di VM ini (lihat temuan 13); pembacaan Oracle sama untuk ketiga target.

Run pertama mg-ora: 2 GAGAL, keduanya karena skrip uji, bukan aplikasi. Keduanya diperbaiki dan dijalankan ulang (LOLOS):
- `nilai_ekstrem`: satu dokumen punya objek di `name`, sehingga kolomnya menjadi JSON. Di Oracle, JSON disimpan sebagai CLOB dengan `CHECK IS JSON`, dan isinya benar (`"item-700001"`). Pembanding skrip membaca teks JSON itu mentah, sedangkan driver PG/MySQL mengembalikan JSON yang sudah di-parse. Sekarang `readAll` mem-parse kolom yang terdaftar di `ALL_JSON_COLUMNS`.
- `target_bentrok_unik`: teks dari MongoDB menjadi CLOB di Oracle, dan CLOB tidak bisa diberi indeks unik langsung. Skrip kini memakai indeks unik berbasis fungsi `DBMS_LOB.SUBSTR(NAME, 200, 1)`, yang tetap mensimulasikan DBA menambah aturan unik.

Satu run mg-ora terpotong karena salah opsi skrip (`--cleanup` hanya ada di `matrix.ts`). Job, pipeline, dan koneksi sisanya dibatalkan dan dihapus lewat API; database uji dibuat ulang di run berikutnya. Hasil yang tercatat berasal dari run lengkap dan run ulang di atas.

### Oracle → Oracle

Hasil `ora-ora`: **31 LOLOS + 2 TERTANGANI, 0 GAGAL**, sama dengan ora-pg dan ora-my. Yang TERTANGANI: kolom target dihapus DBA (ORA-00904 ditandai) dan tabel target dihapus (job minta "Ulangi snapshot").

Sumber dan target adalah dua schema `RM_` di container Oracle yang sama. Akibatnya, `sumber_mati` dan `target_mati` di arah ini mematikan sumber dan target sekaligus; keduanya tetap LOLOS.

| Skenario | Hasil |
|---|---|
| `backlog_setelah_jeda` | 5,4 dtk (±1.107 transaksi/dtk) |
| `sumber_mati` | identik 34 dtk setelah Oracle kembali (gangguan 196 dtk) |
| `target_mati` | identik 53 dtk setelah Oracle kembali (gangguan 185 dtk) |
| `transaksi_besar` | identik 5 dtk setelah commit |
| `throughput_cdc` | 3.000 transaksi kecil ±59 baris/dtk (dibatasi commit Oracle di disk lambat); 1 transaksi 3.000 baris identik 2,7 dtk setelah commit |
| `kredensial_diganti` | masalah autentikasi ditandai; setelah password diperbarui job menyusul tanpa hilang |
| `log_hilang_saat_jeda` | job snapshot ulang otomatis tanpa kehilangan data |

## Versi Oracle dan TLS

### Oracle XE 21c

*(19 Desember 2026: volume data container 21c dihapus untuk ruang disk uji beban; image masih ada, dibuat ulang dengan `ORA_VERSI=21 oracle-uji.sh pasang`, `konfigurasi`, `tls`.)*

Container kedua `oracle-rm-21` (`gvenzl/oracle-xe:21-slim-faststart`, Oracle Database 21c Express Edition 21.3.0.0.0) di 127.0.0.1:1522, service CDB `XE` dan PDB `XEPDB1`. Konfigurasinya sama dengan 23ai: ARCHIVELOG, supplemental logging, SGA 1,2 GB + PGA 300 MB, redo 3 × 200 MB, dan user `C##RM_CDC`. Container dijalankan bergantian dengan 23ai, tidak bersamaan. Caranya: `ORA_VERSI=21 server/scripts/oracle-uji.sh <perintah>`; skrip matriks dan ketahanan membaca variabel yang sama dan menulis hasil ke `<arah>-21c.json`.

| Uji di 21c | Hasil |
|---|---|
| Matriks 7 arah (ora-pg, pg-ora, ora-my, my-ora, ora-mg, mg-ora, ora-ora) | semua **LOLOS PENUH** |
| Ketahanan ora-pg, 33 skenario | 31 LOLOS + 2 TERTANGANI, 0 GAGAL (sama dengan 23ai) |
| Ketahanan pg-ora, 33 skenario | 29 LOLOS + 4 TERTANGANI, 0 GAGAL (sama dengan 23ai) |

Tidak ada perubahan kode aplikasi yang dibutuhkan untuk 21c. Run pertama ketahanan ora-pg sempat 3 GAGAL (`ORA-00933`). Ketiganya berasal dari skrip uji: data awal skenario memakai `INSERT … VALUES (…), (…)` banyak baris, sintaks yang baru ada sejak 23ai. Skrip sekarang memecahnya per baris, lalu ketiga skenario LOLOS.

### Oracle 19c: tidak bisa diuji di VM ini

Tidak ada edisi gratis 19c. Satu-satunya image resmi, `container-registry.oracle.com/database/enterprise:19.3.0.0`, ditolak dengan `authentication required`: perlu login akun Oracle dan persetujuan lisensi di Oracle Container Registry. Sesuai aturan tugas, tidak dicari jalan pintas (image tidak resmi). Untuk menguji 19c, dibutuhkan salah satu dari:
- akun Oracle yang sudah menyetujui lisensi image *enterprise* (lalu `podman login container-registry.oracle.com` dengan token akun itu), atau
- server 19c yang sudah ada dan boleh dipakai untuk uji (ARCHIVELOG, user CDC sesuai README).

SQL konektor sengaja dibatasi pada fitur 19c, dan 21c (generasi sebelum 23ai) lolos semua uji. Tetapi 19c tetap **belum diuji**.

### TLS (TCPS)

`server/scripts/oracle-uji.sh tls` (juga dengan `ORA_VERSI=21`) menyiapkan TCPS di container uji:
- CA uji `CN=rm-uji-ca` dan sertifikat server `CN=localhost`, dibuat dengan `orapki`. Image `-slim` tidak punya JDK, jadi `orapki` dijalankan sekali di container sementara dari `gvenzl/oracle-free:23-full` dengan volume yang sama (image itu dihapus lagi setelahnya).
- Wallet auto-login di volume data, endpoint TCPS listener di port 2484 (host: 127.0.0.1:2484 untuk 23ai, 127.0.0.1:2485 untuk 21c).
- CA disalin ke `~/oracle-rm-ca.pem` / `~/oracle-rm-21-ca.pem`. Isinya bukan rahasia; password wallet acak disimpan di file env dan tidak dicetak.

Hasil:

| Uji | 23ai | 21c |
|---|---|---|
| Koneksi `ssl=verify` (host `localhost`, CA dipercaya) | terhubung, `NETWORK_PROTOCOL=tcps` | sama |
| Koneksi `ssl=require` (host `127.0.0.1`, nama tidak cocok, CA dipercaya) | terhubung | sama |
| `ssl=verify` ke `127.0.0.1` (nama tidak cocok) | **ditolak** (nama host diperiksa) | ditolak |
| Matriks ora-pg, pg-ora, ora-ora lewat TCPS + `verify` (`ORA_TLS=1`): snapshot, CDC LogMiner (sesi ke service CDB), jeda/lanjut | **LOLOS PENUH** ketiganya | **LOLOS PENUH** ketiganya |

Log listener mencatat koneksi job lewat `PROTOCOL=tcps` ke service CDB (CDC) dan PDB (snapshot/tulis).

**Temuan 18 (diperbaiki): mode "Wajib TLS" tidak berlaku seperti labelnya untuk Oracle.**
- Form menyebut mode itu "tanpa cek sertifikat", dan itu benar untuk PG/MySQL/MongoDB. Untuk Oracle, driver `oracledb` thin selalu memverifikasi rantai sertifikat (`rejectUnauthorized: true` tertanam di driver, juga di versi terbaru 26.1); yang dilewati hanya nama host.
- Akibatnya, server dengan sertifikat dari CA internal atau self-signed gagal tersambung di kedua mode, dengan pesan mentah `NJS-506 TLS handshake failure`.
- CA tidak bisa diberikan per koneksi: `walletContent` hanya menerima PEM yang juga berisi kunci privat (diuji: PEM berisi CA saja ditolak, `NJS-505`).
- Perbaikan:
  - Label form untuk Oracle menjadi "Wajib TLS (cek CA, tanpa cek nama host)".
  - Kegagalan handshake TLS kini dijelaskan: penyebab, cara memasang CA di server aplikasi (`NODE_EXTRA_CA_CERTS` pada layanan `rm-api`), dan pengingat port TCPS. Terlihat lewat API uji koneksi; kode `NJS-50x` asli tetap di depan pesan.
  - README menjelaskan langkah yang sama. Test unit: `test/unit/oracle-tls.test.ts`.
- Jalur `NODE_EXTRA_CA_CERTS` diuji ujung ke ujung: drop-in systemd sementara di `rm-api`, lalu matriks TLS di atas. Drop-in itu dihapus lagi setelah uji, dan `rm-api` kembali tanpa CA uji.

### RAC: tidak bisa diuji di VM ini; ditinjau dari kode

Uji RAC terhalang dua hal:
- **Image.** Image resmi `container-registry.oracle.com/database/rac` dan `database/rac_ru` menolak dengan `authentication required` (perlu akun Oracle). Oracle Free/XE tidak mendukung RAC.
- **Sumber daya.** RAC butuh Grid Infrastructure dan minimal dua instance dengan storage bersama, jauh di atas batas tugas (Oracle SGA+PGA ≤ 2 GB) dan kapasitas VM (2 CPU, 7,8 GB).

Untuk menguji RAC, dibutuhkan cluster RAC uji yang sudah ada (ARCHIVELOG, user CDC sesuai README), atau host terpisah dengan sumber daya cukup ditambah akun Oracle untuk image RAC.

Sebagai gantinya, jalur kode yang berbeda di RAC ditinjau. Pada RAC, tiap instance menulis *thread* redo sendiri, dan CDC harus membaca semuanya:
- **Sudah benar:** log online (`V$LOG`) dan arsip (`V$ARCHIVED_LOG`) dari semua thread diambil (dikunci per `thread#:sequence#`), dan semuanya diserahkan ke LogMiner, yang menggabungkan thread menurut SCN. Baca ulang baris `AS OF SCN` dan `CURRENT_SCN` tidak bergantung pada instance.
- **Temuan 19 (diperbaiki, belum teruji di RAC): pemeriksaan log hilang hanya melihat log paling awal secara keseluruhan.** Bila log thread 2 untuk SCN awal sudah dihapus tetapi thread 1 masih ada, CDC berjalan terus tanpa perubahan dari instance kedua. Kini setiap thread yang punya log di jendela harus menjangkau SCN awal; jika tidak, muncul `ArchiveGoneError` yang menyebut thread-nya ("Ulangi snapshot"). Thread yang baru mulai setelah titik itu (log pertamanya urutan 1, misalnya node baru) tidak dianggap celah. Fungsi murni `threadsMissingStart`, test unit `test/unit/oracle-rac.test.ts`.
- **Temuan 20 (diperbaiki, belum teruji di RAC): ujung jendela bisa mendahului redo instance lain.** Commit ke tabel `RM_FLUSH` hanya membuat LGWR instance yang tersambung menulis; instance lain bisa masih menyimpan redo yang lebih tua di memori, sehingga perubahan itu terlewat dan tidak pernah ditambang. Kini, bila ada lebih dari satu thread `OPEN` di `V$THREAD` (dicek ulang tiap menit), ujung jendela memakai jeda 3,5 dtk. Ini jalur yang sudah ada untuk database tanpa tabel flush: setiap LGWR menulis paling lambat tiap 3 dtk. Pada instance tunggal (1 thread) perilaku tidak berubah.
- Regresi instance tunggal (23ai) setelah perubahan ini: matriks ora-pg LOLOS PENUH; ketahanan `log_hilang_saat_jeda`, `throughput_cdc`, `backlog_setelah_jeda` (5,0 dtk), `sumber_mati`, `putus_replikasi`, `api_mati_cdc`, `transaksi_terbuka`, `transaksi_besar` semua LOLOS; `oracle.test.ts` 3/3; test unit 147/147.

Catatan untuk RAC: jeda 3,5 dtk menambah lag CDC sekitar itu. Kedua perbaikan diturunkan dari cara kerja LogMiner/LGWR yang terdokumentasi, bukan dari uji di cluster, jadi **perlu diuji di RAC sungguhan sebelum dipakai di produksi**.

## Uji beban besar (16–19 Desember 2026)

### Oracle ↔ PostgreSQL

Skrip: `server/scripts/beban-oracle.ts`. Uji berjalan lewat API aplikasi dengan job `snapshot_cdc` sungguhan di `rm-api` (build `fase2/oracle`, satu worker) dan Oracle Free 23ai. Hasil mentah (tersensor, sampel tiap 10 dtk: RSS/CPU `rm-api`, lag, peristiwa terbaca/terapan, disk, ukuran arsip redo) ada di `laporan/stres/hasil/oracle-*.json`.
- **Data uji**: tabel 6 kolom (NUMBER/bigint kunci, VARCHAR2, NUMBER, NUMBER(12,2), teks dengan 20 % NULL, TIMESTAMP(6)).
- **Beban tulis**: 2 sesi, transaksi 20 operasi, campuran 60 % insert / 30 % update / 10 % delete.
- **Pemeriksaan**:
  - snapshot dicek dengan sidik jari agregat penuh (jumlah baris, Σ kunci, Σ qty, Σ harga, Σ panjang teks, jumlah non-NULL) ditambah 5.000 baris acak yang dibandingkan persis;
  - tangga dan soak dicek dengan perbandingan **seluruh tabel baris per baris**.

| Uji | ora-pg | pg-ora |
|---|---|---|
| Snapshot 1 jt baris | 45 dtk · **22.250 baris/dtk** · identik | 81 dtk · **12.323 baris/dtk** · identik |
| Snapshot 5 jt baris | 357 dtk · **13.992 baris/dtk** · identik | 1.126 dtk · **4.439 baris/dtk** · identik |
| Tangga CDC 250 → 2.000 op/dtk (3 mnt per anak tangga) | terapan 273 / 494 / 913 / 1.028 op/dtk; lag maks 2,8 dtk; menyusul ≤ 4 dtk; identik (465.366 baris) | terapan 275 / 498 / 949 / 1.800 op/dtk; lag maks 0,9 dtk; menyusul 2 dtk; identik (551.123 baris) |
| Soak 500 op/dtk | **120 mnt**, 3.674.940 operasi; identik (2.237.174 baris) | **60 mnt**, 1.850.680 operasi; identik (1.188.308 baris) |
| Lag selama soak (di luar jeda) | maks 3,2 dtk · median 1,5 dtk | maks 1,0 dtk · median 0,3 dtk |
| Jeda 10 mnt di tengah soak (sumber tetap ditulis 500 op/dtk) | backlog 306.520 operasi tersusul dalam **60 dtk** | backlog 308.260 operasi tersusul dalam **50 dtk** |
| RSS `rm-api` | 413 → ±300 MB, datar 2 jam; puncak 562 MB saat menyusul backlog | ±300 MB datar |

Kesimpulan:
- Tidak ada data yang hilang, terduplikasi, atau berbeda di uji mana pun: 0 error records dan 0 beda.
- Tidak ada kebocoran memori.
- Kegagalan `throughput_cdc` yang pernah terjadi sekali (lihat *Temuan*) tidak muncul dalam ±5,5 juta operasi CDC selama 3 jam ini.

Catatan:
- **Laju tulis Oracle di tangga 2.000 op/dtk** hanya tercapai 1.130 op/dtk di ora-pg. Batasnya ada di penulis uji, bukan di job: update dikirim satu per satu, 2 sesi, commit ke disk dengan fsync lambat. Job menerapkan 91 % dari laju yang ditulis dan menyusul dalam 4 dtk, jadi batas CDC Oracle → PG belum tercapai di mesin ini.
- **Snapshot ke target Oracle melambat seiring ukuran**: 12,3 rb baris/dtk pada 1 jt, 4,4 rb pada 5 jt. Pola ini sama dengan PG → MySQL di uji stres lama (12,5 rb → 7,8 rb). Selama snapshot 5 jt itu arsip redo bertambah ±3,2 GB, karena insert biasa ke tabel ber-PK di database ARCHIVELOG ditulis penuh ke redo dan disk VM ber-fsync lambat. Penyebab pastinya belum diprofilkan; untuk tabel sangat besar ke Oracle, perkirakan ±4–5 rb baris/dtk di perangkat keras sekelas ini.
- **Arsip redo** bertambah ±170 MB per 30 mnt pada 500 op/dtk (ora-pg). Di produksi, retensi arsip harus lebih lama dari jeda terpanjang yang mungkin dialami job (bandingkan temuan 17 dan *Batasan*).
- **Temuan 21 (skrip uji, bukan aplikasi)**: `oracle-uji.sh bersihkan-arsip` tidak pernah menghapus apa pun. Image slim tidak membawa `rman`, dan galat `rman: command not found` tertutup oleh `|| true`. Arsip menumpuk sampai 10,3 GB selama seluruh pengujian Oracle. Sekarang, bila `rman` tidak ada, berkas arsip yang lebih tua dari N jam dihapus langsung dari `log_archive_dest_1`. Ini hanya di container uji; entri `v$archived_log` tetap ada, dan job baru mulai dari SCN saat ini. Galat sekarang tidak lagi tersembunyi. Setelah pembersihan (106 berkas, 10 GB), CDC ora-pg diuji ulang: lolos dan identik.

### Oracle ↔ MySQL (17 Desember 2026)

Skrip dan pemeriksaan sama seperti di atas. Target/sumber MySQL 8.0 memakai database `st_beban_*`; tabel MySQL memakai `bigint`, `varchar`, `int`, `decimal(12,2)`, `datetime(6)`.

| Uji | ora-my | my-ora |
|---|---|---|
| Snapshot 1 jt baris | 115 dtk · **8.698 baris/dtk** · identik | 420 dtk · **2.381 baris/dtk** · identik |
| Snapshot 5 jt baris | 807 dtk · **6.194 baris/dtk** · identik | 1.418 dtk · **3.527 baris/dtk** · identik |
| Tangga CDC 250 → 2.000 op/dtk | terapan 258 / 386 / 459 / 431 op/dtk (penulis Oracle jenuh di ±470 op/dtk); lag maks 3,0 dtk; menyusul ≤ 4 dtk; identik (345.646 baris) | terapan 272 / 484 / 912 / 1.643 op/dtk; lag maks 2,1 dtk; menyusul ≤ 4 dtk; identik (529.668 baris) |
| Soak | **120 mnt**, 3.275.080 operasi (rata-rata 453 op/dtk dari 500 yang diminta); identik (2.002.533 baris) | **60 mnt** 500 op/dtk, 1.830.820 operasi; identik (1.179.216 baris) |
| Lag selama soak (di luar jeda) | maks 4,2 dtk · median 1,8 dtk | maks 2,2 dtk · median 0,8 dtk |
| Jeda 10 mnt di tengah soak (sumber tetap ditulis) | backlog 303.520 operasi tersusul dalam **126 dtk** | backlog 304.020 operasi tersusul dalam **67 dtk** |
| RSS `rm-api` | 454 → ±280 MB datar; puncak 644 MB saat menyusul backlog | ±332 MB datar |

Semua uji lolos: 0 error records, 0 baris hilang, lebih, atau beda.

**Mengapa snapshot ke Oracle lambat dan naik-turun (diselidiki).** Snapshot my-ora 1 jt hanya 2.381 baris/dtk, sedangkan pg-ora 1 jt di awal sesi 12.323 baris/dtk.
- Selama snapshot my-ora 5 jt, `v$sql` menunjukkan MERGE target menghabiskan 3.862 dtk waktu berlalu tetapi hanya 187 dtk CPU. Waktu tunggu teratas di instance: `log file switch (checkpoint incomplete)` 3.967 dtk dan `free buffer waits` 2.185 dtk. Penulisnya menunggu checkpoint dan DBWR di disk ber-fsync lambat, bukan aplikasi.
- Uji A/B 1 jt baris, bergantian di keadaan instance yang sama:

  | Putaran | pg-ora | my-ora |
  |---|---|---|
  | 1 | 4.766 baris/dtk | 3.529 |
  | 2 | 2.759 | 2.469 |

  Tiap run menunggu `checkpoint incomplete` 459–634 dtk. Laju turun dari run ke run di kedua arah, mengikuti beban checkpoint yang menumpuk, jadi jenis sumber bukan penentunya. Selisih my-ora terhadap pg-ora di putaran yang sama (11–26 %) lebih kecil dari pergeseran antarrun, dan urutannya selalu pg-ora lebih dulu, sehingga tidak bisa dipisahkan dari pergeseran itu. Tidak ada tanda masalah khusus sumber MySQL.
- Penulis uji di sisi Oracle (ora-my) juga hanya mencapai ±460 op/dtk, sedangkan di ora-pg pagi harinya 1.130 op/dtk. Penyebabnya sama: commit Oracle menunggu `log file sync` dan pergantian log.
- **Saran untuk target/sumber Oracle produksi**: redo log yang lebih besar (instance uji: 3 × 200 MB) atau lebih banyak grup, serta disk redo yang cepat. Di instance uji ini redo tidak diubah, karena batas memori dan disk tugas.

### Redo log lebih besar untuk snapshot ke Oracle (18 Desember 2026)

Pertanyaannya: apakah snapshot ke target Oracle lebih cepat bila redo log diperbesar, dan apakah sumber MySQL memang lebih lambat daripada sumber PostgreSQL. Ukuran redo diubah dengan perintah baru `oracle-uji.sh redo <MB> [grup]`: grup baru ditambahkan, log diganti sampai grup lama INACTIVE lalu dihapus, kemudian berkasnya dihapus. Perintah ini diuji dua arah, 200 MB → 1 GB → 200 MB.

Urutan uji yang sama dijalankan di instance yang baru dinyalakan: 1 jt baris pg-ora, my-ora, pg-ora, my-ora, lalu 5 jt baris pg-ora. Perubahan waktu tunggu instance dicatat per run.

| Run | 3 × 200 MB | 3 × 1 GB |
|---|---|---|
| pg-ora 1 jt (1) | 4.276 baris/dtk · tunggu checkpoint 806 dtk | **16.152** · 0 dtk |
| my-ora 1 jt (1) | 2.567 · 406 dtk | 2.140 · 0 dtk (`log file sync` 284 dtk) |
| pg-ora 1 jt (2) | 3.295 · 824 dtk | 4.813 · 0 dtk (`free buffer waits` 468 dtk) |
| my-ora 1 jt (2) | 3.105 · 560 dtk | 4.938 · 0 dtk |
| pg-ora 5 jt | 3.524 · 3.909 dtk (+ `free buffer waits` 1.132 dtk) | **2.069** · 0 dtk, tetapi `free buffer waits` **7.854 dtk** |

("tunggu checkpoint" = `log file switch (checkpoint incomplete)`.)

Kesimpulan:
- **Redo 1 GB menghapus tunggu checkpoint sama sekali**, dan lonjakan pendek di instance yang segar jauh lebih cepat (1 jt: 16 rb baris/dtk, sebelumnya 4,3 rb).
- **Untuk tulis besar yang berkelanjutan, redo 1 GB tidak membantu.** Hambatan pindah ke DBWR: blok data kotor tidak bisa ditulis ke disk ber-fsync lambat secepat datangnya (`free buffer waits`). Pada 5 jt baris laju malah lebih rendah daripada dengan 200 MB (2.069 dan 3.524 baris/dtk), karena checkpoint yang jarang menumpuk lebih banyak blok kotor sekaligus.
- Batas sebenarnya di VM ini adalah bandwidth tulis disk, bukan ukuran redo.
- **Data tetap benar**: semua run identik menurut sidik jari agregat dan 5.000 baris acak.
  - Run 5 jt dengan 1 GB tercatat "TIDAK LOLOS" hanya karena penjaga disk terpicu (9,9 GB kosong; arsip redo 3,7 GB) di akhir run, saat sidik jari diambil.
  - Agregat dan sampelnya identik.
  - Batas mulai skrip diturunkan dari 15 ke 12 GB; penjaga berhenti tetap di < 10 GB.

**Sumber MySQL vs PostgreSQL (diukur per run, redo 1 GB).** Empat run 1 jt baris bergantian (pg → my → my → pg) dengan statistik instance:

| Run | Laju | Commit | Redo | Eksekusi MERGE | Waktu MERGE total / waktu dinding |
|---|---|---|---|---|---|
| pg-ora | 8.195 | 1.015 | 618 MB | 1.004 (996 baris/eksekusi) | 223 / 122 dtk (±1,8 penulis paralel) |
| my-ora | 3.389 | 1.011 | 617 MB | 1.004 | 266 / 295 dtk (±0,9) |
| my-ora | 2.702 | 1.068 | 629 MB | 1.004 | 758 / 370 dtk (±2,0; `free buffer waits` 724 dtk) |
| pg-ora | 6.564 | 1.012 | 617 MB | 1.004 | 313 / 152 dtk (±2,1) |

- Pekerjaan di sisi Oracle sama persis untuk kedua sumber: jumlah commit, ukuran redo, dan ukuran batch MERGE.
- Pada satu run my-ora, penulis hanya ±0,9 paralel. Untuk memastikan, satu run my-ora lagi disampel tiap detik: rata-rata 2,76 dari 4 sesi penulis Oracle aktif, dan kueri baca MySQL hampir tidak pernah tertangkap aktif. Run itu mencapai 5.142 baris/dtk.
- Sesi penulis aktif menunggu `log file sync` (commit, 324 detik-sesi) dan `free buffer waits` (185), sedangkan CPU hanya 58.
- Rentang laju my-ora (2.140–5.142) dan pg-ora (3.295–16.152) bertumpang-tindih, dan bergeser mengikuti keadaan I/O instance. **Tidak ada masalah khusus sumber MySQL di aplikasi**; kedua arah dibatasi I/O tulis Oracle.

**Saran untuk target Oracle produksi**:
- redo yang cukup besar supaya tidak ada `checkpoint incomplete` (cek `v$system_event`);
- disk data dan redo yang cepat, karena `free buffer waits` dan `log file sync` menandakan disk yang lambat;
- untuk muatan awal besar, batas laju tulis (kuota koneksi) atau jendela waktu sepi.

Instance uji dikembalikan ke 3 × 200 MB (pengaturan terdokumentasi, menghemat 2,4 GB disk). Hasil mentah: `laporan/stres/hasil/oracle-snap-*-redo200-*.json` dan `*-redo1g-*.json`.

### CDC Oracle dengan penulis lebih cepat (18 Desember 2026)

Di uji sebelumnya batas CDC dengan sumber Oracle belum tercapai, karena penulis uji jenuh di ±1.100 op/dtk (ora-pg) dan ±460 op/dtk (ora-my): update dikirim satu per satu, 2 sesi, dan 20 operasi per transaksi. Penulis sekarang:
- mengirim semua update satu transaksi dalam satu `executeMany`;
- memakai 4 sesi dan 200 operasi per transaksi (opsi baru `--sesi`, `--tx`).

Dengan itu sisi Oracle mencapai ±6.100 op/dtk, yaitu batas commit instance uji di disk ini.

Cara membaca angka di bawah:
- "Op ditulis" menghitung setiap UPDATE/DELETE, termasuk yang mengenai kunci yang sudah terhapus (0 baris, tidak menghasilkan redo).
- Ukuran beban yang sebenarnya adalah **peristiwa redo yang dibaca job**. Angka ini sama dengan peristiwa yang diterapkan di setiap anak tangga, jadi tidak ada antrean di dalam job.
- Laju dihitung dari penghitung job pada jendela tulis 180 dtk tiap anak tangga.

| Anak tangga | ora-pg: op ditulis → peristiwa diterapkan | lag maks · menyusul | ora-my: op ditulis → peristiwa diterapkan | lag maks · menyusul |
|---|---|---|---|---|
| 1.000 | 1.564 → **1.506**/dtk | 3,3 dtk · 4 dtk | 1.572 → **1.511**/dtk | 4,7 dtk · 2 dtk |
| 2.000 | 2.351 → **2.148** | 1,5 · 4 | 2.331 → **2.118** | 9,2 · 4 |
| 4.000 | 3.900 → **3.215** | 3,6 · 4 | 3.798 → **2.762** | **29,5 · 23** |
| 6.000 | 6.125 → **4.627** | 3,9 · 5 | 5.109 → 3.340 | 49,6 · 26 |
| 8.000 (penulis jenuh) | 6.093 → 4.220 | 25,6 (sesaat; akhir 3,0) · 2 | 6.014 → 3.999 | 23,8 · 13 |
| Perbandingan penuh | identik (2.215.432 baris) | | identik (2.090.128 baris) | |

CPU `rm-api` 9–22 % (1 inti = 100 %). RSS puncak 590 MB (ora-pg) dan 852 MB (ora-my), lalu turun ke ±260 MB.

Kesimpulan:
- **Oracle → PostgreSQL** mengikuti semua yang bisa dihasilkan sumber: ±4.600 perubahan/dtk dengan lag < 4 dtk dan menyusul ≤ 5 dtk. Batas CDC aplikasi untuk arah ini **belum tercapai**; yang membatasi adalah kapasitas commit Oracle di VM ini. Lag sesaat 25,6 dtk di anak tangga terakhir turun sendiri ke 3 dtk.
- **Oracle → MySQL** mulai tertinggal di ±2.800 perubahan/dtk (lag naik ke 30–50 dtk, menyusul 23–26 dtk), tetapi tetap pulih dan identik. Ini setara batas PG → MySQL di uji stres lama (±2.000/dtk); hambatannya penerapan ke MySQL, bukan pembacaan LogMiner.
- Sebagai pembanding: PG → PG ±2.000/dtk dan MySQL → PG ≥ 5.000/dtk di uji stres lama (mesin yang sama). Pembaca LogMiner tidak menjadi titik lemah.

**Soak 30 mnt ora-pg pada 4.000 op/dtk** (4 sesi, 200 op/transaksi):
- **Beban**: 7.067.000 operasi; job menerapkan **2.772 perubahan/dtk** secara berkelanjutan (sama dengan yang dibaca).
- **Lag**: median 1,6 dtk, p99 dan maks 3,6 dtk; menyusul akhir 2 dtk.
- **Data**: perbandingan penuh identik (4.244.346 baris).
- **Sumber daya**: CPU `rm-api` rata-rata 15 %; arsip redo bertambah ±1 GB.
- **RSS**: naik dari 303 ke 486 MB di 5 menit pertama (bufer saat laju tinggi), lalu merambat pelan ke 502 MB di menit ke-30, yaitu +16 MB dalam 25 menit. Terlalu pendek untuk menyebutnya kebocoran; soak 2 jam pada laju tinggi di bawah memastikan tidak ada kebocoran.

**Soak 2 jam ora-pg pada laju tinggi untuk memeriksa RSS (18 Desember 2026).**

Persiapan:
- `rm-api` di-restart dulu supaya garis dasarnya bersih.
- Beban: 4.000 op/dtk, 4 sesi × 200 op/transaksi, tabel awal 1 jt baris.
- Campuran 10 % insert / 80 % update / 10 % delete (opsi baru `--campuran`). Delete menghapus baris yang disisipkan sesi itu sendiri, jadi ukuran tabel tetap dan setiap operasi adalah perubahan nyata.
- Arsip redo yang lebih tua dari 1 jam dibersihkan tiap 30 menit selama soak (`--arsip-tiap`; 6 berkas).
- Selain RSS, `RssAnon` (heap + malloc, tanpa berkas yang dipetakan) juga disampel.

Dua perbaikan di penulis uji (bukan aplikasi):
- Tiap sesi hanya menyentuh kunci miliknya (`id % sesi`), terurut. Sebelumnya 4 sesi saling deadlock (ORA-00060).
- Delete mengambil baris sisipan sendiri. Sebelumnya kunci awal habis terhapus dalam soak panjang.

| Jendela | RSS min / median / maks | RssAnon min / maks |
|---|---|---|
| menit 0–30 | 157 / 351 / 441 MB | 99 / 383 MB |
| menit 30–60 | 192 / 319 / 477 MB | 134 / 419 MB |
| menit 60–90 | 194 / 407 / 427 MB | 136 / 369 MB |
| menit 90–120 | 198 / 338 / 437 MB | 140 / 380 MB |

- **Tidak ada kebocoran.** Puncak per 30 menit datar (427–477 MB). Setiap kali beban berhenti, memori kembali ke ±200 MB; ini terjadi ±20 kali dan titik terendahnya mendatar di 192–198 MB sejak menit ke-30. Di akhir 260 MB. Kenaikan +16 MB pada soak 30 menit sebelumnya adalah bagian dari fase pemanasan ini, bukan pertumbuhan terus-menerus.
- **Data**: 7.652.400 operasi, perbandingan penuh identik (1.001.565 baris).
- **Instance Oracle uji membeku berulang kali.** Ada ±20 jeda 2–4 menit; total sumber aktif hanya 78 dari 121 menit. Di `v$active_session_history`, semua sesi (penulis uji, sesi CDC, proses latar Oracle) menunggu `log file switch (checkpoint incomplete)`. DBWR (`db file async I/O submit`) tidak bisa menyelesaikan checkpoint di disk ber-fsync lambat, sehingga Oracle menahan semua tulis sampai grup redo bisa dipakai ulang.
  - Muatan update-acak membuat jauh lebih banyak blok kotor daripada muatan insert. Pada soak 30 menit dengan campuran 60/30/10 hal ini tidak terjadi.
  - Laju efektif saat sumber aktif 1.638 op/dtk, diterapkan 1.660 perubahan/dtk; lag saat aktif median 2,7 dtk, p95 14,8 dtk.
- **Perilaku aplikasi saat sumber membeku sudah benar**:
  - job mencatat peringatan "CDC macet: sumber punya perubahan baru tetapi tidak ada yang terbaca";
  - checkpoint SCN tidak maju sampai jendela selesai diterapkan, jadi tidak ada perubahan yang hilang;
  - dalam beberapa detik setelah Oracle berjalan lagi lag kembali ke 1–3 dtk;
  - memori dilepas selama jeda.
- Saran yang sama berlaku untuk sumber Oracle produksi dengan beban update tinggi: redo cukup besar dan disk data cepat, supaya tidak ada `checkpoint incomplete`. Ini masalah instance sumber, tetapi CDC akan terlihat "macet" selama itu.

**Soak 2 jam yang sama dengan redo 3 × 1 GB (19 Desember 2026).** Pengaturan sama persis dengan soak di atas (4.000 op/dtk, 10/80/10, 1 jt baris, `rm-api` di-restart dulu). Arsip yang lebih tua dari 20 menit dibersihkan tiap 10 menit (`--arsip-umur=20`; `bersihkan-arsip` kini juga menerima umur dalam menit, mis. `20m`). Untuk ruang disk, volume data container 21c dihapus (image dipertahankan).

| | redo 3 × 200 MB | redo 3 × 1 GB |
|---|---|---|
| Operasi / perbandingan penuh | 7.652.400 · identik (1.001.565 baris) | 8.528.000 · identik (997.370 baris) |
| Sumber membeku (`checkpoint incomplete`) | 20 kali, maks 231 dtk, total 40 mnt | 51 kali, maks 60 dtk, total 24 mnt |
| Sumber aktif | 78 dari 121 mnt | **93 dari 121 mnt** |
| Perubahan diterapkan, rata-rata 2 jam | 1.077/dtk | **1.195/dtk** |
| RSS setelah menit ke-30 | naik-turun 192–477 MB | **datar 238–248 MB** |
| Arsip redo puncak | 2,5 GB | 0,9 GB (pembersihan 20 menit) |

Kesimpulan:
- **Memori: tidak ada kebocoran.** Dengan aliran yang lebih rata, RSS datar di ±240 MB selama 90 menit (maks 248 MB). Naik-turun di soak 200 MB berasal dari penyusulan setelah tiap beku panjang, bukan pertumbuhan.
- **Redo 1 GB tidak menghilangkan beku**, hanya memendekkannya. Total waktu beku turun dari 40 ke 24 menit dan throughput 2 jam naik ±11 %. Batas dasarnya tetap DBWR di disk lambat.
- **Lag sepenuhnya mengikuti beku sumber.** Saat sumber membeku, tidak ada yang terbaca atau diterapkan (CPU `rm-api` 0 %), dan lag naik 10 dtk per 10 dtk. Begitu Oracle menerima tulis lagi, lag langsung kembali ke 0–7 dtk.
  - Di setiap sampel, peristiwa terbaca = diterapkan (selisih median 0).
  - Sesi CDC hanya aktif di Oracle ±7 % waktu menurut ASH; membaca redo total ±1,5 menit dalam 100 menit. Penambangan log online yang lebih besar tidak menjadi hambatan.
  - Statistik lag tidak bisa dibandingkan antarkonfigurasi: dengan 1 GB, beku terjadi hampir tiap menit, sehingga hampir setiap sampel berada di dalam atau tepat setelah beku.
- Instance uji dikembalikan ke 3 × 200 MB.

### Oracle ↔ MongoDB (19 Desember 2026)

MongoDB di VM ini adalah cluster bersama (replica set 3 anggota). Aturan tugas membatasi uji ke database `rm_mx_*` dengan maks 20 rb dokumen per koleksi, jadi "besar" di sini berarti beban CDC panjang, bukan volume. `beban-oracle.ts` kini punya arah `ora-mg`/`mg-ora` dengan batas yang ditegakkan di kode:
- seed maks 19.500 dokumen;
- campuran tulis bawaan 10/80/10, dan insert tidak boleh melebihi delete;
- jumlah dokumen dicek tiap menit; run berhenti di atas 19.900.

Perbandingan selalu penuh: seluruh tabel vs seluruh koleksi, nama kolom tanpa peka huruf, waktu sampai milidetik. Kesehatan cluster (status anggota, lag replikasi) dicek sebelum dan sesudah tiap batch: semua anggota sehat, lag 0 dtk, tidak ada database `rm_mx_*` tersisa.

| Tahap | ora-mg | mg-ora |
|---|---|---|
| Snapshot 19.000 baris | 16 dtk (1.156 baris/dtk) · identik | 9 dtk (2.076 baris/dtk) · identik |
| Tangga CDC, 3 mnt per anak tangga | 119 / 278 / 519 op/dtk: lag maks 2,6–2,8 dtk · identik | 4 sesi: 351 / 371 / 407 op/dtk, lag maks 1,2–2,3 dtk · identik |
| Soak 60 mnt 300/dtk 10/80/10, jeda 10 mnt di menit 30 | 1.142.100 operasi; backlog 190.440 tersusul dalam 206 dtk · identik (19.162) | 4 sesi: 1.145.800 operasi; backlog 214.100 tersusul dalam 76 dtk · identik (19.714) |
| RSS `rm-api` selama soak | 321–589 MB | datar 315 MB |
| Dokumen maks di koleksi | 19.769 | 19.694 |

Catatan:
- **Penulis uji MongoDB satu sesi jenuh di ±70 op/dtk.** Penyebabnya latensi `bulkWrite` ke cluster bersama. Run pertama mg-ora (1 sesi) karena itu hanya menulis ±70/dtk di semua anak tangga dan ±50/dtk selama soak (179.820 operasi; identik, backlog 30.960 tersusul dalam 20 dtk). Hasil itu disimpan (`oracle-*-mg-ora.json`), tetapi tidak mengukur aplikasi.
- **Run ulang memakai 4 sesi × 100 operasi per transaksi** (`-4sesi.json`). Dengan batch sebesar itu, laju minimum ±350/dtk, sehingga anak tangga 100 dan 250 tidak terpisah dan puncaknya ±400/dtk, bukan 500. Pada semua laju itu job mengikuti dengan lag ≤ 2,3 dtk.
- **Batas atas CDC ke dan dari MongoDB tidak dicari.** Laju ditahan di ≤ 500/dtk, sesuai batas uji stres sebelumnya untuk cluster bersama ini. Pada laju itu kedua arah tidak tertinggal.
- **Penyusulan setelah jeda ora-mg (±925 perubahan/dtk) lebih lambat dari mg-ora (±2.800/dtk).** Ini sejalan dengan temuan 13 (latensi tulis target MongoDB) dan backlog Oracle → MongoDB ±850/dtk di uji ketahanan.

## Temuan

Bug yang ditemukan saat uji dan **sudah diperbaiki** di cabang ini:

| # | Temuan (perilaku sebelum) | Perbaikan |
|---|---|---|
| 1 | Menyimpan koneksi Oracle → HTTP 500: constraint `connections_type_check` hanya mengenal pg/my/mg | Migrasi `007_oracle.sql` |
| 2 | Snapshot ke target Oracle 85 dtk untuk 2.000 baris: setiap nilai CLOB/BLOB di-bind sebagai LOB (satu *round trip* per nilai) | Baris dengan LOB kecil (≤ 4.000 byte CLOB / ≤ 2.000 byte BLOB) di-bind sebagai string/buffer; hanya baris dengan LOB besar memakai LOB bind. ±35× lebih cepat |
| 3 | INSERT berisi LOB: LogMiner tidak memberi ROWID; baris yang di-UPDATE lagi dalam jendela yang sama terbaca sebagai delete palsu (kunci 11 hilang di target) | ROWID diambil dari redo berikutnya untuk kunci yang sama, atau dicari menurut kunci `AS OF SCN` |
| 4 | Redo yang lebih tua dari `ALTER TABLE` muncul **posisional** (`"COL 3" = HEXTORAW('c2022e')`), tidak bisa dipetakan ke kolom | Dekoder format internal Oracle (NUMBER, DATE, TIMESTAMP, BINARY_*, teks) dan pemetaan `COL n` → kolom ke-n menurut `column_id` |
| 5 | CDC setelah TRUNCATE: membaca baris `AS OF SCN` sebelum TRUNCATE gagal ORA-01410 dan job berhenti | Baris dianggap sudah tidak ada; event TRUNCATE diterapkan berurutan |
| 6 | Sumber Oracle yang sepi tidak pernah dilaporkan *idle*. COMMIT transaksi lain (termasuk baris flush CDC sendiri) dianggap "ada event", sehingga lag naik terus (183 dtk di matriks), job ditandai "macet", dan checkpoint idle tidak maju | Hanya transaksi pada tabel yang ditangkap yang dihitung. Posisi menyimpan `minedScn`, dan backlog/lag diukur dari situ. Lag puncak matriks ora-pg: 183 dtk → 2,6 dtk |
| 7 | Job yang dibuat < 3 dtk setelah DDL pada tabel sumber (termasuk `ADD SUPPLEMENTAL LOG DATA` yang dijalankan DBA tepat sebelum job): snapshot gagal ORA-01466 | Snapshot menunggu sampai DDL terakhir tabel berumur 6 dtk sebelum mengambil SCN, dan ORA-01466 diberi penjelasan |
| 8 | Validasi Oracle vs sumber lain: string kosong dilaporkan beda (Oracle menyimpan `''` sebagai NULL) | Validator menganggap `''` = NULL bila salah satu sisi Oracle; kolom teks bukan-kunci di target Oracle dibuat NULL-able |
| 9 | Kolom baru di sumber Oracle (`COLOR`) ditambahkan ke target PG dengan nama `"COLOR"`, padahal kolom lain huruf kecil. Data tidak sama dan job tidak menandai apa pun (berlaku juga untuk arah * → Oracle) | Evolusi skema memakai aturan nama yang sama dengan draf pipeline (Oracle HURUF BESAR ↔ huruf kecil) |
| 10 | Sumber Oracle restart: selama 1–2 mnt listener menjawab NJS-518 ("service not registered"), lalu ORA-16331 ("PDB not open"). Job gagal permanen, padahal sumber kembali | Kode-kode itu (dan NJS-511, ORA-01109) dianggap gangguan sementara; job menunggu dan pulih |
| 11 | Peringatan palsu "CDC macet" 1 dtk setelah CDC dimulai: waktu baca terakhir dihitung dari 0 (1970) sebelum baca pertama | Dihitung dari awal stream (berlaku untuk semua jenis sumber) |
| 12 | Sumber MongoDB: batch `insertMany` terakhir sebelum job dimulai (satu entri oplog, sampai 500 dokumen) diputar ulang dari change stream setelah snapshot. Di mg-ora `rows_written` `mx_orders` jadi 15.500 untuk 15.000 baris dan 500 baris ditulis dua kali ke target. Data tetap identik karena berupa upsert. Terjadi bila tidak ada tulisan lain di cluster antara seed dan awal job, sehingga arah mg-* lain kebetulan lolos | Titik awal CDC dan titik snapshot dari `operationTime` sekarang eksklusif (`afterPoint`: tick berikutnya). `startAtOperationTime` bersifat inklusif, padahal entri pada `operationTime` sudah terlihat oleh snapshot. Dibuktikan langsung di cluster: 500 event terputar ulang sebelum perbaikan, 0 sesudahnya. Regresi: tes unit, `mongo-cdc-bulk` 5/5, matriks mg-ora/mg-pg/mg-my/mg-mg lolos penuh, ketahanan mg-pg (tulis saat snapshot, kill -9 saat snapshot/CDC, backlog, putus replikasi) lolos |
| 14 | CDC sumber Oracle mengejar backlog banyak transaksi kecil hanya ±208 transaksi/dtk (sumber PG ±2.300): baris yang berubah dibaca ulang dengan satu query `AS OF SCN` per transaksi | Transaksi berturut-turut dalam satu jendela LogMiner (sampai 1.000) membaca ulang barisnya sekali, pada SCN commit tertinggi kelompok. Hapus kunci lama tetap per transaksi dari redo. Transaksi dengan DDL (TRUNCATE/ALTER) tetap diproses sendiri, dan posisi resume tetap per transaksi. Yang dilewati hanya keadaan antara di dalam kelompok; target sampai tepat di keadaan sumber pada SCN itu, dan restart di tengah kelompok memutar ulang secara idempoten. Jaring pengaman: baris yang di-insert/update tetapi tidak ada pada SCN kelompok, tanpa delete yang menjelaskannya, membuat transaksi itu dibaca ulang per commit seperti dulu dan dicatat sebagai peringatan. Hasil: backlog 6.000 transaksi **4,9 dtk (±1.230 transaksi/dtk, 5,9×)** |
| 16 | Snapshot sumber Oracle gagal bila tabelnya di-ALTER (DROP/ADD COLUMN) saat snapshot berjalan: `ORA-00904: "NOTE": invalid identifier` (atau ORA-01466), job gagal. PG/MySQL tidak kena karena DDL menunggu snapshot selesai; Oracle tidak menahan DDL untuk query `AS OF SCN` | Konektor menandai kesalahan itu sebagai `SnapshotSchemaChangedError`. Runner lalu membaca ulang struktur tabel, memperbarui pemetaan (kolom baru ditambahkan ke target, kolom yang hilang tidak diisi lagi), mengosongkan target tabel itu, dan mengulang snapshot tabel itu saja di titik SCN baru (maks. 3 kali, dicatat sebagai peringatan). Tabel lain tidak terganggu. 4 dari 5 run ulang benar-benar melewati jalur ini (DDL jatuh di tengah snapshot), dan semuanya LOLOS |
| 17 | **Kehilangan data tanpa tanda:** transaksi yang sudah terbuka di sumber Oracle saat job dimulai dan di-commit setelahnya hilang (INSERT tidak sampai, UPDATE tidak diterapkan; job tetap *running*). LogMiner mulai dari SCN saat ini, padahal perubahan awal transaksi itu ada di redo sebelumnya | `prepareCdc` mulai menambang dari `MIN(start_scn)` di `V$TRANSACTION` (transaksi terbuka tertua), tetapi hanya menerapkan commit setelah SCN saat ini (`commitScn`); commit sebelumnya sudah ada di snapshot. Hak yang dipakai (`SELECT_CATALOG_ROLE`) sudah termasuk prasyarat. LOLOS di ora-pg (skenario `transaksi_terbuka`) |

Temuan yang **diselidiki dan ditutup** (bukan bug aplikasi):

**13. Snapshot Oracle → MySQL/MongoDB "lebih lambat" dari PG → target yang sama.** Run awal: ora-my 728–1.641 baris/dtk dan ora-mg 444 baris/dtk, dibanding hasil lama pg-my 2.688 dan pg-mg 3.602. Penyelidikan:
- Jalur Oracle sendiri cepat. Dengan pipeline job yang sama (baca `AS OF SCN` → transform → tulis), di luar runner, 20.000 baris selesai dalam ±1,4 dtk ke MySQL dan ±2,6 dtk ke MongoDB. Hasilnya sama dengan konkurensi seperti job (4 chunk × 4 pembaca × 2 tabel).
- Build `rm-api` sementara dengan pengukuran per batch menunjukkan waktunya habis di `write` ke target. Pada run lambat, satu `bulkWrite` MongoDB berisi 1–16 dokumen butuh 2,3–3,8 dtk, dan 1.000 dokumen butuh 4–9 dtk. Pada run cepat dengan kode yang sama: 0,3–0,5 dtk dan 0,4–1,6 dtk. Event loop Node tidak terblokir (jeda > 150 ms hanya sekali), dan CPU VM tidak penuh (±25%).
- Run bergantian pada waktu yang sama, dengan build tanpa pengukuran:

  | Target | dari PostgreSQL | dari Oracle |
  |---|---|---|
  | MySQL | 2.238, 1.940 baris/dtk | 2.013, 1.905 baris/dtk |
  | MongoDB | 2.193 baris/dtk (1.587 saat lambat) | 2.041, 1.332 baris/dtk |

Kesimpulan: tidak ada perlambatan khusus sumber Oracle. Selisih di run awal berasal dari latensi tulis yang berubah-ubah, paling jelas di cluster MongoDB bersama (remote; setiap perintah tulis biasanya 300–700 ms). Run awal itu juga dibandingkan dengan hasil lama tanggal 30 November, bukan run pada waktu yang sama. Kode tidak diubah untuk temuan ini. Penyebab kenaikan latensi cluster pada jam itu tidak bisa dipastikan dari VM ini.

**Satu kegagalan yang tidak terulang (dicatat apa adanya).** Pada run pertama perbaikan 14 (sebelum jaring pengaman), `throughput_cdc` ora-pg sekali GAGAL. Dua insert satu baris (kunci 101393 dan 103704 dari 3.000 transaksi kecil) tidak sampai ke target dan job tidak menandai apa pun. Penyelidikan:
- Probe 3.000 commit langsung ke stream: 0 hilang. Commit di setiap kelompok berurutan SCN.
- 7 run ulang skenario yang sama lolos semua (5 biasa, 2 tepat setelah container Oracle dan `rm-api` di-restart, kondisi run yang gagal), dengan diagnosis di kelompok: tidak ada baris yang hilang pada SCN kelompok dan tidak ada transaksi yang dibuang.
- Penyebab tidak ditemukan, dan tidak bisa dipastikan apakah terkait pengelompokan atau sudah ada sebelumnya (skenario ini baru sekali dijalankan dengan kode lama).

Satu-satunya jalur kehilangan yang ditambahkan pengelompokan (baris tidak terlihat pada SCN kelompok) ditutup oleh jaring pengaman di atas. Setelah itu: ketahanan ora-pg 13/13, 2 run `throughput_cdc` tambahan, matriks ora-pg/ora-ora/ora-my, dan `oracle.test.ts` lolos; jaring pengaman tidak pernah terpicu (0 peringatan).

Catatan lain dari pengujian:
- **Temuan 15 (skrip uji)**: memutus sesi CDC dengan `ALTER SYSTEM KILL SESSION` gagal bila sesi sudah selesai sendiri (ORA-00030), sehingga `kredensial_diganti` GAGAL di run pertama. Loop kill sekarang toleran.
- **Jebakan zona waktu**: oracledb *thin* mengembalikan `DATE` lewat `Date` JavaScript (zona waktu lokal), bukan NLS. Skrip uji membandingkan `TO_CHAR` di sisi server; aplikasi sendiri membaca DATE sebagai string kanonik.
- `NUMBER(1)` di Oracle < 23ai bukan boolean: direplikasi sebagai 0/1. Arah X → Oracle → X tidak mengembalikan boolean.

## Batasan

Ringkasan dari `README.md` → *Batasan Oracle*:
- `''` = NULL di Oracle. String kosong di kolom kunci tidak bisa disimpan (masuk *error records*).
- Tanpa BOOLEAN sebelum 23ai: boolean dari sumber lain menjadi `NUMBER(1) CHECK (… IN (0,1))`.
- LOB > 4.000 byte (CLOB) / > 2.000 byte (BLOB) ke target Oracle: ±70 baris/dtk per pembaca.
- CDC butuh ARCHIVELOG, supplemental logging (minimal + PK per tabel), dan user umum `C##…` di CDB root untuk database multitenant. Oracle RAC, Data Guard standby sebagai sumber, IOT, tabel bersarang, dan tipe objek tidak didukung atau tidak diuji.
- Redo posisional setelah `DROP COLUMN`: kunci lama dari redo dapat bergeser. Isi baris tetap dibaca ulang dari tabel.
- `ALTER TABLE … MOVE/SHRINK` saat CDC tertinggal membuat ROWID lama tidak berlaku.
- Diuji di Oracle Free 23ai dan Oracle XE 21c; 19c belum diuji (SQL yang dipakai sengaja kompatibel 19c).

## Yang belum

- Perbaikan 17 memakai transaksi terbuka tertua di seluruh PDB. Jika ada sesi yang lupa commit berjam-jam, job baru akan menambang sejak awal transaksi itu: lebih lambat di awal, atau gagal dengan pesan log arsip hilang bila redo-nya sudah dihapus. Ini belum diuji.
- Kegagalan `throughput_cdc` yang terjadi sekali dan tidak terulang (lihat *Temuan*): tidak muncul dalam ±5,5 juta operasi CDC di uji beban besar, penyebabnya tetap tidak diketahui.
- Oracle 19c dan RAC belum diuji: image resmi butuh akun Oracle, dan RAC juga melebihi sumber daya VM (lihat *Versi Oracle dan TLS*). Perbaikan RAC (temuan 19, 20) hanya teruji di instance tunggal dan lewat test unit.
- TLS dua arah (sertifikat klien, `SSL_CLIENT_AUTHENTICATION=TRUE`) tidak didukung konektor dan tidak diuji.
- Uji beban besar mencakup keenam arah. Arah MongoDB dibatasi 19 rb dokumen dan ≤ 500 op/dtk (cluster bersama), jadi batas atas CDC ke dan dari MongoDB belum dicari. Batas CDC Oracle → PG belum tercapai bahkan dengan penulis cepat (sumber Oracle jenuh di ±6.100 op/dtk; job menerapkan ±4.600 perubahan/dtk dengan lag < 4 dtk); Oracle → MySQL mulai tertinggal di ±2.800/dtk. RSS pada laju tinggi sudah dicek dengan soak 2 jam: tidak ada kebocoran; redo log 1 GB sudah diuji (menghapus tunggu checkpoint, tidak menaikkan laju tulis besar berkelanjutan di disk VM ini).
- `recovery.test.ts` (jeda saat snapshot MySQL) sesekali timeout saat seluruh suite berjalan di VM 2 CPU; perlu diperiksa terpisah.
- Review kode dan merge ke `main` (cabang ini sengaja tidak di-merge).
