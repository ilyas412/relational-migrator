# Rancangan: riwayat perubahan (Phase 2, fitur 3)

## Tujuan
Opsi per tabel di pipeline untuk menyimpan setiap insert/update/delete dari CDC ke tabel riwayat di target, dengan
operasi, waktu commit di sumber, dan nilai sebelum/sesudah. Masking tetap berlaku. Tidak ada baris ganda sesudah
job lanjut dari checkpoint. Ada masa simpan. Bila sumber tidak menyediakan nilai sebelum, hal itu dijelaskan di UI,
di Cek rencana, dan di panduan.

## Model
Di pemetaan tabel (opsional; definisi lama tidak berubah):

```
history?: { enabled: boolean, table?: string /* bawaan "<target>_riwayat" */, retentionDays: int 0..3650 = 30 /* 0 = selamanya */ }
```

Tabel riwayat (relasional; nama kolom huruf besar untuk target Oracle):

| Kolom | Tipe kanonik | Isi |
|---|---|---|
| `rm_id` (PK) | string(64) | id event deterministik (lihat "Tanpa ganda") |
| `rm_op` | string(10) | `insert`, `update`, `delete` |
| `rm_commit_at` | timestamptz | waktu commit transaksi di sumber (null bila sumber tidak memberi) |
| `rm_key` | json | kunci baris di target |
| `rm_before` | json | baris sebelum perubahan, sesudah processor + pemetaan (jadi termasking); null bila sumber tidak memberi |
| `rm_after` | json | baris sesudah perubahan, juga termasking; null untuk delete |

Target MongoDB: koleksi dengan `_id` = `rm_id` dan field yang sama.

- Rencana target (`TargetTablePlan`) ikut `compiled.plans`, sehingga dibuat oleh `ensureTables`. Aksinya selalu
  `create`: "Ulangi snapshot", `truncate`, dan `recreate` tabel utama tidak menghapus riwayat.
- Nama bentrok dengan tabel lain di pipeline menjadi galat rencana.

## Yang dicatat
- Hanya event CDC. Baris snapshot bukan perubahan.
- Event yang dilewati karena lebih tua dari snapshot tabel tidak dicatat, karena tidak diterapkan.
- Event yang tersaring processor Filter, ditolak aturan kualitas, atau gagal dipetakan tidak dicatat. Riwayat
  mengikuti apa yang benar-benar diterapkan ke target.
- `truncate` tidak dicatat per baris. Job mencatat log seperti biasa.
- Tabel `fullRefresh` tidak punya CDC, jadi tidak ada riwayat.

## Masking
`rm_before` dan `rm_after` dihitung dengan processor dan pemetaan tabel yang sama. Processor Mask, termasuk masking
dari aturan massal, ikut berlaku. `rm_key` adalah kunci target; kolom kunci memang tidak dimasking.

## Tanpa ganda
CDC minimal sekali: sesudah restart, kill -9, atau koneksi putus, transaksi sejak checkpoint terakhir dibaca ulang.
`rm_id` = sha256 dari (titik commit transaksi, urutan event di transaksi, tabel, operasi, kunci sumber), 32 byte hex.

- Pembacaan ulang transaksi yang sama menghasilkan id yang sama. Penulisan memakai upsert (relasional) atau
  replaceDoc (MongoDB), jadi tidak ada baris ganda.
- Event tambahan dari cascade (anak yang dihapus) memakai urutan event induknya + kunci anak.
- Baris gagal yang dicoba ulang membawa id yang sama di payload-nya.

## Masa simpan
- Runner menghapus baris riwayat dengan `rm_commit_at` lebih tua dari `retentionDays` saat CDC mulai, lalu tiap
  jam (`RM_HISTORY_PURGE_MINUTES`, bawaan 60).
- Konektor target mendapat metode `deleteOlderThan(plan, column, cutoff)`: DELETE di PG/MySQL/Oracle/SQL Server,
  `deleteMany` di MongoDB.
- Baris dengan `rm_commit_at` null tidak dihapus oleh masa simpan.
- Kegagalan menghapus menjadi log peringatan dan tidak menghentikan job.

## Nilai sebelum per sumber
| Sumber | Update | Delete |
|---|---|---|
| PostgreSQL | hanya dengan `REPLICA IDENTITY FULL` (perintah DBA ditampilkan); selain itu null | sama |
| MySQL | penuh bila `binlog_row_image=FULL` (bawaan); MINIMAL hanya kolom kunci | penuh |
| MongoDB | null (change stream tanpa pre-image) | null; hanya `rm_key` |
| Oracle | null. LogMiner diringkas menjadi efek bersih per transaksi: beberapa perubahan baris yang sama dalam satu transaksi menjadi satu baris riwayat | null; hanya `rm_key` |
| SQL Server | penuh | penuh |

Cek rencana memberi peringatan per tabel sesuai sumber. Tab Riwayat di editor menampilkan penjelasan yang sama.

## Kecepatan CDC
- Tanpa riwayat: satu pemeriksaan `table.history` per event; id tidak dihitung.
- Dengan riwayat: satu sha256, satu konversi JSON, dan satu baris tulis tambahan per event.
- `scripts/bench-kualitas.ts` (transformEvents PG → PG, 200 rb event, median dari 5), 1 Januari 2027:
  - Tanpa fitur, 7× berselang-seling dengan main: cabang median 281–311 rb (tengah ~303 rb), main 296–342 rb
    (tengah ~303 rb). Setara.
  - Dengan riwayat: transform sekitar −56%, karena sha256 + JSON before/after. Kecepatan ujung-ke-ujung juga turun
    karena baris tulis kedua ke target. Itu biaya yang dipilih per tabel.
- Untuk Testing: `throughput_cdc` cabang vs main tanpa riwayat.

## Batasan
- Riwayat dimulai saat CDC. Perubahan sebelum snapshot tabel selesai tidak ada.
- Oracle dan MongoDB tanpa nilai sebelum. Urutan perubahan di dalam satu transaksi Oracle tidak terlihat.
- Oracle: CDC biasanya membaca ulang baris sekali untuk sekelompok transaksi (hingga 1000, pada commit terakhir
  kelompok). Itu aman untuk tabel utama (hasil akhirnya sama), tetapi riwayat akan mencatat nilai dari commit
  berikutnya, dan ROWID yang dipakai ulang sesudah delete tampak sebagai update baris baru. Karena itu tabel dengan
  riwayat dibaca per transaksi, pada commit-nya sendiri (opsi `exactTables` di `streamChanges`). Akibatnya CDC Oracle
  untuk tabel itu lebih lambat (kira-kira kecepatan tanpa pengelompokan, ±200 transaksi kecil/dtk di VM uji).
- Tabel riwayat tidak diubah otomatis saat kolom sumber berubah, karena isinya JSON.
- Masa simpan dijalankan oleh job yang berjalan. Job yang dijeda atau selesai tidak menghapus riwayat lama.
- Tabel array MongoDB (anak) dan tabel embed tidak punya riwayat sendiri; perubahan induk memuat dokumen utuh.

## Uji
- Unit:
  - id deterministik (sama untuk transaksi yang sama, beda untuk event beda)
  - op/before/after/masking
  - Filter/aturan kualitas tidak dicatat
  - definisi tanpa `history` tetap sama
  - nama bentrok
- Integrasi `riwayat-perubahan.test.ts` (PG → PG, REPLICA IDENTITY FULL):
  - insert/update/delete tercatat dengan before/after
  - masking
  - kill -9 sesudah tulis sebelum checkpoint → tidak ganda
  - masa simpan menghapus baris lama
  - tanpa REPLICA IDENTITY FULL → before null + peringatan rencana
- Ketahanan lima sumber/target: `riwayat`, `riwayat_jeda`, `riwayat_putus`, `riwayat_mati`.
  - LOLOS: target identik, jumlah baris riwayat = jumlah event yang ditulis skrip (per id + op), tanpa `rm_id` ganda,
    nilai termasking.
