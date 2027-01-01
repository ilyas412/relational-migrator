# Rancangan: profil data sebelum migrasi (Phase 2, fitur 1)

## Tujuan
Sebelum job dibuat, pengguna melihat kondisi data per kolom untuk tabel terpilih di pipeline:

- persentase kosong
- jumlah nilai unik
- jumlah duplikat
- min/maks
- panjang maksimum
- nilai yang berisiko gagal di tipe target

Cara baca bawaannya sampel. Pembacaan ikut batas baris per detik koneksi sumber dan hanya membaca sumber.

## Yang sudah ada dan dipakai ulang
- `SourceConnector.sampleRandom` (lima konektor, maks 1000 baris, acak) dan `sampleRows` (cadangan).
- `openTableReader(...).readChunk` satu chunk terbuka, seperti `compareMultiset` di validator.
- `throttle(connectionId, rowsPerSecond, n)` di engine/support.ts. Ember token per koneksi dipakai bersama job di
  proses yang sama, jadi profil tidak membuat sumber lebih sibuk dari batas koneksi.
- `compileFor` + `CompiledTable`: prosesor, kolom target (tipe kanonik, panjang, presisi, skala, nullable).
- `coerce`/`toBson`: konversi yang sama dengan yang dipakai saat menulis. Nilai yang membuatnya melempar
  `ConversionError` adalah nilai yang akan masuk Baris gagal saat migrasi.
- `security/row-values.ts`: viewer tidak boleh melihat nilai baris.

## API
`POST /api/pipelines/profile`, satu tabel per panggilan:

```
{ sourceConnectionId, targetConnectionId, definition, table,
  mode: "sample" | "full" = "sample",
  sampleSize: 100..1000 = 1000,
  maxRows: 1000..1_000_000 = 100_000 }
```

- Izin: semua peran yang boleh membuka pipeline (`assertConnectionAccess`). Viewer mendapat jumlah dan persentase
  saja: `min`, `max`, dan contoh pesan risiko dibuang, lalu `valuesHidden: true`.
- `sample`: `sampleRandom(sampleSize, estimatedRows)`, atau `sampleRows` bila konektor tidak mendukung.
  `throttle` dipanggil sekali untuk jumlah baris yang diminta sebelum membaca.
- `full`: satu `readChunk` terbuka dengan `batchSize` 1000. `throttle` dipanggil per batch. Pembacaan berhenti
  (AbortController) saat `maxRows` tercapai atau sesudah 240 dtk. Batas itu di bawah `proxy_read_timeout` 300 dtk.
  Hasil diberi tanda `truncated` bila terpotong.
- Hanya SELECT, `$sample`, atau cursor baca. Tidak ada tabel sementara, tidak ada `ANALYZE`, tidak ada tulisan.

## Perhitungan (`server/src/core/profile.ts`, murni, dites unit)
Baris sumber dijalankan lewat prosesor tabel, sama seperti saat migrasi. Baris yang tersaring dihitung
`filtered`. Baris yang gagal di prosesor dihitung `processorErrors` dengan contoh pesan.

Untuk tiap kolom hasil pemetaan (`source → target`):

| Statistik | Arti |
|---|---|
| `nulls`, `nullPct` | null/undefined dari jumlah baris terprofil |
| `distinct` | nilai berbeda di antara yang tidak kosong, dengan kunci `stableStringify`. Dibatasi 100.000 kunci; lewat dari itu ditandai `distinctCapped` |
| `duplicates` | tidak kosong − distinct |
| `min`, `max` | bilangan (number, bigint, teks desimal dari kolom numerik) dibandingkan sebagai angka. Date dan waktu dibandingkan sebagai waktu. Teks dibandingkan per code point. Dokumen/array/biner tidak diberi min/maks. Ditampilkan sebagai teks pendek (maks 100 karakter) |
| `maxLength` | karakter (teks) atau byte (biner) |
| `risky` | nilai yang gagal dikonversi ke tipe kolom target (jangkauan bilangan bulat, presisi desimal, panjang teks, tanggal tak valid, JSON/UUID rusak, dst.), ditambah null ke kolom target NOT NULL. Maks 3 contoh pesan; pesan tidak memuat nilai bila viewer |

Persentase dan jumlah unik berlaku untuk sampel, dan ini ditulis jelas di UI. Jumlah unik sampel bukan jumlah
unik tabel.

## UI
Tab baru "Profil data" di editor pipeline, per tabel. Tab terlihat juga untuk viewer.

- Pilihan "Sampel acak (1000 baris)" atau "Seluruh tabel (maks N baris)", lalu tombol "Buat profil".
- Tabel per kolom: kolom target + tipe target, % kosong, unik, duplikat, min, maks, panjang maks, berisiko.
  Kolom berisiko > 0 ditandai merah dengan contoh pesan.
- Catatan sampel/terpotong, jumlah baris terprofil, lama baca, dan batas baris/detik yang berlaku.
- Hasil basi ditandai bila definisi berubah sesudah profil dibuat.

## Pipeline dan job lama
Tidak ada perubahan skema, migrasi, atau jalur job. Endpoint dan tab baru murni tambahan.

## Batasan
- Statistik sampel hanya perkiraan. Duplikat di sampel tidak membuktikan duplikat kunci di tabel.
- Risiko dihitung dengan konversi aplikasi. Batas khusus database target yang baru ketahuan saat menulis (mis.
  rentang `datetime` SQL Server, `TIMESTAMP` MySQL 1970–2038, byte NUL di teks PostgreSQL, teks kosong menjadi NULL
  di Oracle) belum dicek, kecuali teks kosong ke kolom NOT NULL bila target Oracle.
- Mode penuh dibatasi `maxRows` dan 240 dtk per tabel. Tabel besar tetap terpotong.
- Tabel array MongoDB (tabel anak) dan tabel embed belum diprofil. Yang diprofil tabel utama.
- Batas baris/detik hanya berlaku di dalam proses rm-api. Pembaca lain di luar Portage tidak ikut dihitung.

## Uji
- Unit `profile.test.ts`:
  - null%, unik, duplikat, min/maks angka besar/desimal/tanggal/teks, panjang
  - risiko: int32 luar jangkauan, decimal presisi, varchar panjang, NOT NULL, JSON rusak
  - prosesor saring/galat
  - penyamaran untuk viewer
- Integrasi `profil-data.test.ts` (PG → PG):
  - sampel dan penuh
  - `maxRows` memotong
  - batas baris/detik memperlambat sesuai perkiraan
  - viewer tanpa nilai
  - sumber tidak berubah (jumlah, tanpa objek baru)
- Skenario uji lima database, untuk Testing (`scripts/profil-uji.ts`):
  - sumber pg, my, mg, ora, sql, masing-masing dengan kolom kosong, duplikat, nilai terlalu panjang/besar untuk
    target, dan tanggal
  - sampel + penuh
  - koneksi diputus di tengah mode penuh: pesan galat jelas, API tetap hidup
  - API dimatikan di tengah: tidak ada sisa di sumber
  - batas baris/detik ditaati
