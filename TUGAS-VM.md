# Tugas: pasang Fase 3 di VM dan perbarui status

PRASYARAT: pemilik repo (user) sudah merge kelima PR Fase 3 ke `main`: `fase3/pemasangan`, `fase3/stabilitas`, `fase3/keamanan`, `fase3/sqlserver-2019`, `fase3/regresi`. Cek: `git fetch origin && git log origin/main --oneline -12`. Bila salah satu belum ada di `main`, BERHENTI dan sebutkan mana yang belum.

## Aturan tetap
- Jangan merge ke `main`, jangan force-push, jangan buka atau merge PR. Perubahan dokumen lewat cabang `docs/status-fase3`.
- Jangan mencetak isi `.env`, `~/rahasia.txt`, `~/mongo-rm.uri`, `~/sqlserver-rm.env`, `RM_SECRET_KEY`, atau password apa pun.
- Jangan me-restart `rm-api` dan `rm-web` bila ada job `running`; lapor daftar job dan tanya user.
- Laporan harus lengkap walau plugin penghemat token aktif (rtk, ponytail, caveman): tabel dan angka tidak boleh dipangkas.

## Langkah
1. `cd ~/rm && git checkout main && git pull --ff-only origin main`. Pastikan `docs/PEMASANGAN.md`, `deploy/cadangkan.sh`, `server/src/security/destinations.ts`, dan `laporan/regresi/LAPORAN.md` ada.
2. Baca bagian Perubahan perilaku di `laporan/keamanan/LAPORAN.md` dan `docs/PEMASANGAN.md`. Perubahan yang berdampak ke instalasi yang sudah berjalan, periksa SATU PER SATU di VM ini:
   a. **Webhook dan SMTP ke alamat internal kini DIBLOKIR bawaan** (cegah SSRF). Cek di database metadata kanal notifikasi yang sudah ada (host dan URL saja, jangan token): bila ada yang menuju 127.0.0.1, jaringan 10/172.16/192.168, atau nama internal, kanal itu akan berhenti bekerja. Bila instalasi ini memang internal, tambahkan `RM_NOTIFY_ALLOW_PRIVATE=1` ke `server/.env` (tanpa mencetak isinya) dan catat alasannya di laporan. Tes notifikasi lalu harus berhasil.
   b. **Kredensial di connection string MongoDB** kini dipindah ke kolom user/password terenkripsi saat koneksi disimpan. Baris lama yang sudah tersimpan dengan `user:password@` di `options.uri` hanya disamarkan saat ditampilkan, belum dipindah. Setelah cadangan (langkah 3), temukan baris seperti itu (hitung jumlahnya tanpa mencetak URI), lalu pindahkan lewat jalur yang disediakan aplikasi (perbarui koneksi lewat API/kode `liftUriCredentials`, bukan SQL manual). Buktikan: tes koneksi masih berhasil, dan tidak ada baris `connections` yang mengandung `://user:` pada `options` (hitung saja).
   c. **Pembatas login** kini per akun (20/15 menit) dan `X-Forwarded-For` hanya dipercaya dari proxy lokal. Bila di depan `rm-web` ada proxy di mesin lain, atur variabel proxy tepercaya sesuai `server/.env.example` dan `docs/PEMASANGAN.md`.
   d. **API_URL web ditetapkan saat build** (`npm run build`). Pastikan build di VM memakai nilai yang benar (API di 127.0.0.1:4000).
3. Cek job aktif (API atau tabel `jobs`). Bila ada yang `running`, jangan lanjut ke restart: lapor dan tanya user kapan boleh. Bila tidak ada, cadangkan dengan skrip baru `deploy/cadangkan.sh` (uji skripnya sekaligus di sini; cadangan masuk `~/cadangan/`).
4. Build dan restart: `git pull` sudah dilakukan, lalu `npm run build:all && sudo systemctl restart rm-api rm-web`. Pasang timer cadangan harian dari `deploy/rm-cadangan.service` dan `.timer` sesuai `docs/PEMASANGAN.md` (`systemctl --user` atau sistem, ikuti dokumen) dan buktikan `systemctl list-timers` menampilkannya.
5. Verifikasi pascapasang (semuanya harus ditulis hasilnya di laporan):
   - `rm-api` dan `rm-web` `active`; log API bersih dari galat saat start; migrasi terakhir terpasang.
   - Header keamanan di respons `rm-web` (CSP, X-Frame-Options, nosniff, Referrer-Policy) ada dan `X-Powered-By` tidak ada; halaman login dan beranda tampil tanpa galat konsol (Playwright headless, folder `PW_DIR` yang sudah dipakai sebelumnya).
   - Login benar berhasil, login salah 21 kali ke satu akun menghasilkan 429.
   - `cd server && npx tsx scripts/uji-hak-akses.ts` dan `npx tsx scripts/uji-jadwal-notifikasi.ts` lolos terhadap build terpasang (jika uji notifikasi gagal karena aturan alamat internal, jelaskan dan jalankan dengan pengaturan yang sesuai untuk instance UJI saja, bukan dengan melonggarkan produksi).
   - Satu job snapshot+CDC pg-pg kecil dari awal sampai validasi lolos, lalu dibersihkan.
6. Perbarui `HANDOFF.md` di cabang baru `docs/status-fase3` dari `origin/main`: status Fase 3 selesai dan terpasang (hash `main` yang terpasang), 5 database dengan tabel regresi 5×5 (tautkan ke `laporan/regresi/LAPORAN.md`), perubahan perilaku 2a sampai 2d beserta pengaturan yang dipakai di VM ini (tanpa nilai rahasia), cara cadangan harian, dan daftar "belum dikerjakan" apa adanya dari laporan-laporan Fase 3 (bagian "Yang belum diuji" dan "Batasan"). Push, verifikasi `git ls-remote --heads origin docs/status-fase3` sama dengan `git rev-parse HEAD`. Jangan buka PR.
7. Laporan akhir di terminal: tabel (langkah, hasil, bukti singkat), hash yang terpasang, tautan compare `https://github.com/ilyas412/relational-migrator/compare/main...docs/status-fase3?expand=1`, dan hal yang butuh keputusan user. Lalu BERHENTI.
