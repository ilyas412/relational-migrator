# Serah terima: uji end-to-end di VM

Proyek: alat migrasi DB dua arah (PostgreSQL, MySQL, MongoDB). Frontend Next.js 16 (:3000), backend Fastify/TypeScript (:4000) dengan worker. Baca `AGENTS.md` dan `README.md` dulu (Next.js di sini punya perubahan besar; baca `node_modules/next/dist/docs/` sebelum mengubah kode frontend).

## Status
- Tes otomatis lolos di sandbox: unit + integrasi (stress, recovery, monitoring). `npm run typecheck` dan `npm run lint` bersih.
- Konektor MongoDB lolos uji asap 12/12 melawan replica set sungguhan (MongoDB 8.0.13, `myReplicaSet`, 3 anggota: 192.168.0.180/181/184:27017).
- Fitur monitoring: kartu lag CDC ala GoldenGate (Extract/Replicat), backlog, progres per tabel, log dengan pencarian, retry/backoff otomatis, resume dari checkpoint (snapshot per chunk, CDC dari posisi terakhir).
- Belum diuji: migrasi lintas-DB lewat UI dengan Mongo asli, dan skenario putus-sambung/failover pada cluster asli.

## Tugas di VM ini (RHEL, user `dev` punya sudo, 2 CPU, 7,8 GB RAM)
1. Pasang dan siapkan: Node 22, PostgreSQL (`wal_level=logical`, `max_wal_senders`/`max_replication_slots` >= 10, pg_hba pakai scram-sha-256 untuk 127.0.0.1 dan replication), MySQL 8 (`log_bin=ON`, `binlog_format=ROW`).
2. Buat role/user `rm` di PostgreSQL dan MySQL dengan password acak. Simpan di `~/rahasia.txt` (chmod 600), jangan cetak password ke log atau chat.
3. DB PostgreSQL: `universal_migrator` (metadata app), `uji_sumber`, `uji_target`. DB MySQL: `uji_mysql`.
4. Isi `server/.env` (`DATABASE_URL` ke `universal_migrator`, `RM_SECRET_KEY` tetap/stabil), lalu `npm run setup` dan `npm run dev:all`. Buka dari Mac lewat tunnel SSH ke port 3000 (atau buka firewalld 3000).
5. Uji, lewat API/UI (Playwright tersedia lewat `npx playwright`, pasang browsernya kalau perlu):
   - Mongo → PostgreSQL: snapshot lalu CDC (insert/update/delete di Mongo lewat skrip). Cek lag turun ke ~0 saat sepi, jumlah baris sama (halaman Validasi).
   - PostgreSQL → Mongo, MySQL → Mongo, Mongo → MySQL.
   - Resume: hentikan/jalankan job saat snapshot; matikan lalu nyalakan target (systemctl stop/start) saat CDC; pastikan job retry dengan backoff lalu pulih, tanpa baris ganda.
   - Failover Mongo: jangan matikan anggota cluster 192.168.0.x tanpa konfirmasi pengguna; itu cluster bersama.
6. Lapor hasil: apa yang lolos, apa yang gagal, log relevan. Perbaiki bug yang ditemukan dan jalankan ulang `npm test --prefix server`, typecheck, dan lint.

## Aturan
- Cluster Mongo: pakai database sementara berawalan `rm_` dan hapus setelah selesai. Jangan ubah database lain.
- Password cluster diberikan pengguna di chat; jangan ditulis ke file dalam repo atau commit.
- Tanya pengguna sebelum aksi yang menyentuh cluster bersama (stop anggota, ubah konfigurasi replica set).
