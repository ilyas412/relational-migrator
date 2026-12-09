# Tugas VM: terapkan perbaikan uji stres (gabung/stres) ke main dan deploy

Kerjakan sebagai user `dev` di `~/rm`. Langsung kerjakan sampai selesai, tanpa menunggu persetujuan. Pengguna sudah menyetujui seluruh tugas ini, termasuk langkah menggabungkan ke `main` di bawah.

Cabang `origin/gabung/stres` berisi gabungan perbaikan B2, B4, B7, B8, B9, B10 dari uji stres (sudah diuji di sandbox: 183/184 tes lolos; satu tes `mysql-rowsize` memang hanya gagal di sandbox).

## Aturan
- Jangan cetak password/isi `~/rahasia.txt`, `~/mongo-rm.uri`, atau `.env`. Database uji hanya `st_*` / `rm_st_*` dan dibersihkan setelah selesai. Jangan force push.
- Berhenti dan laporkan (jangan memaksa) bila ada tes yang gagal karena kode, bukan karena lingkungan; bila `git push` ke `main` ditolak (proteksi cabang); atau bila migrasi database gagal.

## Langkah
1. `cd ~/rm && git fetch origin && git status --short` (harus bersih; bila ada perubahan lokal, simpan ke cabang `simpan/<tanggal>` dan catat, jangan dibuang). Catat commit `main` saat ini sebagai titik kembali.
2. `git checkout -B gabung/stres origin/gabung/stres`, lalu `npm ci` (di root dan `server/`) bila `package-lock.json` berubah, `npm run build:all`.
3. Cadangkan database metadata aplikasi sebelum migrasi: `pg_dump` database `universal_migrator` ke `~/cadangan/universal_migrator-<tanggal>.sql` (jangan dicetak, jangan di-commit).
4. Jalankan tes penuh di VM: `cd server && npm run typecheck && npm test` (di VM, tes `mysql-rowsize` harus lolos; `TEST_SLOW_FACTOR` boleh dipakai bila perlu). Bila gagal, jalankan ulang yang gagal sekali; bila tetap gagal karena kode, berhenti dan laporkan lengkap.
5. Deploy dari cabang ini: `sudo systemctl restart rm-api rm-web`; tunggu `active active`; periksa `journalctl -u rm-api -n 50` tanpa error, bahwa migrasi 005 (`workers.cdc_slots`) terpasang, dan bahwa `GET /api/health` (atau halaman login) menjawab.
6. Uji cepat sesudah deploy (database sementara `st_*`, ±1 menit tiap arah): satu job `snapshot_cdc` PG→PG dan PG→MySQL dengan 20 ribu baris; ubah sumber (insert/update/delete); validasi `full` = 0 beda; hentikan CDC; pastikan tidak ada slot/publication tersisa; periksa halaman Pengaturan menampilkan kapasitas slot snapshot dan CDC. Bersihkan.
7. Bila semuanya lolos: gabungkan ke `main`: `git checkout main && git pull --ff-only && git merge --no-ff gabung/stres -m "Gabungkan perbaikan uji stres (B2, B4, B7, B8, B9, B10)" && git push origin main`. Pesan commit ditutup dengan baris:
   `Co-Authored-By: Claude <noreply@anthropic.com>`
   Bila push ditolak, jangan paksa: tinggalkan `main` lokal tidak berubah dan laporkan agar pengguna membuat PR: https://github.com/ilyas412/relational-migrator/compare/main...gabung/stres?expand=1
8. Pastikan layanan berjalan dari `main` yang sama (build ulang bila perlu dan restart), dan hapus cabang lokal yang sudah tergabung.

## Laporan akhir (tampilkan di layar, satu layar)
Commit `main` sebelum dan sesudah, hasil tes (jumlah lolos/gagal), hasil uji cepat per arah, apakah `main` berhasil di-push atau perlu PR, lokasi cadangan, dan kalau ada masalah, cara kembali ke titik kembali (`git checkout <commit> && npm run build:all && sudo systemctl restart rm-api rm-web`; pemulihan database dari cadangan hanya bila migrasi 005 bermasalah).
