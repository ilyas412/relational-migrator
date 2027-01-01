# Rancangan: aturan kualitas data (Phase 2, fitur 2)

## Tujuan
Pengguna menulis syarat per tabel dengan bahasa ekspresi yang sudah ada (sama dengan processor Filter), misalnya
`email != null && length(email) > 3` atau `total >= 0`. Untuk baris yang melanggar ada tiga pilihan:

| Aksi | Baris yang melanggar | Saat ambang tercapai |
|---|---|---|
| **Catat saja** (`log`) | tetap ditulis ke target | log peringatan + notifikasi |
| **Masuk Baris gagal** (`reject`) | tidak ditulis, masuk daftar Baris gagal (tahap `kualitas`) | log peringatan + notifikasi |
| **Jeda job** (`pause`) | tidak ditulis, masuk Baris gagal | log + notifikasi + job dijeda |

Baris yang masuk Baris gagal bisa dicoba ulang atau diabaikan seperti biasa. Coba ulang menilai aturan lagi.
Karena itu, "jeda" tidak kehilangan baris dan tidak macet: batch yang sama tidak diulang sesudah dilanjutkan.

## Model
Di pemetaan tabel pipeline (ikut versi pipeline; job lama memakai versinya sendiri):

```
quality?: [{ id, name, expression, action: "log" | "reject" | "pause",
             thresholdCount: int ≥ 1 = 1, thresholdPercent?: 0 < p ≤ 100, minRows: int = 100 }]   // maks 50
```

- `optional` supaya definisi lama tidak berubah sama sekali (tidak ada `quality: []` yang ditambahkan).
- Ekspresi dikompilasi saat compile. Ekspresi tidak valid atau id ganda menjadi galat rencana.
- Ekspresi dinilai pada baris **sesudah processor, sebelum pemetaan**, dengan nama kolom sumber sama seperti Filter.
  Insert dan update dinilai; delete tidak.
- Hasil bukan benar (false, null) = melanggar. Ekspresi yang melempar galat saat dinilai juga dihitung melanggar,
  dengan pesan galatnya.

## Ambang
Per aturan per run job (penghitung di `JobMetrics.stage(table, "kualitas:<id>")`: `in` = baris dinilai,
`errors` = pelanggaran; ikut tampil di metrik per tahap).

Ambang tercapai bila `errors ≥ thresholdCount` dan, kalau `thresholdPercent` diisi,
`in ≥ minRows` dan `errors / in × 100 ≥ thresholdPercent`.

Sebelum ambang tercapai:
- `log`: baris ditulis tanpa pesan apa pun.
- `reject`/`pause`: baris tetap masuk Baris gagal.

## Tanpa membanjiri pesan
- Notifikasi baru `quality.violated` (langganan "Aturan kualitas dilanggar"). Dikirim **sekali per aturan per run**
  saat ambang pertama tercapai.
- Tidak dikirim lagi bila notifikasi yang sama (job + aturan) sudah tercatat dalam 60 menit terakhir. Ini menjaga
  dari jeda → lanjut → jeda berulang atau worker restart.
- Log peringatan saat ambang tercapai. Sesudahnya paling sering satu ringkasan per menit per aturan
  ("N pelanggaran dari M baris").
- Migrasi `011_quality.sql`: `quality.violated` ditambahkan ke kanal yang berlangganan `job.failed`, seperti
  `table.new`. Juga jadi bawaan untuk kanal baru. Tidak ada job lama yang punya aturan, jadi tidak ada pesan baru
  untuk job lama.

## Viewer
Pesan log, notifikasi, dan Baris gagal hanya memuat nama aturan, jumlah, dan persentase, tanpa nilai baris.
Payload Baris gagal sudah disembunyikan untuk viewer (`redactErrorRecord`).

## Kecepatan CDC
- Tanpa aturan: satu pemeriksaan `table.quality.length` per baris, tanpa alokasi. Kecepatan tidak boleh turun.
- Dengan aturan: biaya satu evaluasi ekspresi per aturan per baris.
- Pengukuran:
  - `server/scripts/bench-kualitas.ts`: transformEvents, event/detik tanpa aturan, 1 aturan, dan 5 aturan. Hasil di
    VM 1 Januari 2027, 200 rb event, median dari 5:
    - Tanpa aturan, berselang-seling 3× dengan main dan cabang profil-data: cabang 283–334 rb, main 286–290 rb,
      profil-data 285–343 rb. Sama dalam batas noise VM (±15%).
    - Dengan aturan: 1 aturan sekitar −14%, 5 aturan sekitar −35%. Itu biaya transform saja; kecepatan CDC
      ujung-ke-ujung dibatasi tulis ke target.
    - Pemeriksaan pertama sempat 10–18% lebih lambat karena closure dibuat per event. Pemeriksaan kini fungsi
      modul yang dipanggil hanya bila tabel punya aturan.
  - Untuk Testing: skenario ketahanan `throughput_cdc` di cabang vs main (tanpa aturan) pada arah pg-pg dan my-pg.

## Pemeriksaan tipe CDC
`applyEvents` membaca ulang skema sumber bila ada baris gagal di CDC (perubahan tipe). Baris gagal tahap
`kualitas` tidak memicu pembacaan ulang itu.

## UI
- Editor pipeline, tab baru **Kualitas** per tabel (operator mengubah, viewer melihat):
  - daftar aturan: nama, ekspresi (dengan bantuan ekspresi yang sama), aksi, ambang jumlah, ambang persen, minimal
    baris
  - galat ekspresi tampil langsung lewat Cek rencana
- Detail job, tab Metrik per tahap: baris `Kualitas: <nama>` dengan dinilai/pelanggaran.
- Pengaturan notifikasi: kejadian "Aturan kualitas dilanggar".

## Pipeline dan job lama
`quality` tidak ada → tidak ada evaluasi, tidak ada tahap baru. Migrasi 011 hanya menambah langganan kanal.

## Batasan
- Penghitung ambang per run. Sesudah jeda/lanjut atau restart, hitungan mulai dari nol; notifikasi tetap dibatasi
  60 menit.
- Aturan hanya melihat satu baris. Tidak ada aturan antar-baris (unik, referensi) atau antar-tabel.
- Tabel array MongoDB (anak) tidak dinilai terpisah; aturan tabel induk melihat dokumen utuh.
- Tabel `fullRefresh` saat CDC diabaikan seperti biasa.
- Update yang melanggar (Baris gagal/jeda) tidak ditulis, jadi target menyimpan versi sebelumnya sampai baris itu
  dicoba ulang atau diperbarui lagi dengan nilai yang lolos. Update yang mengubah kunci tetap menghapus baris di
  kunci lama.

## Uji
- Unit: kompilasi, evaluasi, ambang jumlah/persen/minRows, galat ekspresi dihitung melanggar, definisi tanpa
  `quality` tetap sama.
- Integrasi `aturan-kualitas.test.ts` (PG → PG), snapshot + CDC:
  - `log`: baris tetap ditulis, satu notifikasi
  - `reject`: baris masuk Baris gagal, coba ulang sesudah sumber diperbaiki
  - `pause`: job dijeda saat ambang tercapai, baris masuk Baris gagal, lanjut tanpa hilang/ganda
  - ambang persen
  - pesan tanpa nilai untuk viewer
- Ketahanan lima sumber/target: `kualitas`, `kualitas_jeda` (aksi jeda: aturan sendiri yang menjeda job, skrip
  melanjutkan berulang), `kualitas_putus`, `kualitas_mati`.
  - Aturan: id berakhiran 07 ditolak; "catat saja" qty < 990.
  - LOLOS: target = sumber tanpa baris melanggar, dan setiap baris melanggar yang masih di sumber ada di Baris gagal.
