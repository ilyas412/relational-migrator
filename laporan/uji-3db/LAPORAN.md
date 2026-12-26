# Uji independen MongoDB, Oracle, dan SQL Server (termasuk Oracle ↔ SQL Server)

Dijalankan 25 Desember 2026 di VM (RHEL 9.5, 2 vCPU, 7,5 GiB RAM), cabang `tugas/uji-3db`, kode aplikasi `main` 31c01df (isi `server/src` sama dengan c7cd2ef yang berjalan di produksi). Ini uji, bukan perbaikan: kode aplikasi tidak diubah. Produksi (:4000/:3000) tidak disentuh dan tidak di-restart; health produksi dicek tiap menit selama tahap 4 dan selalu 200.

## Ringkasan

- **`x.ts`**: 21 arah × 8 kasus = 168 kasus. Hasil akhir: **152 LOLOS, 6 GAGAL, 10 INFO** (INFO = kasus 6/7 yang memang dilewati atau hanya informatif untuk target MongoDB).
- **Keenam GAGAL berasal dari satu temuan aplikasi** (A1 di bawah): perubahan yang sedang ditulis saat koneksi diputus hilang diam-diam (MongoDB → SQL Server dan Oracle → MySQL). Kasus 5 dan 6 di dua arah itu gagal hanya karena selisih yang sama terbawa dari kasus 4; perubahan kasus 5 dan 6 sendiri sampai semua.
- **Matriks**: 21/21 arah LOLOS PENUH (7 SQL Server, 7 Oracle, 5 MongoDB, sql-ora, ora-sql).
- **Tes**: `sqlserver*.test.ts` dan unit 34 berkas / 267 tes lolos; `oracle.test.ts` 3/3; `mongo-cdc-bulk.test.ts` 5/5.
- **Ketahanan** semua skenario: sql-ora 29 LOLOS, 3 TERTANGANI, 1 LEWAT; ora-sql 30 LOLOS, 3 TERTANGANI; 0 GAGAL.
- `x.ts` diperbaiki 5 kali, semuanya kesalahan skrip (dialek, hak akses, penyiapan, batas waktu). Tidak ada pembanding yang dilonggarkan, kasus yang dihapus, atau pengecualian baru.

## Versi

| Komponen | Versi |
| --- | --- |
| PostgreSQL | 16.15 |
| MySQL | 8.0.46 |
| SQL Server | 2022 RTM-CU28-GDR (KB5133578) 16.0.4335.5, container `sqlserver-rm` |
| Oracle | AI Database 26ai Free 23.26.4.0.0, container `oracle-rm` |
| MongoDB | 8.0.13 (cluster bersama, hanya database `rm_qx_*`) |
| Node.js aplikasi | build `server/dist` dari kode cabang ini |

## Hasil `x.ts` per arah

Kasus: 1 snapshot (+ validasi full), 2 CDC (sisip/ubah/hapus, ganti kunci, LOB 30–60 ribu karakter, FK, tukar nilai unik), 3 jeda-lanjut, 4 koneksi diputus 4× lewat proxy TCP, 5 aplikasi dimatikan paksa (SIGKILL), 6 baris gagal lalu coba ulang tanpa menimpa perubahan lebih baru, 7 selesai dan skrip "Siap pindah" (identity, unik, FK), 8 sumber = target ditolak.

L = LOLOS, **G** = GAGAL, i = INFO.

| Arah | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | Jumlah | Berkas |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| sql-pg | L | L | L | L | L | L | L | L | 8 L | `tahap1-sqlserver-ulang.txt` |
| pg-sql | L | L | L | L | L | L | L | L | 8 L | `tahap1-sqlserver.txt` |
| sql-my | L | L | L | L | L | L | L | L | 8 L | `tahap1-sqlserver-ulang.txt` |
| my-sql | L | L | L | L | L | L | L | L | 8 L | `tahap1-sqlserver.txt` |
| sql-mg | L | L | L | L | L | i | i | L | 6 L, 2 i | `tahap1-sqlserver-ulang.txt` |
| mg-sql | L | L | L | **G** | **G**¹ | **G**¹ | L | L | 5 L, 3 G | `tahap1-sqlserver-ulang.txt` |
| sql-sql | L | L | L | L | L | L | L | L | 8 L | `tahap1-sqlserver-ulang.txt` |
| ora-pg | L | L | L | L | L | L | L | L | 8 L | `tahap2-oracle.txt` |
| pg-ora | L | L | L | L | L | L | L | L | 8 L | `tahap2-oracle-ulang.txt` |
| ora-my | L | L | L | **G** | **G**¹ | **G**¹ | L | L | 5 L, 3 G | `tahap2-oracle-ulang.txt` |
| my-ora | L | L | L | L | L | L | L | L | 8 L | `tahap2-oracle-ulang.txt` |
| ora-mg | L | L | L | L | L | i | i | L | 6 L, 2 i | `tahap2-oracle-ulang.txt` |
| mg-ora | L | L | L | L | L | L | L | L | 8 L | `tahap2-oracle-mg-ora-ulang.txt` |
| ora-ora | L | L | L | L | L | L | L | L | 8 L | `tahap2-oracle-ulang.txt` |
| mg-pg | L | L | L | L | L | L | L | L | 8 L | `tahap3-mongodb.txt` |
| pg-mg | L | L | L | L | L | i | i | L | 6 L, 2 i | `tahap3-mongodb.txt` |
| my-mg | L | L | L | L | L | i | i | L | 6 L, 2 i | `tahap3-mongodb.txt` |
| mg-my | L | L | L | L | L | L | L | L | 8 L | `tahap3-mongodb.txt` |
| mg-mg | L | L | L | L² | L | i | i | L | 6 L, 2 i | `tahap3-mongodb.txt` |
| sql-ora | L | L | L | L | L | L | L | L | 8 L | `tahap4-oracle-sqlserver.txt` |
| ora-sql | L | L | L | L | L | L | L | L | 8 L | `tahap4-oracle-sqlserver.txt` |

Arah pg-sql, my-sql, dan ora-pg hanya dijalankan sekali (perbaikan skrip sesudahnya tidak menyentuh arah itu). Run pertama yang terhenti karena kesalahan skrip tetap ada di berkasnya masing-masing (lihat "Perubahan pada `x.ts`").

¹ Gagal hanya karena selisih yang sama dari kasus 4 masih ada: mg-sql sumber 7703 / target 7403 baris (selisih tetap 300); ora-my 7703 / 7103 (selisih tetap 602 + 2 perubahan). Mekanisme kasus 6 sendiri bekerja: 4 baris gagal tercatat lalu dicoba ulang.
² mg-mg tidak lewat proxy (kedua sisi MongoDB, tanpa host/port tunggal), jadi tidak ada soket yang diputus; skrip menerima itu sebagai lolos.

## Temuan

### A1 (aplikasi, data hilang diam-diam): perubahan yang sedang ditulis saat koneksi diputus tidak diulang

Terjadi di **mg-sql** (dua kali dari dua run) dan **ora-my** (satu run). Tidak terjadi di arah lain dengan kasus yang sama (termasuk mg-ora dua kali, sql-ora, ora-sql), jadi bergantung pada saat pemutusan.

```
GAGAL mg-sql:4-koneksi-diputus (1216s): 4 soket diputus; proses hidup; status=running openErrors=0;
  t: sumber 6203 target 5903; hanya di sumber 300 (["20000","baris 20000",null,"20000.25",…]); hanya di target 0 ()
GAGAL ora-my:4-koneksi-diputus (1217s): 12 soket diputus; proses hidup; status=running openErrors=0;
  t: sumber 6203 target 5603; hanya di sumber 602 (["20000","baris 20000",…]); hanya di target 2 (["30","baris 30",…])
```

- mg-sql: 300 sisipan dari batch pertama (id 20000–20299) tidak pernah sampai ke SQL Server. ora-my: 600 sisipan (dua batch 300 baris, id 20000–20599) dan 2 perubahan tidak pernah sampai ke MySQL; id 30 masih bernilai lama di target, dan perubahan kedua sesuai urutan skrip adalah id 31.
- Ditunggu 20 menit (dan 40 menit lagi di kasus 5): selisihnya tetap. Job `running`, **0 baris gagal**, tidak ada peringatan. Validasi otomatis tidak dijalankan pada kasus ini, jadi tidak ada yang memberi tanda.
- Log job (`hasil/mg-sql-4-koneksi-diputus-log-job.txt`, `hasil/ora-my-4-koneksi-diputus-log-job.txt`): setelah "socket hang up" / "NJS-500" / "Connection lost", job mencoba lagi "dari checkpoint terakhir", tetapi checkpoint itu sudah melewati perubahan yang tulisannya gagal. ora-my: checkpoint saat jeda SCN 25416781; setelah putus pertama dilanjutkan dari SCN 25416941, setelah putus kedua dari SCN 25417055. mg-sql: dilanjutkan dari resume token `11:03:09Z #2`, sesudah waktu sisip batch yang hilang (jam sumber tertinggal 43 dtk, dikoreksi aplikasi).
- **Dugaan penyebab (aplikasi):** checkpoint CDC disimpan untuk perubahan yang sudah dibaca dari sumber sebelum tulisannya ke target selesai. Bila koneksi putus di antara keduanya, percobaan ulang mulai dari checkpoint baru dan perubahan di antaranya tidak pernah ditulis. Satu kemungkinan lain: tulisan dianggap berhasil padahal transaksi target tidak commit. Kedua dugaan perlu dicek di kode (tidak diubah di uji ini).
- Bukan salah skrip: sumber dibaca ulang langsung dengan driver masing-masing dan berisi baris itu; target dibaca dengan cara yang sama dan tidak berisi baris itu.

### A2 (aplikasi/dokumentasi): batas `max text repl size` SQL Server tidak disebut

Penyiapan sql-* pertama gagal: `Length of LOB data (200000) to be replicated exceeds configured maximum 65536`. SQL Server menolak penulisan LOB lebih dari 65.536 byte (bawaan) ke tabel ber-CDC. Batas ini dipegang DBA sumber, bukan Portage, tetapi tanpa diubah aplikasi sumber tidak bisa menulis nilai `nvarchar(max)`/`varbinary(max)` besar setelah CDC diaktifkan. README dan pemeriksaan prasyarat SQL Server tidak menyebutnya. Di uji ini batasnya diangkat (`-1`) di instance uji oleh skrip (perubahan 1 di bawah).

### A3 (aplikasi, kecil): pesan log hilang Oracle mentah

Lihat bagian ketahanan: saat arsip redo yang dibutuhkan sudah hilang, job Oracle berhenti dengan `ORA-01284 … cannot be opened` tanpa penjelasan dan saran, berbeda dengan SQL Server yang memberi pesan lengkap. Tidak ada data yang salah.

## Perubahan pada `x.ts`

Semua kesalahan skrip; masing-masing satu commit. Tidak ada pembanding yang dilonggarkan, kasus yang dihapus, atau pengecualian yang ditambah.

| Commit | Gejala | Sebab dan perbaikan |
| --- | --- | --- |
| 724f232 | penyiapan sql-pg/sql-my/sql-mg: `Length of LOB data (200000) … exceeds configured maximum 65536` | baris uji 100.000 karakter di tabel ber-CDC melewati `max text repl size`; skrip mengatur `-1` di instance uji sebelum membuat database sumber (lihat A2) |
| 0a203f6 | mg-sql:2-cdc `Performing an update on the path '_id' would modify the immutable field '_id'` | ganti kunci di sumber MongoDB memakai `$set` pada `_id`; padanannya: dokumen yang sama dengan `_id` baru, lalu dokumen lama dihapus |
| 479e3c7 | mg-sql:4 `KASUS TIMEOUT` setelah 900 dtk tanpa bukti | `converge()` diskalakan `TEST_SLOW_FACTOR=4` (1200 dtk) tetapi batas kasus tetap 900 dtk; batas kasus kini diskalakan juga, supaya selisih data dilaporkan |
| 2570f53 | pg-ora:1 `ORA-22849: Type BLOB is not supported` (validasi aplikasi lolos) | aplikasi membuat kolom biner Oracle sebagai BLOB; skrip membaca dengan `RAWTOHEX` yang hanya untuk RAW. Kini `RAWTOHEX(DBMS_LOB.SUBSTR(TO_BLOB(kolom), 2000, 1))` |
| 0f01492 | mg-ora:6 `ORA-22848: cannot use CLOB type as comparison key` | dari MongoDB kolom `name` menjadi CLOB di Oracle; CHECK `<> 'TOLAK'` tidak berlaku untuk CLOB. Untuk Oracle dipakai `NOT LIKE 'TOLAK'` (tanpa wildcard, kondisi sama) |

Run yang terhenti karena kesalahan di atas dihentikan (berdasarkan PID) dan arah yang terdampak dijalankan ulang dengan skrip yang sudah diperbaiki: `tahap1-sqlserver-ulang.txt` (sql-pg, sql-my, sql-mg, mg-sql, sql-sql), `tahap2-oracle-ulang.txt` (pg-ora sampai ora-ora), `tahap2-oracle-mg-ora-ulang.txt` (mg-ora). Run pertama tetap ada di `tahap1-sqlserver.txt` dan `tahap2-oracle.txt`.

## Tes dan matriks

| Uji | Hasil | Berkas |
| --- | --- | --- |
| Tahap 1: `sqlserver-cdc`, `sqlserver-pool`, `sqlserver` + unit | 34 berkas, 267 tes lolos | `hasil/tahap1-tes.txt` |
| Tahap 2: `oracle.test.ts` | 3/3 lolos | `hasil/tahap2-tes.txt` |
| Tahap 3: `mongo-cdc-bulk.test.ts` | 5/5 lolos | `hasil/tahap3-tes.txt` |
| Matriks tahap 1 (7 arah SQL Server) | 7/7 LOLOS PENUH | `hasil/matriks/`, `hasil/matriks-ringkas.txt` |
| Matriks tahap 2 (7 arah Oracle) | 7/7 LOLOS PENUH | sama |
| Matriks tahap 3 (5 arah MongoDB) | 5/5 LOLOS PENUH | sama |
| Matriks tahap 4 (sql-ora, ora-sql) | 2/2 LOLOS PENUH | sama |
| Ketahanan sql-ora, semua skenario (2695 dtk) | 29 LOLOS, 3 TERTANGANI, 1 LEWAT | `hasil/ketahanan/` |
| Ketahanan ora-sql, semua skenario (1584 dtk) | 30 LOLOS, 3 TERTANGANI | `hasil/ketahanan/` |

TERTANGANI = gangguan yang memang membuat replikasi tidak bisa lanjut, dan aplikasi berhenti atau menandainya dengan pesan:

- `target_kolom_dihapus`: sql-ora `ORA-00904: "NOTE": invalid identifier`, ora-sql `Invalid column name 'note'`. Replikasi berhenti dan ditandai.
- `target_tabel_dihapus`: kedua arah "Tabel/koleksi target … dihapus atau dibuat ulang di luar aplikasi saat CDC berjalan … pilih \"Ulangi snapshot\"".
- `log_hilang_saat_jeda`: sql-ora pesan jelas ("Perubahan tabel dbo.kt_items sejak … sudah dihapus job cleanup CDC SQL Server …"); ora-sql hanya pesan mentah `ORA-01284: file /opt/oracle/oradata/FREE/arch/1_319_….dbf cannot be opened`. Job berhenti dengan benar, tetapi untuk Oracle pesannya tidak menjelaskan bahwa arsip log sudah hilang dan snapshot ulang diperlukan (catatan kecil, A3).

LEWAT (sql-ora `ddl_ganti_nama_kolom`): SQL Server sendiri menolak `sp_rename` kolom pada tabel ber-CDC (Msg 4928), jadi skenario tidak bisa dibuat.

Matriks tidak memutus koneksi di tengah CDC, dan ketahanan memutus koneksi di saat yang berbeda dari `x.ts` kasus 4, jadi temuan A1 tidak muncul di kedua alat itu.

## Lingkungan dan memori

| Saat | Memori tersedia (`free -h`) | Container uji |
| --- | --- | --- |
| Sebelum tahap 1 | 3,8 GiB | SQL Server |
| Sebelum tahap 2 | 3,2 GiB | Oracle |
| Sebelum tahap 3 | 4,9 GiB | tidak ada |
| Tahap 4, keduanya hidup | 2,3 GiB saat mulai; terendah 1,8 GiB (80 pemeriksaan per menit) | SQL Server + Oracle |

Tahap 4 dijalankan karena tidak ada job produksi aktif (6 dibatalkan, 1 selesai). Penjaga memeriksa memori dan health produksi tiap menit (batas: < 300 MiB atau health ≠ 200 → container uji dimatikan); tidak pernah terpicu. Tidak ada OOM.

## Yang tidak dijalankan

- `npm ci`: tidak perlu (lockfile sama dengan yang terpasang).
- Tidak ada arah atau kasus yang dilewati selain INFO bawaan skrip untuk target MongoDB (kasus 6 tidak berlaku, kasus 7 hanya mencatat skrip MongoDB).

## Bersih-bersih

- `x.ts`, matriks, dan ketahanan menghapus objeknya sendiri; setelah uji dicek tidak ada sisa `st_qx_*`/`rm_qx_*` (PostgreSQL, MySQL, SQL Server), schema `RM_QX_*` (Oracle), maupun database `rm_*`/`st_*`/`mx_*` di cluster MongoDB.
- Database metadata uji `st_qa_bukti_meta` dihapus; unit sementara `rm-api-uji` (:4100) dihentikan.
- Enam slot replikasi lama yang tidak aktif (`rm_slot_1..4_*`) di database `rm_qa_*` dari tahap QA sebelumnya dihapus. Slot itu bukan milik job produksi (id job produksi berbentuk UUID) dan menahan WAL hingga 1,3 GB. Database `rm_qa_*`/`st_*` lama dan login SQL Server `rm_qa_bn_msw` dari tahap sebelumnya dibiarkan.
- Container kembali ke keadaan sebelum tugas: `sqlserver-rm` hidup, `oracle-rm` mati. Produksi (`rm-api`, `rm-web`) aktif dan health 200, tidak di-restart.
