# Pemasangan Fase 3 di VM (21 Desember 2026)

`main` **f21af3d** (merge PR #33–#37: `fase3/pemasangan`, `fase3/stabilitas`, `fase3/keamanan`,
`fase3/sqlserver-2019`, `fase3/regresi`) dipasang di VM uji (RHEL 9.5, `training3`). `rm-api` dan `rm-web` di-restart
pukul 21:51 WIB. Bukti di `hasil/`.

## Ringkasan

| Langkah | Hasil | Bukti |
|---|---|---|
| 1. `main` terbaru | lolos | f21af3d; `docs/PEMASANGAN.md`, `deploy/cadangkan.sh`, `server/src/security/destinations.ts`, `laporan/regresi/LAPORAN.md` ada |
| 2a. Blokir webhook/SMTP internal | lolos, tanpa perubahan | 0 kanal notifikasi di produksi, jadi tidak ada yang terputus; `RM_NOTIFY_ALLOW_PRIVATE` **tidak** diset |
| 2b. Kredensial di URI MongoDB | lolos, tidak ada yang perlu dipindah | 6 koneksi MongoDB, 0 dengan `user:password@` di `options.uri`, 0 baris `connections` dengan `://user:` di `options` |
| 2c. Pembatas login dan proxy | lolos, tanpa perubahan | Tidak ada proxy: Nginx/httpd tidak aktif, `rm-web` langsung di `0.0.0.0:3000`, API di `127.0.0.1:4000` |
| 2d. `API_URL` saat build | lolos | `.next/routes-manifest.json` → `http://127.0.0.1:4000`; `API_URL` tidak di-set di lingkungan build |
| 3. Job aktif dan cadangan | lolos | 0 job `running` (6 dibatalkan, 1 selesai); `deploy/cadangkan.sh -d ~/cadangan -n 7` → `portage-20261221-214941` (metadata 1,3 MB, 25 tabel berisi data, `env`, `INFO`; semua chmod 600, folder 700) |
| 4. Build, restart, timer | lolos | `npm run build:all` bersih; `rm-api`/`rm-web` `active`; `rm-cadangan.timer` di `systemctl list-timers` (berikutnya 22 Des 02:35); uji sekali `rm-cadangan.service` → `Result=success`, `portage-20261221-215159` |
| 5a. Layanan, log, migrasi | lolos | keduanya `active` sejak 21:51:12; 0 galat di log `rm-api` sejak start; migrasi terakhir `008_sqlserver.sql` (tidak ada migrasi baru di Fase 3) |
| 5b. Header keamanan dan UI | lolos | CSP ada, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Powered-By` tidak ada; login dan beranda: 0 galat konsol, 0 pelanggaran CSP (`hasil/ui/`) |
| 5c. Login dan batas | lolos | login benar 200; akun uji A, 21 percobaan salah dari 21 IP berbeda → 401 ×20 lalu **429** di ke-21; password benar saat terkunci → 429; akun uji B, satu IP → 401 ×5 lalu 429 di ke-6 |
| 5d. `uji-hak-akses.ts` | lolos | **94/94**, 0 kebocoran, screenshot 0 galat konsol (`hasil/hak-akses.*`) |
| 5e. `uji-jadwal-notifikasi.ts` | lolos di instance uji | Terhadap produksi berhenti dengan 400 (penerima uji di 127.0.0.1 diblokir, sesuai perilaku baru); instance uji dengan `RM_NOTIFY_ALLOW_PRIVATE=1`: **20/20** |
| 5f. Job pg-pg snapshot+CDC | lolos | `matrix.ts pg-pg` terhadap produksi: LOLOS PENUH, 20.000 baris, validasi 0 beda, CDC identik 3,6 dtk, jeda/lanjut ganda 0, bersih tanpa sisa |

## 2. Perubahan perilaku, diperiksa satu per satu

### 2a. Webhook dan SMTP ke alamat internal diblokir

Kanal notifikasi diperiksa lewat `GET /api/notifications/channels` (hanya jenis dan host yang dibaca) dan tabel
`notification_channels`: **0 kanal**. Tidak ada kanal yang berhenti bekerja, jadi `RM_NOTIFY_ALLOW_PRIVATE` tidak
ditambahkan ke `server/.env`.

VM ini memang di jaringan internal (alamat aplikasi `http://192.168.0.62:3000`), tetapi blokir itu hanya menyangkut
tujuan notifikasi, dan belum ada tujuan yang perlu dibuka. Bila nanti ada webhook/SMTP di jaringan lokal, set
`RM_NOTIFY_ALLOW_PRIVATE=1` lalu restart `rm-api`.

### 2b. Kredensial di connection string MongoDB

Setelah cadangan, dihitung tanpa mencetak URI:
- koneksi MongoDB: 6;
- dengan `user:password@` di `options.uri`: 0;
- semua koneksi dengan `://user:` di `options`: 0.

Tidak ada baris yang perlu dipindah lewat `liftUriCredentials`. Koneksi MongoDB di produksi sudah memakai kolom
user/password terenkripsi. `migrateUriCredentials` juga berjalan saat start dan tidak mencatat galat.

### 2c. Pembatas login dan `X-Forwarded-For`

Tidak ada proxy di depan `rm-web`: `nginx` dan `httpd` tidak aktif, dan pengguna membuka `:3000` langsung. Next.js
(`rm-web`, loopback) menambahkan IP klien ke `X-Forwarded-For`, dan API hanya mempercayai hop loopback.

Tidak ada variabel proxy tepercaya di `server/.env.example`: nilai `loopback` tetap di kode. Untuk proxy di mesin
lain, akibatnya kini ditulis di `docs/PEMASANGAN.md` bagian 7.

### 2d. `API_URL` web ditetapkan saat build

`npm run build:all` dijalankan tanpa `API_URL` di lingkungan, jadi nilainya bawaan `http://127.0.0.1:4000`. Nilai
itu yang tertulis di `.next/routes-manifest.json`.

## 3–4. Cadangan, build, restart, timer

- Sebelum restart: `aktif: []` (tidak ada job berjalan, antre, atau dijeda).
- Cadangan manual dengan skrip baru: `~/cadangan/portage-20261221-214941/` berisi:
  - `metadata.dump` (1,3 MB, `pg_restore -l`: 25 TABLE DATA);
  - `env`;
  - `INFO` (`versi=f21af3d`).
- Restart pukul 21:51:11. API siap 21:51:14 (`API berjalan di http://127.0.0.1:4000`, worker `rm-api-1`, 8 slot
  snapshot, 16 slot CDC).
- Timer sistem dipasang sesuai `docs/PEMASANGAN.md` bagian 11 (`/etc/systemd/system/rm-cadangan.{service,timer}`,
  `enable --now`).
  - Folder tujuan di VM ini `~/cadangan`, sesuai tugas, lewat drop-in
    `/etc/systemd/system/rm-cadangan.service.d/folder.conf`: `ExecStart=… -d /home/dev/cadangan -n 14`. Berkas
    unit dari repo tidak diubah.
  - Uji sekali: `Result=success ExecMainStatus=0`, menghasilkan `portage-20261221-215159`.
- Crontab lama (`~/bin/rm-backup.sh` pukul 02:30 ke `~/backup`) **masih aktif**. Itu dibiarkan sampai pemilik
  memutuskan; keduanya bisa berjalan bersamaan (folder berbeda, `pg_dump` tidak mengunci).

## 5. Verifikasi pascapasang

Rincian di `hasil/pemeriksaan.txt`.

**Header** (`GET /login` di `rm-web`):
- CSP ada;
- `X-Frame-Options: DENY`;
- `X-Content-Type-Options: nosniff`;
- `Referrer-Policy: strict-origin-when-cross-origin`;
- tidak ada `X-Powered-By`.

**UI:** Playwright headless (`playwright-core` 1.66 di folder `PW_DIR` yang dipakai sebelumnya, Chromium headless
shell 1223), login lewat form, lalu menunggu beranda selesai memuat. Halaman login: 0 galat konsol. Beranda: 0 galat
konsol, 0 pelanggaran CSP. Screenshot ada di `hasil/ui/`. Beranda menampilkan 18.003 error records milik job lama
yang sudah dibatalkan; itu bukan dari pemasangan ini.

**Batas login.** Dua akun viewer sementara dibuat lewat API (password acak, tidak dicetak), lalu dinonaktifkan
(tidak ada rute hapus pengguna). Akun admin sungguhan tidak dipakai, supaya tidak terkunci.

| Percobaan | Hasil |
|---|---|
| Akun A, salah, IP berbeda tiap kali (`X-Forwarded-For` 203.0.113.1–21) | 401 ×20, lalu **429** di percobaan ke-21 (batas 20 per akun) |
| Akun A, password benar dari IP lain saat terkunci | 429 |
| Akun B, salah, satu IP | 401 ×5, lalu 429 di ke-6 (batas 5 per IP+akun) |
| Admin, password benar | 200 |

**`uji-hak-akses.ts`:** **94/94 lolos**, 0 kebocoran, pembersihan bersih (akun aktif 0, koneksi 0, job 0, DB 0).

**`uji-jadwal-notifikasi.ts`.**
- Terhadap produksi uji ini berhenti di langkah pertama: `POST /api/notifications/channels → 400: Tujuan 127.0.0.1
  … diblokir`. Penerima webhook dan SMTP uji memang berjalan di 127.0.0.1, jadi ini perilaku baru yang benar, bukan
  galat.
- Skrip lama tetap menulis "1/1 lolos" dan keluar 0. Itu bug di skrip uji, diperbaiki di cabang ini: galat fatal kini
  dicatat sebagai pemeriksaan gagal dan skrip keluar 1 (`hasil/notifikasi-produksi-skrip-diperbaiki.log`: 1/2 lolos,
  exit 1).
- Uji lengkap dijalankan terhadap instance UJI:
  - build terpasang yang sama (`server/dist`);
  - port 4100;
  - database metadata sementara `st_notif_meta`;
  - `RM_SECRET_KEY` acak;
  - `RM_NOTIFY_ALLOW_PRIVATE=1` hanya untuk proses itu.

  Hasilnya **20/20 lolos** dalam 169 dtk. Instance dihentikan dan `st_notif_meta` dihapus sesudahnya. Produksi tidak
  dilonggarkan.
- Untuk mengulang: `UJI_API=http://127.0.0.1:<port> npx tsx scripts/uji-jadwal-notifikasi.ts` terhadap instance
  seperti itu (variabel `UJI_API` ditambahkan di cabang ini).

**Job pg-pg:** `RM_KODE_COMMIT=f21af3d npx tsx scripts/matrix.ts pg-pg` terhadap produksi:

| Langkah | Hasil |
|---|---|
| snapshot | 20.000 baris, 2,1 dtk, 9.328 baris/dtk |
| validasi snapshot | validator lolos (0 beda dari 20.000), pembanding independen identik |
| CDC | identik 3,6 dtk setelah perubahan terakhir, lag puncak 717 ms |
| validasi CDC | validator lolos, jumlah 5.025/5.025 dan 15.725/15.725 |
| jeda/lanjut | jeda 7 dtk, identik 3,5 dtk setelah lanjut, ganda 0 |
| bersih | CDC selesai; tanpa sisa slot, publication, atau pembaca; DB, job, pipeline, dan koneksi uji dihapus |

## Yang tidak diuji di sini

- Pemulihan (`deploy/pulihkan.sh`) di VM produksi: tidak dijalankan, karena akan menimpa metadata yang berjalan.
  Pemulihan sudah diuji pada instance `st_pasang` (`docs/PEMASANGAN.md`).
- Proxy di mesin lain dan TLS: VM ini tidak memakainya.
