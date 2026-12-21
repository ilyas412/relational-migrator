# Laporan audit keamanan (Fase 3 Tahap 3)

Cabang `fase3/keamanan`, dari `origin/main` 6d73947. Tanggal 2026-12-21. Instance uji terpisah: API
`127.0.0.1:4100` dan web `127.0.0.1:3100` (build web dengan `API_URL=http://127.0.0.1:4100`), database
metadata `st_aman` yang dibuat baru tiap putaran, database uji `st_aman_a`, `st_aman_b`, `st_aman_t`. Produksi
(`rm-api`/`rm-web`) tidak disentuh.

Setiap uji dijalankan dua kali dengan skrip yang sama, `server/scripts/audit-keamanan.ts`:

- **sebelum**: kode `origin/main`;
- **sesudah**: kode cabang ini.

Semua bukti berupa permintaan HTTP nyata. Hasil mentah ada di `hasil/audit-sebelum.json` dan
`hasil/audit-sesudah.json`; penanda rahasia di sana sudah diganti `<PENANDA>`. Tangkapan layar UI ada di
`hasil/ui-*`, dan keluaran `npm audit` di `hasil/npm-audit.txt`.

## Ringkasan temuan

| No | Temuan | Tingkat | Bukti sebelum | Sesudah | Tes yang mengunci |
|---|---|---|---|---|---|
| K1 | SSRF lewat kanal notifikasi: webhook dan SMTP boleh menuju alamat internal | Tinggi | 2 permintaan webhook sampai ke penerima di 127.0.0.1, isi halaman internal (`RAHASIA-INTERNAL-ISI-HALAMAN`) tampil di pesan galat "Uji kirim"; SMTP ke 127.0.0.1:18912 membuka koneksi TCP (bisa memindai port); 169.254.169.254 dicoba (timeout) | 0 permintaan sampai, 0 koneksi SMTP; ditolak 400 dengan pesan yang menyebut `RM_NOTIFY_ALLOW_PRIVATE`; juga ditolak saat kanal disimpan dan saat pengiriman (gagal permanen, tidak diulang) | `keamanan.test.ts`: alamat diblokir (loopback, privat, link-local, IPv6 lokal, IPv4-mapped), nama host → loopback ditolak, kirim webhook ke 127.0.0.1 gagal permanen dan penerima tidak pernah dihubungi |
| K2 | User dan password di connection string MongoDB disimpan dan ditampilkan apa adanya | Tinggi | Penanda password di URI muncul di 4 respons API (buat, baca, daftar koneksi) dan tersimpan teks biasa di 1 baris tabel `connections` | 0 respons, 0 baris teks biasa; kredensial dipindah ke kolom user/password (terenkripsi), URI ditampilkan `user:***@`; baris lama dimigrasi saat start | `keamanan.test.ts`: kredensial dipindah, isian form menang, URI disamarkan |
| K3 | Pembatas login bisa dihindari dengan `X-Forwarded-For` palsu | Sedang | 25 password salah langsung ke API dengan XFF berganti: 0 kali ditolak 429 (`trustProxy: true` mempercayai header dari siapa pun) | Ditolak 429 mulai percobaan ke-21 (batas per akun 20/15 mnt, apa pun IP-nya); XFF hanya dipercaya dari proxy di mesin yang sama | `keamanan.test.ts`: kunci per akun, dan IP klien tidak bisa dipilih lewat XFF (gagal dengan `trustProxy: true`, lolos dengan `"loopback"`) |
| K4 | Enumerasi akun lewat waktu respons login | Rendah | Median 57 ms untuk email terdaftar vs 3 ms untuk yang tidak (pesan sama) | 56 ms vs 54 ms: verifikasi scrypt selalu dijalankan dengan hash tiruan | `keamanan.test.ts`: hash tiruan diverifikasi seperti hash asli |
| K5 | Header keamanan web tidak ada, `X-Powered-By: Next.js` | Rendah | Tanpa CSP, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy | Semua ada; `X-Powered-By` hilang; UI dicek di Chromium (7 halaman, login nyata): 0 pelanggaran CSP, 0 galat konsol | Dicek tiap putaran audit (`hasil/ui-sesudah/hasil.json`) |

## Yang diuji dan sudah aman (sebelum dan sesudah)

**Autentikasi**

| Uji | Hasil |
|---|---|
| Brute force | Batas per IP+email (5 gagal / 15 mnt) dan, sesudah perbaikan, per akun (20 / 15 mnt). Lihat catatan proxy di bawah. |
| Atribut cookie sesi | `HttpOnly`, `SameSite=Lax`. `Secure` mengikuti `COOKIE_SECURE` (instance uji `false` karena HTTP). |
| Pencabutan sesi | Sesi pengguna yang dinonaktifkan langsung ditolak 401 pada permintaan berikutnya. |
| Hash password | scrypt (N=16384, r=8, p=1), garam acak per pengguna. Token sesi disimpan sebagai sha256. |
| Enumerasi | Pesan login sama untuk email ada/tidak ada; waktu sudah disamakan (K4). |
| CSRF | POST dengan `Origin` asing ditolak 403 (cek Origin vs Host untuk semua non-GET). |

**RBAC/IDOR**

- 59 rute × 6 peran: tanpa login, viewer, viewer terbatas, operator, operator terbatas, admin.
- **0 pelanggaran**: tidak ada akses yang lolos padahal seharusnya ditolak, dan tidak ada yang ditolak padahal
  seharusnya boleh.
- Daftar koneksi, pipeline, job, dan beranda milik pengguna terbatas tidak memuat objek di luar cakupannya.
- Objek di luar cakupan dijawab 404 seolah tidak ada, termasuk lewat ID di body permintaan.
- Matriks lengkap ada di bawah. Izinnya sama persis sebelum dan sesudah perbaikan.

**Rahasia**

- Penanda unik dipakai sebagai password koneksi PostgreSQL dan sebagai password di URI MongoDB.
- Penanda dicari di semua respons API audit, di log server, dan di seluruh tabel metadata (`::text`): log job,
  catatan galat, riwayat notifikasi, audit log, pipeline, dan job.
- Sesudah perbaikan: **0 temuan**.
- Pesan "tes koneksi" yang gagal tidak memuat password.

**Injeksi**

PostgreSQL diuji langsung:

- Tabel `aneh'; DROP TABLE pelanggan; --` dengan kolom `kol"om /* x */` dipakai lewat skema, sampel baris,
  draft, pipeline dengan filter `\`kol"om /* x */\` != "x'; DROP TABLE pelanggan; --"`, dan job.
- Job **completed**, 2 baris tersalin, tabel `pelanggan` tetap utuh.
- Ekspresi dievaluasi interpreter sendiri (tanpa `eval`), jadi teks mirip SQL hanya string.

Konektor lain:

- Skenario ketahanan `nama_aneh` (spasi, huruf besar, kata kunci SQL, tanda minus, non-ASCII, kunci gabungan)
  LOLOS untuk pg-pg, pg-my, pg-mg, pg-ora, pg-sql, my-pg, mg-pg, ora-pg, sql-pg (`laporan/ketahanan/hasil`).
- Tes unit baru mengunci escape tanda kutip tiap konektor: PostgreSQL `"`→`""`, MySQL `\``→`\`\``, SQL Server
  `]`→`]]`. Oracle menolak nama berisi `"` (Oracle sendiri tidak mengizinkannya).
- MongoDB tidak memakai teks kueri.

**Header, CORS, jaringan**

- Tidak ada header CORS (preflight dari origin asing 404 tanpa `Access-Control-Allow-Origin`), jadi browser tidak
  mengizinkan situs lain membaca API.
- API produksi hanya mendengarkan `127.0.0.1:4000`.

## Catatan proxy (K3)

Uji brute force lewat web (`:3100`) dengan XFF palsu tetap memberi 401 sampai percobaan ke-12, sebelum maupun
sesudah perbaikan. Itu karena klien uji sendiri berada di 127.0.0.1: semua hop dipercaya, jadi alamat paling kiri
(palsu) dipakai untuk batas per IP.

Untuk klien sungguhan dari jaringan, Next.js atau Nginx menambahkan IP aslinya di kanan header, dan Fastify dengan
`trustProxy: "loopback"` memakai alamat paling kanan yang bukan loopback. Tes unit membuktikan keduanya:
- klien langsung 203.0.113.7 yang mengaku 1.2.3.4 tetap tercatat 203.0.113.7;
- lewat proxy lokal, yang dipakai IP yang ditambahkan proxy.

Batas per akun berlaku apa pun IP-nya.

## Tidak diperbaiki dengan sengaja (perlu keputusan)

1. **Pesan galat 500 memuat teks dari driver database.** Contoh: membuat job dari koneksi dengan password salah
   menjawab `Terjadi kesalahan di server: password authentication failed for user "postgres"`. Teks itu yang
   dibutuhkan admin untuk memperbaiki koneksi, dan pencarian penanda tidak menemukan password di pesan mana pun.
   Bila ingin disembunyikan: jawab pesan umum + kode, detail hanya di log.
2. **Viewer boleh membaca contoh baris tabel, pratinjau pipeline, skema, dan menjalankan "tes koneksi" dengan
   password tersimpan** (sesuai README: viewer melihat semua yang ada di cakupannya). Bila data sumber sensitif,
   contoh baris bisa dibatasi ke operator.
3. **`npm audit --omit=dev`** (`hasil/npm-audit.txt`):
   - **mongodb 6.22.0, kritis:**
     - validasi SRV bisa mengarahkan lalu lintas keluar domain;
     - kebingungan OIDC ENVIRONMENT;
     - satu-satunya perbaikan adalah driver 7.x (versi mayor);
     - tidak diperbarui di sini karena butuh uji penuh semua arah MongoDB;
     - disarankan cabang tersendiri.
   - **tar (tinggi):** hanya dari `node-gyp` (dipakai saat instalasi, tidak dijalankan aplikasi; aplikasi tidak
     mengekstrak arsip).
   - **cross-spawn (kritis, khusus Windows) dan minimatch (rendah):** dari CLI `shadcn`, yang di runtime hanya
     menyumbang berkas CSS.
4. **CSP memakai `'unsafe-inline'` untuk script dan style.** Next.js App Router menyisipkan script inline;
   menggantinya dengan nonce memaksa semua halaman dirender dinamis. Perlindungan utama tetap berlaku:
   `object-src 'none'`, `frame-ancestors 'none'`, `base-uri`/`form-action 'self'`, dan semua sumber dari
   `'self'`.
5. **Pemasangan VM ini sendiri** (bukan kode): web melayani HTTP biasa di `0.0.0.0:3000` dan
   `COOKIE_SECURE=false`. Untuk pemakaian di luar jaringan uji: Nginx dengan TLS lalu `COOKIE_SECURE=true`
   (`docs/PEMASANGAN.md` di cabang `fase3/pemasangan`).

## Pengaturan baru

`RM_NOTIFY_ALLOW_PRIVATE` (bawaan `0`): `1` mematikan blokir alamat internal untuk webhook/SMTP notifikasi.
Ini untuk instalasi yang memang mengirim ke server di jaringan lokal. Didokumentasikan di README (tabel variabel
lingkungan) dan `server/.env.example`. Setelah `fase3/pemasangan` digabung, baris yang sama perlu masuk tabel
variabel `docs/PEMASANGAN.md`.

Instalasi yang sekarang memakai webhook/SMTP internal akan mendapat galat permanen yang menyebut variabel ini
sampai variabel tersebut diset. Produksi di VM ini belum punya kanal notifikasi sama sekali (dicek lewat
`GET /api/notifications/channels`: 0 kanal), jadi tidak ada yang terputus.

## Matriks rute × peran (sesudah)

Kode status nyata untuk tiap rute dan peran:

- 401: belum login;
- 403: peran kurang;
- 404: di luar cakupan;
- 400/409: lolos izin, ditolak validasi atau keadaan.

viewA dan opA hanya dicakup ke koneksi A dan T. Kolom "Cakupan B" menandai rute yang menyentuh objek B, yang harus
404 untuk pengguna terbatas. Rute yang menghapus objek memakai objek buangan baru per peran.

| Rute | Minimal | Cakupan B | anon | viewer | viewA | operator | opA | admin |
|---|---|---|---|---|---|---|---|---|
| `GET /api/auth/me` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/connections` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/connections/:id` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/connections/test` | operator | ya | 401 | 403 | 403 | 200 | 404 | 200 |
| `POST /api/connections` | operator |  | 401 | 403 | 403 | 400 | 400 | 400 |
| `PUT /api/connections/:id` | operator | ya | 401 | 403 | 404 | 400 | 404 | 400 |
| `DELETE /api/connections/:buang` | operator |  | 401 | 403 | 404 | 200 | 404 | 200 |
| `DELETE /api/connections/:id` | operator | ya | 401 | 403 | 404 | 409 | 404 | - |
| `POST /api/connections/:id/test` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/connections/:id/schema` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/connections/:id/schema` | viewer | ya | 401 | 400 | 404 | 400 | 404 | 400 |
| `POST /api/connections/:id/prerequisites` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/connections/:id/tables/public.pelanggan/sample` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/connections/:id/check-unique` | viewer | ya | 401 | 400 | 404 | 400 | 404 | 400 |
| `GET /api/dashboard` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/workers` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/jobs` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `POST /api/jobs` | operator | ya | 401 | 403 | 403 | 200 | 404 | 200 |
| `GET /api/jobs/:id` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `PATCH /api/jobs/:id` | operator | ya | 401 | 403 | 404 | 200 | 404 | 200 |
| `POST /api/jobs/:id/start` | operator | ya | 401 | 403 | 404 | 200 | 404 | 409 |
| `POST /api/jobs/:id/pause` | operator | ya | 401 | 403 | 404 | 200 | 404 | 409 |
| `POST /api/jobs/:id/resume` | operator | ya | 401 | 403 | 404 | 200 | 404 | 409 |
| `POST /api/jobs/:id/cancel` | operator | ya | 401 | 403 | 404 | 200 | 404 | 409 |
| `POST /api/jobs/:id/stop` | operator | ya | 401 | 403 | 404 | 400 | 404 | 400 |
| `POST /api/jobs/:id/restart-snapshot` | operator | ya | 401 | 403 | 404 | 200 | 404 | 409 |
| `POST /api/jobs/:id/use-latest-pipeline` | operator | ya | 401 | 403 | 404 | 409 | 404 | 409 |
| `DELETE /api/jobs/:buang` | operator |  | 401 | 403 | 403 | 200 | 200 | 200 |
| `GET /api/jobs/:id/logs` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/jobs/:id/errors` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/jobs/:id/errors/retry` | operator | ya | 401 | 403 | 404 | 200 | 404 | 200 |
| `POST /api/jobs/:id/errors/ignore` | operator | ya | 401 | 403 | 404 | 400 | 404 | 400 |
| `GET /api/jobs/:id/throughput` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/jobs/:id/validations` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/jobs/:id/validations` | operator | ya | 401 | 403 | 404 | 400 | 404 | 400 |
| `GET /api/validations/:id` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/notifications/channels` | admin |  | 401 | 403 | 403 | 403 | 403 | 200 |
| `POST /api/notifications/channels` | admin |  | 401 | 403 | 403 | 403 | 403 | 400 |
| `PATCH /api/notifications/channels/:id` | admin |  | 401 | 403 | 403 | 403 | 403 | 404 |
| `DELETE /api/notifications/channels/:id` | admin |  | 401 | 403 | 403 | 403 | 403 | 404 |
| `POST /api/notifications/test` | admin |  | 401 | 403 | 403 | 403 | 403 | 400 |
| `GET /api/notifications/history` | admin |  | 401 | 403 | 403 | 403 | 403 | 200 |
| `POST /api/notifications/deliveries/:id/retry` | admin |  | 401 | 403 | 403 | 403 | 403 | 400 |
| `GET /api/pipelines` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/pipelines/:id` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/pipelines/:id/versions` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/pipelines` | operator | ya | 401 | 403 | 403 | 200 | 404 | 409 |
| `PUT /api/pipelines/:id` | operator | ya | 401 | 403 | 404 | 400 | 404 | 400 |
| `DELETE /api/pipelines/:buang` | operator |  | 401 | 403 | 403 | 200 | 200 | 200 |
| `POST /api/pipelines/draft` | operator | ya | 401 | 403 | 403 | 200 | 404 | 200 |
| `POST /api/pipelines/plan` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/pipelines/preview` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/settings/app` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `PUT /api/settings/app` | admin |  | 401 | 403 | 403 | 403 | 403 | 200 |
| `POST /api/schedule/preview` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/users` | admin |  | 401 | 403 | 403 | 403 | 403 | 200 |
| `POST /api/users` | admin |  | 401 | 403 | 403 | 403 | 403 | 400 |
| `PATCH /api/users/:id` | admin |  | 401 | 403 | 403 | 403 | 403 | 404 |
| `GET /api/audit` | admin |  | 401 | 403 | 403 | 403 | 403 | 200 |

## Yang tidak diuji

- Serangan lewat jaringan nyata dari mesin lain, termasuk TLS/Nginx: instance uji hanya di 127.0.0.1.
- Rate limit untuk endpoint selain login.
- Kekuatan kebijakan password: hanya panjang minimum yang ada; kebocoran password lewat layanan pihak ketiga juga
  tidak diuji.
- Injeksi dengan tanda kutip di nama tabel untuk MySQL, Oracle, SQL Server, dan MongoDB secara end-to-end. Untuk
  konektor itu dicakup oleh tes unit escape dan skenario `nama_aneh`.
- Telegram sebagai tujuan SSRF: alamatnya tetap `TELEGRAM_API_BASE` yang diatur admin lewat env, bukan isian
  pengguna.
