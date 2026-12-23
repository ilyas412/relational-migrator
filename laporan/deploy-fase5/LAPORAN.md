# Pemasangan Fase 5 di VM

Tanggal: 23 Desember 2026. Kode: `main` **bfe47f5**, yaitu Fase 4 ditambah merge PR #43 (dokumen status Fase 4), #44 (`fase5/dependensi`), dan #45 (`fase5/panduan`). Sebelumnya produksi menjalankan **9c892bf**, terpasang 22 Desember.

## Langkah

| Langkah | Hasil |
| --- | --- |
| Periksa `main` | PR #43, #44, #45 sudah di `origin/main`; `~/rm` fast-forward 9c892bf → bfe47f5, pohon kerja bersih |
| Yang berubah untuk pemasangan | Hanya `server/package.json` dan `server/package-lock.json` (mysql2, tar). Tanpa migrasi baru, tanpa perubahan unit systemd, `.env.example`, atau dependensi root |
| Job aktif | Tidak ada, dicek sebelum pembaruan dan tepat sebelum restart (status: 6 `cancelled`, 1 `completed`; 0 validasi berjalan) |
| Cadangan | `systemctl start rm-cadangan.service` berhasil: `~/cadangan/portage-20261223-140850` (1,3 MB: `metadata.dump`, `env`, `INFO`). Titik kembali kode: 9c892bf |
| Dependensi | `npm ci` (root) dan `npm ci` (`server/`) berhasil; **mysql2 3.27.0**, **tar 8.1.12** |
| Build | `npm run build:all` berhasil; `ƒ /api/[...path]` dan `ƒ Proxy (Middleware)` ada di hasil build |
| `server/.env` | Tidak diubah |
| Restart | `rm-api` aktif 14:11:25 WIB, `rm-web` 14:11:26 WIB. Health API dan halaman login 200 dalam ±3 detik. `nginx` tetap aktif |
| Journal sejak restart | 0 baris prioritas error di `rm-api` dan `rm-web`. Tidak ada galat `PUBLIC_KEY` atau *unhandled rejection*. Satu `DeprecationWarning` pgpass dari driver `pg`, sudah ada sebelum pemasangan |

## Verifikasi

Login dengan akun admin nyata; kredensial dibaca dari berkas rahasia dan tidak dicetak.

| Pemeriksaan | Hasil |
| --- | --- |
| Login lewat `:3000` (HTTP) | login 200, `/api/auth/me` 200, peran admin |
| Login lewat `:8443` (HTTPS Nginx) | login 200, `/api/auth/me` 200, peran admin |
| Tes koneksi MySQL produksi (mysql2 3.27, `allowPublicKeyRetrieval` tanpa TLS) | berhasil, MySQL 8.0.46 |
| Tes koneksi PostgreSQL (3 koneksi) | semua berhasil, PostgreSQL 16.15 |
| Progres job yang sudah selesai (perbaikan #11 Tahap 2) | `progress` = 1 (100%) |
| Playwright 1440 lewat `:3000` | Beranda memuat "Baris gagal" dan tidak memuat "Error records". Kartu Worker berpenjelasan. `/connections`, `/pipelines`, `/jobs`, `/settings`: 0 galat konsol atau halaman, tidak melebar |
| Playwright 390 lewat `:8443` | Sama: 0 galat, tidak melebar |

Data yang tercipta karena verifikasi: beberapa sesi login baru untuk akun admin. Tes koneksi hanya membaca. Tidak ada perubahan data lain.

### Yang tidak diuji di produksi

Tidak ada job aktif saat pemasangan, jadi CDC MySQL yang berjalan dengan mysql2 3.27 tidak diuji di produksi. CDC MySQL ke dua arah dan skenario ketahanan sudah diuji di instance uji: matrix 9/9, ketahanan my-pg dan pg-my sama dengan sebelumnya (`laporan/dependensi/LAPORAN.md`).

## Perubahan lain di VM pada hari yang sama: MongoDB lokal dipensiunkan

Atas permintaan pemilik, MongoDB lokal di VM ini dimatikan. Pemilik menyatakan tidak memakainya lagi; cluster yang dipakai hanya 192.168.0.180/181/184 port 27017.

**Pemeriksaan sebelum mematikan (hanya baca):**

- `replSetGetStatus` cluster `myReplicaSet`: anggotanya ilyas-vm1, ilyas-vm2, ilyas-vm4, yang resolve ke .180, .181, .184. VM ini bukan anggota. URI di `~/mongo-rm.uri` tidak menunjuk VM ini.
- Koneksi MongoDB di Portage: 6, semuanya ke `192.168.0.180:27017`.
- Berkas `.env`/`.uri` dan kode: tidak ada yang menunjuk port 28018/29019 atau MongoDB lokal.

**Yang dilakukan:**

| Komponen | Tindakan |
| --- | --- |
| `mongodb-mms-automation-agent.service` | stop dan disable |
| mongod port 28018 (dijalankan agent dari `/data/automation-mongod.conf`) | dihentikan bersih dengan SIGTERM ke PID-nya ("mongod shutdown complete" setelah ±6 detik). Tidak punya unit sendiri; tidak akan jalan lagi selama agent disable |
| `mongod.service` port 29019 | sudah mati sejak disk penuh 22 Desember; disable dan `reset-failed` |
| `/data/mongodb.log` dan dua log rotasinya | dikompres gzip, `gzip -t` lolos: 662 MB → 35,7 MB; 1.051 MB → 56,5 MB; 6,2 MB → 0,34 MB |

- Folder data dan paket **tidak dihapus**. Untuk menyalakan lagi: `sudo systemctl enable --now mongodb-mms-automation-agent`; agent akan menjalankan mongod 28018 bila Ops Manager bisa dihubungi.
- Setelahnya: port 27017, 28018, 29019 tidak lagi mendengar. `/data` 1,8 GB. Disk `/` sisa 86 GB (24% terpakai).

**Perlu tindakan admin Ops Manager.** Sesaat sebelum dimatikan, mongod 28018 masih dihubungi dua pihak dari host lain:

- Ops Manager di 192.168.0.198, dengan nama aplikasi `backupdatastoreconfig_test_oplog_database process alert check`. Artinya Ops Manager masih mencatat mongod ini sebagai *backup oplog datastore*.
- Automation Agent dan Monitoring Module di 192.168.0.60.

Hapus proses dan datastore `training3:28018` dari konfigurasi Ops Manager agar tidak ada alert. Bila ada backup yang masih bergantung pada oplog store itu, backup tersebut berhenti sampai mongod dinyalakan lagi.

## Belum dilakukan

- Crontab cadangan lama dicabut sekitar 29 Desember 2026 (keputusan pemilik).
- Keputusan yang masih terbuka ada di `HANDOFF.md` bagian "Belum dikerjakan dan butuh keputusan".
