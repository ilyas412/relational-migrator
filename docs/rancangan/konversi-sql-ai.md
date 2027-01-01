# Rancangan: konversi view, stored procedure, dan query dengan AI

Phase 2, fitur 4. Cabang `fitur/konversi-sql-ai`, di atas `fitur/riwayat-perubahan`.

## Tujuan
- Operator memilih view, materialized view, prosedur, fungsi, atau package di koneksi sumber, dan/atau menempel query.
- Claude membuat draf yang setara di dialek target: PostgreSQL, MySQL, Oracle, atau SQL Server.
- Hasilnya hanya draf untuk diperiksa. Portage tidak menjalankannya.

## Aturan
- **Bawaannya MATI.** `app_settings` key `ai` = `{enabled:false, model:"claude-opus-5-5", keySealed:null}`.
- **Kunci API diisi admin** di Pengaturan → AI.
  - Disimpan dengan `encryptSecret` (AES-256-GCM, `RM_SECRET_KEY`), sama seperti password koneksi.
  - GET hanya mengembalikan `keySet`.
  - Audit mencatat `keyChanged`/`keyCleared`, tidak pernah kuncinya.
  - Pesan galat layanan disaring dari teks kunci.
  - Logger Fastify mati; error handler tidak mencetak body.
- **Yang dikirim hanya definisi SQL dan skema.**
  - Definisi dibaca dari katalog sumber (`listSqlObjects` dan `sqlObjectDefinition`, hanya baca):
    - PG: `pg_get_viewdef` / `pg_get_functiondef`; objek milik ekstensi dilewati.
    - MySQL: `SHOW CREATE`, dengan DEFINER dibuang.
    - Oracle: `DBMS_METADATA.GET_DDL`.
    - SQL Server: `sys.sql_modules`.
  - Skema: tabel sumber yang namanya muncul sebagai kata utuh di definisi (maks. 30). Isinya hanya nama kolom, tipe sumber, NOT NULL, dan PK.
  - Tidak ada pembacaan baris.
- **Pratinjau lalu setuju.**
  - `POST /api/ai/preview` mengembalikan teks persis (`system` + `user`), model, ukuran, dan sha256-nya. Belum ada yang dikirim.
  - `POST /api/ai/convert` membawa `approvedHash`. Server membangun ulang payload dan menolak dengan 409 bila berbeda, misalnya karena definisi atau model berubah.
  - Jadi yang terkirim selalu sama dengan yang dilihat pengguna.
- **Hak akses:** operator ke atas, dan hanya untuk koneksi yang boleh diakses. Pengaturan hanya untuk admin. Viewer tidak bisa memakai fitur ini dan tidak melihat nilai baris.
- **Batas:** 20 objek, 200 rb karakter. Timeout 130 dtk × 2 percobaan, di bawah `proxy_read_timeout` nginx 300 dtk.

## Pemanggilan Claude
- SDK resmi `@anthropic-ai/sdk` 1.25, `client.beta.messages.create`, tanpa streaming, `max_tokens` 16000.
- Model bawaan `claude-opus-5-5` (skill claude-api, Januari 2027). Admin bisa memilih `claude-sonnet-5-5` atau `claude-fable-5-2`.
  - Untuk model seri 5: `output_config.effort = "high"`, serta `fallbacks: "default"` + beta `server-side-fallback-2026-07-01`, supaya penolakan keliru dicoba di model cadangan oleh layanan.
  - Thinking tidak diatur, jadi adaptif bawaan model.
- Galat dipetakan ke pesan yang bisa ditindaklanjuti: 401 kunci, 403 izin, 404 model, 429, timeout, koneksi, `refusal` (422 dengan kategori). `max_tokens` menghasilkan draf dengan tanda terpotong.
- SDK 1.x mengirim kunci sebagai `Authorization: Bearer`.
- `RM_AI_BASE_URL` (env, bukan UI) mengarahkan ke server tiruan untuk uji.

## UI
- Pengaturan → tab **AI** (admin): sakelar, model, kunci (password field; kosong = kunci lama tetap), tombol Hapus kunci.
- Halaman koneksi (bukan MongoDB, operator): kartu **Konversi SQL dengan AI**.
  - Isinya: dialek target, muat objek (centang, maks. 20), query, **Lihat yang akan dikirim**, centang persetujuan, **Kirim dan buat draf**.
  - Draf ditampilkan dengan peringatan "belum diuji" dan tombol Salin.
  - Perubahan pilihan membatalkan persetujuan.

## Uji
- Unit (`konversi-sql-ai.test.ts`, server tiruan HTTP lokal):
  - payload deterministik, berisi dialek + skema + definisi
  - deteksi tabel
  - bentuk permintaan: header kunci, fallback/effort, field persis
  - model lama tanpa effort
  - 401 tanpa kunci di pesan, refusal, max_tokens, 5xx dicoba ulang sekali, layanan tak terjangkau
- Integrasi (`konversi-sql-ai.test.ts`, PG, `RM_AI_BASE_URL` ke tiruan):
  - mati bawaan
  - kunci terenkripsi di meta, tidak di respons/audit/log
  - pratinjau tanpa nilai baris
  - viewer 403
  - hash salah 409
  - kiriman = pratinjau
  - model berubah 409
  - kunci dihapus 400
- **Uji ke layanan asli belum dilakukan:** belum ada kunci API di mesin ini (1 Januari 2027).

## Batasan
- Dialek target MongoDB tidak didukung, begitu juga sumber MongoDB (tidak ada view SQL).
- Trigger dan tipe buatan pengguna tidak didaftar.
- Objek terenkripsi (WITH ENCRYPTION, wrapped PL/SQL) tidak bisa dibaca.
- Skema hanya tabel yang namanya cocok sebagai kata. Alias, sinonim, atau view bertingkat tidak diikuti.
- Draf tidak disimpan di server. Pengguna menyalinnya sendiri.
