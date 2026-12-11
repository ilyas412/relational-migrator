# Tugas VM: uji dan deploy hak akses per pengguna (fase2/hak-akses)

Kerjakan sebagai user `dev` di `~/rm`, langkah demi langkah sampai laporan selesai. Penggabungan ke `main` TIDAK termasuk tugas ini: pengguna yang membuat dan menggabungkan PR setelah membaca laporannya.

Cabang `origin/fase2/hak-akses` (commit `ca3c1e0`) menambahkan **cakupan akses** per pengguna: pengguna non-admin "terbatas" hanya melihat/memakai koneksi yang diberikan, serta pipeline dan job yang sumber DAN targetnya termasuk koneksi itu; selain itu dijawab 404. Ada migrasi 006 (`users.access_scope`, tabel `user_connection_access`). Detail di commit dan README bagian "Cakupan akses per pengguna". Di sandbox: 194/195 tes lolos (yang gagal `mysql-rowsize`, memang hanya di sandbox).

## Aturan
- Jangan cetak password atau isi `~/rahasia.txt`, `~/mongo-rm.uri`, `.env`. Akun uji yang kamu buat memakai password acak yang tidak dicetak, dan dinonaktifkan atau dihapus di akhir. Database uji hanya `st_*` dan dibersihkan.
- Jangan push ke `main`, jangan force push, jangan ubah akun pengguna sungguhan yang sudah ada.
- Berhenti dan laporkan (jangan paksa) bila: tes gagal karena kode, migrasi gagal, atau ada kebocoran akses (pengguna terbatas bisa melihat/mengubah sesuatu di luar cakupannya).

## Langkah
1. `git fetch origin && git status --short` (harus bersih; perubahan lokal simpan ke cabang `simpan/<tanggal>`). Catat commit yang sedang ter-deploy sebagai titik kembali.
2. Cadangkan database metadata: `pg_dump` `universal_migrator` ke `~/cadangan/universal_migrator-<tanggal>-sebelum-006.sql`.
3. `git checkout -B fase2/hak-akses origin/fase2/hak-akses`, `npm ci` bila lock berubah, `npm run build:all`, lalu tes penuh: `cd server && npm run typecheck && npm test`. Semua harus lolos, termasuk `rbac.test.ts` dan `mysql-rowsize`.
4. Deploy dari cabang ini: `sudo systemctl restart rm-api rm-web`, tunggu `active active`, log tanpa error, migrasi 006 terpasang (`users.access_scope` ada; tabel `user_connection_access` ada), dan semua pengguna lama `access_scope = 'all'` (perilaku lama tidak berubah).
5. Uji ujung ke ujung di aplikasi yang berjalan (API 127.0.0.1:4000, admin dari `~/rahasia.txt`), dengan database `st_akses_a`, `st_akses_c` (PG) dan `st_akses_b` (MySQL):
   - Buat koneksi A (PG), B (MySQL), C (PG) dan pipeline A→B serta C→B; jalankan job `snapshot_cdc` A→B (5 ribu baris).
   - Buat pengguna uji: operator terbatas {A, B}, viewer terbatas {A}, operator semua.
   - Sebagai operator terbatas: daftar koneksi/pipeline/job/beranda hanya berisi miliknya; buka, jeda, lanjutkan job A→B, lihat log dan metrik, jalankan validasi `full` (0 beda); semua rute ke C, pipeline C→B, dan job C→B menjawab 404; "tes koneksi" dengan `id` C ditolak; membuat pipeline/job dari C ditolak; koneksi baru yang ia buat otomatis masuk cakupannya.
   - Sebagai viewer terbatas {A}: tidak melihat pipeline/job A→B (B tidak diberikan); tidak bisa mengubah apa pun.
   - Admin memberi B ke viewer: viewer langsung melihat job A→B tanpa login ulang. Admin mengubah operator terbatas menjadi "semua": langsung melihat semuanya.
   - Sebagai operator terbatas: `/api/jobs/<C→B>/errors`, `/throughput`, `/validations`, dan `/api/validations/<id validasi C→B>` (jalankan satu validasi C→B sebagai admin dulu): semua 404.
   - Screenshot (Playwright, 1440 px dan 390 px) Pengaturan → Pengguna dan dialog ubah pengguna terbatas, serta halaman Koneksi dan Job sebagai operator terbatas; tidak ada error console dan tidak ada scroll horizontal. Simpan di `laporan/hak-akses/`.
   - Selesaikan CDC, pastikan tanpa slot/publication sisa, hapus job/pipeline/koneksi uji, nonaktifkan/hapus akun uji, hapus database `st_akses_*`.
6. Tulis `laporan/hak-akses/LAPORAN.md`: hasil tes, hasil tiap pemeriksaan langkah 5 (lolos/gagal + bukti singkat), screenshot, temuan. Bug kecil yang jelas boleh diperbaiki di cabang `perbaikan/<nama>` dengan tes, push, dan sebutkan; kebocoran akses atau bug besar: berhenti dan laporkan.
7. Commit laporan ke cabang `laporan/hak-akses` dan push (tanpa force).
8. Biarkan layanan berjalan dari `fase2/hak-akses` bila semua lolos (pengguna akan menggabungkannya). Bila ada masalah, kembalikan ke titik kembali: `git checkout <commit> && npm run build:all && sudo systemctl restart rm-api rm-web` (migrasi 006 hanya menambah kolom/tabel, kode lama tetap berjalan tanpa memulihkan database).

## Laporan akhir (satu layar)
Commit yang ter-deploy, hasil tes (lolos/gagal), ringkasan pemeriksaan akses (berapa lolos dari berapa), temuan, lokasi cadangan, dan link PR untuk pengguna: https://github.com/ilyas412/relational-migrator/compare/main...fase2/hak-akses?expand=1
