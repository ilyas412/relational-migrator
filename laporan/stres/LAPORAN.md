# Laporan uji stres migrator

Tanggal uji: 3–4 Desember 2026 (arah Mongo untuk T2–T8 diuji 4 Desember pukul 06:20–08:50) · commit aplikasi `98275cc` (main) · skrip `server/scripts/stress.ts` · hasil mentah (disensor) di `laporan/stres/hasil/`.


Uji beban besar arah Oracle (ora-pg, pg-ora, ora-my, my-ora; 17 Desember 2026, cabang `fase2/oracle`) dilaporkan di `laporan/oracle/LAPORAN.md` → *Uji beban besar*, hasil mentah `laporan/stres/hasil/oracle-*.json`.
## 1. Mesin dan cakupan

| | |
|---|---|
| Mesin | VM `training3`, QEMU 2 vCPU, RAM 8 GB, swap 6 GB, disk 113 GB (kosong ±99–107 GB selama uji) |
| OS / runtime | RHEL 9 kernel 5.14, Node v22.23.5, `rm-api` lewat systemd |
| PostgreSQL | 16.15 · `wal_level=logical`, `max_replication_slots=20`, `max_slot_wal_keep_size=-1` (tanpa batas), `shared_buffers=128MB`, `synchronous_commit=off` |
| MySQL | 8.0.46 · binlog ROW, `innodb_buffer_pool_size=128MB`, `max_allowed_packet=64MB`, `innodb_flush_log_at_trx_commit=2`, `sync_binlog=0` |
| MongoDB | 8.0.13, replica set 3 anggota (cluster bersama) |
| Aplikasi | `WORKER_SLOTS=8`, satu worker (`rm-api-1`), `batchSize` bawaan 1.000 baris |

Semua angka berlaku relatif terhadap mesin ini, yang kecil (2 core). Sebagian besar batas yang ditemukan adalah batas CPU mesin, bukan batas desain.

**Arah yang diuji**
- T1 mencakup kesembilan arah (PG/MySQL/Mongo × PG/MySQL/Mongo).
- T2 sampai T8 mencakup arah PG dan MySQL. Arah perwakilan PG→Mongo dan Mongo→PG diuji untuk T2, T3a–c, T5, T7, dan T8.
- Cluster MongoDB (192.168.0.180/181/184) tidak terjangkau dari sekitar pukul 19:30 tanggal 3 Desember sampai pagi 4 Desember. Selama itu beban Mongo tidak dijalankan (aturan keselamatan). Pukul 06:17 ketiga anggota terjangkau, ada primary, dan lag replikasi 0 dtk, lalu uji Mongo dijalankan.
- Kesehatan cluster dicek sebelum dan sesudah tiap kelompok tahap. Lag replikasi tetap 0 dtk, dan tidak ada sisa `rm_st_*`.
- T4 (job paralel) dan T6 (beban API) tidak diulang untuk Mongo, supaya beban di cluster bersama tetap rendah.

## 2. Ringkasan kapasitas

| Arah | Snapshot (baris/dtk) | Stabil sampai | CDC berkelanjutan maks. | Kejar backlog 10 menit × 1.000/dtk | Job paralel sehat |
|---|---|---|---|---|---|
| PG→PG | 35–39 rb | 5 jt (tidak turun) | **2.000/dtk** (5.000: lag naik ke ±11 dtk) | – | 4 |
| MySQL→PG | 36–43 rb | 5 jt (paruh ke-2 turun ke 30 rb) | **≥ 5.000/dtk** (lag < 1 dtk) | 40 dtk (14,9 rb/dtk) | 4 |
| PG→MySQL | 12,5 rb (1 jt) → **7,8 rb (5 jt)** | turun seiring ukuran | **2.000/dtk** (5.000: hanya 2.040/dtk diterapkan) | 153 dtk (3,9 rb/dtk) | 4 |
| MySQL→MySQL | 7,4–9,4 rb | 1 jt | tidak diuji | – | 4 |
| Mongo→PG | 23–24 rb | 200 rb (batas cluster) | ≥ 500/dtk (batas uji, lag datar ±1,2 dtk) | 90 rb dalam 20 dtk (4,5 rb/dtk) | – |
| PG→Mongo | 5,9–7,6 rb | 200 rb | ≥ 500/dtk (batas uji); **penerapan ke Mongo ±650 peristiwa/dtk** | 90 rb dalam 183 dtk (**492/dtk**) | – |
| MySQL→Mongo / Mongo→MySQL | 7–8,7 rb | 200 rb | tidak diuji | – | – |
| Mongo→Mongo | 2,8–3,1 rb | 200 rb | tidak diuji | – | – |

Untuk arah Mongo, kolom kejar backlog memakai jeda 10 menit × 150/dtk. Laju di atas 500/dtk tidak diuji karena batas 200 rb dokumen di cluster bersama, jadi angka itu batas uji, bukan batas migrator.

Jumlah job paralel: dengan 2 core, **4 job `snapshot_cdc` serentak sudah membawa load ke ±6** (3× core). Empat job, termasuk penulisan serentak dan validasi, sehat. Delapan job berjalan tanpa galat, tetapi load bertahan di 8–10. Rinciannya di T4.

## 3. Hasil per tahap

### T1. Snapshot membesar

| Arah | 100 rb | 1 jt | 5 jt | RSS puncak |
|---|---|---|---|---|
| PG→PG | 36.008/dtk | 35.470 | 38.791 (129 dtk) | 454 MB |
| MySQL→PG | 40.808 | 43.293 | 36.131 (139 dtk) | 460 MB |
| PG→MySQL | 9.243 | 12.492 | **7.800 (642 dtk)** | 449 MB |
| MySQL→MySQL | 9.437 | 7.405 | tidak diuji (waktu) | 433 MB |
| PG→Mongo | 5.938 | 7.604 (200 rb) | – | 434 MB |
| Mongo→PG | 24.233 | 23.219 (200 rb) | – | 437 MB |
| MySQL→Mongo | 7.028 | 8.306 (200 rb) | – | 437 MB |
| Mongo→MySQL | 7.876 | 8.681 (200 rb) | – | 438 MB |
| Mongo→Mongo | 2.774 | 3.076 (200 rb) | – | 438 MB |

- Validasi `full` menghasilkan **0 beda di semua ukuran dan arah**, tanpa error records.
- Memori tidak tumbuh linier dengan ukuran data. RSS naik pelan dari 325 MB ke 460 MB selama seluruh T1, lalu datar.
- Throughput ke target PG datar sampai 5 juta baris. Throughput ke target MySQL turun saat ukuran membesar: PG→MySQL paruh pertama/kedua 15,5 rb → 11,1 rb/dtk (1 jt), lalu 8,5 rb → 7,3 rb/dtk (5 jt). Penurunan ini sejalan dengan `innodb_buffer_pool_size` yang hanya 128 MB.
- Pengisian 5 juta baris ke MySQL (oleh skrip uji) makan 497 dtk. Itu waktu persiapan, bukan waktu migrator.

### T2. Tangga laju CDC (200 rb baris awal, campuran 60/30/10, 3 menit per anak tangga)

| Arah | 200 | 500 | 1.000 | 2.000 | 5.000 | Kejar setelah berhenti | Validasi |
|---|---|---|---|---|---|---|---|
| PG→PG | lag 0,6 dtk | 0,5 | 0,3 | 0,2 | **0,7 → 10,9 dtk, naik** (diterapkan 4.841 dari 4.891/dtk) | 8 dtk | 0 beda |
| PG→MySQL | 0,7 | 0,6 | 0,5 | 0,8 | **16 → 87 dtk, naik** (diterapkan 2.040 dari 5.001/dtk) | 225 dtk | 0 beda |
| MySQL→PG | 0,6 | 0,7 | 0,7 | 0,8 | 0,6 dtk, stabil (diterapkan 4.785 dari 4.807/dtk) | 6 dtk | 0 beda |

Angka di sel adalah lag rata-rata pada sepertiga terakhir tiap anak tangga.

- Pada 5.000/dtk, CPU `rm-api` di PG→MySQL hanya 25%. Hambatannya ada di sisi penulisan ke MySQL, bukan di pembacaan WAL.
- WAL yang tertahan slot tetap di bawah 51 MB sampai 2.000/dtk, dan sekitar 205 MB di 5.000/dtk.
**Arah Mongo** (seed 50 rb dokumen; laju 1.000/dtk dilewati karena akan melewati batas 200 rb dokumen):

| Arah | 200 | 500 | Kejar | Validasi | Koneksi Mongo |
|---|---|---|---|---|---|
| PG→Mongo | lag 1,1 dtk stabil (diterapkan 195/dtk) | 1,4 dtk stabil (492/dtk) | 6 dtk | 0 beda | ±65 |
| Mongo→PG | 1,2 dtk stabil (199/dtk) | 1,2 dtk stabil (493/dtk) | 6 dtk | 0 beda | ±64 |

- Percobaan pertama T2 terputus oleh sinyal dari luar (bukan oleh penjaga), lalu diulang dari awal. Hasil yang terputus disimpan di `t2-terputus.json`.

### T3. Ledakan dan backlog

**(a) Satu transaksi 1 juta insert**

| Arah | Commit | Sampai benar-benar sinkron | Lag 0 palsu setelah commit | RSS puncak | WAL tertahan | Validasi |
|---|---|---|---|---|---|---|
| PG→PG | 5,6 dtk | 55 dtk | **31,5 dtk** | **1.696 MB** | 371 MB | 0 beda |
| PG→MySQL | 6,5 dtk | 76 dtk | **31 dtk** | **1.817 MB** | 172 MB | 0 beda |
| MySQL→PG | 38,8 dtk | 50 dtk | – (melapor `stalled`) | 1.648 MB | – | 0 beda |
| PG→Mongo (100 rb) | 0,7 dtk | 38 dtk | 4,9 dtk | 512 MB | 17 MB | 0 beda |
| Mongo→PG (100 rb) | 2,5 dtk | 14 dtk | **5,7 dtk** | 496 MB | – | 0 beda |

Run pertama gagal validasi dengan selisih sekitar 985 rb baris. Penyebabnya: skrip mempercayai lag 0 lalu memvalidasi sebelum transaksi diterapkan (lihat temuan B2). Hasil run itu disimpan di `t3a-validasi-dini.json`. Setelah skrip menunggu penghitung `applied`, semua arah menghasilkan 0 beda.

**(b) Jeda 10 menit sambil menulis 1.000/dtk**

| Arah | Perubahan selama jeda | Kejar | Laju kejar | Penumpukan | RSS | Validasi |
|---|---|---|---|---|---|---|
| PG→MySQL | 600.010 | 153 dtk | 3.927/dtk | WAL tertahan 189 MB | 336 MB | 0 beda |
| MySQL→PG | 600.028 | 40 dtk | 14.889/dtk | binlog +106 MB | 411 MB | 0 beda |
| PG→Mongo (150/dtk) | 90.005 | 183 dtk | **492/dtk** | WAL tertahan 30 MB | – | 0 beda |
| Mongo→PG (150/dtk) | 89.990 | 20 dtk | 4.455/dtk | oplog cluster | – | 0 beda |

Disk yang terpakai selama jeda sekitar 0,1 GB, jadi penumpukan log tidak mengganggu.

**(c) Baris besar dan tabel lebar**

| Bagian | Arah | Hasil |
|---|---|---|
| Teks 1 MB × 2.000 | PG→PG | Snapshot 327 dtk (**6 baris/dtk**), RSS 3,7 GB, WAL tertahan **4,5 GB**. Saat validasi `full`, **`rm-api` mati karena kehabisan heap (OOM, core dump)** dan systemd me-restart-nya (B1). |
| | PG→MySQL | **Gagal**: 0 baris, lima kali percobaan ulang semuanya `write EPIPE` (B3). |
| | MySQL→PG | Mengisi 2 GB ke MySQL butuh 40 menit. Job lalu menaikkan load ke 7–11 dan RSS ke 3 GB. Penjaga sumber daya menghentikan tahap. Batalkan tidak selesai dalam 180 dtk. |
| Teks 1 MB × 200 (batas 300 MB Mongo) | PG→Mongo | Snapshot 20 dtk (10 baris/dtk), RSS 563 MB, CDC 100 update dikejar dalam 30 dtk, 0 beda |
| | Mongo→PG | Snapshot 5,7 dtk (35 baris/dtk), RSS 729 MB, CDC dikejar dalam 8 dtk, 0 beda |
| 200 kolom × 50 rb | PG→PG | 52 dtk (959 baris/dtk), RSS 622 MB, CDC 5.000 update dikejar dalam 12 dtk, 0 beda |
| | MySQL→PG | 61 dtk (814 baris/dtk), RSS 750 MB, CDC dikejar dalam 19 dtk, 0 beda |
| | PG→MySQL | **Gagal**: `Row size too large (> 8126)` (B5). Setelah perbaikan: 63 dtk (796 baris/dtk), 0 beda (lihat di bawah). |

Setelah job baris besar selesai dan dihapus, RSS `rm-api` tetap 2,2 GB. Memori tidak dilepas (B6). Setelah perbaikan B1, gejala ini tidak muncul lagi (lihat uji ulang B6 di bawah).

**Uji ulang baris besar dengan perbaikan B1** (cabang `perbaikan/batas-byte-batch`, commit `5e9e306`, di-deploy ke `rm-api`; 4 Desember pukul 10:55–13:51):

| Arah | Sebelum perbaikan | Setelah perbaikan | Snapshot | Validasi |
|---|---|---|---|---|
| PG→PG (2.000 × 1 MB) | RSS 3,7 GB lalu crash OOM | **RSS puncak 432 MB** | 235 dtk (8 baris/dtk) | 0 beda |
| PG→MySQL (2.000 × 1 MB) | gagal `EPIPE`, 0 baris | **RSS puncak 579 MB** | 2.416 dtk (1 baris/dtk, lihat catatan) | 0 beda |
| MySQL→PG (2.000 × 1 MB) | dihentikan penjaga sumber daya | **RSS puncak 525 MB** | 94 dtk (21 baris/dtk) | 0 beda |
| PG→Mongo (200 × 1 MB) | lolos, RSS 563 MB | RSS puncak 381 MB | 23 dtk | 0 beda |
| Mongo→PG (200 × 1 MB) | lolos, RSS 729 MB | RSS puncak 362 MB | 5,4 dtk | 0 beda |

- Tidak ada crash maupun restart `rm-api`, tidak ada error records, dan penjaga sumber daya tidak aktif. Setelah semua uji, RSS `rm-api` tanpa job adalah 302 MB, bukan 2,2 GB seperti sebelumnya.
- Catatan PG→MySQL: tulisnya sekitar 0,85 MB/dtk. Mengisi 2 GB yang sama ke MySQL dengan skrip uji juga makan 2.425 dtk, jadi batasnya kecepatan tulis disk MySQL di VM ini, bukan migrator.
- Run pertama PG→PG dan PG→MySQL gagal validasi dengan selisih tepat 100 baris, yaitu nilai berbeda pada 100 baris yang di-update lewat CDC dalam satu transaksi sekitar 100 MB. Penyebabnya validasi yang berjalan 4 dtk setelah lag terbaca 0 (B2), padahal transaksi itu butuh 122 dtk (PG→PG) dan 193 dtk (PG→MySQL) untuk diterapkan. Setelah skrip menunggu penghitung `applied`, kedua arah lolos. Hasilnya ada di `t3c-fix-pg.json` (run pertama) dan `t3c-fix-pg2.json`; arah Mongo dan MySQL di `t3c-fix-mongo.json` dan `t3c-fix-my.json`.

**Uji ulang dengan perbaikan B3** (cabang `perbaikan/paket-mysql`, commit `2577625`, PR #10, di-deploy ke `rm-api`; 4 Desember pukul 15:50–16:36). Batch 16 MiB dari perbaikan B1 sudah mencegah kasus 1 MB per baris, jadi skenario yang masih gagal di `main` adalah satu baris yang lebih besar dari `max_allowed_packet` (64 MB). Opsi baru `--hugeRows`/`--hugeMb` di T3c membuat beberapa baris terakhir sumber PG sebesar itu. Skenario ini hanya mungkin dari sumber PG, karena MySQL sumber tidak bisa menyimpan atau membaca baris sebesar itu dan dokumen Mongo dibatasi 16 MB.

| Skenario | Di `main` | Dengan perbaikan |
|---|---|---|
| PG→MySQL, 198 × 1 MB + 2 × 70 MB | statement > 64 MB → koneksi diputus, job mencoba ulang lalu gagal | **Job tetap berjalan.** 198 baris dan 100 update CDC tertulis. Kedua baris 70 MB menjadi error record: *"Satu baris (±70.0 MB setelah dikirim sebagai SQL) melebihi max_allowed_packet MySQL target (64.0 MB). Naikkan max_allowed_packet …"*. Validasi: tepat 2 baris hilang (keduanya), selebihnya 0 beda. |
| PG→MySQL, 300 × 1 MB | lolos | 0 beda, 0 error record, RSS puncak 364 MB |
| MySQL→MySQL, 300 × 1 MB | lolos | 0 beda, 0 error record, RSS puncak 540 MB |

Hasilnya ada di `t3c-paket-huge.json` dan `t3c-paket-normal.json`. Tidak ada restart `rm-api`.

**Uji ulang dengan perbaikan B5** (cabang `perbaikan/ukuran-baris-mysql`, commit `43dfd32`, PR #11, di-deploy ke `rm-api`; 4 Desember malam). Skenario: tabel lebar PG→MySQL, 200 kolom (50 × `varchar(50)`), 50.000 baris.

| | Sebelum | Sesudah |
|---|---|---|
| Pembuatan tabel | gagal, `Row size too large (> 8126)` | berhasil; rencana memperingatkan kolom `VARCHAR` yang dibuat sebagai `TEXT` |
| Snapshot | – | 62,8 dtk (796 baris/dtk), RSS puncak 647 MB |
| CDC 5.000 update | – | diterapkan, lag ~0 setelah 13,9 dtk |
| Validasi | – | 0 beda, 0 error record, tidak ada restart `rm-api` |

Hasilnya ada di `t3c-baris-lebar.json`.

**Uji ulang B6 (memori tidak dilepas)** dengan `main` `940a967`, yang sudah berisi perbaikan B1, B3, dan B5; 5 Desember pukul 08:40–10:15. Hasilnya: memori dilepas, dan tidak ada kebocoran yang perlu diperbaiki.

1. **`rm-api` sungguhan, T3c 500 × 1 MB per arah** (Mongo 200 × 1 MB). RSS diukur 60 dtk setelah tiap arah selesai dan job-nya dihapus:

| | PG→PG | PG→MySQL | MySQL→PG | PG→Mongo | Mongo→PG |
|---|---|---|---|---|---|
| RSS puncak selama job | 467 MB | 412 MB | 554 MB | 398 MB | 429 MB |
| RSS idle sesudahnya | 213 MB | 252 MB | 198 MB | 269 MB | 297 MB |
| Validasi | 0 beda | 0 beda | 0 beda | 0 beda | 0 beda |

   RSS idle sebelum uji adalah 168 MB. Tidak ada tren naik, dan tidak ada restart `rm-api`. Hasilnya ada di `t3c-b6-*.json` dan `b6/rm-api-semua-arah.txt`.
2. **Heap snapshot pada instance API terpisah** (skrip baru `server/scripts/mem-diag.ts`, metadata DB `st_mem_meta`, dibandingkan dengan `server/scripts/heap-diff.ts`):
   - **Satu job PG→PG 200 × 1 MB**: heap JS 68,6 MB sebelum job dan 69,2 MB sesudahnya. Selisihnya hanya kode hasil JIT, dan tidak ada objek baru di atas 256 KB.
   - **Enam job `snapshot_cdc` 500 × 1 MB berturut-turut dalam satu proses**: RSS idle setelah tiap putaran adalah 270, 282, 267, 283, 242, dan 269 MB. Heap setelah putaran 6 dibanding putaran 1 hanya +0,6 MB.
   - Rinciannya ada di `b6/diag-200x1mb.txt` dan `b6/diag-6-putaran.txt`.
3. **PG→PG 2.000 × 1 MB, mode `snapshot`, plus validasi `full`**: RSS puncak 448 MB, lalu 143 MB 60 dtk setelah job dihapus. RSS awal 115 MB. Pengaturan glibc (`MALLOC_ARENA_MAX=2` dan ambang mmap/trim 128 KB) hanya menurunkannya ke 121 MB, jadi unit systemd tidak diubah. Lihat `b6/diag-2000x1mb-glibc.txt`.

Selama uji ini juga tercatat dua hal kecil, keduanya **belum diperbaiki**:
- Validasi `full` putaran 5 pada `mem-diag.ts` sekali gagal. Skrip itu memulai validasi 30 dtk setelah update CDC 100 × 1 MB tanpa menunggu penghitung `applied`, jadi kemungkinan besar penyebabnya sama dengan B2. Database ujinya sudah dihapus, jadi penyebab pastinya tidak bisa dicek.
- Log mencatat `gagal mencatat notifikasi … notification_events_job_id_fkey` ketika job dihapus tepat setelah selesai. Notifikasi `job.completed` ditulis setelah job-nya terhapus (B11, diperbaiki di PR #12; lihat di bawah).

### T4. Banyak job paralel (100 rb baris per job, arah campuran PG/MySQL)

**Run 1, tingkat 4 → 8 → 16:**

| Tingkat | Status | Waktu sampai stabil | RSS puncak | Koneksi PG / MySQL | Lag maks |
|---|---|---|---|---|---|
| 4 | 4 berjalan | 53 dtk | 382 MB | 40 / 26 | 4,7 dtk |
| 8 | 4 berjalan + 4 antre, lalu 8 berjalan | 1 dtk antre | 382 MB | 47 / 48 | 5,5 dtk |
| 16 | **8 berjalan, 8 antre ("Menunggu slot worker kosong")** | 10 dtk | 458 MB | 47 / 57 | 1,5 dtk |

- Antrean bekerja dengan benar: job di atas slot berstatus antre, tidak gagal, dan job baru mendapat slot dalam 0,3–1,9 dtk selama slot masih ada.
- Penjaga sumber daya menghentikan tahap sekitar 4 menit setelah tingkat 16 karena load bertahan di 8–10. Fase tulis serentak dan validasi tidak sempat jalan.
- Delapan job yang mengantre **tidak pernah mendapat slot** sampai job lain dibatalkan (B7).
- Teardown makan sekitar 20 menit karena tiap Batalkan tidak selesai dalam 180 dtk (B4).

**Run 2, 4 job (PG→PG, PG→MySQL, MySQL→PG, MySQL→MySQL), termasuk tulis serentak 5 menit dan validasi:**
- Keempat job berjalan dalam 32,5 dtk.
- Selama 5 menit tiap sumber menerima sekitar 30.000 perubahan (100/dtk) tanpa galat.
- Lag maksimum 2,7 dtk dan waktu kejar 4–8 dtk.
- RSS puncak 490 MB, koneksi PG/MySQL paling banyak 41/30, load paling tinggi 5,1.
- Validasi `full` keempat job menghasilkan **0 beda**.

Jadi **4 job paralel sehat** di mesin 2 core ini.

### T5. Banyak tabel

| Bagian | Arah | Persiapan tabel (skrip) | Katalog | Snapshot | CDC (5 update × 200 tabel) | Validasi |
|---|---|---|---|---|---|---|
| 200 × 1.000 baris | PG→PG | 20 dtk | 0,1 dtk (118 KB) | 85 dtk (2,4 rb baris/dtk) | **diterapkan setelah ±24 dtk, selama itu lag 0/`idle`** | 0 beda |
| | MySQL→PG | 182 dtk | **17,9 dtk** (112 KB) | 45 dtk (4,5 rb baris/dtk) | 6 dtk | 0 beda |
| 200 koleksi × 1.000 dok | Mongo→PG | 315 dtk | 0,2 dtk (38 KB), skema 1,1 dtk | 27 dtk | – | 0 beda |
| 2.000 tabel kosong | PG→PG | 239 dtk | 0,4 dtk (1,2 MB) | – | – | **gagal: HTTP 431** saat meminta skema 2.000 tabel (B8) |
| | MySQL→PG | 1.263 dtk | **129 dtk** (1,1 MB) | – | – | **gagal: HTTP 431** |

- Katalog PostgreSQL cepat. Katalog MySQL lambat: 18 dtk untuk 200 tabel dan 129 dtk untuk 2.000 tabel (B9). Refresh dan cache cepat di keduanya (≤ 0,4 dtk).
- Run pertama PG→PG gagal validasi dengan selisih 1.000 baris, tepat 5 baris di tiap tabel. Penyebabnya validasi yang berjalan terlalu dini akibat lag 0 palsu (B2). Run ulang yang menunggu penghitung `applied` lolos dengan 0 beda. Hasil run pertama disimpan di `t5-small200-validasi-dini.json`.

### T6. API dan UI di bawah beban (CDC PG→PG 1.000/dtk + 50 permintaan paralel, 3 menit)

| Endpoint | n | p50 | p95 | p99 (ms) |
|---|---|---|---|---|
| `/api/jobs/:id` | 8.674 | 292 | 375 | 421 |
| `/api/jobs` | 8.674 | 176 | 244 | 283 |
| `/api/dashboard` | 8.673 | 167 | 234 | 278 |
| `/api/jobs/:id/errors` | 8.673 | 120 | 176 | 217 |
| `/api/connections` | 8.673 | 84 | 130 | 167 |
| `/api/jobs/:id/logs` | 8.673 | 80 | 124 | 161 |
| `/api/jobs/:id/throughput` | 8.673 | 81 | 125 | 161 |
| **Total** | 60.713 (337/dtk) | 124 | 310 | 367 (maks 529) |

- Tidak ada galat. **Job tidak melambat**: laju yang diterapkan 998/dtk, sama dengan tanpa beban, dan lag maksimum hanya naik dari 0,7 ke 1,1 dtk. CPU `rm-api` naik dari 5% ke 55%.
- Load mencapai 20,7. Sebagian besar load ini berasal dari pembangkit beban yang berjalan di mesin 2 core yang sama. Penjaga aktif di akhir tahap, jadi validasi `full` T6 tidak sempat jalan.

### T7. Soak 60 menit (PG→MySQL dan MySQL→PG, 300/dtk masing-masing)

| Menit | RSS | Lag maks | Koneksi PG / MySQL | WAL tertahan | Peristiwa |
|---|---|---|---|---|---|
| 5 | 350 MB | 1,2 dtk | 15 / 17 | 50 MB | |
| 10 | 350 | 2,3 dtk | 10 / 17 | 28 | |
| 15 | | | | | jeda 60 dtk + lanjutkan |
| 20 | 350 | 61,5 dtk | 9 / 8 | 40 | |
| 25 | 350 | 2,8 dtk | 9 / 8 | 24 | |
| 30 | | | | | **restart `rm-api`** (job berjalan lagi dalam 4,3 dtk), jeda + lanjutkan |
| 35 | 164 | 49,5 dtk | 10 / 9 | 23 | |
| 40 | 165 | 1,1 dtk | 9 / 9 | 18 | |
| 45 | | | | | jeda + lanjutkan |
| 50 | 166 | 32 dtk | 11 / 9 | 29 | |
| 55 | 170 | 5,4 dtk | 10 / 9 | 22 | |
| 60 | 171 | 5,3 dtk | 10 / 9 | 26 | |

- Total 1.081.315 (PG→MySQL) dan 1.080.485 (MySQL→PG) perubahan, tanpa galat penulis. Waktu kejar akhir 8,1 dtk dan 4 dtk.
- Validasi `full` menghasilkan **0 beda**, tanpa baris hilang maupun baris ganda (736.612 dan 745.591 baris).
- **Arah Mongo** (PG→Mongo dan Mongo→PG, 300/dtk, campuran insert/delete seimbang agar tetap sekitar 50 rb dokumen): 1.080.236 dan 1.070.130 perubahan. Restart di menit ke-30 pulih dalam 6 dtk. Validasi `full` menghasilkan **0 beda** (50.000/50.000 dan 5.000/5.000). RSS 418 → 279 MB, koneksi Mongo ±72, WAL tertahan ≤ 37 MB.
  - Catatan: di 10 menit pertama PG→Mongo hanya menerapkan sekitar 200/dtk dari 300/dtk yang ditulis, sehingga lag naik sampai 203 dtk. Setelah jeda di menit ke-15, lag kembali dan bertahan di bawah 5 dtk sampai akhir (lihat B10).
- **Tidak terlihat kebocoran.** RSS datar sebelum restart, dan setelah restart hanya naik 7 MB dalam 30 menit. Koneksi tetap stabil. Tabel metadata tumbuh wajar: `job_logs` 916 → 1.253 baris, `job_throughput` 693 → 815 baris, dan ukurannya tetap.

### T8. Titik panas (1.000 kunci, 8 penulis, 3 menit, update dan hapus+sisip ulang kunci yang sama)

| Arah | Transaksi panas | Lag maks | Kejar | Validasi |
|---|---|---|---|---|
| PG→PG | 167.206 (925/dtk) | 65 dtk | 69 dtk | 0 beda |
| PG→MySQL | 233.260 (1.294/dtk) | 126 dtk | **489 dtk** | 0 beda |
| MySQL→PG | 34.998 (194/dtk, batas penulis uji) | 2,5 dtk | 6 dtk | 0 beda |
| Mongo→PG | 4.725 (26/dtk, batas transaksi Mongo penulis uji) | 1,9 dtk | 6 dtk | 0 beda |
| PG→Mongo | 334.044 (1.856/dtk), sekitar 8 juta peristiwa | **> 32 menit, terus naik** | **tidak selesai dalam 30 menit** | tidak dijalankan |

PG→Mongo: penerapan ke Mongo datar di 400–1.200 peristiwa/dtk (rata-rata ±650), dengan CPU `rm-api` 3–8%. Setelah 33 menit baru 1,3 juta dari sekitar 8 juta peristiwa yang terbaca, dan WAL tertahan sekitar 1,1 GB (B10). Teardown membatalkan job dan menghapus slot dengan bersih.

Deadlock (71 di PG→PG dan 42 di PG→MySQL) terjadi di penulis uji pada sumber dan memang diharapkan dalam skenario ini. Urutan perubahan pada kunci yang sama diterapkan dengan benar.

## 4. Temuan

Urutan menurut dampak.

**B1. `rm-api` crash karena kehabisan heap pada baris besar (kritis) — diperbaiki (PR #9, sudah digabung ke `main`).**
- Bukti: `t3c.json` → `journalOnRestart`, berisi `FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory` lalu `code=dumped, status=6/ABRT`. Crash terjadi saat validasi `full` PG→PG pada tabel 2.000 × 1 MB. Snapshot tabel yang sama sudah membuat RSS mencapai 3,7 GB.
- Dampak: satu job dengan baris besar mematikan seluruh aplikasi, termasuk semua job lain.
- Dugaan sebab: `batchSize` hanya dibatasi dalam jumlah baris (bawaan 1.000, `server/src/core/definition.ts:137`). Validasi (`server/src/validation/validator.ts`, `scanAll` dengan `batchSize`) dan snapshot menampung 1.000 baris × 1 MB sekaligus, sekitar 1 GB per sisi.
- Cara mengulang: `npx tsx scripts/stress.ts t3c --part=big --dirs=pg-pg`.
- Saran: batasi batch juga dalam byte (misalnya ≤ 16–32 MB), atau kecilkan batch otomatis bila ukuran baris rata-rata besar. Sementara itu, set `batchSize` kecil (sekitar 20) di pipeline yang memuat kolom besar, dan pertimbangkan `--max-old-space-size` sesuai RAM.
- **Perbaikan** (commit `5e9e306`): modul baru `server/src/connectors/batching.ts`. Pembaca snapshot dan validasi PostgreSQL, MySQL, dan MongoDB, `scanAll`, buffer stream MySQL, dan buffer CDC kini juga dibatasi dalam byte (bawaan 16 MiB, bisa diubah lewat `RM_BATCH_MAX_BYTES`). Pembaca mulai dengan 16 baris untuk mengukur ukuran baris, lalu menyesuaikan jumlah baris per pengambilan. Untuk baris kecil, batch tetap `batchSize`.
- Tes: `test/unit/batching.test.ts` (11 tes) dan `test/integration/large-rows.test.ts` (pembaca PG dan MySQL sungguhan, 60 × 512 KB, anggaran 4 MiB). Dengan kode lama keenam tes integrasi gagal, dengan perbaikan semuanya lolos. Typecheck, 81 tes unit, dan 19 tes integrasi (termasuk e2e) lolos.
- Hasil uji ulang: lihat T3c di atas. RSS puncak turun dari 3,7 GB (crash) ke 362–579 MB di kelima arah, dan semuanya 0 beda.
- Belum tercakup: pembaca CDC masih menampung satu transaksi sumber utuh di memori, sehingga satu transaksi 1 juta baris tetap menaikkan RSS ke sekitar 1,7 GB (T3a). Memecahnya mengubah cara transaksi diterapkan, jadi perlu perbaikan terpisah.

**B2. Lag 0 dan status `idle` yang menyesatkan, terutama pada sumber PostgreSQL (tinggi) — diperbaiki (sudah digabung ke `main` lewat `gabung/stres`, commit `4c9ad60`).**
- Bukti 1: T3a. Setelah commit transaksi 1 juta baris, job melaporkan `lagMs=0`, `cdcState=idle`, `read=0` selama sekitar 31 dtk, lalu baru mulai membaca.
- Bukti 2: T5. 1.000 update kecil di 200 tabel tidak terbaca selama sekitar 24 dtk, dan sepanjang itu lag tetap 0 dan `idle`.
- Bukti 3: dengan sumber Mongo gejala serupa lebih singkat. Setelah commit 100 rb dokumen (T3a Mongo→PG), lag terbaca 0 selama 5,7 dtk.
- Dampak: pemantauan maupun otomasi (termasuk skrip uji ini pada run pertama) mengira data sudah sinkron. Validasi yang dijalankan pada saat itu melaporkan ratusan ribu baris "hilang", padahal tidak ada data yang hilang.
- Dugaan sebab: lag dihitung dari peristiwa yang sudah diterima. Selama PG masih men-decode transaksi, atau slot belum mengirim apa pun, tidak ada peristiwa yang diterima. Posisi slot (`pg_current_wal_lsn()` dibanding `confirmed_flush_lsn`) tidak ikut dihitung.
- Saran: hitung lag juga dari selisih LSN slot (byte tertahan), dan tampilkan status "menunggu decode" bila WAL tertahan bertambah sementara tidak ada peristiwa yang masuk.
- Cara mengulang: `t3a --dirs=pg-pg`, lalu lihat sampel di 10–40 dtk setelah commit.

- **Perbaikan** (`perbaikan/lag-posisi-sumber`, commit `4a7a76d` dan `a6fa645`; `10404e7` mengeluarkan skrip uji yang sempat ikut ter-commit):
  - Probe backlog (tiap 5 dtk) kini memberi ujung log dan posisi baca sumber yang bisa dibandingkan. PG: `pg_current_wal_lsn()` dibanding `sent_lsn` walsender slot (cadangan `confirmed_flush_lsn`). MySQL: posisi binlog terbaru dibanding posisi pembaca. Mongo: `operationTime` cluster dibanding waktu resume token.
  - `server/src/engine/source-lag.ts` mencatat ujung log per probe. Ujung yang belum dicapai pembaca selama lebih dari satu probe berarti ada perubahan yang menunggu sejak waktu probe itu. Pembaca PG yang tertinggal ≥ 1 MB WAL langsung terhitung.
  - Status baru `reading` (UI: "Menunggu decode"). Lag dihitung dari waktu tersebut. Keepalive tidak lagi menandai idle selama sumber tertinggal. Notifikasi `cdc.lag` otomatis memakai lag ini.
  - Byte tertahan PG sudah tampil di halaman job dan API (`backlog.bytes`, `retainedBytes`).
- Tes: `test/unit/source-lag.test.ts` (4 tes). Tes integrasi baru di `monitoring.test.ts`: transaksi 1,2 juta baris, dan sejak detik ke-12 status tidak boleh `idle`, lag ≥ 5 dtk, dan `reading` harus muncul. Gagal di kode lama, lolos di kode baru. Typecheck, lint, dan 163 tes (20 berkas) lolos.
- Catatan tes: tes lama "CDC under load…" di berkas yang sama sempat gagal 2 dari 7 run dengan kode baru (selisih 1 pada beberapa baris tepat setelah `idle`), lalu lolos 4 kali berturut-turut. Dengan kode lama 3 run lolos. Perubahan ini hanya menambah syarat `idle`, jadi penyebabnya belum dipastikan dan perlu dipantau.
- Uji ulang (`t3a-b2-sesudah*.json`, `t5-b2-sesudah.json`):

| Skenario | Sebelum | Sesudah |
|---|---|---|
| T3a PG→PG, 1 jt baris dalam satu transaksi | lag 0/`idle` palsu 31,5 dtk | lag 0 palsu 13,2 dtk (2 run), lalu `reading` → `catching_up` dengan lag 11–31 dtk; 0 beda |
| T5 PG→PG, 1.000 update di 200 tabel | ±24 dtk lag 0/`idle` | ±25 dtk `reading` dengan lag naik 6 → 20 dtk, lalu `idle`; 0 beda |

  Sisa ±13 dtk terdiri dari aturan dua probe (5–10 dtk) ditambah sampling uji (5 dtk). Saat PG memutar ulang transaksi besar, `sent_lsn` sudah tepat sebelum record commit, jadi selisih byte-nya kecil dan aturan "≥ 1 MB" tidak berlaku. Penyebabnya terlihat dari pengukuran ini: ack keepalive tidak pernah melewati commit yang belum diterapkan, jadi tidak ada risiko kehilangan data.

**B3. Baris besar ke MySQL gagal total dengan `write EPIPE` (tinggi) — diperbaiki (PR #10, sudah digabung ke `main`).**
- Bukti: `t3c.json`, run pg-my. Lima kali percobaan ulang semuanya `write EPIPE`, lalu job gagal tanpa menulis satu baris pun.
- Dugaan sebab: satu `INSERT` multi-baris berisi sekitar 1.000 × 1 MB melebihi `max_allowed_packet` (64 MB), sehingga MySQL memutus koneksi. Akarnya sama dengan B1.
- Masalah tambahan: pesan "gangguan sementara" dan percobaan ulang menyesatkan, karena error ini pasti terulang.
- Saran: batasi ukuran batch dalam byte terhadap `max_allowed_packet`, dan golongkan error ini sebagai permanen dengan pesan yang jelas.
- Status setelah PR #9: dengan batch sekitar 16 MiB, PG→MySQL 2.000 × 1 MB lolos dengan 0 beda di server ini. Namun penulis MySQL masih memecah statement hanya per jumlah baris, jadi server dengan `max_allowed_packet` lebih kecil dari ukuran batch (misalnya 4 MB), atau satu baris yang lebih besar dari `max_allowed_packet`, masih kena.
- **Perbaikan** (commit `2577625`, PR #10): modul baru `server/src/connectors/mysql/packet.ts`. Ukuran tiap nilai setelah di-inline `mysql2` diperkirakan (byte UTF-8, escape, hex untuk `Buffer`), lalu statement `INSERT`/upsert dipecah supaya muat di 90% `max_allowed_packet` server. Batasnya diambil dari nilai terkecil antara global dan session, dan dibaca ulang tiap 5 menit. Satu baris yang sendirian sudah melewati batas tidak dikirim: penulis melempar error permanen dengan cara menaikkan batas, sehingga baris itu menjadi error record dan baris lain tetap ditulis. Hal yang sama berlaku untuk `UPDATE` per baris dan `DELETE` tabel tanpa kunci.
- Tes: `test/unit/mysql-packet.test.ts` (10 tes) dan `test/integration/mysql-packet.test.ts` (2 tes ke MySQL sungguhan; ukuran baris dihitung dari `max_allowed_packet` server). Dengan penulis lama kedua tes integrasi gagal. Typecheck, 91 tes unit, dan 29 tes integrasi lolos.
- Hasil uji ulang: lihat T3c di atas.

**B4. Batalkan tidak selesai dalam 180 dtk saat mesin sibuk (sedang) — diperbaiki (sudah digabung ke `main` lewat `gabung/stres`, commit `4c9ad60`).**
- Bukti: catatan teardown di T3c (my-pg), T4 (semua job), dan T6 (satu job), berisi "tidak berhenti dalam 180 dtk setelah Batalkan" lalu `409 Batalkan job dulu sebelum menghapus`. Setelah load turun, job memang berhenti dan cleanup berhasil (`cleanup.json`).
- Dampak: job, pipeline, koneksi, dan slot replikasi tidak bisa dihapus selama beberapa menit. Di T4, teardown 16 job makan sekitar 20 menit.
- Cara mengulang: T6 (load sekitar 20) lalu Batalkan.
- Saran: catat dan tampilkan status "sedang membatalkan", dan periksa titik pembatalan di loop snapshot dan CDC (sinyal abort ke query yang sedang berjalan).

- **Perbaikan** (`perbaikan/batalkan-cepat`, commit `5097e9e` dan `827a4aa`):
  - `cancelRunning()` di ketiga connector hanya menghentikan kueri milik koneksinya sendiri. PG: `pg_cancel_backend`. MySQL: `KILL QUERY` untuk thread yang menjalankan kueri. Mongo: klien ditutup paksa.
  - Runner memanggilnya begitu Batalkan diterima, lalu mengulang tiap 2 dtk sampai run selesai. Putaran ini dihentikan sebelum slot dan publication dihapus.
  - `writeWithIsolation` tidak lagi memecah batch dan mencoba ulang per baris bila penulisan gagal karena dibatalkan. Sebelumnya ia terus mencoba di bawah lock yang sama, dan berpotensi mencatat error record palsu.
  - CDC yang dibatalkan tidak lagi menulis sisa buffer. Status "Sedang membatalkan…" sudah ada di UI dan API (`desiredState`).
- Tes: `test/integration/cancel.test.ts`. Dua kasus: target PG tertahan `LOCK TABLE`, dan sumber MySQL tertahan `LOCK TABLES`. Keduanya harus `cancelled` dalam < 20 dtk, dan slot serta publication terhapus. Kode lama: job masih berjalan setelah 60–240 dtk. Kode baru: lolos. Ada juga `test/unit/writer-cancel.test.ts`. Typecheck, lint, dan 162 tes (21 berkas) lolos.
- Uji ulang. Teardown skrip kini mencatat lama Batalkan, ada opsi baru `t6 --cancelUnderLoad` dan `t3c --cancelAfterS`, dan hasilnya di `t6/t4/t3c-b4-*.json`:

| Skenario | `main` sekarang | Cabang perbaikan |
|---|---|---|
| T6: Batalkan saat beban (load 18–21, 50 permintaan API paralel) | 2,1 dtk | 2,1 dtk |
| T4: 8 job paralel | 2 dtk per job | 2 dtk per job |
| T3c MySQL→PG baris 1 MB | 0,5 dtk (snapshot 500 baris sudah selesai) | 0,5 dtk |
| Kueri tertahan lock (tes integrasi) | > 240 dtk, menunggu sampai lock dilepas | 1–3 dtk |

  Angka "> 180 dtk" di uji awal tidak muncul lagi di `main` sekarang. Batas byte per batch dari B1 memperkecil kueri yang harus ditunggu. Selain itu, sebagian catatan "> 180 dtk" kemungkinan berasal dari skrip uji (lihat T-1 di bawah). Perbaikan ini menangani sisa kasusnya: kueri yang memang lama atau tertahan.

**B5. Tabel PG yang lebar gagal dibuat di MySQL: `Row size too large (> 8126)` (sedang) — diperbaiki (PR #11, sudah digabung ke `main`).**
- Bukti: `t3c-wide.json`, run pg-my. Tabel 200 kolom dengan 50 kolom `varchar(50)` dipetakan apa adanya ke `VARCHAR(50)` utf8mb4. Ukuran baris maksimum potensialnya sekitar 10 KB, melebihi batas InnoDB.
- Saran: di `server/src/connectors/mysql/types.ts`, perkirakan ukuran baris dan alihkan sebagian kolom `VARCHAR` terpanjang ke `TEXT` bila melewati batas, disertai peringatan di rencana.
- Cara mengulang: `t3c --part=wide --dirs=pg-my`.
- **Perbaikan** (commit `43dfd32`, PR #11): modul baru `server/src/connectors/mysql/rowsize.ts` memperkirakan ukuran baris dari tipe native untuk batas InnoDB (8.126 byte) dan batas server (65.535 byte), dengan margin. `compilePipeline` memanggil hook baru `fitTable` milik target MySQL. Kolom `VARCHAR`/`VARBINARY` yang paling banyak menghemat byte diubah menjadi `TEXT`/`BLOB` sampai baris muat. Kolom kunci, kolom berindeks, dan kolom yang tipenya dipilih pengguna tidak diubah. Rencana menyebut kolom yang diubah, atau memperingatkan bila tidak ada yang bisa dipindah.
- Tes: `test/unit/mysql-rowsize.test.ts` (8 tes) dan `test/integration/mysql-rowsize.test.ts` (7 tes ke MySQL sungguhan, dengan tabel sampai 400 kolom dan `varchar(2000)` yang diisi sampai panjang maksimum). Estimasinya tidak lebih longgar dari InnoDB. Tanpa perbaikan, 5 tes gagal. Typecheck, 99 tes unit, dan 36 tes integrasi lolos.
- Hasil uji ulang: lihat T3c di atas.

**B6. Memori tidak dilepas setelah job besar (sedang) — teratasi oleh perbaikan B1 (PR #9); bukan kebocoran.**
- Bukti awal: setelah T3c, tanpa job apa pun, RSS `rm-api` tetap 2,2 GB. Setelah restart terkendali, RSS turun ke 121 MB.
- Penyebab: sebelum perbaikan B1, pembaca mengambil batch berisi ratusan MB, sehingga heap V8 membengkak sampai beberapa GB dan tertahan. Sejak batas byte per batch masuk, puncak memori tetap di bawah 900 MB.
- Uji ulang (lihat T3c): heap JS tidak menahan data job, dengan selisih +0,6 MB setelah 6 job berturut-turut. Di `rm-api`, RSS idle setelah job besar di kelima arah adalah 198–297 MB, tanpa tren naik. Angka ini wajar karena V8 menyimpan sebagian heap untuk dipakai lagi.
- Tidak ada perubahan kode. Skrip diagnostik `server/scripts/mem-diag.ts` dan `server/scripts/heap-diff.ts` disimpan di cabang ini untuk pemeriksaan berikutnya. Heap snapshot tidak disimpan karena bisa berisi isi `server/.env`.

**B7. Job `snapshot_cdc` memegang slot worker selamanya, sehingga job yang mengantre tidak pernah berjalan (sedang) — diperbaiki (sudah digabung ke `main` lewat `gabung/stres`, commit `4c9ad60`).**
- Bukti: T4 tingkat 16. Delapan job berstatus "Menunggu slot worker kosong" sampai job lain dibatalkan.
- Saran: jelaskan perilaku ini di UI dan dokumentasi, misalnya dengan menampilkan "slot dipakai oleh N job CDC". Alternatifnya, pisahkan kapasitas snapshot dan CDC.
- **Perbaikan** (`perbaikan/slot-cdc`, commit `5db5368`):
  - Kapasitas dipisah: `WORKER_SLOTS` (bawaan 8) untuk job yang sedang snapshot atau bersiap, dan `WORKER_CDC_SLOTS` (bawaan 16) untuk job yang streaming CDC.
  - Job yang menyelesaikan snapshot pindah ke sisi CDC dan membebaskan slot snapshot.
  - Migrasi 005 menambah `workers.cdc_slots`.
  - Dasbor dan Pengaturan menampilkan "job snapshot/slot · CDC job/slot CDC". Alasan menunggu menyebut kapasitas mana yang penuh.
- Tes: `test/integration/cdc-slots.test.ts` dan `test/unit/scheduler-capacity.test.ts`.
- Sesudah deploy: Pengaturan menampilkan `snapshot 0/8 · CDC 1/16` saat satu job CDC berjalan.

**B8. Editor pipeline dan endpoint skema gagal dengan HTTP 431 untuk pipeline bertabel banyak (sedang) — diperbaiki (sudah digabung ke `main` lewat `gabung/stres`, commit `4c9ad60`).**
- Bukti: `t5-empty2000.json`, `GET /api/connections/:id/schema?tables=<2000 nama>` → 431 `Request Header Fields Too Large`.
- UI membangun URL yang sama di `components/pipeline/editor.tsx:167`, sehingga pipeline dengan sekitar 1.000 tabel atau lebih tidak bisa dibuka di editor.
- Saran: kirim daftar tabel lewat `POST`, atau minta skema per kelompok (misalnya 100 tabel per permintaan).
- **Perbaikan** (`perbaikan/editor-banyak-tabel`, commit `5caea5d`):
  - Endpoint baru `POST /api/connections/:id/schema { tables, refresh }` (maksimal 20.000 nama), dipakai oleh editor pipeline.
  - `GET ?tables=` tetap ada untuk daftar pendek.
- Tes: `test/integration/schema-many-tables.test.ts` dengan 1.500 tabel. Tanpa perbaikan, 3 dari 4 tes gagal.
- Tes ini semula meninggalkan database `st_many_tables` (1.500 tabel) di setiap run. Diperbaiki di PR #13: `afterAll` kini menghapusnya.

**B9. Katalog MySQL lambat untuk banyak tabel (rendah) — diperbaiki (sudah digabung ke `main` lewat `gabung/stres`, commit `4c9ad60`).**
- Bukti: 17,9 dtk untuk 200 tabel dan 129 dtk untuk 2.000 tabel, sedangkan PostgreSQL 0,1 dtk dan 0,4 dtk.
- Dugaan sebab: kueri `information_schema` dijalankan per tabel. Kueri gabungan untuk satu skema kemungkinan jauh lebih cepat.
- Pengukuran di VM (MySQL 8.0.46, `information_schema_stats_expiry = 86400`; `server/scripts/mysql-katalog.ts` dan `mysql-katalog-probe.ts`): dugaan di atas keliru, karena kuerinya sudah satu per skema. Satu-satunya kueri yang lambat adalah `COLUMNS ⋈ TABLES` dengan `TABLE_ROWS`: 15,3 dtk (200 tabel) dan 128,5 dtk (2.000 tabel) untuk tabel baru, 0,03–0,27 dtk bila statistiknya sudah tersimpan. `COLUMNS`, `STATISTICS`, dan `KEY_COLUMN_USAGE` 0,01–0,15 dtk, baik dingin, hangat, maupun sesudah `systemctl restart mysqld`. `TABLE_ROWS` menyimpan statistik baru ke data dictionary satu commit per tabel bila cache-nya kosong atau kedaluwarsa. Dengan `expiry = 0` (dihitung tanpa disimpan) 100 tabel hanya 21 md, dengan `86400` 7,9 dtk (lihat N3).
- **Perbaikan** (`perbaikan/katalog-mysql`, commit `468c7ca`): estimasi baris dibaca dari `mysql.innodb_table_stats` (3–7 md untuk 2.000 tabel; partisi dijumlahkan). `TABLE_ROWS` hanya untuk engine lain atau bila skema `mysql` tidak bisa dibaca, dengan `MAX_EXECUTION_TIME(5000)`. Bila tidak ada estimasi, snapshot menghitung sendiri seperti sebelumnya.
- Tes: `test/integration/mysql-katalog.test.ts` (63 tabel baru, InnoDB, berpartisi, MyISAM). Kode lama 4,0–4,2 dtk dan gagal, kode baru 0,09 dtk. Typecheck, lint, dan semua tes lolos.
- Uji ulang lewat API (tabel baru):

| | Sebelum | Sesudah |
|---|---|---|
| 200 tabel, katalog pertama | 17,9 dtk | 0,08 dtk |
| 2.000 tabel, katalog pertama | 129 dtk | 0,60 dtk |
| 2.000 tabel, refresh (termasuk tulis `schema_cache`) / cache | – | 0,58 / 0,08 dtk |

**B10. Penerapan CDC ke target MongoDB lambat (±650 peristiwa/dtk) dan tidak memakai CPU (sedang) — sebagian diperbaiki (sudah digabung ke `main` lewat `gabung/stres`, commit `4c9ad60`); sasaran 3.000/dtk belum tercapai.**
- Bukti 1: T8 PG→Mongo. Laju penerapan datar 400–1.200/dtk dengan CPU `rm-api` 3–8%, dan backlog sekitar 8 juta peristiwa tidak terkejar dalam 30 menit (`t8-mongo.json`).
- Bukti 2: T3b. PG→Mongo mengejar 90 rb perubahan dengan laju hanya 492/dtk, sedangkan Mongo→PG 4.455/dtk.
- Bukti 3: T7. PG→Mongo tertinggal di 10 menit pertama pada 300/dtk.
- Dugaan sebab: tiap peristiwa ditulis satu per satu ke cluster jarak jauh dengan satu round-trip, sehingga laju dibatasi latensi jaringan dan replikasi, bukan CPU.
- Saran: kelompokkan peristiwa ke `bulkWrite` (ordered per kunci, paralel antar kunci) dan ukur write concern yang dipakai.
- Cara mengulang: `t8 --dirs=pg-mg` atau `t3b --dirs=pg-mg`.

**Hambatan dan saran konfigurasi**
- **Target MongoDB** paling lambat untuk CDC (B10). Untuk beban perubahan tinggi ke Mongo, saat ini kapasitas amannya sekitar 500 perubahan/dtk.
- **Target MySQL** adalah arah paling lambat di antara target relasional: snapshot 7–12 rb/dtk, CDC berkelanjutan sekitar 2.000/dtk, dan update kunci panas sekitar 480/dtk. Perbesar `innodb_buffer_pool_size` (saat ini 128 MB) dan pertimbangkan penulisan CDC ke MySQL dengan batch atau multi-row yang lebih besar.
- **`WORKER_SLOTS=8` terlalu besar untuk 2 core.** Empat job sudah membuat load sekitar 6. Sarannya sekitar 2 slot per core (4 di mesin ini).
- **`max_slot_wal_keep_size=-1`.** Snapshot baris besar sempat membuat slot menahan WAL 4,5 GB. Batas, misalnya 20–50 GB, mencegah disk penuh bila job macet, dengan risiko slot dibatalkan.
- **`batchSize`:** turunkan untuk tabel dengan kolom besar (lihat B1/B3).

- **Perbaikan** (`perbaikan/cdc-mongo-bulk`, commit `748239f`, `f6fd17d`, dan `d2ab734`):
  - Hasil pengukuran ke cluster (`server/scripts/mongo-bench.ts`): ping 2 md. Write concern klien tidak diatur, bawaan cluster `{w: "majority"}` (implisit). Satu `updateOne`: 64,8 md (majority) dibanding 1,3 md (`w:1`).
  - `server/src/connectors/mongodb/bulk.ts`: satu run operasi satu-dokumen diringkas per `_id`. Yang terakhir menang, hapus diikuti sisip/upsert menjadi `replace`, dan `$set` digabung. Kombinasi yang tidak pasti setara tidak diringkas. Hasilnya dibagi ke partisi menurut hash `_id` (`RM_MONGO_WRITE_PARALLEL`, bawaan 4) dan ditulis paralel. Urutan per dokumen tetap dijaga oleh `groupBulk` (#8).
  - Koleksi dengan indeks unik lain dan operasi banyak dokumen (embedding) tetap di jalur berurutan.
  - Runner CDC: pembaca mengisi batch berikutnya selagi batch sebelumnya ditulis. Checkpoint tetap berurutan, dan memori tetap dibatasi `batchMaxBytes`.
  - Waktu writer kini tercatat di metrik tahap.
- Tes: `test/unit/mongo-bulk.test.ts`, termasuk 300 urutan acak yang dibandingkan dengan model koleksi. `test/integration/mongo-cdc-bulk.test.ts` (database `rm_st_b10test` di cluster): kunci panas, paralelisme, idempoten saat diulang, indeks unik lain, dan embedding. Dua tes pertama gagal di kode lama. Typecheck, lint, dan 169 tes lolos.
- Uji ulang (`t3b/t8/t2-b10-*.json`):

| Skenario | Sebelum (`main`) | Sesudah |
|---|---|---|
| T3b PG→Mongo, kejar 90 rb perubahan | 211 dtk (427/dtk; uji awal 492/dtk) | 68,5 dtk (**1.314/dtk**); 0 beda |
| T8 PG→Mongo, 30 menit | ±16 % dari ±8 jt peristiwa (±650/dtk) | 78 % dari 6,1 jt peristiwa (rata-rata ±2.400/dtk, puncak 4.450/dtk); belum selesai, validasi tidak dijalankan |
| T2 PG→Mongo 500/dtk | stabil, lag ±1,4 dtk | stabil, lag 1,2 dtk; 0 beda |

- **Belum tercapai: sasaran ≥ 3.000/dtk.** Benchmark di cluster uji dengan write concern majority hanya mencapai 1,2–3,7 rb op/dtk (berubah-ubah mengikuti beban cluster bersama), sedangkan `w:1` mencapai 4,7–7,8 rb op/dtk. Paralelisme 1–16 tidak konsisten membantu. Mengirim partisi dengan `w:1` lalu satu perintah terakhir dengan majority juga tidak membantu. Jadi batasnya adalah kecepatan secondary menerapkan dan menjurnal penulisan, bukan latensi per perintah. Ini konfigurasi replica set yang tidak boleh diubah di uji ini. Di T8 sempat ada 10 menit laju turun ke 400–600/dtk dengan CPU `rm-api` 2–5 %, yang juga menunjuk ke cluster.

**B11. Notifikasi `job.completed` hilang bila job dihapus tepat setelah selesai (rendah) — diperbaiki (PR #12, sudah digabung ke `main`).**
- Bukti: log uji ulang B6 mencatat `gagal mencatat notifikasi … violates foreign key constraint "notification_events_job_id_fkey"`.
- Dampak: notifikasi untuk job yang sudah dihapus hilang. Data migrasi tidak terpengaruh. Selain event yang ditolak FK, event yang sudah tercatat juga ikut terhapus bersama job, termasuk antrean pengirimannya, karena `ON DELETE CASCADE`.
- **Perbaikan** (commit `553e614`, PR #12):
  - Migrasi `004_notification_events_job_set_null.sql` mengubah FK menjadi `ON DELETE SET NULL`, sehingga riwayat dan pengiriman yang tertunda tetap ada.
  - `emitEvent` mencatat event tanpa rujukan job bila job sudah tidak ada, termasuk bila job terhapus di antara pencarian dan pemeriksaan FK. Kanal yang dibatasi ke job itu tetap menerimanya.
  - Celah laten ikut ditutup: kalau `emitEvent` gagal di dalam transaksi (scheduler, alert lag CDC), transaksi pemanggil ikut batal. Kini `emitEvent` memakai savepoint.
- Tes: `test/integration/notifications-deleted-job.test.ts` (4 tes; tanpa perbaikan 3 gagal). Typecheck, 99 tes unit, dan 32 tes integrasi lolos.
- Uji ulang lewat aplikasi: `rm-api` menerapkan migrasi 004 saat restart. 6 job yang dihapus tepat setelah selesai menghasilkan 6 event `job.completed` yang tetap tersimpan (`job_id` NULL), tanpa satu pun peringatan FK. Log `rm-api` bersih tanpa restart. Lihat `b11/uji-ulang.txt`.

**Temuan baru selama perbaikan B2, B4, B9, dan B10:**
- **T-1 (skrip uji, sudah diperbaiki di `stress.ts`):** saat penjaga sumber daya aktif, teardown tidak menunggu Batalkan. `waitFor` langsung berhenti karena `guardCheck()`, sehingga skrip menulis "tidak berhenti dalam 180 dtk setelah Batalkan", lalu menghapus database dan memutus job yang sebenarnya sedang berhenti. Teardown kini tetap menunggu (tanpa pemeriksaan penjaga) dan mencatat lama Batalkan. Sebagian catatan "> 180 dtk" di uji awal (T3c dan T4, keduanya dengan penjaga aktif) kemungkinan berasal dari sini.
- **N1. Batas tulis cluster Mongo bersama (infrastruktur):** dengan write concern majority bawaan cluster, laju penerapan ke Mongo dibatasi kecepatan secondary, yaitu 1,2–3,7 rb op/dtk dan berubah-ubah mengikuti beban cluster lain. Sasaran 3.000/dtk (B10) bergantung pada cluster ini. Pilihannya: secondary yang lebih cepat, atau write concern yang lebih longgar bila pemilik data menerimanya (misalnya `w=1` di URI koneksi target).
- **N2. Tes "CDC under load…" (`monitoring.test.ts`) tidak stabil:** gagal 2 dari 7 run di cabang B2 (validasi menemukan selisih 1 tepat setelah `idle`), tapi lolos 3 dari 3 run di kode lama dan 4 run terakhir di cabang B2. Belum ada penyebab yang terbukti. Commit `38c4e3f` di `gabung/stres` membuat tes B2 tidak bergantung pada kecepatan mesin, dan menghapus 1,2 juta baris sisa tes B2 yang memperlambat tes berikutnya. Sesudah penggabungan, dua run penuh di VM (9 dan 10 Desember) lolos semua. Tetap perlu dipantau.
- **N3. Statistik `information_schema` MySQL disimpan per tabel dengan commit (konfigurasi):** setiap kali cache statistik tabel kosong atau kedaluwarsa (`information_schema_stats_expiry`, bawaan 24 jam), MySQL menyimpan statistik baru satu commit per tabel. Di disk VM yang fsync-nya lambat itu ±64–79 md per tabel. Alat lain yang membaca `TABLES.TABLE_ROWS` atau `STATISTICS.CARDINALITY` untuk banyak tabel akan terkena hal yang sama (lihat B9).
- **N4. Batas waktu di tes ikut `TEST_SLOW_FACTOR`:** `server/.env` di VM mengatur `TEST_SLOW_FACTOR`, sehingga batas kinerja yang ikut diskalakan bisa lolos untuk kode yang lambat. Tes B9 memakai batas tetap karena alasan ini.

**Hal yang bukan bug, dicatat agar tidak diulang:** deadlock di T8 berasal dari penulis uji. Load tinggi di T6 sebagian besar disebabkan pembangkit beban di mesin yang sama.

**Perubahan pada skrip uji** (kekeliruan uji, bukan bug aplikasi): `waitCaughtUp` kini bisa menunggu penghitung `applied` mencapai nilai minimum (dipakai di T3a, T3c, dan T5); cleanup tidak lagi gagal total bila Mongo tidak terjangkau; ada opsi `--no-mongo`; dan tabel lebar bersumber MySQL memakai `varchar(20)`, karena 50 × `varchar(50)` tidak bisa dibuat di InnoDB.

**Cabang perbaikan:**
- `perbaikan/batas-byte-batch` (commit `5e9e306`) memperbaiki B1. Sudah digabung ke `main` lewat PR #9.
- `perbaikan/paket-mysql` (commit `2577625`) memperbaiki B3. Sudah digabung ke `main` lewat PR #10.
- `perbaikan/ukuran-baris-mysql` (commit `43dfd32`) memperbaiki B5. Sudah digabung ke `main` lewat PR #11.
- B6 teratasi oleh perbaikan B1, tanpa perubahan kode tambahan.
- `perbaikan/notifikasi-job-dihapus` (commit `553e614`) memperbaiki B11. Sudah digabung ke `main` lewat PR #12. Migrasi 004 sudah diterapkan ke metadata DB `rm-api` di VM uji.
- B2, B4, B7, B8, B9, dan B10 digabung bersama lewat `gabung/stres` ke `main`, commit `4c9ad60` (9 Desember 2026, tanpa PR, sesuai tugas `tugas/deploy-stres`):
  - `perbaikan/lag-posisi-sumber` memperbaiki B2.
  - `perbaikan/batalkan-cepat` memperbaiki B4.
  - `perbaikan/slot-cdc` memperbaiki B7. Cabang `perbaikan/slot-cdc-ui` tidak ikut digabung.
  - `perbaikan/editor-banyak-tabel` memperbaiki B8.
  - `perbaikan/katalog-mysql` memperbaiki B9.
  - `perbaikan/cdc-mongo-bulk` memperbaiki sebagian B10.
  - Ditambah commit `38c4e3f` untuk tes B2.
- `perbaikan/tes-banyak-tabel` (commit `29975c4`) membuat tes B8 menghapus `st_many_tables`. Sudah digabung ke `main` lewat PR #13 (commit `7809845`).

**Deploy dan uji sesudah penggabungan (VM, 9–10 Desember 2026):**
- Cadangan metadata DB sebelum deploy: `~/cadangan/universal_migrator-2026-12-09.sql` di VM (tidak di-commit). Migrasi 005 sudah terpasang sejak 6 Desember.
- Tes penuh di `main` `4c9ad60`: typecheck lolos, 28 berkas dan 189 tes lolos, 0 gagal, termasuk `mysql-rowsize`. Hasil yang sama pada run ulang 10 Desember.
- `rm-api` dan `rm-web` berjalan dari build `main` `4c9ad60` (`active active`, `/api/health` 200, log bersih). PR #13 hanya mengubah tes, jadi tidak perlu deploy ulang.
- Uji cepat (`stress.ts t2 --rates=200 --stepMin=1 --seed=20000 --stopCdc`): `snapshot_cdc` 20 rb baris, lalu 1 menit insert/update/delete 200/dtk. Hasil: `t2-deploy-cepat.json` (9 Desember) dan `t2-deploy-cepat-ulang.json` (10 Desember).

| Arah | Terapan rata-rata | Lag | Lag ~0 sesudah tulis berhenti | Validasi `full` | Hentikan CDC | Slot/publication tersisa |
|---|---|---|---|---|---|---|
| PG→PG (9 / 10 Des) | 190 / 183 per dtk | ±0,6–0,7 dtk, stabil | 6 dtk | lolos, 0 beda | `completed` dalam 1 dtk | tidak ada |
| PG→MySQL (9 / 10 Des) | 186 / 182 per dtk | ±0,55–0,75 dtk, stabil | 6 dtk | lolos, 0 beda | `completed` dalam 1 dtk | tidak ada |

## 5. Tidak teruji dan alasannya

- **Arah Mongo di atas 500/dtk (T2), dan T4/T6 untuk Mongo:** dibatasi oleh batas dokumen dan beban cluster bersama. MySQL→Mongo, Mongo→MySQL, dan Mongo→Mongo hanya diuji di T1.
- **T8 PG→Mongo validasi akhir:** backlog tidak terkejar dalam batas waktu 30 menit, baik sebelum maupun sesudah perbaikan B10 (sesudahnya 78 % diterapkan).
- **T1 5 juta baris untuk MySQL→MySQL:** tidak dijalankan karena waktu (pengisian MySQL lambat).
- **T3c baris besar PG/MySQL pada kode `main`:** tidak ada arah yang selesai (OOM, EPIPE, penjaga sumber daya). Dengan perbaikan B1, kelima arah lolos.
- **T4 tingkat 8/16, fase tulis serentak dan validasi:** penjaga sumber daya aktif (load 8–10 di 2 core). Fase tulis dan validasi hanya dibuktikan untuk 4 job.
- **T5 job dengan 2.000 tabel:** terhenti oleh B8 sebelum job dibuat.
- **T6 validasi akhir:** penjaga sumber daya aktif di akhir tahap. Pengukuran API tetap lengkap.
