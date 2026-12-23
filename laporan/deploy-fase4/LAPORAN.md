# Pemasangan Fase 4 di VM

`main` **9c892bf** (merge PR #39 `fase4/operasional`, #40 `fase4/mongodb-driver`, #41 `fase4/keamanan-lanjutan`, #42 `fase4/tls`), dipasang 22 Desember 2026. Sebelumnya VM menjalankan e9d3cea (Fase 3, isi kode f21af3d).

## Langkah

| Langkah | Hasil |
| --- | --- |
| Periksa `main` | keempat cabang Fase 4 sudah di `origin/main` |
| Job `running` | tidak ada (dicek sebelum pembaruan dan tepat sebelum restart) |
| Cadangan | `systemctl start rm-cadangan.service` berhasil: `~/cadangan/portage-20261222-111245` (1,3 MB, 25 tabel berisi data). Titik kembali kode: e9d3cea |
| Kode | `~/rm` fast-forward e9d3cea → 9c892bf, pohon kerja bersih |
| Dependensi | `npm ci` (root) dan `npm ci` (`server/`) berhasil; mongodb 7.10.1, bson 7.4.0 |
| Build | `npm run build:all` berhasil; `ƒ /api/[...path]` dan `ƒ Proxy (Middleware)` ada di hasil build |
| `rm-web.service` | `deploy/rm-web.service` disalin ke `/etc/systemd/system/` (hanya komentar `API_URL` yang berubah), cadangan `rm-web.service.bak-20261222`, `daemon-reload` |
| `server/.env` | tidak diubah: `COOKIE_SECURE=false`, `RM_TRUSTED_PROXIES` tidak diset (loopback saja; Nginx di mesin yang sama) |
| Restart | `rm-api` aktif 11:18:28 WIB, `rm-web` 11:18:30 WIB; health API dan halaman login 200 dalam 2 detik; tidak ada galat di journal; `nginx` tetap aktif |
| `rm-cek-disk` | drop-in sementara `/etc/systemd/system/rm-cek-disk.service.d/sementara.conf` dihapus (folder ikut dihapus), `daemon-reload`; unit terpasang identik dengan `deploy/rm-cek-disk.service`, `ExecStart=/home/dev/rm/deploy/cek-disk.sh`; uji jalan: `Result=success`, `disk /: terpakai 26%, inode 1%, sisa 83.7 GB (ambang 85%)`. Salinan sementara `~/bin/cek-disk.sh` dihapus |

## Verifikasi

Login dengan akun admin nyata (kredensial dibaca dari berkas rahasia, tidak dicetak).

| Alamat | curl | Playwright (form login) |
| --- | --- | --- |
| `http://192.168.0.62:3000` | login 200, `/api/auth/me` 200 (admin) | masuk ke `/`; `/`, `/connections`, `/pipelines`, `/pipelines/new`, `/jobs`, `/settings` 0 pelanggaran CSP; polling 8 detik: 5 respons API, 0 gagal; tanpa HSTS; 0 galat halaman |
| `https://192.168.0.62:8443` | login 200, `/api/auth/me` 200 (admin) | masuk ke `/`; 0 pelanggaran CSP; polling 5/0; HSTS `max-age=86400`; 0 galat halaman |
| `http://127.0.0.1:3000` | login 200, `/api/auth/me` 200 | - |

Cookie sesi: HttpOnly, SameSite=Lax, tanpa `Secure` (sesuai `COOKIE_SECURE=false`).

| Fitur Fase 4 di produksi | Hasil |
| --- | --- |
| CSP nonce | `script-src 'self' 'nonce-…' 'strict-dynamic'`; 3 permintaan, 3 nonce berbeda |
| Header respons API | `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` |
| IP klien tidak bisa dipalsukan lewat port 3000 | login dari 192.168.0.62 dengan `X-Forwarded-For: 203.0.113.77` → IP sesi tercatat **192.168.0.62** |
| Driver MongoDB | 7.10.1 terpasang; tidak ada job aktif saat pemasangan, jadi CDC MongoDB berjalan tidak diuji di produksi (dilanjutkan dari checkpoint lama sudah diuji di `laporan/mongodb-driver`) |
| Pemantauan disk | timer aktif, unit dari repo |

Data yang tercipta karena verifikasi: beberapa sesi login baru untuk akun admin. Tidak ada perubahan data lain.

## Belum dilakukan

- Crontab cadangan lama dicabut sekitar 29 Desember 2026 (keputusan pemilik).
- Keputusan terbuka: lihat `HANDOFF.md` bagian "Belum dikerjakan dan butuh keputusan".
