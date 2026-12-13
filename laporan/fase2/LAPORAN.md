# Laporan uji Fase 2: notifikasi dan jadwal

- Tanggal: 29 November 2026, 21:30–22:30 WIB
- VM: 192.168.0.62 (`training3`), user `dev`, kode `main` @ `651426f` (merge PR #4 `fase2/notifikasi-jadwal`)
- Laporan ini tidak memuat password, token, URI berisi password, isi `~/rahasia.txt`, atau isi data nasabah. Cluster Mongo tidak disentuh. Tidak ada kanal Telegram/email yang dibuat.

## Ringkasan

| Langkah | Hasil | Angka | Catatan |
|---|---|---|---|
| 1.1 `git pull`, merge Fase 2 ada | **Lolos** | `651426f` | `git log --oneline -3`: `651426f` Merge PR #4, `4bd2998` Fase 2, `dfc7331` Merge PR #3. |
| 1.2 `npm run setup`, `build:all`, restart | **Lolos** | `nodemailer` 10.4.1 | 2 paket baru, 0 kerentanan. Build web + server sukses. |
| 1.3 Service & migrasi | **Lolos** | API siap ±12 dtk setelah restart | `rm-api`, `rm-web` `active`; `003_notifications.sql` tercatat di `schema_migrations` (21:33:32). Tabel baru: `app_settings`, `notification_channels`, `notification_deliveries`, `notification_events`. |
| 2. `typecheck`, `lint` | **Lolos** | exit 0 / exit 0 | – |
| 2. `TEST_SLOW_FACTOR=3 npm test` | **Gagal 1** | **91 lolos, 1 gagal** (92 tes, 9 file, 35 mnt) | Gagal: `e2e.test.ts › pause keeps the replication slot…`. Diulang sekali: gagal lagi (11/12). **Gagal sungguhan, bukan kelambatan disk** — lihat Temuan 1. |
| 3.1 Zona waktu & pengaturan umum | **Lolos** | – | `timedatectl`: `Asia/Jakarta (WIB, +0700)`. `PUT /api/settings/app` tersimpan: `publicUrl` `http://192.168.0.62:3000`, `scheduleTimezone` `Asia/Jakarta`, lag 300 dtk / 5 mnt. |
| 3.2 `POST /api/schedule/preview` `0 2 * * *` | **Lolos** | 5 run | `2026-11-29T19:00Z` … `2026-12-03T19:00Z` = 02:00 WIB tanggal 30 Nov – 4 Des. |
| 3.3 Kanal webhook "uji-fase2" + uji kirim | **Lolos** | 124 ms | Format `json`, semua kejadian. Pesan uji masuk ke penerima `127.0.0.1:4999`. Catatan kecil: lihat Temuan 2. |
| 3.4 Job snapshot `uji_sumber` → `uji_target` | **Lolos** | 1.000 baris, 9 dtk | Tabel baru `fase2_uji` (1.000 baris). `job.completed` masuk dengan `link` `http://192.168.0.62:3000/jobs/<id>` dan `jobId` yang sama. |
| 3.5 Hapus 7 baris target + validasi `count` | **Lolos** | sumber 1.000 vs target 993 | Validasi `failed`; `validation.failed` (severity `critical`) masuk dengan link job. Catatan kecil: lihat Temuan 3. |
| 3.6 Penerima mati → kirim tertunda → kirim ulang | **Lolos** | terkirim 1 dtk setelah retry | Riwayat: `pending`, percobaan 1, error `Tidak bisa menghubungi 127.0.0.1:4999: ECONNREFUSED`, coba lagi otomatis +30 dtk. Setelah penerima hidup, `POST /api/notifications/deliveries/3/retry` → `sent` (percobaan 2). Retry otomatis yang terjadwal tidak mengirim ganda: 4 pesan, tiap kejadian tepat sekali. |
| 3.7 UI Pengaturan → Notifikasi & jadwal | **Lolos** | 1440 px dan 390 px | 0 error/warning konsol, 0 respons HTTP ≥ 400. Di 390 px `scrollWidth` = `clientWidth` = 390, tidak ada elemen melewati tepi kanan. |
| 3.8 Bersihkan | **Lolos** | – | Kanal, job, dan pipeline uji dihapus; tabel `fase2_uji` di `uji_sumber`/`uji_target` dihapus; penerima dihentikan, `/tmp/hook.log` dihapus. Pengaturan umum langkah 3.1 dibiarkan. 0 replication slot tersisa. |

## Screenshot

| Lebar | Berkas |
|---|---|
| 1440 px | `notifikasi-1440.png` |
| 390 px | `notifikasi-390.png` |

Keduanya menampilkan Pengaturan umum, kanal "uji-fase2" (webhook, 127.0.0.1:4999, semua kejadian), dan riwayat notifikasi. Tidak memuat rahasia (token/secret tidak pernah dikirim ke browser).

## Temuan

### 1. Regresi: resume setelah jeda gagal karena replication slot masih aktif (tidak diperbaiki di cabang ini)

Tes `e2e.test.ts › pause keeps the replication slot; changes made while paused arrive after resume` gagal 2× berturut-turut di `651426f`:

```
Error: timeout menunggu job 53cde568-… → running: job gagal: replication slot "rm_slot_1_53cde5688094" is active for PID 845399
```

Log job pada ulangan kedua (`rm_meta_test`, Job A):

```
22:14:18.508 info  Job dijeda
22:14:19.025 info  Job dimulai di worker test-4011 (run ke-2)
22:14:19.027 info  CDC dilanjutkan dari checkpoint LSN 1/901755A8
22:14:19.051 error Job gagal: replication slot "rm_slot_1_a7e54ec695c6" is active for PID 854445
22:14:19.058 error Job berhenti karena error yang tidak akan hilang dengan dicoba ulang. …
```

Bisect (file `e2e.test.ts` saja, `TEST_SLOW_FACTOR=3`, worktree terpisah, `main` tidak diubah):

| Commit | Hasil | Jeda → run berikutnya |
|---|---|---|
| `db7b9c9` (sebelum PR #2) | 12/12 lolos | 0,32 dtk, berhasil |
| `dfc7331` (sebelum Fase 2) | 12/12 lolos | 0,46 dtk, berhasil |
| `651426f` (dengan Fase 2) | 11/12, **2× berturut-turut** | 0,52 dtk, slot masih dipegang walsender lama → job gagal permanen |

Kodenya: `stop()` di `server/src/connectors/postgres/cdc.ts` menutup koneksi replikasi, tetapi walsender di sisi server keluar secara asinkron. Run berikutnya langsung `START_REPLICATION` pada slot yang sama tanpa menunggu atau mencoba ulang, dan error PostgreSQL `55006` ("replication slot … is active for PID …") tidak dianggap sementara oleh `isTransientError`, sehingga job langsung berstatus *Gagal* alih-alih dicoba lagi. Kelemahan ini sudah ada sebelumnya; Fase 2 tidak mengubah kode PostgreSQL/CDC/runner, tetapi perubahan waktu di scheduler/worker (antara lain `refreshAppSettings()` di setiap tick dan `NotificationService`) membuat balapan ini kini kalah secara konsisten di VM ini.

Dampak bagi pengguna: menekan **Jeda** lalu **Lanjutkan** pada job CDC PostgreSQL bisa membuat job berstatus *Gagal* dan harus dilanjutkan manual (data tidak hilang: posisi checkpoint tetap).

Saran perbaikan (cabang terpisah): saat membuka stream, bila slot masih aktif tunggu/ulangi beberapa detik (atau `pg_terminate_backend` walsender lama milik job yang sama), dan/atau perlakukan `55006` sebagai gangguan sementara agar retry/backoff berlaku.

### 2. Pesan uji kanal memakai nama "Uji", bukan nama kanal

`POST /api/notifications/test` dengan `channelId` mengirim `Kanal "Uji" tersambung…`, karena `name` berdefault `"Uji"` bila tidak dikirim, walaupun `channelId` menunjuk kanal "uji-fase2". (UI mungkin mengirim `name`; lewat API saja nama kanal tersimpan tidak dipakai.)

### 3. Pesan `validation.failed` mode `count` menyebut "0 baris tidak cocok"

Untuk validasi `count` dengan 1.000 vs 993 baris, pesannya: "1 dari 1 tabel berbeda, 0 baris tidak cocok." Mode `count` memang tidak membandingkan baris, tetapi kalimat itu bisa menyesatkan; lebih jelas bila menyebut jumlah sumber vs target.

## Status temuan (Desember 2026)

Ketiga temuan di atas diperbaiki di PR #5 (`85d87d8`), dan pengujian ulang lolos:
1. Lanjut setelah jeda tidak lagi gagal karena replication slot masih aktif.
2. Pesan uji memakai nama kanal.
3. Pesan `validation.failed` mode `count` tidak lagi menyebut "0 baris tidak cocok". Pesannya kini menyebut jumlah tabel yang jumlah barisnya tidak sama.

## Uji ujung ke ujung jadwal dan notifikasi (Desember 2026)

Uji di atas memeriksa pratinjau jadwal dan pesan, tetapi tidak membuktikan bahwa job terjadwal benar-benar mulai sendiri. Karena itu ditambahkan:
- **Tes integrasi** di `notifications.test.ts`: job terjadwal mulai sendiri dua kali berturut-turut, menghitung jadwal berikutnya, dan mengirim `job.completed`. Tes ini masuk `npm test`.
- **Format webhook Microsoft Teams** (Adaptive Card). Webhook Teams buatan Workflows menolak pesan `{text}` dari format Slack yang dulu juga berlabel Teams.
- **`server/scripts/uji-jadwal-notifikasi.ts`**: uji terhadap aplikasi yang berjalan (systemd, `main` @ `4890b3c`), dengan penerima webhook lokal (127.0.0.1:4998) dan server SMTP lokal (127.0.0.1:2526). Hasil lengkap ada di `hasil-jadwal-notifikasi.json`.

**Hasil: 20/20 lolos** dalam 155 detik.

| Pemeriksaan | Hasil |
| --- | --- |
| Kirim uji ke kanal json, slack, teams, discord, email | Lolos: HTTP 200, pesan memuat nama kanal |
| Jadwal berikutnya dihitung saat job dibuat (cron `* * * * *`, zona Asia/Jakarta) | Lolos |
| Run terjadwal ke-1 dan ke-2 mulai sendiri dan selesai | Lolos: masing-masing mulai 1,2 dtk setelah pergantian menit; jadwal berikutnya maju satu menit |
| Data tersalin oleh run terjadwal | Lolos: 300 dari 300 baris |
| Run yang tiba saat run sebelumnya masih berjalan dilewati dan dikabarkan | Lolos: run tetap 1, pesan `schedule.skipped` |
| Jadwal dihapus: tidak ada run lagi | Lolos: run tetap 2 sesudah satu menit |
| Validasi `count` yang gagal dikabarkan | Lolos: "1 dari 1 tabel berbeda, 1 tabel jumlah barisnya tidak sama" |
| Tautan "Buka job" memakai Alamat aplikasi | Lolos |
| Bentuk pesan slack, teams, discord untuk job selesai, validasi gagal, dan jadwal dilewati | Lolos: 4 pesan per kanal |
| Email kejadian nyata lewat SMTP | Lolos: 4 email, subjek UTF-8 |
| Riwayat pengiriman | Lolos: 4 kejadian × 5 kanal = 20 pengiriman, semua terkirim |
| Pembersihan | Lolos: database uji, job, pipeline, koneksi, dan kanal terhapus |

## Catatan proses

- Saat mematikan penerima di langkah 3.6, `pkill -f "<pola>"` ikut mengenai shell yang menjalankannya (exit 144, sesuai peringatan di README bagian deploy). Penerima tetap mati; perintah berikutnya dijalankan ulang dan penerima dimatikan lewat PID di langkah 3.8.
