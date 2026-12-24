# Tugas: perbaiki temuan QA (Q1–Q20)

Baca `laporan/qa/LAPORAN.md` di cabang ini (`git show origin/tugas/qa-perbaikan:laporan/qa/LAPORAN.md`). Skrip bukti ada di `server/qa/` pada cabang yang sama. Kerjakan semua tahap berurutan tanpa berhenti bertanya; tahap buntu dicatat lalu lanjut.

## Aturan
- Jangan merge ke `main`, jangan force-push, jangan buka PR. Cabang tiap tahap dibuat dari `origin/main` terbaru, KECUALI tahap 2 dan 3 yang dibuat dari cabang tahap sebelumnya (berkas yang disentuh sama). Verifikasi push dengan `git ls-remote`.
- Jangan mencetak rahasia. Database uji hanya `st_*`/`mx_*`/`rm_*` (Oracle `RM_*`). Uji di instance terpisah; produksi 4000/3000 tidak disentuh. Skrip `server/qa` membuat dan menghapus database `st_qa_*`; sesuaikan kredensial lewat variabel lingkungan, jangan ditulis di berkas.
- Untuk SETIAP temuan: (1) jalankan ulang buktinya dan pastikan gagal, (2) perbaiki akarnya, (3) tambahkan tes permanen di `server/test`, (4) buktikan lolos. Bila temuan tidak bisa diulang, tulis apa adanya.
- Periksa akar yang sama di kelima konektor (MongoDB, Oracle, SQL Server juga), bukan hanya PostgreSQL/MySQL.
- `npm run typecheck`, `npm run lint`, tes unit bersih sebelum push.

## Tahap 1: Kritis (cabang `qa/kritis`; sertakan `laporan/qa/` dan `server/qa/`)
- **Q1**: tolak job yang tabel targetnya sama dengan tabel sumber. Bandingkan identitas server yang sebenarnya (mis. `system_identifier`+database PostgreSQL, `@@server_uuid` MySQL, setara untuk yang lain), bukan hanya host, karena `localhost`, IP, dan DNS bisa menunjuk server yang sama. Periksa saat membuat job DAN tepat sebelum truncate/recreate/tulis pertama. Koneksi sama dengan nama tabel berbeda tetap boleh.
- **Q2**: `publish_via_partition_root = true`. Tangani publication lama buatan aplikasi, publication manual (prasyarat memperingatkan), partisi baru, ATTACH/DETACH, dan perpindahan baris antar partisi. Job lama yang sudah kehilangan perubahan harus diberi peringatan jelas untuk ulangi snapshot.
- **Q3**: deteksi FK dengan aksi CASCADE/SET NULL (DELETE dan UPDATE) pada tabel terpilih di sumber MySQL; tampilkan peringatan di prasyarat dan saat membuat job CDC. Lalu terapkan perubahan cascade ke tabel anak di target bila tabel anak ada di pipeline dan ini bisa dibuktikan benar (termasuk cascade berantai); bila tidak bisa dibuktikan benar, cukup peringatan tegas dan dokumentasi.
- **Q4**: pasang penangan `error` untuk setiap klien yang dipinjam atau berdiri sendiri, di semua konektor dan `db/pool.ts`. Buktikan: putuskan koneksi target, sumber, dan metadata berulang kali saat menulis; PROSES tidak boleh mati (periksa PID, jangan mengandalkan restart systemd). Perbaiki `ketahanan.ts` agar menggagalkan skenario bila PID API berubah tanpa disengaja.
- **Q5**: coba ulang tidak boleh menimpa keadaan yang lebih baru. Utamakan membaca ulang baris terkini dari sumber berdasarkan kunci; bila tidak ada lagi di sumber, hapus di target. Tangani juga balapan dengan CDC yang sedang berjalan, beberapa error untuk kunci yang sama, dan tabel tanpa kunci.

## Tahap 2: Tinggi (cabang `qa/tinggi`, dari `qa/kritis`)
- **Q6**: UPDATE yang mengubah kunci dengan kolom TOAST tak terkirim harus mempertahankan nilai lama. **Q7**: kolom generated dihitung ulang dengan benar atau dibaca dari sumber saat CDC; jangan menulis NULL. **Q8**: tipe spasial MySQL dipindahkan utuh ke MySQL (dengan SRID) dan sebagai WKT/WKB ke target lain; tidak boleh ada `[object Object]` untuk tipe apa pun. **Q9**: angka JSON tidak kehilangan presisi atau berubah tipe, di baca, tulis, dan validator. **Q10**: kolom kunci teks di target MySQL/SQL Server memakai kolasi yang membedakan huruf dan aksen bila sumbernya membedakan; bila target sudah ada dengan kolasi lain, beri peringatan dan jangan menimpa diam-diam.
- **Q11**: (a) jelaskan di UI (ringkasan job, form pipeline), README, dan panduan bahwa indeks, FK, default, dan sequence tidak ikut; (b) buat halaman/tab "Siap pindah" yang MENGHASILKAN skrip SQL untuk target (indeks, unik, FK, default, check, sequence/identity dimajukan ke nilai maksimum) yang bisa disalin; aplikasi TIDAK menjalankannya otomatis. Uji skripnya pada skema A1 dan A2: insert tanpa id harus berhasil.
- **Q12**: jeda keepalive awal ≤ 60 detik di semua koneksi, dan CDC yang "macet" lebih dari ±2 menit menyambung ulang sendiri dari checkpoint. Target tulis punya batas waktu yang wajar tanpa membatalkan transaksi besar yang masih maju. Buktikan dengan `server/qa/g2.ts`.

## Tahap 3: Sedang dan rendah (cabang `qa/sedang`, dari `qa/tinggi`)
- Q13 sampai Q20 dan daftar Rendah. Q14: sampel tersebar di seluruh rentang kunci. Q16: salin induk sebelum anak bila target punya FK; siklus diberi peringatan. Q17: galat izin menghentikan job dengan pesan jelas. Q19: jalan ulang tidak membuat pembaca melihat tabel kosong, dan indeks, izin, serta view di target tetap ada. Q20: job dengan baris gagal tampil "Selesai dengan N baris gagal" dan teksnya benar.

## Tahap 4: Bukti akhir (cabang `qa/bukti`, dari `qa/sedang`)
- Jalankan ulang semua skrip `server/qa`, suite penuh, matriks 25 arah, dan `ketahanan.ts` semua skenario untuk my-pg, pg-my, pg-pg, mg-pg, ora-pg, sql-pg.
- Perbarui `laporan/qa/LAPORAN.md` dengan kolom status per temuan (diperbaiki + nama tes, atau belum + alasan). Jangan mengubah keputusan "belum layak"; itu dinilai ulang oleh peninjau.

## Laporan akhir (terminal)
Tabel: temuan, status, tes, cabang; daftar yang belum selesai; hash tiap cabang. Lalu BERHENTI.
