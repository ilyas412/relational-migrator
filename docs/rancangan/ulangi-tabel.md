# Rancangan: ulangi snapshot tabel terpilih

Phase 1, fitur 1. Cabang `fitur/ulangi-tabel`.

## Tujuan
Dari halaman job, operator memilih satu atau beberapa tabel lalu mengulang snapshot-nya saja. Tabel lain tidak
disalin ulang. Untuk job CDC, tabel lain tetap lanjut dari checkpoint. Perubahan pada tabel yang diulang tidak boleh
hilang, ganda, atau tertimpa data lama.

## Mekanisme yang sudah ada dan dipakai ulang
- Tiap tabel punya `job_tables.snapshot_point`: titik konsisten tempat snapshot tabel itu dibaca.
- Saat CDC, perubahan tabel itu dengan commit **sebelum** titiknya dilewati (`skipPoints` di runner.ts). Yang sesudahnya
  diterapkan.
- Snapshot awal snapshot+CDC sudah memakai ini: CDC disiapkan dulu (`cdc_start`), tiap tabel disalin dengan titiknya
  sendiri, lalu CDC membaca dari `cdc_start` sambil melewati perubahan lama per tabel.

## Alur
1. `POST /api/jobs/:id/resnapshot-tables { tables: [...] }`
   - Hak akses: operator, dengan akses ke job itu.
   - Job mode `cdc` (tanpa snapshot) ditolak.
   - Tabel yang tidak ada di job ditolak.
   - Disimpan di kolom baru `jobs.resnapshot_tables` (gabungan dengan yang sudah menunggu).
   - Job berjalan: `desired_state = 'restart'`. Runner berhenti seperti jeda, lalu antre lagi (`requeue`).
   - Job dijeda, selesai, gagal, atau dibatalkan: status `queued`.
   - Job antre: cukup disimpan.
2. Awal run, sesudah setup:
   - `resnapshot_tables` diambil dalam satu transaksi: baris `job_tables` tabel itu di-reset (phase `pending`,
     `snapshot_point` NULL, chunk kosong, `needs_clear`, penghitung 0), lalu kolomnya dikosongkan.
   - Mati di tengah: baris yang sudah `pending` dilanjutkan run berikutnya.
3. Ada tabel `pending/snapshotting/failed` pada job yang snapshot-nya sudah selesai: snapshot **sebagian**. Hanya tabel
   itu yang disalin, dengan titik konsisten baru P, lalu `snapshot_completed_at` diperbarui.
4. CDC lanjut dari checkpoint C. C ≤ P karena CDC berhenti selama snapshot sebagian.
   - Tabel lain: semua perubahan sejak C diterapkan. Tidak ada yang dilewati.
   - Tabel yang diulang: perubahan dengan commit < P dilewati, karena sudah ada di salinan P. Yang ≥ P diterapkan.
   - Sama persis dengan snapshot awal, jadi tidak hilang, tidak ganda, dan tidak tertimpa data lama.
   - Snapshot dan CDC tidak menulis tabel itu bersamaan: CDC baru mulai setelah snapshot sebagian selesai.
5. Selama snapshot sebagian, tabel lain tertinggal sebesar lama snapshot itu, lalu menyusul.
   - Log sumber harus disimpan sejak C. Slot, binlog, LSN, dan SCN menahannya, sama seperti snapshot awal.
   - Peringatan di log job.

## Cara mengosongkan target
Sama dengan "Ulangi snapshot" (`snapshotTable`):
- Tabel berkunci antar DB relasional tanpa prosesor yang mengubah kunci: ditimpa di tempat (upsert), lalu baris yang
  sudah tidak ada di sumber dihapus (`canRerunInPlace`). Target tidak dikosongkan, dan FK yang menunjuk ke tabel ini
  tidak menghalangi.
- Selain itu target dikosongkan dulu (`clearTable`):
  - tabel tanpa primary key, karena tanpa kunci upsert akan menggandakan baris
  - MongoDB
  - tabel dengan prosesor filter, flatten, atau lookup

## Kasus khusus
- **Embed MongoDB.** Tabel induk yang diulang mengosongkan koleksinya, termasuk anak yang disematkan. Karena itu tabel
  yang disematkan ke induk itu ikut diulang otomatis; UI dan log menyebutnya. Tabel anak saja boleh diulang: field-nya di
  dokumen induk di-unset lalu diisi lagi. Array yang dipecah ke tabel lain ikut tabelnya.
- **Foreign key di target.**
  - Tabel yang ditimpa di tempat: tidak ada masalah.
  - Tabel yang harus dikosongkan padahal dirujuk FK dari tabel lain di job: ditolak sebelum apa pun dihapus. Log dan UI
    menjelaskan: hapus FK itu sementara atau ulangi seluruh snapshot. Tabel lain tetap jalan.
  - FK dari tabel di luar job tidak terlihat. TRUNCATE ditolak database target, tabel itu gagal dengan pesan database,
    dan target tidak berubah.
  - Beberapa tabel yang diulang bersama disalin induk dulu (`snapshotStages`).
- **Tanpa primary key.** Butuh titik konsisten, sama dengan snapshot awal (MySQL: hak LOCK TABLES). Target
  dikosongkan, lalu disalin.
- **fullRefresh.** Disalin ke tabel bayangan lalu ditukar, seperti jadwal refresh-nya.
- **Job snapshot saja (selesai).** Hanya tabel terpilih yang disalin, lalu job selesai lagi.
- **Baris gagal** milik tabel itu tidak dihapus otomatis. Bisa dicoba ulang atau diabaikan seperti biasa.

## Jeda, koneksi putus, proses mati
- **Jeda saat snapshot sebagian:** chunk checkpoint dipakai lagi. Tabel berkunci lanjut dari chunk terakhir, tabel tanpa
  kunci mulai dari awal (target dikosongkan lagi). CDC belum jalan, checkpoint tetap C.
- **Koneksi putus:** percobaan ulang otomatis lanjut dari keadaan yang sama.
- **Proses dibunuh:** lease habis, job antre lagi, dan sama dengan jeda.

## Yang tidak berubah
Job yang tidak memakai fitur ini menjalankan alur yang sama. Snapshot sebagian hanya terjadi bila ada baris
`pending/snapshotting/failed` setelah `snapshot_completed_at`, dan itu hanya dibuat oleh endpoint ini.

## Migrasi
`009_resnapshot_tables.sql`:
- `jobs.resnapshot_tables text[] NOT NULL DEFAULT '{}'`
- CHECK `desired_state` ditambah `'restart'`

## Uji
- Unit: endpoint (hak akses, mode, tabel tak dikenal, gabung antrean, transisi status); pemilihan embed otomatis;
  penolakan FK.
- Integrasi PG → PG: CDC terus menulis ke tabel yang diulang dan tabel lain selama ulang tabel, lalu sumber = target.
  Diuji juga dengan jeda di tengah, koneksi target diputus, dan runner dimatikan di tengah. Tanpa PK, FK, dan job
  snapshot saja.
- Integrasi lima DB sebagai sumber (PG, MySQL, MongoDB, Oracle, SQL Server → PG) dan MongoDB embed sebagai target: ulang
  satu tabel selama CDC, lalu validasi penuh.
