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
| Kebocoran 60 mnt pg-pg ±200 op/dtk + 20 siklus jeda/lanjut | **Tidak ada kebocoran**: koneksi dan fd kembali ke dasar, slot dibersihkan, data identik |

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

## Yang tidak diuji

- Kebocoran untuk arah selain pg-pg (MySQL, MongoDB, Oracle, SQL Server sebagai sumber) dan durasi lebih dari
  60 menit; RSS diukur untuk proses `rm-api` saja (`rm-web` tidak).
- Throughput berulang hanya skenario `throughput_cdc`; 12 skenario ketahanan lain tidak diulang 15×.
- Arah throughput di luar 7 arah yang diminta (mis. my-my, sql-ora, ora-sql).
- Suite integrasi dijalankan di VM ini saja; perilaku di mesin lain dengan disk cepat tidak diukur.
