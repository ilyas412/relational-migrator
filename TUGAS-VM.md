# Tugas: siapkan cabang SQL Server untuk di-merge ke main, lalu pasang di VM

Dikerjakan dalam DUA bagian. Kerjakan Bagian A dulu, lalu BERHENTI dan lapor. Bagian B hanya dikerjakan kalau pemilik repo (user) sudah bilang PR SQL Server sudah di-merge.

Aturan tetap: jangan merge ke `main`, jangan force-push, jangan buka atau merge PR. Jangan menampilkan isi `.env`, `~/rahasia.txt`, `~/mongo-rm.uri`, `~/sqlserver-rm.env` atau password apa pun. Jangan menyentuh database selain `rm_*`, `st_*`, `mx_*`.

## Bagian A: gabungkan main ke fase2/sqlserver

1. `git fetch origin && git checkout fase2/sqlserver && git pull --ff-only origin fase2/sqlserver`. Pastikan HEAD = `8cf25d8` atau lebih baru.
2. `git merge origin/main` (jangan rebase, supaya riwayat yang sudah di-push tidak berubah).
3. Satu konflik yang diharapkan: `app/layout.tsx`, bagian `description` metadata. Selesaikan dengan teks gabungan persis ini:
   `"Portage: migrasi data antar PostgreSQL, MySQL, MongoDB, Oracle, dan SQL Server — snapshot, CDC, banyak job paralel."`
   Bagian `title` harus tetap `Portage` dan `%s · Portage`.
4. Kalau ada konflik lain, selesaikan dengan prinsip: nama produk = Portage (dari main), isi teknis SQL Server = dari cabang ini. Jangan membuang perubahan salah satu sisi. Catat setiap konflik di laporan.
5. Cari sisa nama lama di file yang disentuh SQL Server: `grep -rn "Universal DB Migrator" app components README.md HANDOFF.md`. Nama paket, service, dan database (`universal-db-migrator`, `rm-*`, `universal_migrator`) sengaja TIDAK diganti. Teks yang tampil ke pengguna harus "Portage". Pastikan juga teks seperti "tiga database" atau "PostgreSQL, MySQL, MongoDB" di UI dan README sudah mencakup kelima database (grep `MongoDB` di `app/(auth)/layout.tsx`, `components`, `README.md`). Perbaiki yang ketinggalan.
6. Jalankan: `npm run typecheck`, `npm run lint` (root dan `server`), lalu `cd server && npx vitest run test/unit`. Semuanya harus bersih (acuan: 159 tes unit lolos). Jalankan juga tes integrasi SQL Server dan Oracle yang cepat bila containernya hidup (jangan menyalakan Oracle dan SQL Server bersamaan, RAM tidak cukup).
7. `git commit` hasil merge, lalu `git push origin fase2/sqlserver` (push biasa). Verifikasi: `git ls-remote --heads origin fase2/sqlserver` sama dengan `git rev-parse HEAD`.
8. Lapor singkat: hash commit, daftar konflik dan cara menyelesaikannya, hasil check, dan satu kalimat bahwa PR siap di-merge. Tautan perbandingan untuk user (jangan dibuka): https://github.com/ilyas412/relational-migrator/compare/main...fase2/sqlserver?expand=1

BERHENTI di sini. Tunggu user bilang sudah merge.

## Bagian B: pasang main terbaru di VM (setelah user bilang sudah merge)

1. `git checkout main && git pull --ff-only origin main`. Pastikan `git log` memuat `fase2/sqlserver` (konektor SQL Server ada di `server/src/connectors/sqlserver`) dan migrasi `008_sqlserver.sql`.
2. Cek job aktif lewat API atau database metadata. Kalau ada job yang sedang `running` (snapshot atau CDC), JANGAN restart. Lapor ke user daftar job dan tanya kapan boleh. Kalau tidak ada, lanjut.
3. Backup database metadata dulu (pg_dump ke `~/cadangan/` dengan nama bertanggal), lalu build dan restart `rm-api` dan `rm-web` sesuai cara deploy yang sudah dipakai sebelumnya (systemd user). Migrasi 008 jalan otomatis saat API start.
4. Verifikasi: `rm-api` dan `rm-web` `active`, halaman login tampil dengan nama dan logo Portage, `/api/health` (atau endpoint setara) OK, dan form koneksi memuat pilihan SQL Server. Tidak perlu menjalankan ulang matriks uji.
5. Perbarui `HANDOFF.md` (bagian status: SQL Server selesai dan terpasang, 5 database, nama produk Portage) di cabang baru `docs/status-portage`, push, lapor. Jangan commit ke `main`.
6. Lapor singkat hasilnya dan versi (hash) yang terpasang.
