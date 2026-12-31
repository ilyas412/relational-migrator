# Rancangan: aturan massal di pipeline

Phase 1, fitur 3. Dibangun di atas fitur 2 (`tabel-baru-cdc.md`), karena aturan juga berlaku untuk tabel baru saat CDC.

## Bentuk

`definition.rules` di definisi pipeline. Definisi itu ikut tersalin ke job.

| Grup | Isi satu aturan |
|---|---|
| `tableNames` | `tables` (pola), `find`/`replace` (teks biasa atau `regex`), `prefix`, `suffix` |
| `columnNames` | sama, ditambah `columns` (pola nama kolom) |
| `columnTypes` | `tables`, `columns`, `sourceType` (pola tipe asal, opsional), `type` (tipe kanonik), `nativeType` (opsional) |
| `masks` | `tables`, `columns`, `mode` (full/partial/email/hash/null), `keepStart`, `keepEnd`, `maskChar` |

- **Pola** memakai `*` dan `?`, tanpa membedakan huruf besar/kecil.
  - Pola tabel yang berisi titik dicocokkan dengan `skema.nama`. Tanpa titik, dicocokkan dengan nama saja.
  - Pola kolom dicocokkan dengan nama kolom. Untuk path MongoDB, yang dipakai bagian terakhirnya.
- **Urutan:**
  - Aturan nama dijalankan berurutan: aturan yang cocok berikutnya melanjutkan hasil aturan sebelumnya.
  - Di dalam satu aturan: cari-ganti dulu, lalu awalan dan akhiran.
  - Untuk tipe dan masking: aturan pertama yang cocok yang dipakai.

## Kapan diterapkan

`applyBulkRules(def, {sourceType, targetType, schemas})` adalah fungsi murni. Fungsi ini dipanggil di awal
`compilePipeline`. Semua pemakai definisi melihat hasil yang sama:

- rencana (`/plan`)
- pratinjau baris
- job (snapshot dan CDC)
- evolusi skema (kolom baru)
- tabel baru saat CDC: pemetaan dari `draftMapping` lalu dikompilasi dengan `rules` milik job

Definisi yang tersimpan tidak ditulis ulang. Mengubah aturan tidak meninggalkan sisa nama lama di pemetaan.

## Aturan per tabel menang

Aturan massal hanya mengubah nilai yang masih bawaan, yaitu nilai yang sama dengan hasil `draftMapping`:

| Nilai | Dianggap diatur sendiri bila |
|---|---|
| Nama tabel target | ≠ `targetName(nama sumber)` |
| Nama kolom target | ≠ nama bawaan kolom (MongoDB → relasional: path yang diratakan) |
| Tipe | `type` atau `nativeType` diisi di tabel itu |
| Masking | tabel itu sudah punya prosesor untuk field tersebut |

Yang dilewati tampil di pratinjau beserta alasannya.

- **Kolom kunci** tidak diubah tipenya dan tidak dimasking. Kunci harus tetap utuh untuk upsert dan CDC.
- **Masking hanya untuk kolom teks** (`string`/`text`), kecuali mode `null`. Topeng teks tidak muat di kolom angka atau
  tanggal.
- **Hash** mengubah kolom menjadi `text`, karena hash SHA-256 panjangnya 64 karakter.
- **Huruf besar/kecil:** nama hasil aturan disesuaikan dengan kebiasaan target, seperti `targetName`. Contohnya `c_` +
  `NOTE` dari Oracle menjadi `c_note` di PostgreSQL, dan `stg_` + `pelanggan` menjadi `STG_PELANGGAN` di Oracle.
- **Tabel embed** tidak punya nama tabel target. Tabel anak dari array MongoDB tidak diganti namanya (batasan).

## Pratinjau sebelum disimpan

`POST /api/pipelines/rules-preview {sourceConnectionId, targetConnectionId, definition}` mengembalikan:

- `changes`: tabel, jenis, kolom, sebelum, sesudah, dan alasan bila dilewati.
- `errors`: hasil kompilasi dengan aturan, misalnya dua kolom bernama sama sesudah diganti.
- `tables`: nama target efektif dan kolomnya.

Tidak ada nilai baris yang dibaca.

UI: tombol **Aturan massal** di editor pipeline membuka dialog berisi empat bagian aturan.

- **Terapkan ke pipeline** baru aktif sesudah **Pratinjau** dijalankan untuk aturan yang sama persis, dan tanpa error.
- Sesudah itu pipeline disimpan seperti biasa (versi baru).

## Validasi

- Skema `bulkRulesSchema` membatasi 50 aturan per grup dan panjang teks.
- `regex` yang tidak valid ditolak saat disimpan. Regex dijalankan dengan RE2 (waktu linear, `core/regex.ts`), jadi pola
  seperti `^(a+)+$` tidak bisa menahan proses; backreference dan lookaround tidak didukung. Pola nama (`*`, `?`)
  dicocokkan tanpa regex (`core/glob.ts`).
- Definisi lama tanpa `rules` dikembalikan apa adanya (objek yang sama). Pipeline dan job lama tidak berubah sama sekali.

## Batasan

- **Pemeriksaan "dua job menulis tabel target yang sama"** memakai nama sesudah aturan tabel. Pemeriksaan ini tidak
  butuh skema.
- **Mengubah aturan pipeline** tidak mengubah job yang sudah ada. Job memakai salinan definisinya sendiri sampai
  **Pakai versi pipeline terbaru** (snapshot ulang penuh).
- **Nama target sesudah aturan** tampil di pratinjau aturan dan di **Cek rencana**. Kotak nama di tab pemetaan tetap
  menampilkan nama bawaan.

## Uji

- **Unit:** `aturan-massal.test.ts`
  - definisi tanpa aturan tidak berubah
  - nama tabel dan kolom, regex
  - aturan per tabel menang
  - tipe dengan pola tipe asal, kunci dilewati
  - masking hanya teks, hash menjadi `text`
  - huruf besar/kecil Oracle
  - perataan path MongoDB
  - `compilePipeline`
  - regex tidak valid
- **Integrasi:** `test/integration/aturan-massal.test.ts`, PG→PG.
  - Pratinjau sama dengan hasil di target.
  - CDC menerapkan aturan yang sama.
  - Tabel baru saat CDC ikut aturan (awalan dan masking).
- **Ketahanan:** `aturan_massal`, `aturan_massal_jeda`, `aturan_massal_putus`, `aturan_massal_mati` untuk semua arah.
  - `kt_logs` → `kt_logs_arsip`, dengan `msg` dimasking penuh.
  - `kt_items.note` → `c_note`.
