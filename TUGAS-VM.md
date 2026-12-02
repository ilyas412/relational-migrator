# Tugas: uji stres migrator (beban, batas, ketahanan jangka panjang)

Kerjakan di mesin tempat kamu dijalankan, dari folder repo ini (cabang `main`, versi terbaru). Baca `AGENTS.md`, `README.md`, `HANDOFF.md`, dan laporan sebelumnya di `origin/uji/matriks-db` dan `origin/uji/ketahanan` (`git show origin/<cabang>:laporan/.../LAPORAN.md`) supaya tidak mengulang yang sudah terbukti.

## Tujuan
Menemukan batas migrator: seberapa besar data, seberapa deras perubahan, dan seberapa banyak job paralel yang masih ditangani dengan data identik; dan apa yang pertama kali patah saat batas itu terlewati. Hasil yang diinginkan adalah angka (kapasitas aman) dan daftar bug/hambatan, bukan sekadar lolos/gagal.

## Persiapan dan deteksi lingkungan
1. Catat spesifikasi mesin (CPU, RAM, disk kosong, versi PG/MySQL/Mongo, `WORKER_SLOTS`). Hasil hanya bermakna relatif terhadap mesin ini, jadi tulis di laporan.
2. Cek mesin apa yang tersedia: PostgreSQL, MySQL, MongoDB. Arah yang membutuhkan mesin yang tidak ada ditandai LEWAT di laporan, bukan dipaksakan. Jalankan sisanya.
3. Aplikasi harus sudah berjalan (API di 127.0.0.1:4000). Login admin dari `~/rahasia.txt` bila ada. Bila tidak ada kredensial admin, berhenti dan tanyakan kepada pengguna; jangan membuat akun atau menebak password.
4. Bila PostgreSQL punya beberapa instance, pakai yang dipakai aplikasi/uji sesuai `server/.env`; jangan sentuh instance lain.

## Aturan keselamatan (wajib)
- Jangan cetak password, URI berisi password, atau isi `~/rahasia.txt`/`.env` ke terminal, log, laporan, atau commit.
- Database uji berawalan `st_` (PostgreSQL/MySQL) dan `rm_st_` (MongoDB). Jangan sentuh database lain (`universal_migrator`, `migrasi_nyata`, `mx_*`, dan sebagainya). Hapus semua yang berawalan itu setelah selesai.
- Cluster MongoDB bersama (192.168.0.180/181/184, kredensial di `~/mongo-rm.uri` bila ada): batas keras 200.000 dokumen dan 300 MB per database uji, jangan stop anggota atau ubah konfigurasi replica set, dan hentikan beban Mongo bila cluster terlihat melambat. Bila file kredensial tidak ada, lewati arah yang memakai Mongo dan catat.
- **Penjaga sumber daya**: sebelum tiap tahap periksa disk kosong, RAM, dan swap. Hentikan tahap itu dan lanjut ke berikutnya bila disk kosong < 25%, swap terpakai > 50%, atau load rata-rata > 3× jumlah core selama lebih dari 2 menit. Catat alasan berhenti; itu juga temuan.
- Satu tahap pada satu waktu, kecuali tahap yang memang menguji paralelisme. Jangan jalankan job lain selama uji.
- Jangan push ke `main`. Skrip dan laporan di-push ke cabang `uji/stres` (push biasa, tanpa force).
- Bug: jangan perbaiki di cabang `uji/stres`. Catat dengan log dan langkah mengulang. Bila perbaikannya jelas dan kecil, buat di cabang terpisah `perbaikan/<nama>` beserta tes, push, sebutkan di laporan; jangan digabung ke `main`.
- Bila `rm-api` mati atau restart sendiri, itu temuan penting: simpan `journalctl` terakhirnya, catat apa yang sedang berjalan, lalu lanjut.

## Pengukuran (di setiap tahap)
Ambil sampel tiap 5 detik ke file JSON: RSS dan CPU proses `rm-api`; jumlah koneksi ke sumber dan target (`pg_stat_activity`, `SHOW PROCESSLIST`, `serverStatus.connections`); ukuran WAL yang tertahan slot (`pg_replication_slots`, `pg_wal_lsn_diff`); disk kosong; `lagMs` job; baris per detik; error records. Di akhir tiap tahap jalankan validasi `full` dan catat jumlah perbedaan (harus 0). Skrip di `server/scripts/stress.ts` (satu tahap per pemanggilan, bisa diulang), hasil mentah (disensor) di `laporan/stres/hasil/`.

## Tahap

Pakai tabel `st_orders` (id bigint, customer_id int, status text, amount decimal(12,2), note text, created_at timestamp) dan `st_customers`. Arah yang diuji: semua yang tersedia dari PG, MySQL, Mongo (maksimal 9). Untuk tahap yang berat cukup pilih perwakilan bila waktu tidak cukup: PG→PG, PG→MySQL, MySQL→PG, PG→Mongo, Mongo→PG; sebutkan arah mana yang dilewati dan mengapa.

**T1. Snapshot membesar.** 100 ribu, 1 juta, lalu 5 juta baris (Mongo mengikuti batas 200 ribu dokumen). Ukur baris/detik, RSS puncak, dan waktu. Periksa apakah throughput turun seiring ukuran, apakah memori tumbuh linier, dan hentikan bila penjaga sumber daya aktif. Validasi `full` di akhir tiap ukuran.

**T2. Tangga laju CDC.** Job `snapshot_cdc` dengan 200 ribu baris awal. Tulis ke sumber dengan laju tetap 200, 500, 1.000, 2.000, 5.000 perubahan/detik (campuran 60% insert, 30% update, 10% delete) masing-masing 3 menit, naik bertahap. Catat laju di mana `lagMs` mulai tumbuh terus. Itu kapasitas berkelanjutan (sustainable) arah tersebut. Lalu hentikan penulisan dan ukur waktu sampai lag ~0 dan validasi `full` = 0 beda.

**T3. Ledakan dan backlog.** (a) Satu transaksi 1 juta insert (Mongo: 100 ribu). (b) Jeda job 10 menit sambil menulis 1.000/detik, lalu lanjutkan; ukur waktu kejar dan apakah WAL/binlog/oplog menumpuk sampai mengganggu disk. (c) Baris besar: kolom teks 1 MB × 2.000 baris, dan tabel 200 kolom × 50 ribu baris.

**T4. Banyak job paralel.** Naikkan jumlah job `snapshot_cdc` serentak: 4, 8, 16 (arah campuran, data 100 ribu baris tiap job), dengan `WORKER_SLOTS` apa adanya. Periksa antrean (job melebihi slot harus antre, bukan gagal), keadilan penjadwalan, jumlah koneksi total, RSS, dan bahwa tidak ada job yang membuat job lain kelaparan. Lalu tulis perubahan ke semua sumber bersamaan 5 menit dan validasi `full` semuanya.

**T5. Banyak tabel.** Satu job dengan 200 tabel kecil (1.000 baris tiap tabel), dan satu job dengan 2.000 tabel kosong (PG/MySQL). Ukur waktu persiapan, lama listing/katalog di UI, dan memori. Ini area yang pernah bermasalah (katalog Mongo), jadi periksa juga halaman Koneksi dan dialog tambah tabel lewat API.

**T6. API dan UI di bawah beban.** Selagi T2 pada laju 1.000/detik berjalan, kirim 50 permintaan paralel bergantian ke `/api/jobs`, `/api/jobs/:id`, log, metrik, dan daftar koneksi selama 3 menit. Ukur latensi p50/p95/p99 dan galat. Pastikan job tidak melambat nyata karena beban API.

**T7. Ketahanan jangka panjang (soak).** Satu job `snapshot_cdc` tiap arah yang tersedia (atau dua arah perwakilan bila waktu terbatas), laju tetap 300 perubahan/detik campuran selama **60 menit**, dengan jeda/lanjutkan setiap 15 menit dan satu restart `rm-api` terkontrol di menit ke-30 (`systemctl restart rm-api` bila ada, bila tidak hentikan dan jalankan ulang prosesnya). Pantau kebocoran memori (tren RSS), kebocoran koneksi, pertumbuhan tabel metadata/log/metrik di database aplikasi, dan WAL tertahan. Validasi `full` di akhir: 0 beda, tanpa baris ganda.

**T8. Titik panas.** 1.000 baris yang diubah berulang-ulang oleh 8 penulis paralel selama 3 menit (update kunci yang sama berulang), dan hapus lalu sisip ulang kunci yang sama. Validasi `full`.

## Urutan dan waktu
Kerjakan T1 → T8 berurutan. Anggaran total sekitar 5 jam; bila waktu habis, utamakan T2, T4, T7 dan catat tahap yang terlewat. Tampilkan satu baris status setiap tahap selesai. Satu tahap gagal tidak menghentikan tahap berikutnya.

## Laporan
Tulis `laporan/stres/LAPORAN.md`:
1. Spesifikasi mesin dan arah yang diuji/dilewati.
2. **Ringkasan kapasitas** (satu tabel): per arah, throughput snapshot (baris/dtk, stabil sampai ukuran berapa), laju CDC berkelanjutan maksimum, waktu kejar backlog, jumlah job paralel yang sehat.
3. Hasil tiap tahap, dengan grafik/tabel sederhana dari sampel (RSS, lag, koneksi, WAL).
4. **Temuan**: bug, hambatan (bottleneck), kebocoran, saran konfigurasi (`WORKER_SLOTS`, ukuran batch, ukuran pool), tiap temuan dengan bukti dan cara mengulang, serta cabang perbaikan bila ada.
5. Hal yang tidak teruji dan alasannya.

Push:
```
git checkout -b uji/stres && git add server/scripts laporan/stres && git commit -m "Uji stres migrator" && git push -u origin uji/stres && git checkout main
```
Di akhir tampilkan ringkasan kapasitas dan tiga temuan terpenting.
