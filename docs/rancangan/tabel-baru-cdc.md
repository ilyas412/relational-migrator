# Rancangan: tabel baru saat CDC

Phase 1, fitur 2. Dibangun di atas fitur 1 (`ulangi-tabel.md`). Fitur itu sudah bisa menyalin satu tabel dengan titik
konsisten baru, lalu menyambungkannya ke CDC tanpa celah. Tabel baru diperlakukan sebagai tabel yang "diulang" untuk
pertama kali.

## Pengaturan per job

`settings.newTables = { mode, patterns }`:

- `mode`:
  - `ignore` (bawaan): perilaku lama. Tidak ada pemeriksaan sama sekali.
  - `notify`: log dan notifikasi sekali per tabel baru.
  - `auto`: tabel ditambahkan ke job.
- `patterns`: pola nama `*` dan `?`, tanpa membedakan huruf besar/kecil.
  - Pola berisi titik dicocokkan dengan `skema.nama`. Pola tanpa titik dicocokkan dengan nama saja, di skema yang sudah
    dipakai job.
  - Kosong berarti semua tabel di skema yang sudah dipakai job.

Berlaku untuk job yang mengikuti CDC:

- **Snapshot + CDC:** semua mode berlaku.
- **CDC saja:** `auto` diperlakukan sebagai `notify`, karena job ini tidak pernah menyalin isi tabel. Baris yang ditulis
  sebelum tabel diikuti akan hilang. Formulir tidak menawarkan pilihan otomatis untuk mode ini.
- **Snapshot sekali:** tidak berlaku.

Pengaturan hanya bisa diubah saat job tidak berjalan (aturan lama). Runner membacanya per run.

## Apa itu "baru"

Kolom `jobs.new_tables jsonb` menyimpan `{ seen: [...], waiting: [...] }`.

- **Garis dasar:** di awal run, bila mode bukan `ignore` dan `seen` masih kosong (NULL), semua tabel sumber saat itu dicatat
  sebagai `seen`. Tabel yang sengaja tidak dipilih saat pipeline dibuat tidak pernah dianggap baru.
- **Baru** berarti ada di sumber, tidak ada di definisi job, tidak ada di `seen`, dan cocok dengan pola.
- **Pemeriksaan:** setiap `RM_NEW_TABLE_POLL_SECONDS` (bawaan 60) selama fase CDC, lewat `listTables()` (MongoDB) atau
  `introspect()`. Tidak ada pemeriksaan selama snapshot. Tabel yang dibuat selama snapshot terlihat pada pemeriksaan
  pertama di fase CDC, karena garis dasar diambil sebelum snapshot.
- **Gagal membaca daftar tabel:** dicatat sebagai peringatan, lalu dicoba lagi pada pemeriksaan berikutnya. CDC tidak
  terganggu.

## Mode otomatis

Langkah untuk tiap tabel baru:

1. **Skema:** `introspect({tables:[key]})`. Bila tabelnya sudah hilang lagi, dilewati.
2. **Butuh DBA?**
   - Prasyarat tingkat tabel dari `checkPrerequisites([t], true)`, hanya yang bertingkat error. Contohnya: PostgreSQL
     `replica_identity` dan `select`, Oracle `supplemental_tables`, SQL Server `cdc_tables`.
   - Untuk PostgreSQL dengan publication milik DBA (`pgPublication`), `cdcTableFixes` memeriksa apakah tabel sudah ada di
     publication. Kalau belum, perintahnya `ALTER PUBLICATION … ADD TABLE …`.
   - Bila ada perintah yang perlu dijalankan DBA: Portage tidak menjalankannya sendiri. Tabel masuk `waiting`, perintahnya
     ditulis di log (peringatan), dan notifikasi `table.new` dikirim sekali. Pemeriksaan berikutnya mencoba lagi. Begitu
     DBA selesai, tabel ditambahkan tanpa tindakan lain.
3. **Pemetaan:** `draftMapping` dengan skema target yang paling sering dipakai pemetaan lain di job. Aturan massal
   (fitur 3) diterapkan di titik ini.
4. **Kompilasi uji:** definisi job ditambah pemetaan baru. Bila pemetaannya tidak valid, atau target ternyata tabel
   sumber, tabel tidak ditambahkan. Kejadian itu dicatat di log dan dikirim sebagai notifikasi, lalu tabel masuk `seen`.
   Satu tabel buruk tidak boleh menghentikan job.
5. **Simpan dalam satu transaksi:**
   - `jobs.definition` ditambah pemetaan baru.
   - Kunci tabel ditambahkan ke `jobs.resnapshot_tables` (mekanisme fitur 1).
   - `desired_state = 'restart'`, bila belum ada keadaan yang diminta.
   - `seen` diperbarui.
6. **Run berikutnya** memakai alur fitur 1:
   - `setup` mengompilasi definisi baru, lalu `ensureTables` membuat tabel target.
   - Pemeriksaan "target hilang" melewati tabel yang ada di `resnapshot_tables`.
   - `takeResnapshotRequests` menandai tabel `resnapshot`.
   - **Baru:** `addCdcTables` mendaftarkan tabel ke CDC sebelum titik snapshot diambil.
     - PostgreSQL: `ALTER PUBLICATION … ADD TABLE` hanya untuk publication yang dibuat Portage sendiri (sumber daya
       job, sama seperti saat dibuat).
     - SQL Server: mencatat `resources.addedAt[key]`, waktu tabel mulai diikuti.
     - MySQL, MongoDB, Oracle: daftar tabel stream sudah diambil dari definisi saat stream dibuka.
   - Snapshot sebagian dengan titik P, lalu CDC dari checkpoint. Perubahan tabel baru sebelum P dilewati; sesudahnya
     diterapkan.

### Mengapa tanpa celah

Tabel didaftarkan ke CDC (publication atau capture instance) sebelum titik P diambil. Semua perubahan sesudah P ada di
stream. Semua perubahan sebelum P ada di salinan snapshot.

SQL Server punya pemeriksaan "capture instance dibuat sesudah posisi job berarti instance lama dihapus". Pemeriksaan itu
kini memakai `addedAt[key]` bila ada, bukan `preparedAt`. Capture instance yang dibuat DBA sebelum tabel ditambahkan itu
sah.

## Tabel embed, FK, tanpa PK

- **Embed:** tabel baru selalu ditambahkan sebagai tabel atau koleksi sendiri, tidak pernah sebagai embed. Embed perlu
  keputusan manusia.
- **FK:** tabel target dibuat tanpa FK (sama seperti snapshot awal). Tabel baru yang dirujuk FK dari tabel lain tidak
  mungkin terjadi, karena tabel targetnya baru dibuat.
- **Tanpa PK:**
  - PostgreSQL butuh `REPLICA IDENTITY FULL`, dan perintahnya ditampilkan (DBA).
  - Di sumber lain, tabel ditambahkan dengan identitas dari `suggestIdentity`. Bila tidak ada kunci, tabel dikosongkan
    lalu disalin ulang (aturan fitur 1).

## Notifikasi

Langganan baru `table.new` ("Tabel baru di sumber"). Migrasi `010` menambahkannya ke kanal yang sudah berlangganan
`job.failed`, supaya pesan "butuh DBA" sampai tanpa pengaturan ulang. Job dengan mode `ignore` tidak pernah mengirimnya.

## Yang tidak dilakukan

- **Pipeline:** pipeline tidak diubah; hanya definisi job yang bertambah. "Pakai versi pipeline terbaru" mengganti definisi
  job dengan definisi pipeline, sehingga tabel tambahan otomatis ikut hilang dari job. Ini dicatat di panduan.
- **Tabel yang dihapus** di sumber tidak dihapus dari job (perilaku lama: job memberi peringatan).
- **Tabel berpartisi baru** di PostgreSQL: tata letak partisi `cdc_start.parts` tidak diperbarui. Perubahan tetap masuk
  lewat `publish_via_partition_root`.

## Uji

- **Unit:** pencocokan pola dan pemilihan kandidat baru (fungsi murni).
- **Integrasi:** `tabel-baru-cdc.test.ts`, PG→PG.
  - Mode `auto` saat sumber terus ditulis, termasuk tabel baru tanpa PK (perintah DBA, lalu lanjut setelah
    `REPLICA IDENTITY FULL`).
  - Mode `notify`.
  - Mode `ignore` tidak mengubah apa pun.
  - Pola.
  - Publication milik DBA.
- **Ketahanan:** skenario `tabel_baru`, `tabel_baru_jeda`, `tabel_baru_putus`, `tabel_baru_mati` untuk semua arah.
  Sumber SQL Server dan Oracle menyiapkan prasyarat tabel sebagai "DBA" di skrip, sesudah pesan perintah terlihat.
