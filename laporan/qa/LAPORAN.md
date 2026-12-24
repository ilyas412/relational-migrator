# Laporan QA independen: kesiapan production

Tanggal 24 Desember 2026, kode `main` 52a1695. Dijalankan di sandbox terpisah dari VM: PostgreSQL 16.15, MySQL 8.0.46, Node 22, 2 CPU, RAM 7 GB. Skrip: `server/qa/*.ts` (`cd server && npx tsx qa/<berkas>.ts`, pilih kasus dengan `ONLY=<id>`).

## Keputusan: BELUM LAYAK untuk production

Lima cacat kritis bisa merusak data atau mematikan semua job. Empat di antaranya tidak menampilkan peringatan. Layak dipakai untuk uji coba pada salinan data, dengan validasi **full** setelah migrasi.

## Cakupan

Diuji: PostgreSQL dan MySQL (sumber dan target), API, halaman utama UI di 1440 dan 390.
**Tidak diuji di sini:** MongoDB, Oracle, SQL Server (tidak tersedia di sandbox), beban besar, notifikasi keluar, 2PC, upgrade versi. Temuan yang akarnya di kode bersama (Q1, Q5, Q12, Q14, Q15) kemungkinan berlaku untuk kelima database; belum dibuktikan.

Suite integrasi lama (tanpa Oracle, SQL Server, MongoDB): 109 dari 110 lolos. Yang gagal, `mysql-rowsize.test.ts` "wide table cannot be created with the per-column types alone", menguji asumsi tentang server MySQL, bukan hasil migrasi; penyebabnya di sandbox belum diperiksa.

## Temuan

### Kritis

| No | Temuan | Bukti | Uji |
|---|---|---|---|
| Q1 | **Sumber = target menghapus data sumber.** Koneksi yang sama (atau dua koneksi ke database yang sama) dengan aksi `truncate` atau `recreate` diterima tanpa peringatan. | Baris sumber 100 → 0 (PostgreSQL), 3 → 0 (MySQL); job "Selesai" | C7, H2 |
| Q2 | **CDC tabel partisi PostgreSQL hilang diam-diam.** Publication dibuat tanpa `publish_via_partition_root`; perubahan datang atas nama partisi dan dibuang. | 10 update, 1 insert, 1 delete tidak sampai; status "Berjalan", lag 0, prasyarat hijau, 0 baris gagal | A4, B1 |
| Q3 | **MySQL `ON DELETE CASCADE` / `SET NULL` tidak ikut.** MySQL tidak menulis perubahan cascade tabel anak ke binlog. Tidak ada peringatan di prasyarat, log, atau dokumentasi. | Anak terhapus di sumber, tetap ada di target; lag dan baris gagal 0 | B3 |
| Q4 | **Putusnya satu koneksi ke target PostgreSQL mematikan seluruh proses API.** Klien yang sedang dipinjam dari pool tidak punya penangan `error` (`connectors/postgres/connector.ts` `write`, `swapShadow`). Restart atau failover target cukup untuk memicunya; semua job lain ikut mati. Di VM tersamar oleh `Restart=always`. | `pg_terminate_backend` 1 kali → proses mati (57P01); koneksi hilang → mati (ETIMEDOUT). Target MySQL aman. Pola kode yang sama ada di `db/pool.ts` `withTransaction` (belum dibuktikan) | i.ts, g2.ts |
| Q5 | **"Coba ulang baris gagal" menimpa data baru dengan data lama** dan menghidupkan kembali baris yang sudah dihapus. Payload lama diterapkan tanpa memeriksa perubahan sesudahnya. | Sumber id 1 = 2, target jadi 77777; id 90001 sudah dihapus di sumber, muncul lagi di target; laporan "2 berhasil" | E5 |

### Tinggi

| No | Temuan | Bukti | Uji |
|---|---|---|---|
| Q6 | PostgreSQL: mengubah primary key pada baris dengan teks panjang (TOAST) membuat teks itu NULL di target; bila kolom NOT NULL, baris masuk Baris gagal dan baris lama tertinggal. | 5 dari 5 baris kehilangan teks 96 KB, 0 baris gagal | E1, H3 |
| Q7 | PostgreSQL: kolom `GENERATED … STORED` menjadi NULL di target setelah INSERT/UPDATE lewat CDC (snapshot benar). | nilai 2 → NULL (sumber 14) | B2 |
| Q8 | MySQL: kolom spasial (`POINT`, dll.) disimpan sebagai teks `[object Object]`. **Validasi full: lolos.** | koordinat hilang | F1, H1 |
| Q9 | Angka besar di JSON berubah: dibulatkan (PostgreSQL) atau menjadi teks (MySQL). **Validasi full: lolos**, karena validator memakai pembacaan yang sama. | 1.500 dari 3.000 baris rusak; 12345678901234567890 → 12345678901234567000 | C1, H1 |
| Q10 | PostgreSQL → MySQL: kunci teks yang hanya beda huruf besar/kecil atau aksen saling menimpa karena kolasi bawaan target. Job "Selesai", 0 baris gagal. Validasi count (aktif bawaan) menangkapnya. | 3.674 baris → 2.027 | C3 |
| Q11 | **Target belum siap dipakai aplikasi setelah pindah.** Sequence/AUTO_INCREMENT, nilai default, indeks, unik, foreign key, dan check tidak dibuat, dan ini tidak disebut di UI maupun dokumentasi. Bila tabel dibuat manual lebih dulu, sequence tidak dimajukan. | insert pertama gagal: "null value in column id", "Field 'id' doesn't have a default value", "duplicate key" | A1, A2, E7 |
| Q12 | Koneksi yang hilang diam-diam (state NAT/firewall lenyap) lama pulih. Keepalive aktif tetapi memakai jeda bawaan kernel (2 jam). Sumber/target PostgreSQL: 16 menit belum pulih. Sumber MySQL hanya mendengar, jadi menunggu keepalive. Status "macet" muncul di log setelah 1 menit, tetapi tidak menyambung ulang. | g2.ts, uji 18 menit | E2, E3 |

### Sedang

| No | Temuan | Uji |
|---|---|---|
| Q13 | Validasi full pada tabel berfilter tidak menghitung baris yatim di target: baris tambahan dan baris yang seharusnya tersaring tetap "lolos". | C2 |
| Q14 | Validasi sample hanya memeriksa 1.000 baris pertama menurut kunci; 7 dari 7 kerusakan di baris 2.500 tidak terdeteksi. UI memakai sample sebagai bawaan. | C1 |
| Q15 | Dua job menulis ke tabel target yang sama tanpa peringatan; 50 dari 100 baris tertimpa. | D9 |
| Q16 | Tabel anak disalin sebelum induk bila target punya foreign key: 3.000 dari 3.000 baris anak masuk Baris gagal, job "Selesai". | E8 |
| Q17 | Izin tulis target dicabut: seluruh 5.000 baris masuk Baris gagal, job tetap "Berjalan". Tidak ada data hilang; coba ulang memulihkan semuanya. Sebaiknya job berhenti. | D3, E6 |
| Q18 | Satu nilai `timestamp` sebelum Masehi menggagalkan snapshot seluruh tabel dan job, sedangkan nilai buruk lain hanya masuk Baris gagal. | B2 |
| Q19 | Menjalankan ulang snapshot mengosongkan target lebih dulu: pembaca sempat melihat 0 dari 300.000 baris. | K2 |
| Q20 | Job "Selesai" dan 100% walau ada baris gagal; teksnya menyebut selisih itu karena "perkiraan statistik". | UI |

### Rendah

- Nama koneksi berisi karakter NUL → 500, bukan 400 (1 dari 229 permintaan tidak wajar) (F3).
- `timetz` kehilangan zona; tanggal nol MySQL menjadi NULL tanpa catatan; `NaN`/`Infinity` numeric, tanggal sebelum Masehi, dan JSON skalar teks MySQL masuk Baris gagal walau target PostgreSQL/MySQL bisa menyimpannya (B2, F1).
- Pertukaran nilai unik lewat constraint deferrable masuk Baris gagal (F2).

## Yang terbukti kuat

- Worker dibekukan (SIGSTOP), diambil alih worker lain, lalu hidup lagi: tidak ada baris ganda atau hilang, termasuk tabel tanpa primary key (D1).
- Berhenti rapi di tengah snapshot 200 ribu baris, sumber diubah, lalu dilanjutkan: data sama (D8).
- Koneksi database metadata diputus 15 detik saat CDC: data sama; job berstatus gagal dan perlu dilanjutkan manual bila tidak pulih sendiri (D2). Metadata hilang diam-diam: data sama, API sempat tidak menjawab lebih dari 30 detik.
- 58 aksi start/jeda/lanjut bersamaan: tanpa 5xx, satu slot, data sama (D6).
- Kunci teks 2.027–3.674 variasi, kunci uuid, desimal, bytea, float, gabungan, dan kolom NULL: sama (C3, C4). Tabel tanpa kunci dengan duplikat: sama (C5). Filter saat CDC: sama (C2).
- Validasi full menangkap 7 dari 7 kerusakan sengaja, sampai selisih 1 mikrodetik (C1).
- Transaksi batal, savepoint, tukar kunci; baris 60 MB; jadwal dan dependensi; hapus objek yang masih dipakai ditolak.
- 11 halaman × 2 lebar layar: tanpa galat dan tanpa tata letak meluber.
