# Operasional: disk penuh dan pemantauan (Fase 4 Tahap 1)

VM uji `training3`, 22 Desember 2026. Ukuran mentah: `hasil/ukur-pagi.txt` (sebelum pembersihan) dan
`hasil/ukur-sesudah.txt`.

## Sisa disk

| Waktu | Terpakai | Sisa | Keterangan |
|---|---|---|---|
| 21 Des 22:00 (pemasangan Fase 3) | 111 GB (99%) | 2,0 GB | Angka di laporan `deploy-fase3` |
| 22 Des 06:04–06:11 | 100% | 0 | `auditd` berhenti mencatat (06:04), `rsyslog` gagal menulis, `mongod.service` mati (06:11:56) |
| 22 Des 07:41, sebelum pembersihan | 34 GB (31%) | 79 GB | ±77 GB kembali sendiri antara 06:11 dan 07:41, bukan oleh tugas ini |
| 22 Des 07:48, sesudah pembersihan | 30 GB (26%) | **84 GB** | Pembersihan di bawah membebaskan ±4,7 GB |

Sisa sesudah langkah 2 di atas 8 GB, jadi langkah 4 (pilihan untuk volume/image Oracle) tidak diperlukan.

## Kejadian disk penuh pagi ini (perlu perhatian pemilik)

Disk mencapai 100% sekitar 06:04–06:11:
- `mongod.service` lokal (port 29019, `127.0.0.1`, `/data/db`) mati dengan
  `Writing to log file failed, aborting application`, dan **masih `failed`**;
- anggota MongoDB yang dikelola Ops Manager di VM ini (port 28018, `/data/`) dijalankan ulang oleh
  automation agent pukul 06:12:29.

Sekitar 77 GB kembali tanpa ada perintah `sudo` dari siapa pun (journal `sudo` kosong sampai 07:41). Penjelasan yang
paling mungkin: berkas besar yang sudah dihapus tetapi masih dibuka proses yang mati saat disk penuh. Ruang seperti itu
tidak tampil di `du` (karena itu pemakai terbesar kemarin tidak terlihat) dan baru kembali ketika prosesnya berhenti.
Pukul 07:45 tidak ada lagi berkas terhapus yang masih dibuka (`lsof +L1`: 0 MB). Berkas aslinya tidak bisa
dipastikan lagi.

Yang masih berjalan dan perlu diputuskan pemilik (tidak disentuh, karena anggota cluster MongoDB di luar wewenang tugas
ini):
- automation agent gagal memutar log `/data/mongodb.log` tiap 3 menit sejak paling tidak 05:00
  (`Error rotating log /data/mongodb.log`);
- log itu tumbuh ±1 MB/menit (±1,4 GB/hari; 91 MB pukul 07:43, 96 MB pukul 07:48);
- `mongod.service` (port 29019) masih mati.

## Pemakai terbesar (sebelum pembersihan)

| Lokasi | Ukuran | Tindakan |
|---|---|---|
| `~/.local/share` (penyimpanan podman: image + volume) | 16 GB | Tidak dihapus: volume Oracle dan SQL Server dilarang dihapus, image Oracle dipakai `oracle-uji.sh` |
| — image `oracle-free:23-slim-faststart` | 5,14 GB | Tidak dipakai container mana pun saat ini, tetapi tidak dihapus (keputusan pemilik) |
| — image `mssql/server:2022-latest` | 1,69 GB | Dipakai `sqlserver-rm` |
| — volume `oracle-rm-data` + `sqlserver-rm-data` | 7,41 GB | Dilarang dihapus |
| `/var/lib/mysql` | 5,4 GB | Binlog 4,89 GB (7 berkas), dipangkas |
| `/data` (MongoDB lokal) | 1,9 GB | Tidak disentuh |
| `/var/lib/pgsql` | 1,7 GB | Database uji yatim dihapus |
| `~/rm` (kode, `node_modules`, `.next`) | 1,3 GB | Tidak disentuh |
| `/var/log/mongodb-mms-automation` | 1,2 GB | Tidak disentuh (milik automation agent) |
| `/var/tmp` (sisa tarikan image podman, dnf) | 1,1 GB | Dihapus (milik `dev`, 6–9 hari) |
| `~/.cache/ms-playwright` | 265 MB | Tidak disentuh (dipakai uji UI) |
| `/var/cache/dnf` | 220 MB | `dnf clean all` |
| `/tmp` | 102 MB | `node-compile-cache` dihapus |
| journal | 52,6 MB | Sudah di bawah 200 MB |

## Yang dikerjakan

| Langkah | Hasil |
|---|---|
| Binlog MySQL | Cek dulu: 0 job `running`/antre/dijeda. Cadangan konfigurasi `/etc/my.cnf.d/rm-migrator.cnf.bak-20261222`. `binlog_expire_logs_seconds` 604800 → **172800** (di berkas dan `SET GLOBAL`, tanpa restart MySQL). `PURGE BINARY LOGS BEFORE NOW() - INTERVAL 1 DAY`: 7 berkas 4,89 GB → 3 berkas **2,11 GB**. `/var/lib/mysql` 5,4 → 2,5 GB |
| `/tmp`, `/var/tmp` milik `dev` > 3 hari | Dihapus: `/tmp/node-compile-cache`, 2 folder `container_images_storage*` (970 MB, tidak dibuka proses apa pun), `dnf-dev-*` (76 MB). Tidak dihapus: `/tmp/storage-run-1000` (runtime podman, container SQL Server berjalan) dan `/tmp/cc-daemon-1000` (sesi Claude Code aktif) |
| `podman image prune` | 0 image menggantung, tidak ada yang dihapus. Tidak memakai `-a` |
| Database uji yatim | 31 database (719 MB), semua cocok `st_*`/`rm_*`, tidak dipakai koneksi mana pun di metadata, dan tidak ada uji berjalan. PostgreSQL 29 (`rm_meta_*`, `rm_cdcslots_*`, `st_ms_*`, `st_ora_*`, `st_rbac_*`, `st_src` 257 MB, `st_tgt` 140 MB, `st_pcs_tgt`), MySQL 2 (`st_my` 94 MB, `st_pcs_src`). MongoDB: 0 database `rm_*` |
| `journalctl --vacuum-size=200M` | 0 B dibebaskan (journal 52,6 MB) |
| `dnf clean all` | 101 berkas dihapus |

Database di luar pola yang tampak seperti sisa uji lama **tidak** dihapus (pola tidak cocok):
- PostgreSQL: `bool_tgt cancel_src cancel_tgt mon_other mon_src mon_tgt mywait_tgt notif_src notif_tgt readers_src
  readers_tgt rec_pg_tgt rec_src slot_release src_pg tgt_pg uji_sumber uji_target`;
- MySQL: `uji_mysql mon_my rec_my_src rec_tgt src_my tgt_my mywait_src cancel_my bool_src bool_tgt_my`.

## Pemantauan disk

- `deploy/cek-disk.sh` memeriksa ruang dan inode tiap filesystem. Di atas ambang (bawaan 85%) ia menulis baris
  `PERINGATAN` berprioritas *warning* ke journal dan keluar 1. Skrip hanya membaca.
- Timer `deploy/rm-cek-disk.{service,timer}`: tiap 15 menit, mulai 5 menit setelah boot.
- Petunjuk ada di `docs/PEMASANGAN.md` bagian 11, "Pemantauan disk". Isinya juga cara memeriksa berkas terhapus yang
  masih dibuka (`lsof +L1`), penyebab yang paling mungkin pagi ini.

Uji di VM:

| Uji | Hasil |
|---|---|
| Manual, ambang 85 | `disk /: terpakai 26%, inode 1%, sisa 83.8 GB`, keluar 0 |
| Manual, ambang 20 | `PERINGATAN disk / …`, keluar 1 |
| Ambang tidak sah (120) | Ditolak, keluar 2 |
| Lewat systemd, ambang 20 (drop-in sesaat) | `Result=exit-code`; `journalctl -u rm-cek-disk -p warning` menampilkan `PERINGATAN` |
| Lewat systemd, ambang 85 | `Result=success` |
| `systemctl list-timers` | `rm-cek-disk.timer` berikutnya 08:02 (tiap 15 menit) |

Bukti journal: `hasil/cek-disk-journal.txt`.

Timer dipasang di VM sekarang. Sampai cabang ini digabung, `~/rm` (main) belum berisi skrip itu, jadi drop-in
sementara `/etc/systemd/system/rm-cek-disk.service.d/sementara.conf` menjalankan salinan di `~/bin/cek-disk.sh`.
Setelah digabung dan `git pull`, hapus drop-in itu dan jalankan `sudo systemctl daemon-reload`.

## Perlu keputusan

1. Log anggota MongoDB lokal (`/data/mongodb.log`) tumbuh ±1,4 GB/hari karena automation agent gagal memutarnya, dan
   `mongod.service` port 29019 masih mati sejak 06:11. Keduanya bagian dari instalasi MongoDB/Ops Manager di VM ini,
   bukan aplikasi.
2. Database uji lama di luar pola `st_*`/`mx_*`/`rm_*` (daftar di atas) boleh dihapus atau tidak.
3. Image Oracle (5,14 GB) tetap disimpan; tidak mendesak lagi dengan sisa 84 GB.
