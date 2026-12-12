# Laporan uji hak akses per pengguna (`fase2/hak-akses`)

VM uji, 11 Desember 2026. Cabang `origin/fase2/hak-akses`:
- uji pertama pada commit `ca3c1e0` ("Fase 2: hak akses per pengguna (cakupan koneksi)");
- uji ulang sesudah perbaikan K1 pada commit `d0d00e8` ("Hak akses: jangan sebut job di luar cakupan lewat dependensi dan pesan hapus").

## Ringkasan

| | Hasil |
|---|---|
| Typecheck | lolos |
| Tes penuh (`npm test`) | `ca3c1e0`: 29 berkas, 200 tes lolos, 0 gagal. `d0d00e8`: **29 berkas, 201 tes lolos, 0 gagal**, termasuk `rbac.test.ts` (12 tes) dan `mysql-rowsize` (7 tes). Lint dan typecheck lolos |
| Migrasi 006 | terpasang tanpa galat. `users.access_scope` (text, bawaan `'all'`) dan tabel `user_connection_access` ada. Satu-satunya pengguna lama (admin) `access_scope = 'all'` |
| Uji ujung ke ujung | `ca3c1e0`: 90 dari 92 lolos, dengan 1 kebocoran akses (K1). `d0d00e8`: **93 dari 94 lolos, 0 kebocoran**. Satu-satunya yang gagal adalah T1, masalah tampilan yang sudah ada di `main` |
| Status layanan | Sesudah K1 ditemukan, layanan sempat dikembalikan ke `main` `ceda74a`. Sesudah perbaikan, layanan **berjalan dari `fase2/hak-akses` `d0d00e8`** (`active active`, health 200, log tanpa error) |
| Cadangan metadata DB | `~/cadangan/universal_migrator-2026-12-11-sebelum-006.sql` di VM (10,4 MB, tidak di-commit) |

**Status: `fase2/hak-akses` (`d0d00e8`) sudah digabung ke `main` lewat PR #15 (merge commit `5df4591`, 12 Desember 2026).** Isi kode `main` sama dengan yang sedang berjalan di VM, jadi tidak perlu deploy ulang. K1 sudah diperbaiki dan diuji ulang. T1 tidak berasal dari cabang ini dan bisa diperbaiki terpisah.

## Temuan

**K1. Nama dan status job di luar cakupan terlihat lewat dependensi (kebocoran akses, ringan) — diperbaiki di `d0d00e8`.**
- Skenario: admin membuat job A→B bergantung pada job C→B (`PATCH /api/jobs/<A→B> { dependsOn: [<C→B>] }`). Operator terbatas {A, B} lalu membuka job A→B (`GET /api/jobs/<A→B>`) atau daftar job (`GET /api/jobs`).
- Hasil: respons memuat `dependsOn: [{ id: "<id C→B>", name: "uji-akses C→B (Selesai)" }]`. Jadi id, nama, dan status job C→B terlihat, padahal job itu di luar cakupannya (rute langsung ke job itu menjawab 404).
- Penyebab: di `server/src/jobs/routes.ts`, fungsi yang menyusun daftar dan detail job mengambil nama dependensi dengan `SELECT id, name, status FROM jobs WHERE id = ANY($1)` tanpa syarat cakupan (`depNames`, sekitar baris 68–72).
- Batasan: hanya terjadi bila admin (atau pengguna berwenang lain) membuat dependensi lintas cakupan. Pengguna terbatas sendiri tidak bisa membuatnya; percobaannya ditolak 404 (lihat "id lewat body").
- Saran perbaikan: saring dependensi dengan `allowedConnectionIds(user)` (sumber dan target job dependensi harus dalam cakupan), lalu tampilkan sisanya tanpa id dan nama, misalnya "1 job lain di luar akses Anda". Tambahkan kasus ini ke `rbac.test.ts`.
- Sesuai aturan tugas (kebocoran akses: berhenti dan laporkan), uji pertama berhenti di sini dan layanan dikembalikan ke `main`. Perbaikan dikerjakan sesudah pengguna memintanya.
- Saat memperbaiki, ditemukan jalur lain dengan masalah yang sama. Pada pesan hapus koneksi, ini juga terjadi tanpa dependensi: koneksi B yang dipakai C→B.
  - alasan menunggu job antre: "Menunggu job: \<nama\>";
  - pesan penolakan hapus job: "Job lain bergantung pada job ini: \<nama\>";
  - pesan penolakan hapus koneksi: "Koneksi masih dipakai oleh: \<nama\>", termasuk pipeline/job C→B yang memakai koneksi B;
  - pesan penolakan hapus pipeline (job lama yang masih memakai sambungan sebelum pipeline diubah).
- **Perbaikan** (`d0d00e8`):
  - `visibleJobIds(user, ids)` di `server/src/auth/access.ts`.
  - Daftar dan detail job hanya memuat dependensi yang boleh dibuka pengguna. Sisanya hanya dihitung lewat `hiddenDependencies`.
  - Alasan menunggu dan ketiga pesan penolakan menyebut "N job lain di luar akses Anda" (atau "N pipeline/job lain") alih-alih namanya.
  - `PATCH /api/jobs/:id` mempertahankan dependensi yang tidak terlihat. Form pengaturan job hanya mengirim dependensi yang ia tampilkan, jadi tanpa ini operator terbatas yang menyimpan job akan diam-diam menghapus dependensi buatan admin.
  - UI menghitung dependensi tersembunyi, dan form pengaturan menjelaskan bahwa dependensi itu dipertahankan.
- Tes: kasus baru di `rbac.test.ts` mencakup dependensi, alasan menunggu, dependensi yang tetap ada sesudah disimpan, serta pesan hapus job dan koneksi. Gagal di kode lama, lolos di kode baru.
- Uji ulang ujung ke ujung: ketiga pemeriksaan "tambahan" lolos. Pesan hapus koneksi B kini berbunyi "Koneksi masih dipakai oleh: uji-akses A→B, 2 pipeline/job lain di luar akses Anda".

**T1. Halaman Koneksi dan Pipeline melebar di layar 390 px (tampilan, sudah ada di `main`).**
- Bukti: `koneksi-operator-terbatas-390.png`, kartu koneksi selebar ±428 px di viewport 390 px. Sebagai admin dengan koneksi yang ada di VM: `/connections` selebar 465 px dan `/pipelines` 595 px. `/jobs` tidak melebar.
- Penyebab: grid kartu (`grid gap-4 md:grid-cols-2 xl:grid-cols-3`) tidak punya kolom eksplisit di layar kecil. Kolom implisit `auto` ikut melebar sampai teks terpanjang yang tidak bisa dipotong (alamat host atau URI), sehingga `gridTemplateColumns` menjadi `449px` di wadah 358 px.
- Bukan dari cabang ini: `app/(app)/connections` dan halaman pipeline tidak diubah oleh `ca3c1e0`.
- Saran: `grid-cols-1` (= `minmax(0, 1fr)`) untuk layar kecil, dan `break-all`/`truncate` pada alamat. Karena tugas berhenti di K1, ini belum diperbaiki.

**Catatan lain (bukan kebocoran):**
- `POST /api/jobs` dengan `dependsOn` lebih dulu memeriksa apakah job itu ada (400 "Job dependensi tidak ditemukan"), baru kemudian cakupannya (404). Secara teori ini memberi tahu apakah sebuah id job ada. Karena id berupa UUID acak, dampaknya praktis nol, tapi urutan pemeriksaan bisa dibalik agar konsisten.
- `/api/workers` (tab Worker) menampilkan jumlah job berjalan per worker untuk semua job, tanpa nama atau id. Ini hanya kapasitas, jadi dianggap wajar.
- Viewer terbatas yang mencoba menjeda job di luar cakupannya mendapat 404 (cakupan diperiksa sebelum peran). Di dalam cakupan, ia mendapat 403. Keduanya menolak.
- Sesudah kembali ke `main`, `server/dist/auth/access.js` masih tertinggal karena `tsc` tidak menghapus berkas lama. Berkas itu tidak diimpor oleh kode lama.

## Hasil per pemeriksaan (langkah 5)

Skrip: `server/scripts/uji-hak-akses.ts`. Hasil:
- `hasil.json`: uji ulang pada `d0d00e8`, 94 pemeriksaan.
- `hasil-sebelum-k1.json`: uji pertama pada `ca3c1e0`, 92 pemeriksaan.

Screenshot di bawah berasal dari uji ulang.

Data uji:
- Koneksi A (PG `st_akses_a`, `pelanggan_a` 5.000 baris), B (MySQL `st_akses_b`), dan C (PG `st_akses_c`, `pelanggan_c` 5.000 baris).
- Pipeline dan job A→B (`snapshot_cdc`) dan C→B (`snapshot`, divalidasi admin: lolos, 0 beda).
- Pengguna uji: operator terbatas {A, B}, viewer terbatas {A}, dan operator dengan cakupan semua. Password acak, tidak dicetak.

| Kelompok | Lolos | Isi |
|---|---|---|
| Migrasi | 1/1 | pengguna lama tetap `access_scope = 'all'` |
| Pengguna | 1/1 | akun uji tersimpan dengan cakupan yang diminta |
| Operator terbatas | 13/13 | lihat rincian di bawah |
| Operator terbatas: rute di luar cakupan | 32/32 | semua 404 |
| Operator terbatas: id lewat body | 10/10 | semua 404, tidak ada pipeline atau job "curang" yang terbentuk |
| Operator terbatas: tambahan | **3/3** (sebelum perbaikan 0/1) | Nama job dependensi di luar cakupan tidak terlihat (sebelumnya **K1**). Dependensi tersembunyi tetap ada sesudah operator menyimpan job. Pesan hapus koneksi B tidak menyebut C→B |
| Viewer terbatas | 8/8 | lihat rincian di bawah |
| Viewer terbatas: tidak bisa mengubah | 11/11 | semua 403/404 |
| Operator semua | 2/2 | melihat semua koneksi dan job, dan bisa membuka validasi C→B |
| Perubahan cakupan | 1/1 | operator terbatas diubah ke "semua": langsung melihat semuanya di sesi yang sama |
| Tampilan (screenshot) | **7/8** | **T1**: scroll horizontal di Koneksi 390 px. Tidak ada error console |
| Pembersihan | 4/4 | lihat rincian di bawah |

Rincian **operator terbatas {A, B}**:
- Daftar koneksi hanya A dan B. Daftar pipeline dan job hanya A→B. Beranda tidak memuat apa pun dari C, sedangkan job A→B tampil.
- Ia bisa membuka job A→B, menjedanya (`paused`), lalu melanjutkannya (kembali `running` CDC). Ia juga bisa melihat log dan metrik (throughput).
- Selama jeda dan sesudahnya, sumber diubah: 100 sisip, 100 ubah, 50 hapus, lalu 100 ubah lagi. Validasi `full` yang ia jalankan: **lolos, 0 beda**, sumber 5.050 dan target 5.050. Ia bisa membuka hasil validasinya.
- **Rute di luar cakupan**, semuanya **404**, termasuk aksi yang merusak:
  - Koneksi C: `GET`, `PUT`, dan `DELETE` koneksinya, `GET`/`POST schema`, `test`, `prerequisites`, `check-unique`, dan `tables/:table/sample`.
  - Pipeline C→B: `GET`, `PUT`, `DELETE`, dan `versions`.
  - Job C→B:
    - `GET`, `PATCH`, `DELETE`;
    - `logs`, `errors`, `throughput`, `validations` (`GET` dan `POST`);
    - `errors/retry`, `errors/ignore`;
    - `start`, `pause`, `resume`, `stop`, `cancel`;
    - `restart-snapshot`, `use-latest-pipeline`.
  - Validasi C→B yang dijalankan admin: `GET /api/validations/<id>`.
  - Sesudah semua percobaan, job C→B tetap utuh.
- **Id lewat body**, semuanya **404**:
  - tes koneksi dengan `id` C (memakai password tersimpan);
  - draf, rencana, pratinjau, dan pembuatan pipeline dari C;
  - mengubah pipeline A→B agar bersumber C;
  - membuat job dari pipeline C→B;
  - membuat job yang bergantung pada job C→B;
  - mengubah job A→B agar bergantung pada job C→B.
- Koneksi baru D yang ia buat langsung masuk daftar dan cakupannya, dan tidak terlihat oleh viewer terbatas (404).

Rincian **viewer terbatas {A}**:
- Hanya melihat koneksi A. Tidak melihat pipeline atau job A→B, baik di daftar, beranda, maupun detail (404).
- Ia tidak bisa mengubah apa pun (403): mengubah, menghapus, membuat, atau mengetes koneksi; membuat draf, pipeline, atau job; serta membuka daftar pengguna dan audit log.
- Sesudah admin memberi B, ia **langsung** melihat job A→B tanpa login ulang. Ia tetap tidak bisa menjedanya (403), dan job C→B tetap 404.

Rincian **pembersihan**:
- CDC A→B dihentikan lewat `/stop`: `completed` dalam 1 dtk.
- Tidak ada slot atau publication tersisa di `st_akses_a` dan `st_akses_c`.
- Semua job, pipeline, dan koneksi uji dihapus, dan database `st_akses_*` dihapus.
- Ketiga akun uji dinonaktifkan dengan password acak baru dan cakupan dikosongkan.

## Screenshot

Diambil dengan Playwright (Chromium headless). Pengguna yang login: admin untuk halaman Pengaturan, operator terbatas untuk Koneksi dan Job. Tidak ada error console di kedelapan halaman.

| Halaman | 1440 px | 390 px |
|---|---|---|
| Pengaturan → Pengguna | `pengaturan-pengguna-1440.png` | `pengaturan-pengguna-390.png` |
| Dialog ubah pengguna terbatas ("3 dari 14 koneksi dipilih") | `dialog-ubah-pengguna-terbatas-1440.png` | `dialog-ubah-pengguna-terbatas-390.png` |
| Koneksi (operator terbatas: A, B, D; tanpa C) | `koneksi-operator-terbatas-1440.png` | `koneksi-operator-terbatas-390.png` (**scroll horizontal, T1**) |
| Job (operator terbatas: hanya A→B) | `job-operator-terbatas-1440.png` | `job-operator-terbatas-390.png` |

Daftar koneksi di dialog memuat nama dan host koneksi yang sudah ada di VM. Tidak ada password di sana.

## Langkah yang dijalankan

1. Repo bersih di `main` `ceda74a`. Itu juga titik kembali: kode aplikasinya sama dengan build yang ter-deploy (`4c9ad60`).
2. Cadangan `pg_dump universal_migrator` sebelum migrasi 006.
3. `git checkout -B fase2/hak-akses origin/fase2/hak-akses`. `npm ci` tidak perlu karena lockfile tidak berubah. Lalu `npm run build:all`, typecheck, dan `npm test` (200/200).
4. Deploy: `active active`, `/api/health` 200, halaman login 200, log tanpa error. Migrasi `006_user_access.sql` diterapkan pukul 14.25.
5. Uji ujung ke ujung (`uji-hak-akses.ts`) dan screenshot. Lihat di atas.
6. Karena ada kebocoran (K1), layanan dikembalikan ke `ceda74a`: `git checkout ceda74a && npm run build:all && sudo systemctl restart rm-api rm-web`. Hasilnya `active active`, health 200, dan log bersih. Database tidak dipulihkan (tidak perlu).
7. Perbaikan K1 di `fase2/hak-akses` (`d0d00e8`, di-push). Lint, typecheck, dan 201 tes lolos.
8. Deploy ulang dari `d0d00e8` (`active active`, health 200, log tanpa error), lalu uji ujung ke ujung diulang: 93 dari 94 lolos, 0 kebocoran. Layanan dibiarkan berjalan dari cabang ini.

## Langkah berikutnya untuk pengguna

1. Fitur ini sudah di `main` (PR #15).
2. Untuk menguji lagi, jalankan ulang `npx tsx scripts/uji-hak-akses.ts` sesudah deploy. Untuk screenshot, salin `server/scripts/akses-shot.mjs` ke folder yang berisi `playwright-core`, lalu atur `PW_DIR` ke folder itu.

T1 bisa diperbaiki terpisah dari cabang ini.
