# Laporan QA independen: kesiapan production

> **26 Desember 2026, `main` 721b107: A1 terpasang; LAYAK UNTUK PEMAKAIAN BERTAHAP (syarat di bawah tetap berlaku).**
> A1 (perubahan CDC hilang tanpa tanda saat penulisan ke target putus) ada di dbb83a6, versi yang dinyatakan layak pada
> 25 Desember; keputusan itu keliru dan sempat ditarik. Bukti ulang: `laporan/uji-3db/ULANG-A1.md` (mg-sql dan ora-my
> masing-masing 3 run 8/8). Masih terbuka: (1) kolom MongoDB bertipe campuran disimpan sebagai teks JSON di SQL Server
> (teks ikut berkutip): periksa tipe kolom di pemetaan; belum diuji apakah memilih tipe teks menyelesaikannya;
> (2) `max text repl size` SQL Server belum disebut di README; (3) pesan log arsip hilang di Oracle masih mentah;
> (4) skenario `target_bentrok_unik` gagal untuk target SQL Server karena sintaks skripnya, jadi belum teruji.
> Belum ada migrasi production sungguhan.

Tanggal 24 Desember 2026, kode `main` 52a1695. Dijalankan di sandbox terpisah dari VM: PostgreSQL 16.15, MySQL 8.0.46, Node 22, 2 CPU, RAM 7 GB. Skrip: `server/qa/*.ts` (`cd server && npx tsx qa/<berkas>.ts`, pilih kasus dengan `ONLY=<id>`).

## Keputusan (25 Desember 2026, `main` dbb83a6): LAYAK UNTUK PEMAKAIAN BERTAHAP

Peninjau menguji ulang di sandbox terpisah. Semua temuan kritis (Q1–Q5) dan tinggi (Q6–Q12) tertutup untuk PostgreSQL dan MySQL. Keputusan 24 Desember ("belum layak", `main` 52a1695) diganti.

**Syarat:** mulai dari satu migrasi yang tidak kritis; cadangkan target; jalankan validasi **full** dan pastikan 0 baris gagal; periksa dan jalankan skrip "Siap pindah"; simpan database lama sampai aplikasi terbukti jalan.

**Batas bukti peninjau:** MongoDB, Oracle, dan SQL Server hanya dibuktikan di VM, tidak diuji ulang oleh peninjau. Oracle ↔ SQL Server belum diuji ulang sejak perbaikan. Belum ada job production sungguhan. Uji beban besar dan 2PC tidak diulang.

| Uji ulang peninjau | Hasil |
|---|---|
| Typecheck, lint, tes unit | bersih, 254/254 |
| Integrasi tanpa Oracle, SQL Server, MongoDB | 161 lolos, 15 dilewati, 1 gagal (`mysql-rowsize`, asumsi tes tentang server MySQL; gagal juga pada 24 Desember) |
| Skrip `server/qa` a–k | sama dengan laporan VM; A1, A2, A3, E6, H1, H2 "GAGAL" karena skrip mengharapkan perilaku lama atau gagal menyiapkan data |
| `g2.ts` koneksi hilang diam-diam | pulih sendiri: 144, 146, dan 65 detik; proses tidak mati |
| `r2.ts` kasus baru: skrip "Siap pindah" dijalankan sungguhan (4 arah), cascade berantai dan ke diri sendiri, sumber sama lewat `localhost`, ATTACH/subpartisi/pindah partisi, coba ulang 300 baris sambil CDC berjalan, 11 koneksi diputus saat snapshot, jalan ulang dengan constraint terpasang | semua lolos |

Catatan:
- Pada satu putaran suite yang terpotong, dua tes `monitoring.test.ts` gagal. Setelah itu berkasnya lolos 6/6 dua kali dan lolos di putaran penuh. Dugaan: tes pertama menganggap decode berlangsung lebih dari 12 detik, dan sisa datanya menggagalkan tes berikutnya.
- MySQL `TINYINT(1)` berisi selain 0/1 masuk Baris gagal (R8). Ini terdokumentasi dan terlihat di UI; pilih `int16` di pemetaan bila kolomnya berisi angka.

## Cakupan

Diuji: PostgreSQL dan MySQL (sumber dan target), API, halaman utama UI di 1440 dan 390.
**Tidak diuji di sini:** MongoDB, Oracle, SQL Server (tidak tersedia di sandbox), beban besar, notifikasi keluar, 2PC, upgrade versi. Temuan yang akarnya di kode bersama (Q1, Q5, Q12, Q14, Q15) kemungkinan berlaku untuk kelima database; belum dibuktikan.

Suite integrasi lama (tanpa Oracle, SQL Server, MongoDB): 109 dari 110 lolos. Yang gagal, `mysql-rowsize.test.ts` "wide table cannot be created with the per-column types alone", menguji asumsi tentang server MySQL, bukan hasil migrasi; penyebabnya di sandbox belum diperiksa.

## Temuan

### Kritis

| No | Temuan | Bukti | Uji | Status |
|---|---|---|---|---|
| Q1 | **Sumber = target menghapus data sumber.** Koneksi yang sama (atau dua koneksi ke database yang sama) dengan aksi `truncate` atau `recreate` diterima tanpa peringatan. | Baris sumber 100 → 0 (PostgreSQL), 3 → 0 (MySQL); job "Selesai" | C7, H2 | Diperbaiki (216585d). Tes: qa-same-table, qa-identity, unit same-table. C7/H2 kini ditolak 400 |
| Q2 | **CDC tabel partisi PostgreSQL hilang diam-diam.** Publication dibuat tanpa `publish_via_partition_root`; perubahan datang atas nama partisi dan dibuang. | 10 update, 1 insert, 1 delete tidak sampai; status "Berjalan", lag 0, prasyarat hijau, 0 baris gagal | A4, B1 | Diperbaiki (5e5bed1). Tes: qa-partitions. A4, B1 LOLOS |
| Q3 | **MySQL `ON DELETE CASCADE` / `SET NULL` tidak ikut.** MySQL tidak menulis perubahan cascade tabel anak ke binlog. Tidak ada peringatan di prasyarat, log, atau dokumentasi. | Anak terhapus di sumber, tetap ada di target; lag dan baris gagal 0 | B3 | Diperbaiki (f30c18d). Tes: qa-mysql-cascade. B3 LOLOS |
| Q4 | **Putusnya satu koneksi ke target PostgreSQL mematikan seluruh proses API.** Klien yang sedang dipinjam dari pool tidak punya penangan `error` (`connectors/postgres/connector.ts` `write`, `swapShadow`). Restart atau failover target cukup untuk memicunya; semua job lain ikut mati. Di VM tersamar oleh `Restart=always`. | `pg_terminate_backend` 1 kali → proses mati (57P01); koneksi hilang → mati (ETIMEDOUT). Target MySQL aman. Pola kode yang sama ada di `db/pool.ts` `withTransaction` (belum dibuktikan) | i.ts, g2.ts | Diperbaiki (13e32b3). Tes: qa-connection-loss. i.ts: diputus 4×, proses hidup, data sama |
| Q5 | **"Coba ulang baris gagal" menimpa data baru dengan data lama** dan menghidupkan kembali baris yang sudah dihapus. Payload lama diterapkan tanpa memeriksa perubahan sesudahnya. | Sumber id 1 = 2, target jadi 77777; id 90001 sudah dihapus di sumber, muncul lagi di target; laporan "2 berhasil" | E5 | Diperbaiki (0edb0e4). Tes: qa-retry-current. E5 LOLOS |

### Tinggi

| No | Temuan | Bukti | Uji | Status |
|---|---|---|---|---|
| Q6 | PostgreSQL: mengubah primary key pada baris dengan teks panjang (TOAST) membuat teks itu NULL di target; bila kolom NOT NULL, baris masuk Baris gagal dan baris lama tertinggal. | 5 dari 5 baris kehilangan teks 96 KB, 0 baris gagal | E1, H3 | Diperbaiki (604ff1d). Tes: qa-toast-key. E1, H3 LOLOS |
| Q7 | PostgreSQL: kolom `GENERATED … STORED` menjadi NULL di target setelah INSERT/UPDATE lewat CDC (snapshot benar). | nilai 2 → NULL (sumber 14) | B2 | Diperbaiki (8212d4b). Tes: qa-generated. Kolom generated di B2 sama |
| Q8 | MySQL: kolom spasial (`POINT`, dll.) disimpan sebagai teks `[object Object]`. **Validasi full: lolos.** | koordinat hilang | F1, H1 | Diperbaiki (411c78a): disalin sebagai teks EWKT, bukan tipe spasial. Tes: qa-spatial, unit mysql-spatial |
| Q9 | Angka besar di JSON berubah: dibulatkan (PostgreSQL) atau menjadi teks (MySQL). **Validasi full: lolos**, karena validator memakai pembacaan yang sama. | 1.500 dari 3.000 baris rusak; 12345678901234567890 → 12345678901234567000 | C1, H1 | Diperbaiki (b96987d). Tes: qa-json-numbers, unit json-lossless |
| Q10 | PostgreSQL → MySQL: kunci teks yang hanya beda huruf besar/kecil atau aksen saling menimpa karena kolasi bawaan target. Job "Selesai", 0 baris gagal. Validasi count (aktif bawaan) menangkapnya. | 3.674 baris → 2.027 | C3 | Diperbaiki (b79fd94). Tes: qa-key-collation. C3 4 arah LOLOS |
| Q11 | **Target belum siap dipakai aplikasi setelah pindah.** Sequence/AUTO_INCREMENT, nilai default, indeks, unik, foreign key, dan check tidak dibuat, dan ini tidak disebut di UI maupun dokumentasi. Bila tabel dibuat manual lebih dulu, sequence tidak dimajukan. | insert pertama gagal: "null value in column id", "Field 'id' doesn't have a default value", "duplicate key" | A1, A2, E7 | Diperbaiki (3cb0fff, 18f1033): tab "Siap pindah" berisi skrip SQL; sequence tabel target yang dibuat lebih dulu dimajukan otomatis. Tes: qa-cutover, unit cutover, qa-target-sequence. E7 LOLOS; A1/A2 tetap GAGAL karena skripnya tidak menjalankan skrip "Siap pindah" |
| Q12 | Koneksi yang hilang diam-diam (state NAT/firewall lenyap) lama pulih. Keepalive aktif tetapi memakai jeda bawaan kernel (2 jam). Sumber/target PostgreSQL: 16 menit belum pulih. Sumber MySQL hanya mendengar, jadi menunggu keepalive. Status "macet" muncul di log setelah 1 menit, tetapi tidak menyambung ulang. | g2.ts, uji 18 menit | E2, E3 | Diperbaiki (eae9359). Tes: qa-dead-connection, unit write-watchdog. g2: gs 143 dtk, gt 147 dtk, gy 65 dtk |

### Sedang

| No | Temuan | Uji | Status |
|---|---|---|---|
| Q13 | Validasi full pada tabel berfilter tidak menghitung baris yatim di target: baris tambahan dan baris yang seharusnya tersaring tetap "lolos". | C2 | Diperbaiki (56e94d5). Tes: qa-validation. C2 LOLOS |
| Q14 | Validasi sample hanya memeriksa 1.000 baris pertama menurut kunci; 7 dari 7 kerusakan di baris 2.500 tidak terdeteksi. UI memakai sample sebagai bawaan. | C1 | Diperbaiki (56e94d5): sampel acak di seluruh kunci. Tes: qa-validation. C1: 5 dari 7 kerusakan satu baris tertangkap sampel (sebelumnya 0); sifatnya peluang |
| Q15 | Dua job menulis ke tabel target yang sama tanpa peringatan; 50 dari 100 baris tertimpa. | D9 | Diperbaiki (c8a1bbe): peringatan saat membuat job dan di log. Tes: qa-fk-order. D9 kini memperingatkan (baris tetap tertimpa bila job tetap dijalankan) |
| Q16 | Tabel anak disalin sebelum induk bila target punya foreign key: 3.000 dari 3.000 baris anak masuk Baris gagal, job "Selesai". | E8 | Diperbaiki (c8a1bbe). Tes: qa-fk-order, unit fk-order. E8 LOLOS |
| Q17 | Izin tulis target dicabut: seluruh 5.000 baris masuk Baris gagal, job tetap "Berjalan". Tidak ada data hilang; coba ulang memulihkan semuanya. Sebaiknya job berhenti. | D3, E6 | Diperbaiki (c8a1bbe): job berhenti dengan pesan "Izin ditolak", 0 baris gagal. Tes: qa-permission. D3 LOLOS; E6 tetap GAGAL karena skripnya mengharapkan perilaku lama (baris gagal lalu coba ulang) |
| Q18 | Satu nilai `timestamp` sebelum Masehi menggagalkan snapshot seluruh tabel dan job, sedangkan nilai buruk lain hanya masuk Baris gagal. | B2 | Diperbaiki (d711421). Tes: qa-types-rendah, unit bc-dates |
| Q19 | Menjalankan ulang snapshot mengosongkan target lebih dulu: pembaca sempat melihat 0 dari 300.000 baris. | K2 | Diperbaiki (1b47555). Tes: qa-rerun-inplace. K2: minimum 300.000 dari 300.000 |
| Q20 | Job "Selesai" dan 100% walau ada baris gagal; teksnya menyebut selisih itu karena "perkiraan statistik". | UI | Diperbaiki (3acca0d). Tes: unit job-status-text |

### Rendah

| Temuan | Uji | Status |
|---|---|---|
| Nama koneksi berisi karakter NUL → 500, bukan 400 (1 dari 229 permintaan tidak wajar) | F3 | Diperbaiki (d711421): 400 sebelum rute berjalan. Tes: qa-types-rendah. F3: 229 permintaan, 0 respons 5xx |
| `timetz` kehilangan zona | B2, A5 | Diperbaiki (d711421) untuk PostgreSQL → PostgreSQL. Tes: qa-types-rendah |
| Tanggal nol MySQL menjadi NULL tanpa catatan | F1 | Diperbaiki (d711421): tetap NULL, kini diperingatkan di log job per kolom. Tes: qa-types-rendah |
| `NaN`/`Infinity` numeric dan tanggal sebelum Masehi masuk Baris gagal walau target bisa menyimpannya | B2 | Diperbaiki (d711421); target yang memang tidak bisa (MySQL) menolak baris itu saja. Tes: qa-types-rendah, unit bc-dates, unit canonical |
| JSON skalar teks MySQL masuk Baris gagal | F1 | Diperbaiki (d711421). Tes: qa-types-rendah |
| Pertukaran nilai unik lewat constraint deferrable masuk Baris gagal | F2 | Diperbaiki (d711421). Tes: qa-types-rendah. F2 (PostgreSQL dan MySQL) LOLOS |

## Yang terbukti kuat

- Worker dibekukan (SIGSTOP), diambil alih worker lain, lalu hidup lagi: tidak ada baris ganda atau hilang, termasuk tabel tanpa primary key (D1).
- Berhenti rapi di tengah snapshot 200 ribu baris, sumber diubah, lalu dilanjutkan: data sama (D8).
- Koneksi database metadata diputus 15 detik saat CDC: data sama; job berstatus gagal dan perlu dilanjutkan manual bila tidak pulih sendiri (D2). Metadata hilang diam-diam: data sama, API sempat tidak menjawab lebih dari 30 detik.
- 58 aksi start/jeda/lanjut bersamaan: tanpa 5xx, satu slot, data sama (D6).
- Kunci teks 2.027–3.674 variasi, kunci uuid, desimal, bytea, float, gabungan, dan kolom NULL: sama (C3, C4). Tabel tanpa kunci dengan duplikat: sama (C5). Filter saat CDC: sama (C2).
- Validasi full menangkap 7 dari 7 kerusakan sengaja, sampai selisih 1 mikrodetik (C1).
- Transaksi batal, savepoint, tukar kunci; baris 60 MB; jadwal dan dependensi; hapus objek yang masih dipakai ditolak.
- 11 halaman × 2 lebar layar: tanpa galat dan tanpa tata letak meluber.

## Perbaikan dan bukti ulang (tahap 1–4, 24–25 Desember 2026)

Perbaikan ada di cabang `qa/kritis` (Q1–Q5), `qa/tinggi` (Q6–Q12), `qa/sedang` (Q13–Q20, Rendah), `qa/bukti` (temuan tahap 4 dan laporan ini; di-merge lewat PR #47), dan `qa/bentuk-nilai` (T5). **Keputusan di atas tidak diubah**: perbaikan belum terbukti pada job produksi sungguhan, dan masih ada butir terbuka di bawah.

Bukti ulang dijalankan di VM (bukan sandbox), pada instance uji terpisah (API :4100, database metadata `st_qa_bukti_meta`). Produksi (:4000/:3000) tidak disentuh. Oracle dan SQL Server tidak dinyalakan bersamaan: fase A dengan SQL Server, fase B dengan Oracle.

| Uji | Kode | Hasil | Berkas |
|---|---|---|---|
| Suite penuh (unit + integrasi), fase A | cfa1618 | 75 berkas lolos, 1 dilewati (Oracle); 418 tes lolos, 4 dilewati, 0 gagal | log tidak di-commit |
| Tes Oracle (oracle, qa-identity, qa-target-sequence, unit oracle-*), fase B | 7c8ae5b + 7a28a65 | 24 lolos, 2 dilewati; 1 gagal di pembersihan tes qa-identity (ORA-01940), diperbaiki di 7a28a65, lalu 2/2 lolos | — |
| Matriks 16 arah tanpa Oracle (fase A) | cfa1618 | 16/16 LOLOS PENUH | `hasil/matriks/*.json` |
| Matriks 7 arah Oracle (fase B) | 7c8ae5b | 7/7 LOLOS PENUH | `hasil/matriks/*.json` |
| Matriks sql-ora, ora-sql | — | **Tidak dijalankan**: kedua arah butuh Oracle dan SQL Server hidup bersamaan, dan itu dilarang di VM ini (RAM) | — |
| Ketahanan my-pg / pg-my / pg-pg / mg-pg / sql-pg (semua skenario, dijalankan sendirian) | cfa1618 | 30 LOLOS + 3 TERTANGANI / 29 + 4 / 29 + 4 / 28 + 2 + 3 LEWAT / 29 + 3 + 1 LEWAT; **0 GAGAL** | `hasil/ketahanan/*.json` |
| Ketahanan ora-pg | 7c8ae5b | 30 LOLOS + 3 TERTANGANI, **0 GAGAL** | `hasil/ketahanan/ora-pg.json` |
| Skrip `server/qa` (a, b, c, d, e, f, h, i, k, g2) | 1fef29a–18f1033 | lihat di bawah | `hasil/skrip/hasil-akhir.txt`, `hasil-akhir-e-ulang.txt` |

TERTANGANI = data tidak bisa direplikasi, tetapi job menandainya jelas (kolom/tabel target dihapus, slot/binlog/retensi CDC hilang, tabel tanpa PK tanpa REPLICA IDENTITY FULL). LEWAT = tidak boleh disimulasikan di VM ini (user/oplog cluster MongoDB bersama, `sp_rename` pada tabel ber-CDC SQL Server, koleksi MongoDB selalu punya `_id`).

Skrip `server/qa` yang masih GAGAL, dan alasannya:

- **A1, A2** (cutover): skrip menulis ke target mentah tanpa menjalankan skrip "Siap pindah" (Q11). Bukti perbaikan: qa-cutover.
- **A3**: skripnya sendiri gagal saat menyiapkan data ("Cannot delete or update a parent row"), sama seperti di run awal. Bukti Q3 ada di B3 (LOLOS).
- **A5, B2** (tipe satu-satu): di run tahap 4 tidak ada baris gagal, tetapi masih ada perbedaan bentuk (lihat T5). Setelah perbaikan T5, keduanya **LOLOS** (25 Desember 2026, cabang `qa/bentuk-nilai`).
- **E6**: skrip mengharapkan 5.000 baris gagal lalu coba ulang. Kini job berhenti dengan 0 baris gagal (Q17) dan skrip tidak melanjutkannya. Bukti: qa-permission (berhenti, dilanjutkan, data sama).
- **H1**: syarat lolos skrip adalah "validasi tidak boleh lolos". Data kini benar (POINT sebagai EWKT, angka JSON utuh), jadi validasi lolos.
- **H2**: skrip mengharapkan job sumber = target bisa dibuat. Kini ditolak 400 (Q1).

Kasus lain yang LOLOS di run akhir: A4, B1, B3, C1–C7, D1–D8 (D9 memperingatkan), E1–E5, E7, E8, F2–F5 (F1 informatif), H3, i.ts, K1, K2, g2 (gs, gt, gy pulih).

### Temuan baru di tahap 4 dan sesudahnya (semua sudah diperbaiki)

| No | Temuan | Status |
|---|---|---|
| T1 | Pemeriksaan backlog CDC yang masih berjalan saat job berakhir membuka pool baru setelah konektor ditutup. Sesinya tertinggal di SQL Server (ketahanan sql-pg `transaksi_terbuka`: GAGAL, sebelumnya LOLOS). | Diperbaiki (1fef29a): kelima konektor menolak membuka pool setelah `close()`. Tes: unit connector-closed. Skenario diulang 2×: LOLOS |
| T2 | Kueri metadata yang jawabannya hilang (blackhole) membuat tick penjadwal menunggu selamanya. Tidak ada slot dibagi lagi, dan semua job berikutnya "Antre" (qa/e.ts setelah E4). | Diperbaiki (e70e4dd): `query_timeout` pool metadata (`RM_META_QUERY_TIMEOUT_MS`, bawaan 120 dtk); pernyataan panjang memakai `longQuery()`. Tes: qa-meta-timeout (tanpa perbaikan, tes menggantung) |
| T3 | Sequence tabel target yang dibuat lebih dulu tidak maju (E7, bagian dari Q11). | Diperbaiki (18f1033): PostgreSQL dan Oracle dimajukan otomatis; MySQL dan SQL Server memajukannya sendiri. Tes: qa-target-sequence (PostgreSQL, SQL Server, Oracle) |
| T4 | Regresi dari T1: penulisan yang bersamaan dengan pembersihan job masuk Baris gagal (1.000 baris hilang setelah dilanjutkan; monitoring.test.ts). | Diperbaiki (cfa1618): dianggap gangguan sementara. Tes: unit connector-closed, monitoring 6/6 |
| T5 | Bentuk nilai PostgreSQL → PostgreSQL berubah tanpa baris gagal (B2/A5): jsonb `null` → SQL NULL, `numeric` 1.50 → 1.5, float `-0` → 0, `inet` `::1/128` → `::1`, `char(5)` → `varchar(5)` berisi spasi, `json` → `jsonb` (kunci ganda digabung). JSON `null` dan `-0` juga hilang ke MySQL, SQL Server, dan Oracle. | Diperbaiki (cabang `qa/bentuk-nilai`): penanda JSON null, skala desimal dipertahankan, `-0` dikirim sebagai teks, tipe bawaan PostgreSQL yang tidak punya padanan kanonik dibuat sama di target. Tes: qa-bentuk-nilai, unit bentuk-nilai. A5 dan B2 LOLOS; suite penuh 0 gagal; matriks 23/23 LOLOS PENUH |

### Belum selesai

- Matriks **sql-ora** dan **ora-sql** tidak dijalankan (lihat di atas).
- Q14: sampel acak bersifat peluang. Kerusakan satu baris bisa lolos dari validasi sample; validasi **full** tetap disarankan setelah migrasi.
- Q8: kolom spasial MySQL disalin sebagai teks EWKT, bukan tipe spasial target.
- Perbaikan tahap 1–4 sudah di-merge (PR #47) dan dipasang di produksi pada 25 Desember 2026 (`laporan/deploy-qa/`). Saat pemasangan tidak ada job aktif, jadi perubahan perilaku CDC belum terlihat pada job produksi sungguhan.
