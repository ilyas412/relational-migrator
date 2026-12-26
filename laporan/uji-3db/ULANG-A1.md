# Uji ulang perbaikan A1 (data CDC hilang saat koneksi putus)

Dijalankan 26 Desember 2026 di VM, cabang `fix/a1-cdc-checkpoint` 9b744d4 (perbaikan 9f0494b di
`server/src/engine/runner.ts`). Instance uji saja; produksi tidak disentuh. SQL Server dan Oracle hidup bersamaan
(tidak ada job produksi aktif). Hasil mentah di `hasil-a1/`.

**Status: semua langkah Tahap 1 dijalankan; satu-satunya GAGAL adalah 2 skenario ketahanan mg-sql yang juga GAGAL
pada kode `main` tanpa perbaikan (pembanding di bawah), jadi bukan regresi dari perbaikan A1.** Uji sempat berhenti di
situ sesuai aturan; pengguna lalu meminta A1 diselesaikan, jadi ketahanan ora-my dijalankan dan Tahap 2 dikerjakan,
dengan kedua GAGAL lama dicatat sebagai butir terbuka di luar A1.

Semua kasus A1 (`x.ts` kasus 4 koneksi diputus) LOLOS: mg-sql 3/3 run, ora-my 3/3 run, plus tujuh arah lain.

## Hasil

| Langkah | Hasil | Berkas |
| --- | --- | --- |
| 1a `cdc-write-failure.test.ts` | 1/1 lolos | `hasil-a1/langkah1-cdc-write-failure.txt` |
| 1b suite penuh (`TEST_SLOW_FACTOR=4`, kelima DB hidup) | 79 berkas, 453 tes lolos, 0 gagal (`mysql-rowsize` juga lolos) | `hasil-a1/langkah1-suite-penuh.txt` |
| 2 `x.ts mg-sql`, 3 run | 8/8, 8/8, 8/8 LOLOS; kasus 4: 8, 2, 6 soket diputus | `langkah2-mg-sql-ora-my-ke1.txt`, `langkah2-mg-sql-ke2.txt`, `-ke3.txt` |
| 2 `x.ts ora-my`, 3 run | 8/8, 8/8, 8/8 LOLOS; kasus 4: 12 soket diputus tiap run | `langkah2-ora-my-ke1..3.txt` |
| 3 `x.ts` pg-sql sql-pg sql-ora ora-sql ora-pg mg-pg pg-mg | 54 LOLOS, 0 GAGAL, 2 INFO (pg-mg kasus 6/7, target MongoDB) | `langkah3-tujuh-arah.txt` |
| 4 ketahanan pg-pg | 29 LOLOS, 4 TERTANGANI, 0 GAGAL | `langkah4-ketahanan-pg-pg.log`, `ketahanan/pg-pg.json` |
| 4 ketahanan mg-sql | 26 LOLOS, 2 TERTANGANI, 3 LEWAT, **2 GAGAL** | `langkah4-ketahanan-mg-sql.log`, `ketahanan/mg-sql.json` |
| 4 ketahanan ora-my | 30 LOLOS, 3 TERTANGANI, 0 GAGAL | `langkah4-ketahanan-ora-my.log`, `ketahanan/ora-my.json` |

Langkah 2 run pertama dijalankan sebagai `x.ts mg-sql ora-my` dalam satu proses; ora-my gagal di penyiapan skrip
(lihat "Cacat skrip x.ts"). Atas permintaan pengguna, langkah 2 lalu dijalankan per arah dalam proses terpisah
(`x.ts mg-sql`, `x.ts ora-my`), tiga kali masing-masing; mg-sql run pertama diambil dari run gabungan itu (8/8).

## Ketahanan mg-sql: 2 GAGAL (juga di `main`)

```
[mg-sql target_bentrok_unik] GAGAL: skenario error: Incorrect syntax near '('.
[mg-sql nilai_ekstrem] GAGAL: 0 sama, 0 error record, 14 beda/hilang tanpa error; 2000 baris normal ikut gagal; job running
```

- `target_bentrok_unik`: skenario sendiri gagal membuat indeks unik tambahan di target SQL Server (galat sintaks dari
  pernyataan skenario), sebelum ada yang diuji. Dugaan: dialek SQL Server di `scripts/ketahanan.ts` (skrip).
- `nilai_ekstrem`: koleksi MongoDB dengan tipe campuran (mis. `qty` berisi angka dan teks "tiga", `updated_at` berisi
  tanggal dan teks "bukan tanggal"). Di target SQL Server nilainya tersimpan sebagai teks JSON: `item-700001` menjadi
  `"item-700001"`, tanggal menjadi `"2021-06-09T02:26:41.000Z"`, termasuk 2000 baris normal, di snapshot maupun
  CDC. Tidak ada baris hilang yang terlihat; perbedaannya bentuk nilai. Dugaan: kolom bertipe campuran dari MongoDB
  dipetakan ke kolom JSON di SQL Server, dan apakah itu benar (aplikasi) atau pembanding skenario yang tidak membaca
  JSON (skrip) belum dipastikan. Berbeda dari A1 (tidak ada hubungannya dengan checkpoint CDC).
- **Pembanding `main`**: dua skenario yang sama dijalankan dengan `runner.ts` dari `main` (sisa `server/src` identik
  dengan main; berkas dikembalikan sesudahnya): `target_bentrok_unik` GAGAL dengan pesan yang sama; `nilai_ekstrem`
  GAGAL "0 sama, 2 error record, 12 beda/hilang tanpa error; 2000 baris normal ikut gagal". Jadi keduanya sudah ada
  sebelum perbaikan. Selisih kecil (2 error record di main, 0 dengan perbaikan; 12 vs 14 beda) belum diselidiki;
  skenario hanya berjalan ±34–48 detik. Berkas: `hasil-a1/pembanding-main-ketahanan-mg-sql.log`.

## Cacat skrip x.ts (langkah 2 run pertama)

```
GAGAL ora-my:penyiapan (0s): Error: ORA-00904: "kode": invalid identifier
    at async Module.oraExec (test/integration/oracle-helpers.ts:90:34)
    at async direction (qa/x.ts:306:5)
```

- Terjadi saat skrip mengisi tabel sumber `P` di Oracle, sebelum job dibuat; aplikasi tidak terlibat.
- Tabel dibuat dengan kolom `"KODE"`; pernyataan yang dikirim memuat `"kode"` (huruf kecil). Dicoba manual:
  `INSERT … ("ID", "KODE")` berhasil, `("ID", "kode")` gagal dengan pesan yang sama persis.
- `x.ts` identik dengan yang lolos kemarin di uji 3DB. Bedanya: kemarin ora-my berjalan sesudah arah PostgreSQL,
  sekarang dalam proses yang sama sesudah mg-sql. Dijalankan sendiri (proses baru, langkah "Diagnosis"), ora-my
  lolos 8/8, termasuk kasus 4 dengan 12 soket diputus.
- Dugaan: cacat skrip `x.ts` yang bergantung urutan arah (keadaan yang tersisa dari arah MongoDB dalam proses yang
  sama). Penyebab persisnya belum ditemukan; skrip tidak diubah (aturan tugas ini).

## Lingkungan

`free -h` per langkah di `hasil-a1/free.txt` (tersedia terendah 2,5 GiB). Tidak ada OOM. Produksi tidak di-restart.

## Tahap 2: pemasangan (26 Desember 2026)

Dikerjakan atas permintaan pengguna untuk menyelesaikan A1, dengan dua GAGAL ketahanan mg-sql di atas sebagai butir
terbuka (sudah ada di `main` sebelumnya, di luar A1).

| Langkah | Hasil |
| --- | --- |
| PR | #52 dari `pr/a1-cdc-checkpoint` (= cabang ini tanpa `TUGAS-VM.md`, yang tidak pernah masuk `main`), di-merge sebagai **721b107** |
| Job aktif | tidak ada (6 dibatalkan, 1 selesai); dicek sebelum pembaruan dan tepat sebelum restart |
| Cadangan | `rm-cadangan.service` berhasil: `~/cadangan/portage-20261226-191340` (1,3 MB). Titik kembali kode: dbb83a6 |
| Kode | `~/rm` fast-forward dbb83a6 → 721b107; pohon kerja bersih |
| Dependensi, migrasi, `server/.env`, unit systemd | tidak berubah (`npm ci` dan migrasi tidak perlu) |
| Build | `npm run build:all` berhasil; `ƒ /api/[...path]` dan `ƒ Proxy (Middleware)` ada |
| Restart | `rm-api` dan `rm-web` 19:15:54 WIB; `nginx` aktif; tidak ada galat di journal `rm-api` |
| Verifikasi | health 200, `/login` 200; login admin dan `/api/auth/me`, `/api/jobs`, `/api/connections`, `/api/pipelines`, `/api/dashboard` 200 di `http://127.0.0.1:3000`, `http://192.168.0.62:3000`, `https://192.168.0.62:8443` |

Kembali ke versi sebelumnya: `cd ~/rm && git checkout dbb83a6 && npm run build:all`, lalu
`sudo systemctl restart rm-api rm-web`. Tidak ada migrasi, jadi database metadata tidak perlu dipulihkan.

### Job CDC produksi yang pernah mencatat "Koneksi terputus / gangguan sementara"

Ketujuh job produksi diperiksa. Empat pernah mencatat pesan itu saat CDC berjalan, semuanya bagian dari uji E2E
29 November (MySQL dan PostgreSQL sengaja dimatikan/di-restart), dan semuanya dibatalkan hari itu pukul 11:57:

| Job | Sumber → target | Pesan putus | Kapan |
| --- | --- | --- | --- |
| `c2214fff` m2my | MongoDB `rm_e2e_src` → MySQL `uji_mysql` | 5 | 10:28–10:48 |
| `db841e18` my2m | MySQL `uji_mysql` → MongoDB `rm_e2e_from_my` | 5 | 10:28–10:48 |
| `bc970c80` m2pg | MongoDB `rm_e2e_src` → PostgreSQL `uji_target` | 1 | 10:48 |
| `7c4731c6` pg2m | PostgreSQL `uji_sumber` → MongoDB `rm_e2e_from_pg` | 4 | 10:48–11:35 |

Target keempat job ini bisa sudah kehilangan perubahan (perilaku sebelum perbaikan A1). Tidak ada job yang masih
memakai target-target itu (semua job ke target tersebut dibatalkan, tidak ada yang aktif), jadi menurut tugas tidak ada
target "yang masih dipakai" dan validasi full tidak dijalankan. Tidak ada yang dihapus, disalin ulang, atau ditulis ke
produksi. Bila salah satu target itu ternyata dipakai, job-nya perlu snapshot ulang atau validasi full dulu.
Job `1d85b902` nyata (selesai), `2362d1e8` big, dan `334ca3b9` fo tidak pernah mencatat pemutusan.

**Berjalan di produksi: `main` 721b107.**
