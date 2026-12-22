# Laporan Fase 5 Tahap 2: uji sebagai pengguna baru dan panduan pengguna

Cabang `fase5/panduan`, dari `origin/main` 9c892bf. Tanggal uji: 22 Desember 2026.

## Ringkasan

- Seluruh alur dicoba lewat browser (Playwright, Chromium) sebagai orang yang belum pernah memakai Portage. Lebar 1440 dan 390 piksel, peran admin, operator, dan viewer.
- Alur yang dicoba: akun admin pertama, koneksi (salah password lalu benar), pipeline dengan masking dan filter, pratinjau, cek rencana, job Snapshot + CDC, perubahan mengalir dan lag, jeda/lanjut, validasi (jumlah baris, penuh), job terjadwal dengan validasi otomatis, kanal notifikasi webhook, job gagal lalu dipulihkan, Baris gagal, dan pengguna operator/viewer.
- Ditemukan **20 hambatan**:
  - 18 diperbaiki dan dicek ulang di aplikasi hasil build;
  - 1 diusulkan (#17);
  - 1 diperbaiki sebagian (#13: pilihan yang menyesatkan disembunyikan; fitur validasi otomatis untuk CDC diusulkan).
- Panduan baru: [`docs/PANDUAN-PENGGUNA.md`](../../docs/PANDUAN-PENGGUNA.md), dengan 34 gambar asli di `docs/gambar/` (2,7 MB, sudah dikompresi). Panduan ditautkan dari README di dua tempat.
- Istilah "error records" di README dan `docs/PEMASANGAN.md` diganti "Baris gagal" agar sama dengan layar.

## Lingkungan uji

- Instance uji: API `:4100` (unit sementara `rm-api-uji`), web `:3100` (`rm-web-uji`, `next start` hasil `next build` cabang ini dengan `API_URL=http://127.0.0.1:4100`).
- Database metadata: `st_pan_meta`, dibuat baru supaya halaman setup dan beranda kosong benar-benar tampil.
- Produksi `:4000`/`:3000` tidak disentuh.
- Data contoh rekaan:
  - sumber MySQL 8.0.46 `st_toko`: `pelanggan` 200, `produk` 12, `pesanan` 1.000, setiap pesanan ke-5 berstatus `batal`;
  - target PostgreSQL 16.15 `st_toko_salinan`.
- Akun uji `admin@`/`operator@`/`viewer@toko-contoh.id`, password acak yang tidak dicatat di repo.
- Webhook uji: penerima lokal `127.0.0.1:4199`. Untuk itu instance uji memakai `RM_NOTIFY_ALLOW_PRIVATE=1`; tanpa itu alamat privat diblokir dengan pesan yang jelas, dan perilaku itu juga dicoba.
- Setelah uji: instance, unit, `st_pan_meta`, `st_toko`, dan `st_toko_salinan` dihapus.

## Hambatan dan tindak lanjut

| # | Halaman | Lebar | Gejala | Tindak lanjut |
|---|---|---|---|---|
| 1 | Beranda | semua | Judul kartu "Error records" berbahasa Inggris di antarmuka berbahasa Indonesia | **Diperbaiki.** Menjadi "Baris gagal" di beranda, tab job, aksi, audit, dan pesan server |
| 2 | Beranda kosong | semua | Tombol utama "Job baru" padahal belum ada koneksi; job tidak bisa dibuat | **Diperbaiki.** Selama koneksi < 2, satu-satunya tombol adalah "Tambah koneksi" |
| 3 | Beranda | 1440 | Kartu Worker: nama host terpotong, "0/8 snapshot · 0/16 CDC" tanpa penjelasan | **Diperbaiki.** Ada keterangan "job berjalan / kapasitas"; baris boleh membungkus |
| 4 | Form koneksi | 390 | Hasil **Tes koneksi** muncul di atas form, sedangkan pengguna di bawah dekat tombol, jadi hasilnya tidak terlihat | **Diperbaiki.** Hasil (dan galat simpan) digulir ke layar otomatis |
| 5 | Form koneksi | semua | Versi PostgreSQL ditampilkan utuh (`… on x86_64-redhat-linux-gnu, compiled by gcc …`) | **Diperbaiki.** Ditampilkan ringkas ("PostgreSQL 16.15"); versi lengkap di *tooltip* |
| 6 | Koneksi | semua | Deskripsi berjargon: "Repositori koneksi bersama. Skema yang dibaca disimpan sekali…" | **Diperbaiki.** "Daftar database yang bisa dipakai sebagai sumber atau target…" |
| 7 | Pipeline → Filter → Bantuan ekspresi | semua | Font kode memakai ligatur: `!=` `<=` `>=` tampil sebagai `≠ ⩽ ⩾`, sehingga pengguna bisa mengetik `≠` yang tidak dikenali | **Diperbaiki.** Ligatur dimatikan untuk `code`, `pre`, `kbd`, `.font-mono` |
| 8 | Cek rencana, pesan tipe | semua | "error records" di tengah kalimat Indonesia | **Diperbaiki.** Pesan server menjadi "daftar Baris gagal" |
| 9 | Pipeline baru | 1440 | Kotak Deskripsi setinggi satu baris; teks terpotong | **Diperbaiki.** Dua baris |
| 10 | Pipeline → daftar tabel dan processor | semua | Sakelar tanpa nama aksesibel (pembaca layar hanya membaca "sakelar") | **Diperbaiki.** `Switch` menerima `aria-label`: "Sertakan st_toko.pelanggan di pipeline", "Aktifkan processor …" |
| 11 | Job → Snapshot | semua | Snapshot "Selesai" tetapi 83% (1.012/1.212) karena 200 baris dibuang filter, sedangkan catatan menyalahkan "perkiraan statistik" | **Diperbaiki.** API mengembalikan progres 100% bila snapshot selesai (kecuali Snapshot sekali yang sedang berjalan lagi); catatan menyebut "N baris sengaja tidak disalin karena dibuang filter". Berlaku juga di daftar job dan beranda |
| 12 | Job → Proses CDC | semua | "Seperti INFO ALL di GoldenGate: pembaca (Extract)…" | **Diperbaiki.** Kalimat awam; istilah GoldenGate hanya sebagai catatan |
| 13 | Form job, mode dengan CDC | semua | Pilihan **Validasi otomatis** tampil, padahal server hanya menjalankannya untuk Snapshot sekali | **Diperbaiki sebagian.** Hanya tampil untuk Snapshot sekali. **Usul:** validasi otomatis untuk job CDC setelah snapshot selesai dan lag 0 |
| 14 | Job → Validasi | semua | Setelah **Mulai validasi**, panel tetap "Sedang memeriksa tabel…" walau validasi selesai dalam 186 ms; harus muat ulang | **Diperbaiki.** Panel detail dipoll selama berjalan, lalu daftar diperbarui. Dicek ulang: hasil tampil ±3 detik |
| 15 | Job → Validasi jumlah baris | semua | Tabel berfilter "sumber 1.065 · target 865" ditandai Lolos tanpa alasan terlihat; ringkasan "Baris dibandingkan 0 · Selisih 0" menyesatkan | **Diperbaiki.** Catatan "Tabel punya filter…" terbuka bila jumlah berbeda; mode jumlah baris menampilkan "Baris di sumber / Baris di target" |
| 16 | Job gagal (tabel target dihapus) | semua | Pesan menyuruh "Ulangi snapshot", tetapi spanduk berkata "Perbaiki penyebabnya, lalu lanjutkan" dengan satu tombol "Lanjutkan dari checkpoint". Log dan notifikasi juga menyarankan melanjutkan | **Diperbaiki.** Spanduk menampilkan tombol **Ulangi snapshot** dan menjelaskan mengapa melanjutkan tidak cukup; pesan log (`scheduler.ts`) dan notifikasi Job gagal ikut disesuaikan (uji unit baru) |
| 17 | Daftar job | semua | Jadwal ditampilkan sebagai cron mentah `0 2 * * *` | **Usul.** Tampilkan "Setiap hari 02.00 · berikutnya Rab 23 Des 02.00" memakai pratinjau jadwal yang sudah ada di form job. Lebih dari sekadar teks, jadi tidak dikerjakan di tahap ini |
| 18 | Pengaturan → Pengguna | semua | Admin dari halaman setup (yang sedang masuk) tertulis "Terakhir masuk: belum pernah" | **Diperbaiki.** Setup mengisi `last_login_at` |
| 19 | Pipeline (Viewer) | semua | Subjudul "Ubah pemetaan, cek rencana, lalu simpan…" tampil untuk Viewer | **Diperbaiki.** Viewer melihat "Hanya lihat: peran Anda tidak bisa mengubah pipeline." |
| 20 | Menu HP | 390 | Tombol tutup menu (X) menimpa tombol mode gelap | **Diperbaiki.** Kepala sidebar di laci HP diberi ruang di kanan |

Juga diperbaiki:

- **Detail job, kolom "Selesai".** Saat job berjalan lagi, kolom itu menampilkan waktu selesai run sebelumnya; sekarang "–" selama berjalan, antre, atau dijeda.
- **Kartu Lag CDC saat status Gagal (abend).** Kartu itu berbunyi "klik Lanjutkan untuk meneruskan dari checkpoint" bahkan ketika pesan meminta Ulangi snapshot; sekarang menyuruh membaca pesan merah lebih dulu.
- **Beranda, kartu validasi.** Teks kosong kartu validasi sekarang menjelaskan bahwa validasi otomatis hanya untuk Snapshot sekali.

### Yang sudah baik (tidak diubah)

- Password koneksi salah menghasilkan pesan "Username atau password salah" yang jelas.
- Validasi halaman setup bekerja; login salah menampilkan "Email atau password salah".
- Cron salah ditolak dengan pesan; form job menampilkan lima waktu jalan berikutnya.
- Webhook ke alamat privat diblokir dengan petunjuk cara mengizinkan.
- Pratinjau masking menampilkan sebelum dan sesudah.
- Operator dan Viewer mendapat tombol yang sesuai haknya; Viewer tidak melihat tombol aksi apa pun.
- Pada 390 piksel tidak ada halaman yang melebar ke samping (dicek otomatis di semua halaman utama) dan tidak ada galat konsol.

### Pengamatan untuk panduan (bukan bug)

- **Validasi saat job dijeda.** Validasi penuh yang dijalankan saat job dijeda, padahal ada 25 pesanan baru yang belum diterapkan, melaporkan "25 tidak ada di target" dan mengirim notifikasi Validasi gagal. Hasil itu benar. Setelah dilanjutkan dan sinkron, validasi yang sama lolos 3/3. Panduan menyarankan menjalankan validasi saat lag 0.
- **Usul kecil:** tampilkan peringatan di tab Validasi bila job dijeda atau lag > 0 ("perubahan yang belum diterapkan akan terhitung sebagai selisih").

## Pemeriksaan ulang

Setelah semua perbaikan, aplikasi di-*build* ulang, lalu alur lengkap dijalankan dari database metadata kosong dengan skrip yang mengecek setiap perbaikan:

| Cek | Hasil |
|---|---|
| #1, #2, #3 beranda kosong | OK |
| #4 hasil tes koneksi terlihat di layar 390 | OK |
| #5 versi PostgreSQL ringkas ("PostgreSQL 16.15 · 16 ms") | OK |
| #6 deskripsi Koneksi | OK |
| #7 `font-variant-ligatures: none` di bantuan ekspresi | OK |
| #8 cek rencana tanpa "error records" | OK |
| #9, #10 deskripsi dua baris, sakelar berlabel | OK |
| #11 snapshot selesai 100% dan menyebut 200 baris dibuang filter | OK |
| #12 tanpa "INFO ALL" | OK |
| #13 Validasi otomatis tersembunyi untuk Snapshot + CDC, tampil untuk Snapshot sekali | OK |
| #14 panel validasi diperbarui sendiri (±3 dtk) | OK |
| #15 catatan filter terlihat; ringkasan "Baris di sumber/target" | OK |
| #16 spanduk, log, dan kartu lag tidak menyuruh Lanjutkan; tombol Ulangi snapshot memulihkan job | OK |
| #18 hanya operator dan viewer yang "belum pernah" masuk | OK |
| #19 Viewer melihat "Hanya lihat" | OK |
| #20 tombol tutup menu tidak menimpa tombol mode gelap | OK |
| Operator: tombol Jeda, Selesaikan CDC, Batalkan; Viewer: tanpa tombol aksi | OK |
| Webhook menerima `test`, `job.completed`, `job.failed` | OK |
| Data target: email dan telepon tersamarkan, pesanan batal tidak tersalin, perubahan CDC dan pesanan selama jeda masuk | OK |

Pemeriksaan sebelum push (`npm run typecheck`, `npm run lint`, `cd server && npx vitest run test/unit`): hasilnya di pesan commit.

## Berkas yang diubah

**Antarmuka**

- `app/(app)/page.tsx`, `connections/page.tsx`, `jobs/[id]/page.tsx`, `pipelines/[id]/page.tsx`, `settings/page.tsx`
- `app/globals.css`
- `components/app-shell.tsx`, `connection-form.tsx`, `job-actions.tsx`, `job-form.tsx`
- `components/job/cdc-monitor.tsx`, `job/errors.tsx`, `job/overview.tsx`, `job/validations.tsx`
- `components/pipeline/editor.tsx`, `pipeline/processors.tsx`
- `components/ui/form.tsx`

**Server**

- `auth/routes.ts` (setup mengisi waktu masuk)
- `jobs/routes.ts` (progres snapshot selesai = 100%)
- `scheduler/scheduler.ts`, `notifications/messages.ts` (saran Ulangi snapshot)
- Teks "Baris gagal" di `core/compile.ts`, `engine/retry.ts`, `engine/runner.ts`, `connectors/{mysql,oracle,sqlserver}/types.ts`, `connectors/sqlserver/cdc.ts`

**Uji:** `server/test/unit/notifications.test.ts`

**Dokumen:** `docs/PANDUAN-PENGGUNA.md`, `docs/gambar/*.png`, `README.md`, `docs/PEMASANGAN.md`

Semua perubahan antarmuka berupa teks, tata letak kecil, dan atribut aksesibilitas. Bagian panduan Next.js yang relevan di `node_modules/next/dist/docs/` dibaca (CSS global, `useParams`/`usePathname` sebagai hook Client Component). Tidak ada API Next.js baru yang dipakai: perubahan CSS ada di `app/globals.css` yang sudah diimpor root layout, dan hook hanya dipakai di komponen klien yang sudah ada.

## Keputusan untuk pemilik

1. **#17:** tampilkan jadwal cron dalam bahasa biasa di daftar job?
2. **#13:** validasi otomatis untuk job CDC setelah snapshot selesai dan lag 0?
3. Peringatan di tab Validasi saat job dijeda atau lag > 0?
