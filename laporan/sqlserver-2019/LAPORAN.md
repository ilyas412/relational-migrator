# Laporan SQL Server 2019 dan Express (Fase 3 Tahap 4)

Cabang `fase3/sqlserver-2019`, dari `origin/main` 6d73947. Tanggal 2026-12-21. Oracle mati selama tahap ini.
Hanya satu container SQL Server yang hidup pada satu waktu (port 1433):

- **SQL Server 2019 Developer:** `mcr.microsoft.com/mssql/server:2019-latest`, 15.0.4520.7, container
  `sqlserver-rm-2019`, dipasang dengan `SQLSERVER_VERSI=2019 server/scripts/sqlserver-uji.sh pasang`.
- **SQL Server 2022 Express:** 16.0.4335.5, `MSSQL_PID=Express`, `MSSQL_AGENT_ENABLED=false`, container
  `sqlserver-rm-express`, dipasang dengan `SQLSERVER_EDISI=Express … pasang`.

Setelah uji, container, volume, dan image 2019 serta container dan volume Express dihapus. Container utama 2022
(`sqlserver-rm`) dinyalakan lagi dan tidak diubah.

## Ringkasan

| Uji | 2019 | Catatan |
|---|---|---|
| `matrix.ts sql-pg` | **LOLOS PENUH** | layanan produksi (kode main) |
| `matrix.ts pg-sql` | **LOLOS PENUH** | layanan produksi |
| `matrix.ts sql-sql` | **GAGAL** di kode main, **LOLOS PENUH 2×** setelah perbaikan | 1 baris hilang ke error records: **temuan 17** |
| Ketahanan 13 skenario inti sql-pg | **13 LOLOS** | |
| Ketahanan 13 skenario inti pg-sql | **12 LOLOS, 1 TERTANGANI** | `tanpa_kunci_primer`: sumber PostgreSQL butuh `REPLICA IDENTITY FULL`, sama persis dengan 2022 |
| Express: prasyarat, job CDC, snapshot saja | **Sesuai** | pesan "CDC butuh SQL Server Agent (Standard/Enterprise)" di halaman prasyarat dan saat membuat job CDC; snapshot identik |

## Perbedaan dengan 2022

Tidak ada perbedaan perilaku konektor antara 2019 dan 2022:

- tipe kolom target hasil pg-sql identik (perbandingan `targetTypesAfterSnapshot` sama persis);
- semua langkah matriks dan semua skenario inti memberi putusan yang sama;
- CDC bawaan (`cdc.fn_cdc_get_all_changes_*`, `sys.fn_cdc_map_time_to_lsn`), snapshot isolation, dan
  `sp_rename` pada tabel ber-CDC (Msg 4928) berperilaku sama.

Satu-satunya kegagalan (temuan 17) adalah bug konektor yang juga ada di 2022. Container 2019 yang baru hanya
memperlihatkannya karena urutan waktunya.

| Arah | 2022 (2026-12-19, main) | 2019 (2026-12-21) |
|---|---|---|
| sql-pg snapshot 20.000 baris | 1,7 dtk (11.947 baris/dtk) | 1,7 dtk (11.494 baris/dtk) |
| sql-pg CDC | identik 3,8 dtk setelah perubahan terakhir, lag puncak 6,4 dtk | identik 3,8 dtk, lag puncak 6,1 dtk |
| pg-sql snapshot | 13,4 dtk (1.496 baris/dtk) | 9,5 dtk (2.116 baris/dtk) |
| pg-sql CDC | identik 4,1 dtk | identik 3,9 dtk |
| sql-sql snapshot | 13,7 dtk (1.455 baris/dtk) | 9,0 dtk (2.227 baris/dtk), setelah perbaikan |
| sql-sql CDC | identik 8,8 dtk | identik 4,0 dtk, setelah perbaikan |

## Temuan 17. Pool koneksi target SQL Server saling mengunci pada penulisan pertama yang paralel

Melanjutkan penomoran `laporan/sqlserver/LAPORAN.md` (terakhir 16).

**Gejala** (`hasil/matriks-sql-sql.log`, kode main):

- snapshot sql-sql menulis 19.999 dari 20.000 baris;
- baris `id = -2147483648` ("batas bawah int32") masuk error records dengan galat `Failed to acquire a
  connection from the pool: operation timed out for an unknown reason`;
- validasi snapshot dan CDC gagal (1 baris hilang), dan CDC timeout menunggu identik;
- data tidak hilang diam-diam (baris tercatat sebagai error record), tetapi target tidak lengkap.

**Penyebab.**

- `write()` membuka transaksi, yang memegang satu koneksi dari pool target.
- Pada penulisan pertama ke sebuah tabel, `write()` membaca metadata kolom (identity, computed) lewat
  `this.query`, yang meminta koneksi **kedua** dari pool yang sama.
- Di awal snapshot, penulis yang berjalan bersamaan (pembaca per tabel × tabel) bisa sebanyak isi pool. Masing-masing
  memegang satu koneksi dan menunggu koneksi kedua yang tidak pernah bebas.
- Pool tarn menyerah setelah 30 dtk dengan "unknown reason", karena tidak ada koneksi yang gagal, semuanya
  terpakai.
- Galat itu tidak dikenali sebagai sementara, jadi batch ditulis ulang baris per baris dan satu baris jatuh ke
  error records.
- Setelah metadata tersimpan di cache, penulisan berikutnya tidak lagi butuh koneksi kedua. Itulah sebabnya hanya
  awal run yang kena.

**Bukti penyebab.**

Hipotesis lain disingkirkan dulu: default trace SQL Server menunjukkan autogrowth terlama hanya 1,3 dtk. Tes baru
`test/integration/sqlserver-pool.test.ts` menjalankan 12 penulisan pertama serentak ke pool berisi 6 koneksi:

- **tanpa perbaikan gagal** dengan galat yang sama persis (`Failed to acquire a connection from the pool:
  operation timed out for an unknown reason`);
- **dengan perbaikan lolos**.

**Perbaikan.**

1. `write()` membaca metadata semua tabel dalam batch **sebelum** mengambil koneksi untuk transaksinya
   (`connectors/sqlserver/connector.ts`).
2. Pertahanan kedua: `Failed to acquire a connection from the pool` kini dianggap galat sementara
   (`connectors/registry.ts`). Job mencoba lagi dari checkpoint, bukan mencatat baris sebagai galat. Tes unit di
   `test/unit/sqlserver.test.ts` gagal tanpa perubahan ini dan lolos dengannya.

**Pembuktian di 2019.**

`matrix.ts sql-sql` dijalankan terhadap instance uji berkode cabang ini (`MATRIX_API=http://127.0.0.1:4100`).

| Putaran | Kode | Hasil |
|---|---|---|
| `hanya-ulang-1`, `hanya-ulang-2` | hanya perbaikan 2 | LOLOS PENUH, tetapi run pertama job tetap gagal sekali setelah 30 dtk lalu diulang otomatis (bukti bahwa penyebabnya masih ada) |
| `perbaikan-1`, `perbaikan-2` | perbaikan 1 + 2 | **LOLOS PENUH**, tanpa run gagal, 0 galat pool di log server; snapshot 20.000 baris ±2.200 baris/dtk |

**Konektor lain dicek.**

- PostgreSQL dan MySQL: fungsi tulis hanya memakai koneksi transaksinya sendiri.
- Oracle: membaca `CURRENT_SCHEMA` lewat pool hanya bila belum ada di cache, dan cache sudah diisi
  `ensureTables` sebelum penulisan pertama, jadi tidak bisa saling mengunci.

## Ketahanan 2019, 13 skenario inti

Perintah:

```
SQLSERVER_UNIT=sqlserver-rm-2019 npx tsx scripts/ketahanan.ts <arah> ddl_tambah_kolom,ddl_hapus_kolom,ddl_truncate,backlog_setelah_jeda,target_mati,sumber_mati,putus_replikasi,api_mati_cdc,api_mati_snapshot,tulis_saat_snapshot,transaksi_terbuka,nilai_ekstrem,tanpa_kunci_primer
```

`SQLSERVER_UNIT` baru, supaya `sumber_mati`/`target_mati` me-restart container 2019 dan bukan container utama.
Putusan diambil dari log run ini (`hasil/ketahanan-*.log`, `*.tsv`). Berkas JSON-nya tergabung dengan putusan lama
dari skrip.

### sql-pg

| Skenario | Putusan | Catatan |
|---|---|---|
| `ddl_tambah_kolom` | LOLOS | kolom baru ikut tereplikasi |
| `ddl_hapus_kolom` | LOLOS | replikasi tetap jalan setelah kolom dihapus |
| `ddl_truncate` | LOLOS | target ikut dikosongkan |
| `backlog_setelah_jeda` | LOLOS | 6.000 transaksi tertunda diterapkan dalam 4.5 dtk (~1343 transaksi/dtk) |
| `target_mati` | LOLOS | pulih dan identik 4 dtk setelah target kembali (gangguan 3 dtk) |
| `sumber_mati` | LOLOS | pulih dan identik 21 dtk setelah sumber kembali (gangguan 21 dtk) |
| `putus_replikasi` | LOLOS | pulih, identik 2 dtk kemudian |
| `api_mati_cdc` | LOLOS | tanpa hilang/ganda, identik 3 dtk setelah restart |
| `api_mati_snapshot` | LOLOS | snapshot diulang/dilanjutkan tanpa hilang/ganda |
| `tulis_saat_snapshot` | LOLOS | 12 putaran tulis selama snapshot; hasil konsisten |
| `transaksi_terbuka` | LOLOS | isi transaksi yang terbuka saat snapshot tidak hilang |
| `nilai_ekstrem` | LOLOS | 10 sama, 2 error record, 0 beda/hilang tanpa error; 0 baris normal ikut gagal; job running |
| `tanpa_kunci_primer` | LOLOS | isi tabel tanpa PK sama (multiset) |

### pg-sql

| Skenario | Putusan | Catatan |
|---|---|---|
| `ddl_tambah_kolom` | LOLOS | kolom baru ikut tereplikasi |
| `ddl_hapus_kolom` | LOLOS | replikasi tetap jalan setelah kolom dihapus |
| `ddl_truncate` | LOLOS | target ikut dikosongkan |
| `backlog_setelah_jeda` | LOLOS | 6.000 transaksi tertunda diterapkan dalam 7.7 dtk (~778 transaksi/dtk) |
| `target_mati` | LOLOS | pulih dan identik 27 dtk setelah target kembali (gangguan 18 dtk) |
| `sumber_mati` | LOLOS | pulih dan identik 15 dtk setelah sumber kembali (gangguan 2 dtk) |
| `putus_replikasi` | LOLOS | pulih, identik 13 dtk kemudian |
| `api_mati_cdc` | LOLOS | tanpa hilang/ganda, identik 3 dtk setelah restart |
| `api_mati_snapshot` | LOLOS | snapshot diulang/dilanjutkan tanpa hilang/ganda |
| `tulis_saat_snapshot` | LOLOS | 420 putaran tulis selama snapshot; hasil konsisten |
| `transaksi_terbuka` | LOLOS | isi transaksi yang terbuka saat snapshot tidak hilang |
| `nilai_ekstrem` | LOLOS | 8 sama, 6 error record, 0 beda/hilang tanpa error; 0 baris normal ikut gagal; job running |
| `tanpa_kunci_primer` | TERTANGANI | job menolak dengan pesan jelas; UPDATE/DELETE di sumber tetap jalan. Pesan: job gagal: Tabel tanpa primary key harus diberi REPLICA IDENTITY FULL sebelum CDC (j |

## SQL Server Express (tanpa Agent)

Instance uji berkode cabang ini (API `:4100`, web `:3100`, metadata `st_ekspres`), sumber `rm_uji` di Express
(`EngineEdition = 4`), target PostgreSQL `st_ekspres_t`. Bukti di `hasil/express/express.json` dan
`hasil/express/prasyarat-express.png`.

| Uji | Hasil |
|---|---|
| Tes koneksi (login `rm_cdc`) | 200 |
| Prasyarat CDC | Baris "Versi dan edisi SQL Server" gagal (error): *"Express Edition (64-bit) versi 16.0.4335.5; CDC butuh SQL Server Agent (Standard/Enterprise): Express Edition (64-bit) tidak punya SQL Server Agent maupun Change Data Capture. Mode Snapshot saja tetap bisa dipakai."* Baris yang menyuruh DBA mengaktifkan CDC atau menjalankan job capture tidak lagi ditampilkan untuk Express, karena edisinya memang tidak bisa |
| Prasyarat untuk snapshot saja | 0 baris error |
| Membuat job *Snapshot + CDC* | **400**, job tidak dibuat, pesan sama |
| Membuat job *CDC saja* | **400**, job tidak dibuat, pesan sama |
| Job *Snapshot saja* | completed; 1.000 baris, jumlah 1250.00 di sumber dan target |
| Halaman koneksi → Periksa | Pesan tampil (cek teks halaman + tangkapan layar) |

Perubahan kode untuk Express:

- `cdcUnavailable()` di konektor SQL Server (`EngineEdition = 4` atau edisi berisi "Express").
- `POST /api/jobs` memanggilnya untuk mode selain snapshot dan menolak dengan 400.
- `prepareCdc` juga menolak dengan pesan yang sama, untuk job lama atau job yang dibuat sebelum sumber diganti ke
  Express.
- `sqlserver-uji.sh` tidak memanggil `sp_cdc_enable_db` di Express.

Sesudah tangkapan layar diambil, teks yang sama tidak lagi diulang di kotak perintah: kotak itu untuk perintah yang
disalin DBA, sedangkan Express tidak punya perintah perbaikan. Pesan di baris prasyarat tetap sama.

## Yang tidak diuji

- SQL Server 2019 Standard/Enterprise sungguhan, Windows, dan Azure SQL; hanya image Linux Developer dan Express.
- Ketahanan 2019 di luar 13 skenario inti, uji beban/soak 2019, dan arah 2019 ke MySQL, MongoDB, Oracle.
- sql-pg dan pg-sql 2019 tidak diulang dengan kode cabang ini. Keduanya lolos di kode main, dan temuan 17 hanya
  menyentuh penulisan ke target SQL Server; pg-sql lolos di main tanpa kejadian pool.
- Express 2019 (yang diuji Express 2022; pemeriksaannya memakai `EngineEdition`, sama untuk semua versi).
