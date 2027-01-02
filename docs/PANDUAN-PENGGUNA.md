# Panduan pengguna Portage

Panduan ini untuk orang yang baru pertama kali memakai Portage: menyalin data dari satu database ke database lain, lalu menjaga keduanya tetap sama selama sumber terus berubah.

Semua langkah di bawah benar-benar dicoba di layar, pada lebar desktop (1440 piksel) dan HP (390 piksel). Contohnya memakai data toko rekaan: database MySQL `st_toko` (tabel `pelanggan`, `produk`, `pesanan`) disalin ke PostgreSQL `st_toko_salinan`. Nama, email, dan nomor telepon di gambar adalah data contoh.

Cara memasang Portage di server ada di [PEMASANGAN.md](PEMASANGAN.md). Panduan ini dimulai setelah aplikasi bisa dibuka di browser.

## Isi

1. [Istilah singkat](#1-istilah-singkat)
2. [Membuat akun admin pertama](#2-membuat-akun-admin-pertama)
3. [Menambah koneksi database](#3-menambah-koneksi-database)
4. [Membuat pipeline: tabel, masking, filter](#4-membuat-pipeline-tabel-masking-filter) (termasuk profil data, aturan kualitas, dan riwayat perubahan)
5. [Menjalankan job Snapshot + CDC](#5-menjalankan-job-snapshot--cdc)
6. [Membaca status job dan lag](#6-membaca-status-job-dan-lag)
7. [Menjeda dan melanjutkan job](#7-menjeda-dan-melanjutkan-job)
8. [Memeriksa hasil dengan validasi](#8-memeriksa-hasil-dengan-validasi)
9. [Job terjadwal](#9-job-terjadwal)
10. [Notifikasi](#10-notifikasi)
11. [Bila job gagal](#11-bila-job-gagal)
12. [Menambah pengguna: Operator dan Viewer](#12-menambah-pengguna-operator-dan-viewer)
13. [Memakai dari HP](#13-memakai-dari-hp)

## 1. Istilah singkat

| Istilah | Artinya |
|---|---|
| **Koneksi** | Alamat dan akun sebuah database. Dibuat sekali, dipakai banyak pipeline. |
| **Pipeline** | Rencana penyalinan: dari koneksi mana ke mana, tabel apa saja, dan aturan tambahannya (masking, filter). Setiap kali disimpan, nomor versinya naik. |
| **Processor** | Aturan yang mengubah atau menyaring baris saat disalin, misalnya menyamarkan email (masking) atau membuang pesanan yang batal (filter). |
| **Job** | Satu kali menjalankan pipeline. Job yang memakai CDC terus berjalan sampai Anda menghentikannya. |
| **Snapshot** | Menyalin semua data yang sudah ada di sumber. |
| **CDC** | *Change Data Capture*: setelah snapshot, setiap perubahan baru di sumber (tambah, ubah, hapus) ikut diterapkan ke target. |
| **Lag** | Jarak waktu antara perubahan terjadi di sumber dan perubahan itu sampai di target. |
| **Checkpoint** | Posisi terakhir yang sudah aman tertulis di target. Job yang terputus melanjutkan dari sini. |
| **Baris gagal** | Baris yang tidak bisa ditulis ke target. Job tetap berjalan; baris itu disimpan lengkap supaya bisa dicoba ulang. |

## 2. Membuat akun admin pertama

Saat Portage dibuka pertama kali, muncul halaman **Buat akun admin**. Isi nama, email, dan password (minimal 10 karakter), lalu klik **Buat akun admin**. Anda langsung masuk.

![Form akun admin pertama](gambar/01-setup-admin.png)

Beranda masih kosong. Tombol utamanya **Tambah koneksi**, karena langkah pertama adalah mendaftarkan database. Kartu **Mulai dalam 3 langkah** menunjukkan urutannya: koneksi, pipeline, job.

![Beranda saat masih kosong](gambar/02-beranda-kosong.png)

## 3. Menambah koneksi database

Buka **Koneksi**, klik **Koneksi baru**.

1. Pilih jenis database (PostgreSQL, MySQL, MongoDB, Oracle, atau SQL Server).
2. Isi **Nama koneksi** yang mudah dikenali, misalnya "Toko MySQL (sumber)".
3. Isi **Host**, **Port** (boleh dikosongkan untuk port bawaan), **Database**, **Username**, dan **Password**.
4. Klik **Tes koneksi** sebelum menyimpan.

![Form koneksi baru](gambar/03-form-koneksi-mysql.png)

Bila username atau password salah, pesannya menyebut itu dengan jelas. Perbaiki lalu tes lagi.

![Tes koneksi gagal karena password salah](gambar/04-tes-koneksi-gagal.png)

Bila berhasil, muncul **Koneksi berhasil** beserta versi database dan waktu responsnya. Klik **Simpan koneksi**. Password disimpan terenkripsi dan tidak pernah ditampilkan lagi.

![Tes koneksi berhasil](gambar/05-tes-koneksi-berhasil.png)

Ulangi untuk database target. Untuk contoh ini dibuat "Toko PostgreSQL (salinan)".

![Daftar koneksi](gambar/06-daftar-koneksi.png)

> Untuk CDC, database sumber perlu disiapkan dulu oleh admin database (binlog MySQL, `wal_level=logical` PostgreSQL, dan sebagainya). Langkahnya ada di README bagian "Menyiapkan database sumber untuk CDC". Portage memeriksanya saat Anda klik **Cek rencana** (langkah 4).

## 4. Membuat pipeline: tabel, masking, filter

Buka **Pipeline**, klik **Pipeline baru**.

**Sumber dan target.** Isi nama dan deskripsi, pilih **Koneksi sumber** dan **Koneksi target**, lalu klik **Lanjut pilih tabel**.

![Memilih sumber dan target](gambar/07-pipeline-sumber-target.png)

**Tabel.** Centang tabel yang ingin disalin (atau **Pilih semua**), lalu klik **Buat pemetaan awal**.

![Memilih tabel](gambar/08-pipeline-pilih-tabel.png)

**Pemetaan.** Portage menyiapkan nama tabel dan tipe kolom di target secara otomatis. Klik nama tabel di kiri untuk melihat kolomnya. Sakelar di kanan setiap tabel mengatur apakah tabel itu ikut disalin.

![Editor pemetaan](gambar/09-pipeline-pemetaan.png)

**Masking (menyamarkan data pribadi).** Pilih tabel, buka tab **Processor**, klik **Sisipkan processor**, lalu pilih **Masking**.

![Daftar jenis processor](gambar/10-pilih-processor.png)

Pada contoh ini tabel `pelanggan` diberi dua masking:

- kolom `email`, mode **Email**: `budi@contoh.id` menjadi `b***@contoh.id`;
- kolom `telepon`, mode sebagian, sisakan 3 karakter terakhir.

![Dua processor masking](gambar/11-processor-masking.png)

Buka tab **Pratinjau** dan klik **Jalankan pratinjau** untuk melihat contoh baris sebelum dan sesudah processor. Data di sumber tidak diubah; hanya salinan di target yang disamarkan.

![Pratinjau hasil masking](gambar/12-pratinjau-masking.png)

**Filter (menyaring baris).** Pilih tabel `pesanan`, sisipkan processor **Filter baris**, dan tulis syarat baris yang *diteruskan*. Contoh: `status != 'batal'` menyalin semua pesanan kecuali yang batal. Klik **Bantuan ekspresi** untuk melihat operator yang bisa dipakai.

![Processor filter](gambar/13-processor-filter.png)

**Aturan massal (banyak tabel sekaligus).** Klik **Aturan massal** di atas editor. Aturan berlaku untuk semua tabel
yang cocok. Itu termasuk tabel yang ditambahkan nanti dan tabel baru saat CDC (lihat bagian 7).

- **Ganti nama tabel target**: cari-ganti (teks biasa, atau regex bila dicentang), lalu awalan dan akhiran. Contohnya
  awalan `stg_` membuat `pelanggan` menjadi `stg_pelanggan`. Regex tidak mendukung backreference (`\1`) dan lookaround; grup `$1` di pengganti didukung.
- **Ganti nama kolom target**: sama, untuk kolom yang namanya cocok pola. Contohnya kolom `telp*` diganti `telp` →
  `telepon`.
- **Ganti tipe kolom**: misalnya semua kolom `saldo*` menjadi `text`, atau hanya kolom bertipe asal `varchar*`.
- **Masking berdasarkan nama kolom**: misalnya semua kolom `*email*` dimasking sebagian di semua tabel.

Pola memakai `*` dan `?`, tanpa membedakan huruf besar/kecil. Klik **Pratinjau** untuk melihat apa yang berubah di
setiap tabel. Yang tidak diterapkan ikut ditampilkan beserta alasannya. **Terapkan ke pipeline** baru bisa diklik
sesudah pratinjau. Setelah itu klik **Simpan pipeline**.

Beberapa batasan aturan massal:

- Pengaturan yang diubah sendiri di satu tabel selalu menang atas aturan massal. Contohnya nama target, tipe kolom,
  atau processor masking untuk kolom itu.
- Kolom kunci tidak dimasking dan tidak diubah tipenya.
- Masking hanya berlaku untuk kolom teks.
- Nama di tab pemetaan tetap nama asal. Nama yang benar-benar dipakai tampil di pratinjau aturan dan di **Cek rencana**.

**Profil data (sebelum migrasi).** Buka tab **Profil data** untuk tabel terpilih, lalu klik **Buat profil**. Per
kolom target tampil:

- persentase kosong
- jumlah nilai unik dan duplikat
- nilai terkecil dan terbesar
- panjang maksimum
- jumlah nilai yang **berisiko gagal** di tipe target, beserta alasannya. Contohnya teks lebih panjang dari
  `varchar(8)`, angka di luar jangkauan `int16`, desimal melebihi presisi, JSON rusak, atau nilai kosong ke kolom
  NOT NULL.

Bawaannya **sampel acak 1.000 baris**. Pilih **Seluruh tabel (maks 100.000 / 1.000.000 baris)** untuk angka yang
tepat. Pembacaan seluruh tabel berhenti di batas itu atau sesudah 4 menit.

Profil hanya membaca sumber dan mengikuti **Batas baris per detik** koneksi sumber, jadi job yang sedang berjalan
di koneksi itu ikut dihitung. Angka unik dan duplikat dari sampel hanya berlaku untuk sampel. Peran Viewer melihat
jumlah dan persentase saja, tanpa nilai terkecil/terbesar dan tanpa contoh nilai.

Belum dicek: batas khusus database target yang baru ketahuan saat menulis (misalnya rentang `datetime` SQL Server,
`TIMESTAMP` MySQL 1970–2038, byte NUL di teks PostgreSQL), tabel array MongoDB, dan tabel embed.

**Aturan kualitas data.** Buka tab **Kualitas** untuk tabel terpilih, lalu klik **+ Aturan**. Tulis syarat yang harus
benar untuk setiap baris, dengan bahasa yang sama dengan processor Filter. Contohnya `total >= 0` atau
`email != null && length(email) > 3`. Syarat dinilai sesudah processor dan sebelum pemetaan. Insert dan update
dinilai; delete tidak. Nama kolom di syarat memakai nama sesudah processor: kolom yang diganti nama dipanggil dengan
nama barunya, dan kolom yang dihapus processor tidak bisa dipakai. Untuk sumber selain MongoDB, nama kolom yang tidak
ada menjadi galat di **Cek rencana**. Pipeline seperti itu tetap bisa disimpan sebagai draf, tetapi job belum bisa
dibuat sampai syaratnya diperbaiki.

Pilih yang terjadi bila syarat dilanggar:

- **Catat saja**: baris tetap ditulis. Pelanggaran dihitung dan dicatat di log.
- **Masuk Baris gagal**: baris tidak ditulis dan masuk daftar Baris gagal. Baris itu bisa dicoba ulang setelah
  aturannya diubah, atau diabaikan.
- **Jeda job**: seperti Baris gagal, lalu job dijeda saat ambang tercapai. Klik **Lanjutkan** setelah data atau
  aturannya diperbaiki.

**Ambang jumlah** menentukan kapan notifikasi "Aturan kualitas dilanggar" dikirim (dan kapan job dijeda). Kalau
**ambang persen** juga diisi, ambang itu harus tercapai juga, setelah minimal sejumlah baris dinilai. Notifikasi
dikirim sekali per aturan setiap job berjalan, dan paling sering sekali per jam. Jumlah dinilai dan melanggar tampil
di detail job, tab **Tabel → Metrik per tahap**.

Update yang ditolak tidak ditulis, jadi target tetap menyimpan versi sebelumnya. Aturan hanya melihat satu baris;
syarat antarbaris (misalnya unik) belum bisa. Validasi tidak menghitung baris yang ditolak aturan (Baris gagal atau
jeda) sebagai selisih; hasil validasi menyebut bahwa tabel punya aturan yang menolak baris.

**Riwayat perubahan.** Buka tab **Riwayat** untuk tabel terpilih, lalu nyalakan **Simpan riwayat perubahan**.
Setiap insert, update, dan delete dari CDC juga ditulis ke tabel riwayat di target (bawaan `<nama target>_riwayat`):

- `rm_op`: operasi.
- `rm_commit_at`: waktu commit di sumber.
- `rm_key`: kunci baris.
- `rm_before` dan `rm_after`: nilai sebelum dan sesudah, dalam JSON. Masking dan processor lain tetap berlaku.

Baris snapshot tidak dicatat karena bukan perubahan. Baris yang dibuang filter atau ditolak aturan kualitas juga
tidak dicatat. Job yang lanjut dari checkpoint (sesudah jeda, koneksi putus, atau restart) tidak membuat baris
ganda. **Masa simpan** (hari, 0 = selamanya) menghapus baris yang lebih tua setiap jam selama job CDC berjalan.
"Ulangi snapshot" tidak mengosongkan riwayat.

Nilai sebelum bergantung pada sumber:

- **PostgreSQL**: hanya bila tabel memakai `REPLICA IDENTITY FULL`. Perintahnya tampil di Cek rencana.
- **MySQL**: lengkap (`binlog_row_image=FULL`).
- **SQL Server**: lengkap.
- **MongoDB**: tidak ada. Delete hanya berisi kunci.
- **Oracle**: tidak ada. Beberapa perubahan baris yang sama dalam satu transaksi menjadi satu baris riwayat. Tabel Oracle dengan riwayat dibaca per transaksi, jadi CDC-nya lebih lambat daripada tanpa riwayat.

**Cek rencana.** Klik **Cek rencana** sebelum menyimpan. Portage memeriksa pemetaan, tipe kolom, perintah pembuatan tabel di target, dan prasyarat sumber. Nyalakan **Periksa prasyarat CDC** bila pipeline akan dipakai dengan CDC.

![Hasil cek rencana](gambar/14-cek-rencana.png)

Klik **Simpan pipeline**. Pipeline yang sudah dipakai job tetap bisa diubah; perubahan disimpan sebagai versi baru dan job lama tetap memakai versinya sendiri.

## 5. Menjalankan job Snapshot + CDC

Buka **Job**, klik **Job baru**.

1. Pilih **Pipeline** dan beri **Nama job**.
2. Pilih mode:
   - **Snapshot sekali**: salin semua data lalu selesai. Bisa dijadwalkan berulang (langkah 9).
   - **Snapshot + CDC**: salin semua data, lalu terus ikuti perubahan.
   - **CDC saja**: tidak menyalin data lama, hanya perubahan mulai sekarang.
3. **Pengaturan lanjutan** berisi ukuran batch, jumlah tabel paralel, dan batas percobaan ulang. Nilai bawaannya cukup untuk mulai.
4. Klik **Buat & jalankan**.

Bila sumbernya MySQL dan tabel yang dipilih punya foreign key `ON DELETE CASCADE`/`SET NULL`, muncul peringatan saat job dibuat (juga di log job). MySQL tidak mencatat perubahan berantai itu; aplikasi menerapkannya sendiri hanya bila tabel induk dan anak sama-sama dipilih. Bila peringatan menyebut "TIDAK ikut berubah", tambahkan tabel induknya ke pipeline.

![Form job baru](gambar/15-job-baru.png)

Halaman job menampilkan:

- **Snapshot**: persentase dan jumlah baris tersalin. Setelah selesai tertulis 100%, dan bila ada filter disebutkan berapa baris yang sengaja tidak disalin. Jumlah baris sumber adalah perkiraan statistik database, jadi angkanya bisa berbeda sedikit.
- **Lag CDC**: seberapa tertinggal target dari sumber (lihat langkah 6).
- **Proses CDC**: pembaca mengambil perubahan dari log sumber, penulis menerapkannya ke target dan mencatat checkpoint.
- **Baris gagal terbuka**, **Dibuang filter**, dan percobaan ulang otomatis.

![Job berjalan setelah snapshot selesai](gambar/16-job-berjalan.png)

## 6. Membaca status job dan lag

### Status job

| Status | Artinya | Yang perlu dilakukan |
|---|---|---|
| **Draft** | Job dibuat tapi belum dijalankan. | Klik **Mulai**. |
| **Antre** | Menunggu worker yang kosong, atau menunggu waktu jadwal. | Tunggu. Bila lama, lihat kartu **Worker** di Beranda: kapasitasnya mungkin penuh. |
| **Berjalan** | Sedang menyalin atau mengikuti perubahan. | Tidak ada. |
| **Dijeda** | Dihentikan sementara oleh pengguna. Perubahan di sumber tidak hilang; dibaca lagi saat dilanjutkan. | Klik **Lanjutkan** bila sudah siap. |
| **Selesai** | Snapshot sekali sudah selesai, atau CDC dihentikan dengan **Selesaikan CDC**. | Tidak ada. Snapshot sekali bisa di-**Jalankan lagi**. |
| **Gagal** | Berhenti karena error setelah percobaan ulang otomatis habis. | Lihat [langkah 11](#11-bila-job-gagal). |
| **Dibatalkan** | Dihentikan permanen dengan **Batalkan**. | Buat job baru bila perlu. |

### Lag

**Lag** adalah jarak waktu antara perubahan terjadi di sumber dan perubahan itu tertulis di target.

- **0 dtk** dengan label **Idle · sinkron**: tidak ada perubahan baru, target sudah sama dengan sumber.
- Beberapa detik saat ada perubahan: normal, label **Berjalan** (perubahan sedang mengalir).
- Terus naik: target tertinggal. Penyebab umumnya sumber sedang sangat sibuk, target lambat, atau job dijeda. **Belum diterapkan** menunjukkan berapa banyak log sumber yang masih harus diproses.

Lag di atas batas (bawaan 300 detik, selama 5 menit) dikirim sebagai notifikasi **Lag CDC tinggi** bila kanal notifikasi diatur (langkah 10).

## 7. Menjeda dan melanjutkan job

Klik **Jeda** di halaman job. Statusnya menjadi **Dijeda**. Perubahan yang terjadi di sumber selama dijeda tidak hilang.

![Job dijeda](gambar/18-job-dijeda.png)

Klik **Lanjutkan**. Job membaca dari checkpoint terakhir, menerapkan perubahan yang tertunda, lalu kembali **Idle · sinkron**. Dalam uji, 25 pesanan yang ditambahkan selama dijeda masuk ke target beberapa detik setelah dilanjutkan.

Tombol lain:

- **Selesaikan CDC**: berhenti mengikuti perubahan dan menandai job **Selesai**.
- **Ulangi snapshot**: salin ulang semua tabel, lalu teruskan CDC.
- **Batalkan**: hentikan permanen.

### Mengulang satu tabel saja

Bila hanya satu atau beberapa tabel yang perlu disalin ulang (misalnya isinya di target sempat diubah orang), buka tab
**Tabel**, centang tabelnya, lalu klik **Ulangi tabel terpilih**. Tombol ini ada untuk Operator dan Admin pada job
Snapshot + CDC yang belum dibatalkan atau diselesaikan, dan pada job Snapshot sekali.

- Hanya tabel yang dicentang yang disalin ulang dari sumber. Tabel lain tidak disentuh.
- Job yang sedang berjalan berhenti sebentar lalu langsung antre lagi. Badge job menampilkan **Menyiapkan ulang tabel…**.
- Selama penyalinan, CDC semua tabel menunggu. Sesudahnya CDC melanjutkan dari checkpoint terakhir. Perubahan tabel
  yang diulang tidak hilang, tidak ganda, dan tidak tertimpa data lama: perubahan sebelum salinan baru dilewati, perubahan
  sesudahnya diterapkan. Tabel lain menyusul perubahan yang tertunda.
- Tabel yang punya kunci (antar database relasional) ditimpa di tempat, lalu baris yang sudah tidak ada di sumber dihapus.
  Pembaca di target tidak melihat tabel kosong.
- Tabel tanpa kunci utama, tabel di target MongoDB, dan tabel dengan prosesor filter, flatten, atau lookup dikosongkan
  dulu, lalu diisi ulang.
- MongoDB: tabel yang disematkan (embed) ke tabel yang dicentang ikut diulang. Tabel anak boleh diulang sendiri; dokumen
  induknya tidak disalin ulang.
- Bila tabel yang harus dikosongkan dirujuk foreign key dari tabel lain di target, permintaan untuk tabel itu ditolak dan
  tidak ada yang diubah. Log job menjelaskan alasannya. Hapus foreign key itu sementara, atau pakai **Ulangi snapshot**.
- Bila penyalinan ulang satu tabel gagal, tabel lain tetap jalan. Tabel itu tidak mengikuti CDC sampai berhasil diulang,
  dan dicoba lagi saat job dijalankan ulang.
- Jeda, koneksi putus, atau aplikasi mati di tengah penyalinan: setelah dilanjutkan, penyalinan diteruskan dari checkpoint
  bagian terakhir (tabel tanpa kunci dimulai lagi dari awal).

### Tabel baru di sumber saat CDC berjalan

Di pengaturan job Snapshot + CDC atau CDC saja, pilih **Tabel baru saat CDC**:

- **Abaikan** (bawaan): seperti sebelumnya. Tabel yang dibuat di sumber tidak diperiksa.
- **Beri tahu**: begitu ada tabel baru yang cocok dengan pola, job menulis log dan mengirim notifikasi **Tabel baru di
  sumber** sekali. Tabelnya tidak disalin.
- **Tambahkan otomatis** (hanya Snapshot + CDC):
  - Tabel baru dibuat di target, isinya disalin, lalu diikuti CDC tanpa celah. Perubahan yang terjadi selama itu tidak
    hilang dan tidak ganda.
  - Job berhenti sebentar dan antre lagi, sama seperti **Ulangi tabel terpilih**. Tabel lain melanjutkan dari checkpoint.
  - Job CDC saja tidak bisa memakainya karena tidak menyalin isi tabel: API menolak `auto` untuk job CDC dengan galat
    400, dan formulir menyimpannya sebagai **Beri tahu**. Job CDC lama yang tersimpan dengan `auto` tetap berjalan sebagai
    **Beri tahu**.

**Pola nama tabel baru** memakai `*` (apa saja) dan `?` (satu huruf), tanpa membedakan huruf besar/kecil. Pisahkan
beberapa pola dengan koma.

- `order_*` berarti tabel yang namanya diawali `order_`, di skema yang sudah dipakai job.
- `arsip.log_2027_??` menyebut skemanya sendiri.
- Kosong berarti semua tabel di skema yang sudah dipakai job.

Yang dianggap "baru" hanya tabel yang dibuat sesudah pilihan ini aktif. Tabel yang sengaja tidak dipilih saat pipeline
dibuat tidak pernah ditambahkan. Job memeriksa sumber kira-kira tiap menit.

Portage tidak mengubah pengaturan sumber sendiri. Bila sebuah tabel baru butuh persiapan DBA, job menulis perintahnya di
log dan mengirimkannya lewat notifikasi. Begitu DBA menjalankannya, tabel ditambahkan otomatis pada pemeriksaan
berikutnya. Contohnya:

- SQL Server: `sys.sp_cdc_enable_table` untuk tabel itu.
- Oracle: `ALTER TABLE … ADD SUPPLEMENTAL LOG DATA`, bila logging tidak aktif untuk seluruh database.
- PostgreSQL: `REPLICA IDENTITY FULL` untuk tabel tanpa primary key, atau `ALTER PUBLICATION … ADD TABLE` bila job memakai
  publication buatan DBA.

Tabel baru ditambahkan sebagai tabel (atau koleksi di MongoDB) dengan nama yang sama dan skema target yang paling banyak
dipakai job. Tabel ini tidak pernah disematkan sebagai embed.

Tabel itu masuk ke job saja, tidak ke pipeline. Bila nanti memilih **Pakai versi pipeline terbaru**, tabel yang
ditambahkan otomatis keluar dari job. Tambahkan tabel itu ke pipeline dulu.

## 8. Memeriksa hasil dengan validasi

Buka tab **Validasi** di halaman job, pilih jenisnya, lalu klik **Mulai validasi**. Hasil muncul sendiri setelah selesai; tidak perlu memuat ulang halaman.

| Jenis | Yang diperiksa | Kapan dipakai |
|---|---|---|
| **Jumlah baris** | Jumlah baris di sumber dan target per tabel. | Cepat; cocok setiap hari. |
| **Sampel** | Sejumlah baris acak, nilainya dibandingkan kolom per kolom. | Pemeriksaan isi yang ringan. |
| **Penuh** | Semua baris dan semua nilai. | Paling teliti; jalankan saat beban rendah. |

Hal yang perlu diketahui:

- Tabel yang punya **filter** wajar lebih sedikit barisnya di target. Hasil validasi menuliskan "Tabel punya filter: jumlah baris target memang bisa lebih sedikit."
- **Sampel** memilih baris secara acak dari seluruh tabel, jadi kerusakan di bagian mana pun bisa tertangkap. Karena hanya sebagian baris yang diperiksa, satu baris rusak di tabel besar bisa saja tidak terpilih. Untuk kepastian, pakai **Penuh**.
- **Penuh** juga menghitung baris di target yang tidak punya pasangan di sumber, misalnya baris tambahan atau baris yang seharusnya tersaring filter.
- **Jalankan validasi saat lag 0 (Idle · sinkron).** Dalam uji, validasi penuh yang dijalankan saat job dijeda, padahal ada 25 pesanan baru yang belum diterapkan, melaporkan "25 tidak ada di target". Setelah dilanjutkan dan sinkron, validasi yang sama lolos 3/3.

![Validasi penuh menemukan baris yang belum diterapkan karena job dijeda](gambar/19-validasi-penuh.png)

![Validasi penuh lolos setelah sinkron](gambar/19b-validasi-lolos.png)

Job **Snapshot sekali** bisa memvalidasi otomatis setelah selesai (pilihan **Validasi otomatis** di Pengaturan lanjutan). Job **Snapshot + CDC** menghitung jumlah baris otomatis sekali, saat CDC pertama kali sinkron (lag 0) setelah snapshot; menjeda dan melanjutkan job tidak mengulanginya, mengulang snapshot ya. Pilih **Tidak ada** untuk mematikannya. Job **CDC saja** tidak punya snapshot pembanding, jadi validasinya dijalankan manual dari tab ini.

### Sebelum aplikasi dialihkan: tab Siap pindah

Portage menyalin **baris dan kunci utama saja**. Indeks, unik, foreign key, default, check, dan sequence/identity/AUTO_INCREMENT **tidak** dibuat di target. Tanpa itu, aplikasi yang menyimpan data baru tanpa mengisi `id` akan gagal ("null value in column id" atau "Field 'id' doesn't have a default value").

Buka tab **Siap pindah** di halaman job. Isinya skrip SQL untuk database target yang dibuat dari struktur sumber:

1. sequence/identity/AUTO_INCREMENT dimulai setelah `id` terbesar di target;
2. default kolom (teks, angka, waktu sekarang, UUID diterjemahkan ke dialek target);
3. indeks dan unik;
4. check (bila sumber dan target sama jenisnya);
5. foreign key, paling akhir.

Yang tidak bisa diterjemahkan otomatis (ekspresi khusus, check antar-dialek) ditulis sebagai baris `CATATAN`. Portage **tidak menjalankan** skrip ini. Salin dengan tombol di pojok, periksa, lalu jalankan sendiri di target setelah snapshot selesai dan sebelum aplikasi dialihkan. Bila CDC masih berjalan, jalankan bagian sequence lagi tepat sebelum pengalihan, karena `id` terbesar bisa bertambah.

## 9. Job terjadwal

Untuk menyalin ulang secara berkala (misalnya tiap malam), buat job **Snapshot sekali**, centang **Jadwalkan berulang (cron)**, dan isi **Ekspresi cron**. Contoh `0 2 * * *` artinya setiap hari pukul 02.00; tombol contoh di bawah kolom (Setiap jam, Setiap hari 02:00, dan seterusnya) bisa diklik. Di bawahnya tampil lima waktu jalan berikutnya, jadi Anda bisa memastikan jadwalnya benar.

![Job terjadwal](gambar/22-job-jadwal.png)

Job terjadwal juga bisa dijalankan kapan saja dengan **Mulai** atau **Jalankan lagi**. Setelah selesai, validasi otomatis (bawaan: jumlah baris) tercatat di tab **Validasi** dengan tanda "otomatis".

![Validasi otomatis setelah snapshot](gambar/23-validasi-otomatis.png)

Daftar **Job** menampilkan semua job beserta status, mode, dan jadwalnya.

![Daftar job](gambar/24-daftar-job.png)

## 10. Notifikasi

Hanya admin. Buka **Pengaturan → Notifikasi**.

1. Isi **Alamat aplikasi** (alamat Portage yang dibuka pengguna) supaya pesan berisi tautan ke job, lalu **Simpan pengaturan**. Di halaman yang sama ada **Batas lag CDC**.
2. Klik **Kanal baru**, beri nama, pilih jenis (**Telegram**, **Email**, atau **Webhook**), dan isi tujuannya.
3. Centang kejadian yang ingin dikabarkan: **Job gagal**, **Koneksi terputus**, **Lag CDC tinggi**, **Validasi gagal**, **Job selesai**, **Jadwal dilewati**.
4. Klik **Kirim uji**. Bila berhasil muncul "Pesan uji terkirim". Lalu klik **Buat kanal**.

![Kanal notifikasi webhook](gambar/21-kanal-notifikasi.png)

Dalam uji, webhook menerima pesan uji, **Job selesai** dari job terjadwal, dan **Job gagal** dari langkah 11. **Riwayat notifikasi** di bawahnya mencatat setiap kejadian dan status pengirimannya.

> Alamat di jaringan internal (misalnya `127.0.0.1` atau `10.x.x.x`) diblokir secara bawaan demi keamanan. Pesannya menjelaskan cara mengizinkannya bila memang perlu.

## 11. Bila job gagal

Job yang gagal berwarna merah dengan kotak **Job berhenti** berisi penyebabnya. Langkahnya:

**1. Baca kotak merah.** Pesannya menyebut penyebab dan tindakan yang disarankan.

![Job gagal](gambar/25-job-gagal.png)

Dalam uji, tabel `produk` di target sengaja dihapus saat CDC berjalan. Datanya hilang, jadi melanjutkan dari checkpoint tidak cukup. Kotak merah, log, dan notifikasi semuanya menyarankan **Ulangi snapshot**.

**2. Pilih tindakan.**

| Keadaan | Tindakan |
|---|---|
| Penyebabnya sementara dan sudah beres (database sempat mati, jaringan putus, password diganti lalu koneksi diperbarui) | **Lanjutkan**: meneruskan dari checkpoint, tidak ada yang disalin ulang. |
| Pesan meminta **Ulangi snapshot** (tabel target dihapus atau dibuat ulang, posisi log sumber sudah terhapus) | **Ulangi snapshot**: semua tabel disalin ulang, lalu CDC diteruskan. |

**3. Lihat tab Log** untuk urutan kejadian. Saring dengan **Error**, **Peringatan**, **Info**, atau cari kata tertentu. Klik **detail** untuk informasi teknis.

![Log job](gambar/26-log-job.png)

**4. Lihat tab Baris gagal.** Baris yang gagal ditulis disimpan lengkap dengan pesan errornya. Setelah penyebabnya diperbaiki (misalnya tipe kolom target), klik **Coba ulang semua**. Coba ulang membaca keadaan **terbaru** baris itu dari sumber (bukan data lama saat gagal): bila baris sudah dihapus di sumber, baris itu dihapus juga di target. Bila baris itu memang tidak diperlukan, klik **Abaikan semua**.

![Baris gagal](gambar/27-baris-gagal.png)

**Ulangi snapshot** meminta konfirmasi. Tabel yang punya kunci ditulis ulang tanpa dobel; tabel tanpa kunci dikosongkan dulu di target.

![Konfirmasi ulangi snapshot](gambar/28-konfirmasi-ulangi-snapshot.png)

Setelah snapshot ulang selesai, tabel `produk` ada lagi dan job kembali **Idle · sinkron**. Baris gagal yang tersisa dari kejadian tadi sudah tercakup oleh snapshot ulang, jadi bisa diabaikan.

![Job pulih](gambar/29-job-pulih.png)

Bila job gagal lagi dengan pesan yang sama, minta admin memeriksa database sumber atau target. Kotak merah dan log menyebut apa yang perlu diperiksa.

## 12. Menambah pengguna: Operator dan Viewer

Hanya admin. Buka **Pengaturan → Pengguna**, klik **Pengguna baru**, isi nama, email, peran, dan **Password awal**, lalu **Buat pengguna**. Berikan password awal kepada orangnya lewat jalur yang aman.

![Form pengguna baru](gambar/31-form-pengguna.png)

| Peran | Bisa |
|---|---|
| **Admin** | Semua, termasuk mengelola pengguna, notifikasi, dan audit log. |
| **Operator** | Membuat dan menjalankan koneksi, pipeline, dan job. |
| **Viewer** | Hanya melihat; tidak bisa mengubah apa pun. |

Untuk Operator dan Viewer bisa dipilih **cakupan akses**: semua, atau hanya koneksi, pipeline, dan job tertentu.

![Daftar pengguna](gambar/32-daftar-pengguna.png)

Dalam uji, Operator melihat tombol **Jeda**, **Selesaikan CDC**, dan **Batalkan** di halaman job. Viewer melihat halaman yang sama tanpa tombol aksi, dan halaman pipeline tertulis "Hanya lihat".

![Halaman job dilihat Viewer](gambar/35-job-viewer.png)

![Halaman pipeline dilihat Viewer](gambar/36-pipeline-viewer.png)

## 13. Memakai dari HP

Semua halaman bisa dipakai di layar HP. Menu dibuka dengan tombol ☰ di kanan atas. Saat menguji koneksi, hasilnya langsung terlihat di atas form.

<p>
  <img src="gambar/05-tes-koneksi-hp.png" alt="Tes koneksi di HP" width="260">
  <img src="gambar/16-job-hp.png" alt="Halaman job di HP" width="260">
</p>

Membuat pipeline lebih nyaman di layar lebar karena editor pemetaannya padat; memantau, menjeda, dan melanjutkan job nyaman dari HP.

## Konversi SQL dengan AI

Fitur ini membuat draf view, prosedur, fungsi, atau query di dialek database lain dengan Claude (Anthropic). Bawaannya
mati.

**Admin:**

1. Buka Pengaturan → **AI**.
2. Nyalakan sakelar, pilih model (bawaan Claude Opus 5.5), lalu isi kunci API Anthropic.
3. Kunci disimpan terenkripsi dan tidak pernah ditampilkan lagi. Isi kolom hanya untuk mengganti kunci, atau klik
   **Hapus kunci**.

Biaya pemakaian ditagihkan ke akun kunci tersebut.

**Operator**, di halaman koneksi sumber (bukan MongoDB), kartu **Konversi SQL dengan AI**:

1. Pilih dialek target.
2. Klik **Muat view & prosedur**, lalu centang objek yang mau dikonversi (maks. 20). Anda juga bisa menempel query.
3. Klik **Lihat yang akan dikirim**. Teks yang tampil adalah persis yang dikirim: instruksi, definisi SQL, dan skema
   tabel yang dirujuk (nama kolom dan tipe). Isi baris tidak pernah dikirim.
4. Centang persetujuan, lalu klik **Kirim dan buat draf**.

Hasilnya adalah draf dengan catatan per objek tentang bagian yang tidak punya padanan persis. Periksa draf itu dan
jalankan sendiri di target. Portage tidak menjalankannya dan tidak menyimpannya, jadi gunakan **Salin**.

Kalau pilihan atau pengaturan berubah sesudah pratinjau, kiriman ditolak dan Anda diminta meninjau ulang. Setiap
kiriman tercatat di Audit log (jumlah objek, model, token), tanpa isi SQL.

