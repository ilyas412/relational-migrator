# Laporan stabilitas (Fase 3 Tahap 2)

Cabang `fase3/stabilitas`, dari `origin/main` 6d73947. Tanggal uji 2026-12-21, VM yang sama dengan laporan
sebelumnya (disk fsync lambat, PostgreSQL 16, MySQL 8, MongoDB replica set bersama, Oracle Free 23ai,
SQL Server 2022 Developer). Nomor temuan melanjutkan `laporan/stres/LAPORAN.md` (terakhir B11).

## Ringkasan

| Uji | Hasil |
|---|---|
| Akar tes `recovery.test.ts` "MySQL pause saat snapshot" yang tidak stabil | Ditemukan dan diperbaiki: **B12** (race di kode, bukan beban VM) |
| Suite integrasi penuh 3× berturut-turut (sebelum perbaikan, dengan instrumen) | 110/110, 110/110, 110/110 |
| Suite integrasi penuh 3× berturut-turut (sesudah perbaikan + tes baru) | **111/111, 111/111, 111/111** (1.826 / 1.795 / 1.830 dtk, `TEST_SLOW_FACTOR=4`) |
| `ketahanan.ts <arah> throughput_cdc` 15× untuk 7 arah | **105/105 LOLOS**, 0 baris hilang, 0 baris beda |
| `ketahanan.ts <arah> throughput_cdc` 15× untuk 18 arah lain (30–31 Desember) | **270/270 LOLOS**; bersama 7 arah awal semua 25 arah 15/15 |
| Kebocoran 60 mnt pg-pg ±200 op/dtk + 20 siklus jeda/lanjut | **Tidak ada kebocoran**: koneksi dan fd kembali ke dasar, slot dibersihkan, data identik |
| Kebocoran 180 mnt, 5 sumber sekaligus (pg, my, mg, ora, sql → PG) + 5 siklus jeda/lanjut + beban `rm-web` (2026-12-28) | **Tidak ada kebocoran**: RSS `rm-api` +0,9 MB/jam, `rm-web` +2,7 MB/jam, fd dan koneksi kembali ke dasar, data 5 arah identik |
| Kebocoran **12 jam** (rencana 24 jam, dihentikan) pg+my → PG + 23 siklus jeda/lanjut + beban `rm-web` (2026-12-28/29) | **Tidak ada kebocoran**: RSS `rm-web` 156 → 114 MB, `rm-api` 294 → 196 MB, fd 37–44 tanpa tren; data akhir tidak dibandingkan |

## Temuan

### B12. Jeda/batal yang tiba saat CDC baru dimulai hilang; job "running" selamanya

**Gejala.** Tes `recovery.test.ts` "MySQL source: pause during snapshot…" sesekali gagal di suite penuh:
timeout menunggu status `paused` (lebih dari 6 menit, jadi bukan lambat, tetapi menggantung). Di
laporan Oracle tercatat sebagai tes tidak stabil.

**Bukti.**
- 3× suite penuh dengan instrumen (waktu jeda, fase, log job) semuanya lolos; jeda selesai dalam
  670–983 ms dan selalu jatuh di fase `streaming` (snapshot 20.000 baris sudah selesai, CDC baru dibuka).
  Jadi jeda di tes ini tidak terjadi di tengah snapshot, tetapi di sekitar awal CDC.
- Repro terpisah yang memaksa jeda di tengah snapshot (sumber dibatasi 1.000 baris/dtk), 10×: semua lolos
  dalam 318–1.241 ms. Jalur jeda di snapshot sehat.
- Analisis jalur awal CDC: `runner.ts` membuka stream, menulis log "CDC dimulai dari …", lalu baru
  memasang `this.stop.signal.addEventListener("abort", …)` untuk menunggu. Listener `abort` yang dipasang
  pada sinyal yang **sudah** dibatalkan tidak pernah dipanggil (perilaku standar `AbortSignal`). Jeda yang
  tiba di jendela itu hilang: stream berjalan terus, tidak ada yang menunggu sinyal lagi, job tetap
  `running`. Di VM yang sibuk (suite penuh, koneksi binlog lambat) jendela itu melebar dari milidetik
  ke detik.
- Tes `pause-cdc-start.test.ts` melebarkan jendela dengan `RM_TEST_CDC_START_DELAY_MS=8000` dan menjeda
  tepat setelah log "CDC dimulai": **tanpa perbaikan gagal** (`status 30 dtk setelah jeda: expected
  'running' to be 'paused'`), **dengan perbaikan lolos**.

**Perbaikan.** `whenAborted(signal)` di `engine/support.ts` selesai seketika bila sinyal sudah
dibatalkan; dipakai runner saat menunggu stream CDC. `sleep(ms, signal)` juga kembali seketika untuk
sinyal yang sudah dibatalkan. Berlaku untuk jeda, batal, dan "selesaikan CDC" (semuanya lewat sinyal
yang sama), untuk semua konektor sumber.

**Bukan karena beban VM.** Penyebabnya race di kode, bukan lambatnya VM, jadi tidak ada timeout yang
dinaikkan dan `TEST_SLOW_FACTOR` tidak perlu diubah untuk tes ini. (`TEST_SLOW_FACTOR=4` tetap dipakai
untuk suite penuh di VM ini karena disk fsync-nya lambat, seperti sebelumnya.)

**Sisa yang diketahui.** Listener `abort` per-chunk di pembaca snapshot Oracle dan SQL Server dipasang
setelah `await acquire()`; jeda yang jatuh di antara keduanya tidak membatalkan query yang sedang jalan,
tetapi pembaca tetap berhenti di batch berikutnya (mereka memeriksa `signal.aborted` per batch). Tidak
menggantung, hanya bisa terlambat satu batch.

## Throughput CDC berulang

Perintah: `server/scripts/ulang-throughput.sh <arah> 15` (memanggil `ketahanan.ts <arah> throughput_cdc`).
Tiap run: 3.000 insert kecil, 1 transaksi 3.000 insert, lalu 1.500 update + 499 delete kecil; LOLOS berarti
sumber dan target identik (jumlah baris dan hash isi) setelah tiap fase. Bukti per run:
`hasil/throughput/<arah>-<n>.json`, ringkasan `hasil/throughput/<arah>.tsv`.

| Arah | LOLOS | Baris hilang/beda | Durasi run min / median / maks (dtk) | Identik setelah commit transaksi besar (dtk) |
|---|---|---|---|---|
| pg-pg | 15/15 | 0 | 25 / 26 / 27 | 2.2–2.3 |
| ora-pg | 15/15 | 0 | 137 / 142 / 161 | 2.5–2.7 |
| pg-ora | 15/15 | 0 | 26 / 28 / 29 | 2.5–3.1 |
| sql-pg | 15/15 | 0 | 431 / 454 / 557 | 2.3–4.7 |
| pg-sql | 15/15 | 0 | 31 / 34 / 37 | 2.3–2.5 |
| my-pg | 15/15 | 0 | 27 / 31 / 35 | 2.2–2.3 |
| mg-pg | 15/15 | 0 | 385 / 422 / 528 | 0.3–2.5 |

Durasi sql-pg dan mg-pg lebih panjang karena skrip uji sendiri menulis ke sumber satu per satu jauh lebih
lambat: 3.000 insert kecil ~13 baris/dtk ke SQL Server dan ke cluster MongoDB bersama (lewat jaringan),
dibanding ~880 baris/dtk ke PostgreSQL. Itu laju penulisan ke sumber, bukan laju CDC: tiap fase tetap identik
dalam 0,3–4,7 dtk setelah penulisannya selesai. Tidak ada run yang gagal, jadi tidak ada bug data yang perlu
dikejar di bagian ini.

Kode yang diuji: layanan produksi `rm-api` (build `origin/main` 6d73947). Perbaikan B12 tidak memengaruhi
jalur ini (hanya jendela awal CDC saat ada jeda/batal).

### 9 arah tambahan (30 Desember)

Perintah dan syarat LOLOS sama. Kode `main` c95c740, dijalankan sesi Testing terhadap instans uji (unit systemd
sementara `rm-api-uji` di :4700, meta DB `rm_test_meta`; `KETAHANAN_API`/`KETAHANAN_API_UNIT`), bukan produksi.
PID unit uji tidak berubah sepanjang uji; PID `rm-api` produksi sama di awal dan akhir tiap arah. Oracle dan SQL
Server hidup bersamaan. Bukti per run ada di `hasil/throughput/<arah>-<n>.json`, ringkasannya di `<arah>.tsv`.

| Arah | LOLOS | Baris hilang/beda | Durasi run min / median / maks (dtk) | Identik setelah commit transaksi besar (dtk) |
|---|---|---|---|---|
| my-my | 15/15 | 0 | 29 / 33 / 38 | 2.2–10.6 |
| sql-ora | 15/15 | 0 | 446 / 472 / 591 | 2.7–7.5 |
| ora-sql | 15/15 | 0 | 151 / 168 / 352 | 3.1–4.6 |
| pg-my | 15/15 | 0 | 25 / 27 / 31 | 2.2–6.5 |
| pg-mg | 15/15 | 0 | 23 / 24 / 27 | 2.3–2.4 |
| my-mg | 15/15 | 0 | 27 / 32 / 40 | 2.3–2.4 |
| mg-my | 15/15 | 0 | 343 / 372 / 393 | 2.3–5.2 |
| mg-mg | 15/15 | 0 | 412 / 443 / 527 | 2.4–2.6 |
| sql-sql | 15/15 | 0 | 456 / 470 / 502 | 3.7–6.3 |

Sumber SQL Server dan MongoDB lagi-lagi lambat ditulis skrip uji (~11–14 baris/dtk), Oracle ~47 baris/dtk. Itu
sebabnya run sql-ora, sql-sql, mg-my, mg-mg lama. Puncak 10,6 dtk di my-my hanya satu run; 6 dari 15 run 2,2–2,3 dtk, 8 run 4,4–5,0 dtk (median 4,4 dtk).
Sesudah uji tidak ada sisa: 0 job aktif, 0 slot, 0 DB uji, unit uji dihentikan.

Sembilan arah sisanya tidak sempat karena anggaran 8 jam habis. Hasilnya di bagian berikut.

### 9 arah sisa (30–31 Desember)

Perintah dan syarat LOLOS sama. Kode `main` 0a96db5 (kode engine sama dengan c95c740), instans uji yang sama
(`rm-api-uji` :4700, meta DB `rm_test_meta` baru), bukan produksi. PID unit uji tidak berubah sepanjang uji; PID
`rm-api` produksi sama di awal dan akhir tiap arah. Oracle dan SQL Server hidup bersamaan. Mulai 30-12 00:15,
selesai 31-12 09:50 (9 j 34 m). Bukti per run di `hasil/throughput/<arah>-<n>.json`, ringkasan di `<arah>.tsv`.

| Arah | LOLOS | Baris hilang/beda | Durasi run min / median / maks (dtk) | Identik setelah commit transaksi besar (dtk) |
|---|---|---|---|---|
| my-ora | 15/15 | 0 | 26 / 31 / 42 | 0.6–2.8 (median 2.7) |
| my-sql | 15/15 | 0 | 38 / 43 / 49 | 2.3–3.3 (median 2.4) |
| ora-ora | 15/15 | 0 | 136 / 142 / 173 | 2.6–3.0 (median 2.7) |
| ora-my | 15/15 | 0 | 151 / 161 / 174 | 2.5–5.5 (median 4.9) |
| ora-mg | 15/15 | 0 | 131 / 140 / 156 | 2.7–2.8 (median 2.7) |
| mg-ora | 15/15 | 0 | 376 / 388 / 402 | 0.5–3.0 (median 2.8) |
| mg-sql | 15/15 | 0 | 376 / 393 / 453 | 2.6–3.3 (median 2.9) |
| sql-my | 15/15 | 0 | 480 / 506 / 581 | 4.5–8.9 (median 6.8) |
| sql-mg | 15/15 | 0 | 458 / 473 / 512 | 2.5–6.9 (median 4.7) |

Run ora-*, mg-* dan sql-* lama karena skrip uji menulis sumber lambat (Oracle ~47 baris/dtk, MongoDB dan SQL Server
~11–14 baris/dtk), bukan karena migrator: data identik 0,5–8,9 dtk sesudah commit. Sesudah uji: 0 slot, unit uji
dihentikan. Dengan 7 arah awal dan 9 arah tambahan, semua 25 arah sudah 15/15.

## Kebocoran sumber daya (60 menit)

Perintah: `npx tsx server/scripts/uji-bocor.ts 60 200 20`. Job PG→PG snapshot+CDC (50.000 baris awal) di
`rm-api` produksi; 2 sesi penulis, 60% insert / 30% update / 10% delete, laju nyata **200 op/dtk**, total
**720.080 operasi**. Sampel tiap 10 dtk (360 sampel): RSS dan fd dari `/proc/<MainPID rm-api>`, koneksi per
database dari `pg_stat_activity` (tanpa koneksi skrip uji), slot replikasi `rm_slot_*`. Bukti lengkap:
`hasil/bocor.json`.

| Menit | Keadaan | RSS (MB) | fd | Koneksi sumber | Koneksi target | Slot (total/aktif) |
|---|---|---|---|---|---|---|
| 0 | dasar, sebelum job | 308 | 25 | 0 | 0 | 0/0 |
| 0 | CDC berjalan | 308 | 31 | 2 | 4 | 1/1 |
| 6 | CDC | 287 | 29 | 2 | 1 | 1/1 |
| 12 | CDC | 290 | 28 | 2 | 1 | 1/1 |
| 18 | CDC | 292 | 28 | 2 | 1 | 1/1 |
| 24 | CDC | 292 | 28 | 2 | 1 | 1/1 |
| 30 | CDC | 293 | 27 | 2 | 1 | 1/1 |
| 36 | CDC | 293 | 27 | 2 | 1 | 1/1 |
| 42 | CDC | 293 | 27 | 2 | 1 | 1/1 |
| 48 | CDC | 293 | 28 | 2 | 1 | 1/1 |
| 54 | CDC | 293 | 29 | 2 | 1 | 1/1 |
| 60 | sebelum job dihapus | 294 | 27 | 2 | 1 | 1/1 |
| 60 | 10 dtk setelah job dihapus | 294 | **25** | **0** | **0** | **0/0** |

- RSS min 263 MB, maks 308 MB, akhir 294 MB: datar setelah 6 menit pertama (tidak tumbuh 720 rb operasi).
- fd maks 35 (sesaat saat lanjut), kembali ke 25 = dasar.
- Koneksi maks sumber 3, target 4 (pool tulis snapshot); di CDC stabil 2 dan 1.

**20 siklus jeda/lanjut** (tiap ±2 mnt 50 dtk, sampel 5 dtk setelah jeda): jeda selesai dalam 518–1.035 ms,
lanjut 2.541–4.085 ms. Saat dijeda di **semua 20 siklus**: koneksi sumber 0, koneksi target 0, fd 25–26
(dasar 25), RSS 273–293 MB. Slot replikasi tetap 1 selama dijeda (memang dipertahankan supaya CDC lanjut
tanpa celah) dan hilang setelah job dihapus.

**Data:** setelah penulisan berhenti, sumber dan target sama: 410.413 baris, hash isi sama.

## Kebocoran sumber daya, 5 sumber sekaligus (180 menit)

Tanggal uji 2026-12-28, `rm-api`/`rm-web` produksi build `origin/main` f7ae2db. Perintah (dari `server/`):
`npx tsx scripts/uji-bocor-semua.ts 180 30`. Lima job Snapshot + CDC berjalan bersamaan, semua ke
PostgreSQL: pg (`st_bocor5_pg_src`, 50 op/dtk), my (`st_bocor5_my_src`, 50 op/dtk), mg (`rm_mx_bocor5_src`,
2 op/dtk), ora (`RM_BOCOR5_SRC`, 20 op/dtk), sql (`rm_bocor5_src`, 20 op/dtk). Total **1.270.695 operasi**
(pg 540.012, my 538.143, ora 112.899, sql 58.044, mg 21.597). Selama uji, halaman `rm-web` (`/jobs`,
detail job, log, dasbor) dan API job diminta tiap 10 dtk: **5.365 permintaan, 0 galat**. Sampel tiap 10 dtk
(1.080 sampel): RSS dan fd `rm-api`, RSS `rm-web` (proses utama + anak), socket `rm-api` per port tujuan,
koneksi per database dari `pg_stat_activity` (termasuk metadata `universal_migrator`), slot replikasi.
Bukti: `hasil/bocor-semua.json`, `hasil/bocor-semua.log`.

| Menit | Keadaan | RSS api (MB) | fd api | RSS web (MB) | Socket api ke sumber/target | Slot |
|---|---|---|---|---|---|---|
| 0 | dasar, sebelum job | 257 | 25 | 143 | 5432:4 | 0 |
| 1 | CDC berjalan | 258 | 62 | 143 | 1433:2 1521:7 3306:8 5432:15 27017:8 | 1/1 |
| 60 | CDC | 261 | 54 | 150 | 1433:2 1521:2 3306:4 5432:15 27017:9 | 1/1 |
| 120 | CDC | 262 | 53 | 153 | 1433:2 1521:2 3306:4 5432:15 27017:8 | 1/1 |
| 180 | sebelum job dihapus | 262 | 53 | 156 | 1433:1 1521:2 3306:4 5432:16 27017:8 | 1/1 |
| 180 | 15 dtk setelah job dihapus | 262 | 31 | 156 | 5432:9 | **0** |
| 181 | 60 dtk setelah job dihapus | 262 | **22** | 156 | **5432:1** | **0** |

- RSS `rm-api` 258–262 MB, kemiringan paruh kedua **+0,9 MB/jam**: datar selama 1,27 juta operasi.
- RSS `rm-web` 143–160 MB, akhir 156 MB, kemiringan paruh kedua **+2,7 MB/jam** (naik pelan, bukan
  kebocoran yang jelas; perlu uji lebih lama untuk memastikan, lihat "Yang tidak diuji").
- fd `rm-api` 52–69 selama CDC, tanpa tren (−0,6/jam); 60 dtk setelah job dihapus 22 (dasar 25).
- Setelah job dihapus, socket ke 1433/1521/3306/27017 dan koneksi ke database uji langsung 0. Koneksi
  `universal_migrator` turun 9 → 1 dalam 60 dtk (pool metadata, `max: 20`, koneksi menganggur ditutup sendiri).

**5 siklus jeda/lanjut semua job** (tiap 30 mnt): jeda 1.163–2.216 ms, lanjut 544–2.178 ms. Saat dijeda di
semua siklus: socket ke 1433/1521/3306/27017 = 0 dan tidak ada koneksi ke database uji. Yang tersisa hanya
koneksi pool metadata (`universal_migrator` 13–20, semuanya port 5432; fd 39–46) yang terpakai oleh
permintaan jeda/lanjut dan beban `rm-web`, lalu ditutup sendiri saat menganggur. Slot PG tetap 1 selama dijeda
(dipertahankan agar CDC lanjut tanpa celah) dan hilang setelah job dihapus.

**Data:** setelah penulisan berhenti, sumber dan target sama untuk kelima arah (jumlah baris, `sum(id)`,
`sum(qty)`): pg 290.036, my 288.369, ora 76.910, sql 49.138, mg 4.275 baris. Tidak ada job gagal.
Database uji dihapus oleh skrip di akhir uji.

## Kebocoran `rm-web` jangka panjang (12 jam, rencana 24 jam)

**Uji ini hanya berjalan 12 jam, bukan 24 jam.** Dimulai 2026-12-28 19:23 WIB terhadap `rm-api`/`rm-web` produksi
(build f7ae2db, proses yang sama dengan uji 180 menit, tanpa restart). Pada menit ke-717 skrip berhenti karena
sesi login skrip kedaluwarsa (`SESSION_TTL_HOURS` bawaan 12 jam, API membalas 401); pembersihan otomatis juga kena
401, jadi sisa job dibersihkan manual dengan mode `bersih`. Uji ulang 24 jam sempat dimulai lalu dihentikan atas
keputusan pemilik pada menit ke-20: data 12 jam dipakai. Skrip kini login ulang saat 401 dan sebelum sesi habis.

Perintah: `npx tsx scripts/uji-bocor-semua.ts 1440 30 --sumber=pg,my --keluaran=bocor-web-24j`. Dua job
Snapshot + CDC (pg dan my, masing-masing 50 op/dtk) ke PostgreSQL, sekitar **4,2 juta operasi** (pg 2.140.664,
my 2.059.424 sampai menit 717); halaman dan API `rm-web` diminta tiap 10 dtk; jeda/lanjut semua job tiap 30 mnt.
Oracle, SQL Server, dan cluster MongoDB bersama tidak dipakai (redo/archivelog Oracle Free dan beban cluster
bersama selama 24 jam). Bukti: `hasil/bocor-web-12j-terputus.log` (sampel tiap 10 mnt; JSON tidak terbentuk karena
skrip berhenti sebelum selesai).

| Menit | RSS api (MB) | fd api | RSS web (MB) |
|---|---|---|---|
| 0 (dasar, sebelum job) | 294 | 25 | 156 |
| 121 | 296 | 38 | 137 |
| 242 | 277 | 37 | 121 |
| 363 | 221 | 38 | 122 |
| 484 | 224 | 37 | 121 |
| 605 | 196 | 38 | 109 |
| 717 (sampel terakhir) | 196 | 38 | 114 |

- RSS `rm-web` 109–156 MB; kemiringan 6 jam terakhir **−1,8 MB/jam**. Kenaikan +2,7 MB/jam di uji 180 menit
  tidak berlanjut; memori turun lalu datar di sekitar 110–122 MB.
- RSS `rm-api` 196–372 MB (puncak sesaat 372 MB di menit 101), kemiringan 6 jam terakhir −6,4 MB/jam.
- fd `rm-api` 37–44 selama CDC, tanpa tren.
- 23 siklus jeda/lanjut: jeda 529–1.823 ms, lanjut 517–2.080 ms; saat dijeda fd 31–33 dan tidak ada socket ke
  sumber MySQL (hanya 5432 dan koneksi masuk).
- Tidak diukur karena skrip berhenti: perbandingan data akhir sumber/target, fd dan koneksi setelah job dihapus,
  jumlah galat `rm-web` (penghitung hanya ditulis di akhir).

## Yang tidak diuji

- Kebocoran lebih dari 12 jam (uji 24 jam dihentikan di jam ke-12, lihat di atas); perbandingan data dan galat
  `rm-web` pada uji 12 jam tidak terukur. Target selain PostgreSQL tidak diuji untuk kebocoran.
- Throughput berulang hanya skenario `throughput_cdc`; 12 skenario ketahanan lain tidak diulang 15×.
- Suite integrasi dijalankan di VM ini saja; perilaku di mesin lain dengan disk cepat tidak diukur.
