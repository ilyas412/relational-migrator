# Pemasangan perbaikan QA di VM

`main` **3b400f2** (merge PR #47 `qa/bukti`, yang memuat `qa/kritis`, `qa/tinggi`, dan `qa/sedang`), dipasang 25 Desember 2026. Sebelumnya VM menjalankan bfe47f5 (Fase 5, isi kode 52a1695).

Isi perubahan dan bukti ujinya ada di `laporan/qa/LAPORAN.md` (kolom Status dan bagian "Perbaikan dan bukti ulang").

## Langkah

| Langkah | Hasil |
| --- | --- |
| Periksa `main` | `origin/main` = 3b400f2; `qa/kritis`, `qa/tinggi`, dan `qa/sedang` termuat di `qa/bukti` |
| Job aktif | tidak ada job `running`/`queued` (6 dibatalkan, 1 selesai). Dicek sebelum pembaruan dan tepat sebelum restart |
| Cadangan | `systemctl start rm-cadangan.service` berhasil: `~/cadangan/portage-20261225-064818` (1,3 MB, 25 tabel berisi data, `env` ada, versi bfe47f5). Titik kembali kode: bfe47f5 |
| Kode | `~/rm` fast-forward bfe47f5 → 3b400f2; pohon kerja bersih |
| Dependensi | `package-lock.json` dan `server/package-lock.json` tidak berubah, jadi `npm ci` tidak dijalankan |
| Migrasi | tidak ada migrasi database baru |
| Build | `npm run build:all` berhasil; `ƒ /api/[...path]` dan `ƒ Proxy (Middleware)` ada di hasil build |
| `server/.env` | tidak diubah. Variabel baru `RM_META_QUERY_TIMEOUT_MS` opsional (bawaan 120000 ms) dan tidak diset |
| Unit systemd | tidak berubah |
| Restart | `rm-api` dan `rm-web` aktif 06:50:05 WIB; `nginx` tetap aktif; tidak ada galat di journal `rm-api` |

## Verifikasi

Login dengan akun admin nyata (kredensial dibaca dari berkas rahasia, tidak dicetak).

| Alamat | Hasil |
| --- | --- |
| `http://127.0.0.1:4000/api/health` | 200 |
| `http://127.0.0.1:3000/login` | 200 |
| `http://127.0.0.1:3000` | login 200; `/api/auth/me`, `/api/jobs`, `/api/connections`, `/api/pipelines`, `/api/dashboard` 200 |
| `http://192.168.0.62:3000` | sama: semua 200 |
| `https://192.168.0.62:8443` | sama: semua 200 |

| Perubahan di produksi | Hasil |
| --- | --- |
| Tab "Siap pindah" (Q11) | `GET /api/jobs/:id/cutover` untuk job yang sudah selesai → 200, berisi skrip |
| Nama dengan karakter NUL (Rendah) | `POST /api/connections` dengan NUL di nama → 400 (sebelumnya 500); tidak tersimpan |
| Status "Selesai dengan N baris gagal" (Q20) | daftar job membawa jumlah baris gagal (`openErrors`) |

Tidak ada job aktif saat pemasangan. Karena itu, perubahan perilaku pada job yang berjalan (CDC, coba ulang, izin ditolak, jalankan ulang di tempat, majunya sequence target, batas waktu kueri metadata) belum terlihat pada job produksi sungguhan. Perubahan itu sudah diuji di instance uji terpisah (`laporan/qa/LAPORAN.md`) dan baru terlihat di produksi pada job berikutnya.

Keputusan "BELUM LAYAK" di `laporan/qa/LAPORAN.md` tidak diubah oleh pemasangan ini. Butir terbuka di sana masih berlaku: perbedaan bentuk nilai PostgreSQL → PostgreSQL, sql-ora/ora-sql belum diuji, dan validasi sample bersifat peluang.

Data yang tercipta karena verifikasi: beberapa sesi login baru untuk akun admin. Tidak ada perubahan data lain.

## Kembali ke versi sebelumnya

```
cd ~/rm && git checkout bfe47f5 && npm run build:all
sudo systemctl restart rm-api rm-web
```

Tidak ada migrasi baru, jadi database metadata tidak perlu dipulihkan. Cadangan `~/cadangan/portage-20261225-064818` tersedia bila perlu.

## Pemasangan kedua: perbaikan T5 (bentuk nilai)

`main` **c7cd2ef** (merge PR #49 `qa/bentuk-nilai`), dipasang 25 Desember 2026 pukul 10:39 WIB. Sebelumnya VM menjalankan 23c697e (pemasangan pertama di atas, ditambah laporan ini). Isi perubahan: temuan T5 di `laporan/qa/LAPORAN.md`, yaitu JSON `null`, skala `numeric`, `-0` pada float, dan tipe bawaan PostgreSQL yang dipertahankan untuk PostgreSQL → PostgreSQL.

| Langkah | Hasil |
| --- | --- |
| Job aktif | tidak ada job `running`/`queued` (6 dibatalkan, 1 selesai). Dicek sebelum pembaruan dan tepat sebelum restart |
| Cadangan | `systemctl start rm-cadangan.service` berhasil: `~/cadangan/portage-20261225-103812` (1,3 MB, 25 tabel berisi data, versi 23c697e). Titik kembali kode: 23c697e |
| Kode | `~/rm` fast-forward 23c697e → c7cd2ef; pohon kerja bersih |
| Dependensi, migrasi | lockfile tidak berubah (`npm ci` tidak dijalankan); tidak ada migrasi baru |
| Build | `npm run build:all` berhasil; `ƒ /api/[...path]` dan `ƒ Proxy (Middleware)` ada di hasil build |
| `server/.env`, unit systemd | tidak diubah |
| Restart | `rm-api` dan `rm-web` aktif 10:39:29 WIB; `nginx` tetap aktif; tidak ada galat di journal `rm-api` |

| Verifikasi | Hasil |
| --- | --- |
| `http://127.0.0.1:4000/api/health`, `http://127.0.0.1:3000/login` | 200, 200 |
| `http://127.0.0.1:3000`, `http://192.168.0.62:3000`, `https://192.168.0.62:8443` | login admin 200; `/api/auth/me`, `/api/jobs`, `/api/connections`, `/api/pipelines`, `/api/dashboard` 200 di ketiga alamat |

Perilaku baru T5 tidak dicoba di produksi, karena mencobanya berarti membuat koneksi dan pipeline sungguhan di sana. Perilaku itu diuji di instance terpisah: qa-bentuk-nilai, skrip A5/B2 LOLOS, dan matriks 23/23. Perilaku ini baru terlihat saat job berikutnya membuat tabel target baru. Tabel target yang sudah ada tidak berubah.

Data yang tercipta karena verifikasi: beberapa sesi login baru untuk akun admin.

Kembali ke versi sebelumnya: `cd ~/rm && git checkout 23c697e && npm run build:all`, lalu `sudo systemctl restart rm-api rm-web`. Tidak ada migrasi, jadi database metadata tidak perlu dipulihkan.
