# Fase 4 Tahap 3: keamanan lanjutan

Cabang `fase4/keamanan-lanjutan`, dari `origin/main` e9d3cea. Tanggal uji: 22 Desember 2026.

## Ringkasan

| Butir | Hasil |
| --- | --- |
| 1. Viewer tanpa nilai baris nyata | **Selesai**, ditegakkan di API: contoh baris dan pratinjau pipeline 403; error record, hasil validasi, log, dan detail job versi tanpa nilai. UI menyembunyikan tab dan menampilkan pesan. Audit: kebocoran untuk viewer **10 → 0** |
| 2. `RM_TRUSTED_PROXIES` | **Selesai**: daftar IP/CIDR, kosong = loopback saja, format salah ditolak saat start. Diuji unit (7 uji); uji dengan Nginx sungguhan di Tahap 4 |
| 3. CSP berbasis nonce | **Selesai**: nonce per permintaan via `proxy.ts`, `script-src 'self' 'nonce-…' 'strict-dynamic'` tanpa `'unsafe-inline'`. **0 pelanggaran CSP** di 7 halaman × 2 peran dengan login nyata; perilaku UI sama. Biaya: semua halaman dirender dinamis, median +7 ms per muat halaman penuh (bagian 3) |
| 4. Audit ulang `audit-keamanan.ts` | sebelum: 2 pelanggaran matriks + 10 kebocoran nilai viewer; sesudah: **0 dan 0**; bagian audit lain identik |
| Uji | typecheck, lint, server tsc bersih; unit **197/197**; integrasi `viewer-row-values` + `rbac` **32/32** |
| Pesan galat 500 | tidak diubah (keputusan pemilik) |

## 1. Viewer tanpa nilai baris

Aturan pemilik: viewer hanya boleh melihat struktur, jumlah, dan status. Ditegakkan di API (`server/src/security/row-values.ts`), bukan hanya disembunyikan di UI.

### Matriks rute × peran untuk data baris (diperbarui)

| Rute | viewer, viewer terbatas | operator, admin | Cara |
| --- | --- | --- | --- |
| `GET /api/connections/:id/tables/:t/sample` | **403** | nilai | `assertCanSeeRowValues` |
| `POST /api/pipelines/preview` | **403** | nilai | `assertCanSeeRowValues` |
| `GET /api/jobs/:id/errors` | jumlah, tabel, tahap, waktu; `payload: null`; pesan disamarkan; `valuesHidden: true` | nilai | `redactErrorRecord` |
| `GET /api/validations/:id` | jumlah, status, kolom yang berbeda, jenis masalah; contoh nilai dan kunci baris dibuang | nilai | `redactValidationResults` |
| `GET /api/jobs/:id/validations` | pesan galat disamarkan | sama | `maskRowValues` |
| `GET /api/jobs/:id/logs` | pesan dan detail teks disamarkan; `search` hanya di teks tersamar (tidak bisa dipakai menebak nilai) | sama seperti main | `redactLog` |
| `GET /api/jobs/:id`, `GET /api/jobs`, dashboard | galat job dan galat tabel disamarkan | sama | `maskRowValues` |
| skema, `check-unique`, `prerequisites`, test koneksi | tetap boleh (struktur dan jumlah, tanpa nilai) | sama | - |

Penyamaran (`[nilai disembunyikan]`) mencakup: `Failing row contains (…)` dan `Key (…)=(…)` PostgreSQL, `duplicate key value is (…)` SQL Server, `dup key: {…}` MongoDB, nilai dalam kutip (kecuali didahului kata yang menandai nama objek, mis. column/relation/constraint), dan pesan konversi aplikasi tanpa kutip (`Nilai X di luar jangkauan…`, `Nilai X melebihi presisi…`, `Bukan bilangan bulat: X`). Pola terakhir ditambahkan karena uji integrasi menemukan kebocoran nyata: nilai `3174099988877766` tampil di pesan `Nilai … di luar jangkauan int32`. Nama tabel, kolom, tipe, dan presisi tetap terlihat agar pesan tetap berguna.

### UI

- Detail koneksi: tab **Contoh data** hanya untuk operator ke atas.
- Editor pipeline: tab **Pratinjau** hanya untuk operator ke atas.
- Error records: untuk viewer, teks pengantar berbunyi "Contoh data dan nilai baris tidak ditampilkan untuk peran viewer; nilai di pesan error disamarkan. Minta peran operator bila perlu melihatnya."; di bagian data baris tampil pesan yang sama sebagai ganti payload.
- Validasi: viewer melihat daftar jenis masalah dan kolom dengan catatan "Nilai dan kunci baris tidak ditampilkan untuk peran viewer…".

Bukti: `hasil/ui-sebelum/viewer-*.png` (nilai terlihat), `hasil/ui-sesudah/viewer-*.png` (tersembunyi), `hasil/ui-sesudah/admin-koneksi.png` (admin tetap punya tab Contoh data). Pemeriksaan otomatis di `hasil/ui-sesudah/csp.json` → `viewer.ui`: `errors.pesanViewer=true, nilaiTerlihat=false`, `validation.pesanViewer=true, nilaiTerlihat=false`, `koneksiTabContohData=false`.

### Uji

- Unit `server/test/unit/row-values.test.ts`: 15 uji (pola penyamaran, nama objek tetap, redaksi error record, validasi, log).
- Integrasi `server/test/integration/viewer-row-values.test.ts` (database nyata, port 4033): data penanda `3174099988877766` dan `nama-asli-777`, kolom dipetakan ke int32 sehingga terbentuk error record nyata, target diubah sehingga validasi full gagal. Admin dan operator melihat nilai (uji dasar agar hasil bermakna); viewer dan viewer terbatas: 403 untuk contoh baris dan pratinjau, error record tanpa payload dengan jumlah tetap, validasi tanpa nilai, log tersamar, pencarian log 0 hasil, detail job/daftar job/dashboard tanpa nilai, skema dan check-unique tetap boleh. **16/16**, bersama `rbac.test.ts` **32/32**.

### Tabel nilai dari audit (bagian baru `nilaiViewer` di `audit-keamanan.ts`)

Sebelum (main):

| Rute | viewer | viewA | operator | admin |
| --- | --- | --- | --- | --- |
| contoh baris | nilai terlihat | nilai terlihat | nilai terlihat | nilai terlihat |
| pratinjau pipeline | nilai terlihat | nilai terlihat | nilai terlihat | nilai terlihat |
| error records | nilai terlihat | nilai terlihat | nilai terlihat | nilai terlihat |
| hasil validasi | nilai terlihat | nilai terlihat | nilai terlihat | nilai terlihat |
| daftar validasi | tanpa nilai | tanpa nilai | tanpa nilai | tanpa nilai |
| log job | nilai terlihat | nilai terlihat | nilai terlihat | nilai terlihat |
| cari log "Nama 3" | tanpa nilai | tanpa nilai | tanpa nilai | tanpa nilai |
| detail job | tanpa nilai | tanpa nilai | tanpa nilai | tanpa nilai |
| daftar job | tanpa nilai | tanpa nilai | tanpa nilai | tanpa nilai |

Sesudah (cabang ini):

| Rute | viewer | viewA | operator | admin |
| --- | --- | --- | --- | --- |
| contoh baris | 403 | 403 | nilai terlihat | nilai terlihat |
| pratinjau pipeline | 403 | 403 | nilai terlihat | nilai terlihat |
| error records | tanpa nilai | tanpa nilai | nilai terlihat | nilai terlihat |
| hasil validasi | tanpa nilai | tanpa nilai | nilai terlihat | nilai terlihat |
| daftar validasi | tanpa nilai | tanpa nilai | tanpa nilai | tanpa nilai |
| log job | tanpa nilai | tanpa nilai | nilai terlihat | nilai terlihat |
| cari log "Nama 3" | tanpa nilai | tanpa nilai | tanpa nilai | tanpa nilai |
| detail job | tanpa nilai | tanpa nilai | tanpa nilai | tanpa nilai |
| daftar job | tanpa nilai | tanpa nilai | tanpa nilai | tanpa nilai |

Kebocoran viewer: sebelum 10 (`viewer`/`viewA` × contoh baris, pratinjau, error records, hasil validasi, log job), sesudah **0**. Baris "cari log" sama untuk semua peran karena di skenario ini nilai hanya ada di `details` log, bukan di `message` yang dicari (pencarian di main memang hanya di `message`); penyamaran pencarian diuji di uji unit dan integrasi.

## 2. `RM_TRUSTED_PROXIES`

- `server/src/security/trusted-proxies.ts`: daftar dipisah koma/spasi; tiap entri IPv4/IPv6 atau CIDR dengan prefix sah. Hasil selalu diawali `loopback` (Next.js di mesin yang sama tetap proxy tepercaya). Kosong = hanya loopback (perilaku lama).
- Format salah → API **berhenti saat start** dengan pesan: `RM_TRUSTED_PROXIES tidak valid: "bukan-ip". Isi dengan alamat IP atau CIDR dipisah koma, mis. "10.0.0.5, 10.0.1.0/24"; kosongkan bila hanya proxy di mesin ini.`
- Dipakai sebagai `trustProxy` Fastify; `req.ip` (batas login, log audit, sesi) berasal dari `X-Forwarded-For` hanya bila lompatan sebelumnya ada di daftar.
- Uji unit di `keamanan.test.ts` (7): parsing, CIDR, penolakan format, peminta di luar daftar tidak bisa memalsukan `X-Forwarded-For`, proxy di daftar dipercaya, rantai lewat Next lokal, penolakan saat start (proses `src/index.ts` sungguhan keluar dengan pesan di atas).
- Dokumentasi: `server/.env.example`, `docs/PEMASANGAN.md` (catatan bagian 7 dan tabel variabel), `README.md`.

Catatan audit: bagian `bruteForce` (12 percobaan dengan `X-Forwarded-For` berganti, 0 ditolak) sama sebelum dan sesudah karena audit berjalan dari 127.0.0.1, yang memang proxy tepercaya. Uji dari alamat bukan loopback lewat Nginx ada di Tahap 4.

## 3. CSP berbasis nonce

Dokumen yang dibaca: `node_modules/next/dist/docs/01-app/02-guides/content-security-policy.md`, `01-app/03-api-reference/03-file-conventions/proxy.md`, `scripts.md`.

Menurut dokumen Next.js 16: nonce dibuat di `proxy.ts` (pengganti middleware), Next membaca nonce dari header `Content-Security-Policy` permintaan dan menempelkannya otomatis ke skrip framework, bundel halaman, dan skrip inline buatannya; **semua halaman harus dirender dinamis** (tanpa prerender statis, ISR, atau PPR).

Implementasi:

- `lib/csp.ts`: satu sumber kebijakan. Halaman: `script-src 'self' 'nonce-<acak 128 bit>' 'strict-dynamic'`. `style-src` tetap `'self' 'unsafe-inline'`: nonce tidak berlaku untuk atribut `style=""` yang dipakai komponen React (progress bar, grafik), dan bila nonce dicantumkan di `style-src` browser mengabaikan `'unsafe-inline'`. Direktif lain tetap seperti main.
- `proxy.ts`: nonce per permintaan untuk halaman saja (bukan `/api`, `/_next/static`, `/_next/image`, ikon, prefetch).
- `app/layout.tsx`: membaca `headers()` (membuat halaman dinamis) dan meneruskan nonce ke `next-themes`, satu-satunya pustaka yang menyisipkan skrip inline sendiri (pencegah kedip tema).
- `next.config.ts`: header keamanan lain tetap; berkas `/_next/*` diberi CSP dasar tanpa inline.

### Hasil Playwright (login nyata lewat form, chrome-headless-shell 1223)

| Halaman | Sebelum: header | Sesudah: header | Sesudah: skrip bernonce (nonce sama dengan header) | Pelanggaran sesudah (admin / viewer) |
| --- | --- | --- | --- | --- |
| /login | `'unsafe-inline'` | nonce | 16 | 0 / 0 |
| / | `'unsafe-inline'` | nonce | 17 | 0 / 0 |
| /connections | `'unsafe-inline'` | nonce | 18 | 0 / 0 |
| /pipelines | `'unsafe-inline'` | nonce | 18 | 0 / 0 |
| /pipelines/new | `'unsafe-inline'` | nonce | 19 | 0 / 0 |
| /jobs | `'unsafe-inline'` | nonce | 18 | 0 / 0 |
| /settings | `'unsafe-inline'` | nonce | 19 | 0 / 0 |

Ditambah halaman detail job (tab Error records dan Validasi) dan detail koneksi: 0 pelanggaran. Nonce berbeda di setiap halaman (7 nilai unik dari 7 permintaan). Perilaku UI: navigasi klien lewat sidebar berjalan, hotkey tema `d` mengubah tema, 0 galat konsol dari aplikasi.

Uji serangan: sisipan HTML `<img src=… onerror="…">` (bentuk XSS umum) **berjalan di main** (`'unsafe-inline'`) dan **diblokir di cabang ini** (laporan pelanggaran `script-src-attr inline`; satu-satunya pelanggaran dan galat 404 di `csp.json` berasal dari uji sengaja ini, dihitung terpisah setelah 7 halaman).

### Biaya render dinamis

Waktu respons server, 30 permintaan per halaman dengan cookie admin, instans uji di VM yang sama (ms):

| Halaman | Sebelum median | Sebelum p95 | Sesudah median | Sesudah p95 |
| --- | --- | --- | --- | --- |
| /login | 2.4 | 3.4 | 10.0 | 15.2 |
| / | 2.3 | 2.6 | 8.2 | 10.8 |
| /connections | 2.3 | 2.7 | 9.1 | 15.2 |
| /pipelines | 2.3 | 3.1 | 9.4 | 13.0 |
| /pipelines/new | 2.1 | 2.4 | 9.3 | 17.4 |
| /jobs | 2.2 | 2.8 | 8.4 | 11.1 |
| /settings | 2.1 | 2.8 | 9.0 | 13.5 |

Penilaian: halaman aplikasi ini adalah kerangka yang mengambil data di browser (SWR), jadi render server hanya kerangka; tambahan sekitar 7 ms per muat halaman penuh tidak terasa untuk aplikasi internal dengan sedikit pengguna, tidak ada CDN, dan aplikasi tidak memakai ISR atau PPR. Tidak ada fitur yang hilang, jadi nonce dipasang. Bila nanti ada CDN atau beban tinggi, alternatifnya SRI eksperimental Next.js (hash, halaman tetap statis).

## 4. Audit ulang `server/scripts/audit-keamanan.ts`

Instans uji: API di port 4100 dan web di port 3100, meta DB `st_aman` baru, `RM_SECRET_KEY` acak; build web dengan `API_URL=http://127.0.0.1:4100` (rewrite `/api` tertanam saat build, sehingga build produksi tidak dipakai agar audit tidak mengenai API produksi). Sebelum = worktree `origin/main`; sesudah = cabang ini. Skrip audit yang sama (versi cabang, dengan matriks diperbarui: contoh baris dan pratinjau minimal operator, plus bagian `nilaiViewer`) dijalankan pada keduanya. API dimulai ulang sebelum uji UI karena audit sengaja memicu batas login (disimpan di memori).

| Bagian | Sebelum | Sesudah |
| --- | --- | --- |
| Matriks rute × peran (59 rute × 6 peran) | 2 pelanggaran: viewer 200 di contoh baris dan pratinjau | **0** |
| Kebocoran nilai ke viewer (`nilaiViewer`) | 10 | **0** |
| Daftar milik pengguna terbatas memuat objek lain | 0 | 0 |
| Cookie | HttpOnly, SameSite=Lax, Secure=false | sama |
| Batas login per akun | 429 mulai percobaan ke-21 | sama |
| Enumerasi akun | pesan sama, median 58 vs 62 ms | pesan sama, 59 vs 59 ms |
| Sesi setelah pengguna dinonaktifkan | 401 | 401 |
| CSRF (Origin asing) | 403 | 403 |
| Rahasia di respons/log/metadata | tidak ada | tidak ada |
| SSRF webhook ke alamat internal | ditolak 400 | sama |
| Injeksi identifier | tabel utuh | sama |
| CORS | tanpa `Access-Control-Allow-Origin` | sama |
| Pesan 500 (job dengan password sumber salah) | 500 dengan pesan database | sama (keputusan pemilik) |
| Header CSP halaman | `script-src 'self' 'unsafe-inline'` | `script-src 'self' 'nonce-…' 'strict-dynamic'` |

Perubahan baris matriks: `GET …/sample` viewer 200 → 403; `POST /api/pipelines/preview` viewer 200 → 403, viewA 404 → 403 (peran diperiksa sebelum cakupan; tetap ditolak).

Bukti: `hasil/audit-sebelum.json`, `hasil/audit-sesudah.json`, `hasil/ui-*/csp.json`, `hasil/waktu-*.md`, `hasil/header-*.txt`.

## Butuh keputusan

- Respons API (`/api/*`, dilayani Fastify lewat rewrite) tidak membawa header keamanan (CSP, `X-Content-Type-Options`), sama seperti main. Risiko rendah karena isinya JSON; menambah `X-Content-Type-Options: nosniff` di Fastify adalah perubahan kecil bila diinginkan.
- Pencarian log untuk operator/admin hanya di `message` (perilaku main), bukan di `details`.

## Pemasangan

Setelah merge: `npm ci && npm run build` (root dan `server/`), restart `rm-api` dan `rm-web` saat tidak ada job `running`. Tidak ada migrasi skema. Bila memakai proxy di mesin lain, isi `RM_TRUSTED_PROXIES` di `server/.env`.
