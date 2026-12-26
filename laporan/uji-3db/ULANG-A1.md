# Uji ulang perbaikan A1 (data CDC hilang saat koneksi putus)

Dijalankan 26 Desember 2026 di VM, cabang `fix/a1-cdc-checkpoint` 9b744d4 (perbaikan 9f0494b di
`server/src/engine/runner.ts`). Instance uji saja; produksi tidak disentuh. SQL Server dan Oracle hidup bersamaan
(tidak ada job produksi aktif). Hasil mentah di `hasil-a1/`.

**Status: Tahap 1 BERHENTI di langkah 2.** Satu kegagalan pada penyiapan skrip `x.ts` (bukan pada aplikasi, lihat
di bawah). Sesuai tugas, uji dihentikan di situ; langkah 2 ke-2 dan ke-3, langkah 3, dan langkah 4 belum dijalankan,
dan Tahap 2 (PR, merge, pasang) tidak dikerjakan.

## Hasil

| Langkah | Hasil | Berkas |
| --- | --- | --- |
| 1a `cdc-write-failure.test.ts` | 1/1 lolos | `hasil-a1/langkah1-cdc-write-failure.txt` |
| 1b suite penuh (`TEST_SLOW_FACTOR=4`, kelima DB hidup) | 79 berkas, 453 tes lolos, 0 gagal (`mysql-rowsize` juga lolos) | `hasil-a1/langkah1-suite-penuh.txt` |
| 2 ke-1 `x.ts mg-sql ora-my` | mg-sql 8/8 LOLOS; ora-my **GAGAL di penyiapan** | `hasil-a1/langkah2-mg-sql-ora-my-ke1.txt` |
| 2 ke-2, ke-3 | tidak dijalankan (berhenti) | |
| 3 `x.ts` tujuh arah | tidak dijalankan (berhenti) | |
| 4 ketahanan pg-pg, mg-sql, ora-my | tidak dijalankan (berhenti) | |
| Diagnosis: `x.ts ora-my` sendiri | 8/8 LOLOS | `hasil-a1/diagnosa-ora-my-sendiri.txt` |

mg-sql kasus 4 (dua run sebelumnya di uji 3DB hilang 300 baris): kali ini LOLOS, 8 soket diputus, job sempat
`queued` karena "socket hang up" lalu menyusul sampai sama.

## Kegagalan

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

`free -h` (tersedia): langkah 1 3,0 GiB; langkah 2 2,7 GiB. Tidak ada OOM. Produksi tidak di-restart.
