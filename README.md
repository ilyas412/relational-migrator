# Portage

<img src="public/brand/portage-logo-horizontal.svg" alt="Portage" height="56">

Nama sebelumnya: Universal DB Migrator (nama paket, service, dan database tetap `universal-db-migrator` / `rm-*` agar deploy yang berjalan tidak terganggu).

Tools migrasi data antar database — **PostgreSQL, MySQL, MongoDB, Oracle, dan SQL Server**, ke arah mana pun (bolak-balik). Mirip MongoDB Relational Migrator, tetapi:

- **banyak job berjalan paralel** (antrean dengan prioritas, dependensi antar-job, jadwal cron, dan kuota per koneksi);
- **pipeline dengan processor** ala StreamSets/Talend (filter, kolom turunan, masking, lookup, konversi tipe, dll.) plus pratinjau per tahap;
- **tabel tanpa primary key** didukung lewat lapisan *Row Identity* (unique index, kunci kustom, hash baris, append-only, full refresh);
- **snapshot + CDC** dengan checkpoint: bisa dijeda, dilanjutkan, dan pulih sendiri setelah crash tanpa kehilangan atau menggandakan data;
- validasi hasil (jumlah baris, sampel, penuh), baris gagal (*error records*) yang bisa dicoba ulang, log, metrik per tahap, multi-user dengan peran.

Status Fase 2:
- **selesai (di `main`):** notifikasi (Telegram, email, webhook), jadwal cron, cakupan akses per pengguna, konektor Oracle (snapshot + CDC LogMiner, lihat [Oracle](#oracle)), konektor SQL Server (snapshot SNAPSHOT isolation + CDC bawaan SQL Server, lihat [SQL Server](#sql-server) dan `laporan/sqlserver/LAPORAN.md`), serta perbaikan dari uji matriks, ketahanan, stres, dan hak akses di VM;

Laporan uji ada di folder `laporan/` (lihat [Laporan uji](#laporan-uji)).

## Database yang didukung

Semua 25 arah sumber → target lolos penuh uji matriks (snapshot, validasi snapshot, CDC, validasi CDC, jeda/lanjut, tanpa sisa) pada commit `main` yang tertulis di tiap sel. Versi yang diuji: PostgreSQL 16, MySQL 8, MongoDB (replica set), Oracle Free 23ai (juga 21c, lihat `laporan/oracle`), SQL Server 2022 Developer (juga 2019, lihat `laporan/sqlserver-2019` bila cabangnya sudah digabung). Rincian dan cara mengulang: `laporan/regresi/LAPORAN.md`.

| Sumber ↓ / Target → | PostgreSQL | MySQL | MongoDB | Oracle | SQL Server |
|---|---|---|---|---|---|
| **PostgreSQL** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |
| **MySQL** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |
| **MongoDB** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |
| **Oracle** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |
| **SQL Server** | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` | ✅ 2026-12-21 `6d73947` |

---

## Isi folder

| Folder | Isi |
| --- | --- |
| `app/`, `components/`, `lib/` | Antarmuka web (Next.js 16, React 19, Tailwind v4, tombol dens-ui) |
| `server/` | API + worker (Node.js/TypeScript, Fastify) — semua logika migrasi ada di sini |
| `server/src/db/migrations/` | Skema database metadata (diterapkan otomatis saat server start) |
| `server/test/` | Tes unit dan tes integrasi end-to-end |
| `scripts/dev-all.mjs` | Menjalankan API + web sekaligus |
| `deploy/` | Unit systemd `rm-api.service` dan `rm-web.service` untuk server Linux |

```
Browser ──► Next.js :3000 ──(/api/* diteruskan)──► API + worker :4000 ──► PostgreSQL metadata
                                                        │
                                                        └──► database sumber & target (PG / MySQL / MongoDB / Oracle / SQL Server)
```

---

## Menjalankan di Mac (tanpa Docker)

### 1. Pasang Node.js dan PostgreSQL (sekali saja)

```bash
# Homebrew: https://brew.sh
brew install node@22 postgresql@16
brew services start postgresql@16

# kalau perintah node / psql belum dikenal, tambahkan ke PATH (Apple Silicon):
echo 'export PATH="/opt/homebrew/opt/node@22/bin:/opt/homebrew/opt/postgresql@16/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc
```

PostgreSQL ini dipakai untuk **metadata** aplikasi (pengguna, koneksi, pipeline, job, checkpoint). Database yang dimigrasi bisa berada di mana saja.

### 2. Buat database metadata

```bash
createdb universal_migrator
```

### 3. Pasang dependensi dan atur konfigurasi

```bash
cd /path/ke/RelationalMigrator
npm run setup                       # = npm install && npm install --prefix server
cp server/.env.example server/.env
```

Buka `server/.env` dan periksa:

- `DATABASE_URL=postgres://localhost:5432/universal_migrator` — dengan Homebrew, user default adalah user macOS Anda tanpa password, jadi biasanya sudah benar.
- `RM_SECRET_KEY=` — isi dengan hasil `openssl rand -base64 32`. Kunci ini mengenkripsi password koneksi. **Simpan baik-baik**; kalau hilang, password koneksi tersimpan harus diisi ulang. (Jika dibiarkan kosong, kunci dibuat otomatis di `server/.data/secret.key`.)

### 4. Jalankan

```bash
npm run dev:all
```

Buka **http://localhost:3000**. (Mode dev Next.js hanya melayani `localhost`; jika UI dibuka lewat IP/hostname lain — mis. port 3000 dibuka di firewall — tambahkan hostname itu ke `allowedDevOrigins` di `next.config.ts`, atau pakai tunnel SSH `ssh -L 3000:localhost:3000 …`, atau mode produksi.) Saat pertama kali, Anda diminta membuat **akun admin**. Tabel metadata dibuat otomatis.

Menjalankan terpisah juga bisa: `npm run dev:api` (API di :4000) dan `npm run dev` (web di :3000).

### Mode produksi

```bash
npm run build:all
npm run start:api      # terminal 1 — API + worker
npm start              # terminal 2 — web di :3000
```

Kapasitas bisa ditambah dengan menjalankan beberapa proses API/worker (beri `WORKER_ID` berbeda, `DATABASE_URL` sama). Job yang worker-nya mati diambil alih worker lain dari checkpoint terakhir.

---

## Panduan pengguna

Cara memakai Portage dari layar, langkah demi langkah dengan gambar: akun admin pertama, koneksi, pipeline dengan masking dan filter, job Snapshot + CDC, arti status dan lag, jeda/lanjut, validasi, jadwal, notifikasi, apa yang dilakukan bila job gagal, serta pengguna Operator dan Viewer: **[docs/PANDUAN-PENGGUNA.md](docs/PANDUAN-PENGGUNA.md)**.

## Pemasangan

Panduan lengkap memasang Portage dari nol di server sendiri (prasyarat, `.env` per variabel, build, systemd, Nginx + TLS, admin pertama, cadangan dan pemulihan, peningkatan versi, pemecahan masalah): **[docs/PEMASANGAN.md](docs/PEMASANGAN.md)**. Panduan itu diuji dengan memasang ulang dari clone baru ke database metadata kosong, lalu mencadangkan, menghapus database, dan memulihkannya.

Cadangan: `deploy/cadangkan.sh` (database metadata + `server/.env`, folder bertanggal, simpan N terakhir) dengan timer harian `deploy/rm-cadangan.timer`; pemulihan: `deploy/pulihkan.sh`.

## Deploy di server Linux (systemd)

Contoh untuk RHEL/Rocky 9 dengan user `dev`, kode di `/home/dev/rm`. Unit systemd ada di folder `deploy/`.

**1. Build**

```bash
cd /home/dev/rm
npm run setup          # sekali, atau setelah dependensi berubah
npm run build:all      # .next/ (web) dan server/dist/ (API + worker)
```

**2. Konfigurasi** — `server/.env` (chmod 600): `DATABASE_URL` ke `universal_migrator`, `HOST=127.0.0.1`, `PORT=4000`, dan `RM_SECRET_KEY`. Password database metadata sebaiknya di `~/.pgpass` (chmod 600), bukan di `.env`.
**`RM_SECRET_KEY` harus tetap**: simpan salinannya di tempat aman (mis. `~/rahasia.txt`, chmod 600). Tanpa kunci yang sama, password koneksi yang tersimpan tidak bisa dibuka lagi dan harus diisi ulang.

**3. Pasang service**

Port 3000/4000 harus bebas. Jika aplikasi sebelumnya dijalankan manual (`npm run dev:all`, `npm start`, `node dist/index.js`), hentikan dulu lewat PID-nya, **jangan dengan `pkill -f "<pola>"`**: polanya juga cocok dengan baris perintah shell yang menjalankan `pkill` itu sendiri, sehingga shell ikut terbunuh dan perintah berikutnya (mis. `sudo cp`) tidak pernah jalan.

```bash
ss -ltnp | grep -E ':(3000|4000) '     # PID pemakai port (user yang sama)
kill <PID>                             # per PID; tunggu sampai port bebas
```

```bash
sudo cp deploy/rm-api.service deploy/rm-web.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rm-api rm-web
systemctl status rm-api rm-web
```

- `rm-api`: API + worker, listen di `127.0.0.1:4000` (dari `server/.env`), `Restart=always`. `WORKER_ID` dibuat tetap supaya setelah crash/restart job langsung diambil kembali dari checkpoint.
- `rm-web`: Next.js `next start` di `0.0.0.0:3000`, meneruskan `/api/*` ke `127.0.0.1:4000`.

**4. Firewall**

Keputusan untuk VM uji ini (192.168.0.62, November 2026): **firewalld dibiarkan mati dan tidak diubah.** VM ini juga menjalankan mongod Ops Manager (port 28018, 29019) beserta agennya; menyalakan firewalld berisiko memutus layanan itu. Port 4000 (API), 5432 (PostgreSQL), dan 3306 (MySQL) hanya listen di `127.0.0.1`, jadi tidak terjangkau dari jaringan; yang terbuka hanya port 3000 (UI, dilindungi login aplikasi). Ini cukup untuk VM di LAN. Bila VM ini kelak bisa dijangkau dari luar jaringan lokal, atur firewall bersama pengelola Ops Manager.

Untuk server lain yang memakai firewalld, buka port 3000 hanya untuk jaringan lokal:

```bash
sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="192.168.0.0/24" port port="3000" protocol="tcp" accept'
sudo firewall-cmd --reload
```

Jika firewalld belum aktif, **jangan langsung `systemctl enable --now firewalld`** di server yang juga menjalankan layanan lain (mis. mongod di port lain): zona default akan memblokir port-port mereka. Tambahkan dulu aturan untuk port layanan itu (mis. `--permanent --add-port=28018/tcp`, `--add-service=ssh`), baru aktifkan.

**Log**

```bash
journalctl -u rm-api -f        # API + worker (JSON per baris)
journalctl -u rm-web -f
```

User biasa butuh grup `systemd-journal` untuk membaca journal sistem: `sudo usermod -aG systemd-journal dev` (berlaku setelah login ulang; sebelumnya pakai `sudo journalctl …`).

Log per job juga ada di UI (tab **Log** di detail job).

**Update kode**

```bash
cd /home/dev/rm
# ambil kode baru (git pull / salin berkas), lalu:
npm run setup
npm run build:all
sudo systemctl restart rm-api rm-web
```

Migrasi skema metadata dijalankan otomatis saat `rm-api` start. Job yang sedang berjalan dihentikan dengan rapi dan dilanjutkan dari checkpoint setelah restart.

**Backup harian** — untuk pemasangan baru pakai `deploy/cadangkan.sh` + `deploy/rm-cadangan.timer` (lihat [docs/PEMASANGAN.md](docs/PEMASANGAN.md#11-cadangan-dan-pemulihan)); skrip itu juga menyalin `server/.env` (berisi `RM_SECRET_KEY`). Di VM uji saat ini masih berjalan `~/bin/rm-backup.sh` menjalankan `pg_dump -Fc` database `universal_migrator` ke `~/backup/universal_migrator-YYYYmmdd-HHMMSS.dump`, memeriksa hasilnya dengan `pg_restore --list`, dan menyimpan 7 hari terakhir. Dijadwalkan di crontab user `dev`:

```
30 2 * * * $HOME/bin/rm-backup.sh >> $HOME/backup/backup.log 2>&1
```

**Restore backup**

```bash
sudo systemctl stop rm-api                       # hentikan worker dulu
pg_restore --list ~/backup/universal_migrator-….dump | head   # cek isinya
pg_restore -h 127.0.0.1 -U rm -d universal_migrator --clean --if-exists ~/backup/universal_migrator-….dump
sudo systemctl start rm-api
```

Setelah restore, checkpoint CDC kembali ke saat backup dibuat: job melanjutkan dari posisi itu. Perubahan sumber yang sudah diterapkan setelah backup akan diterapkan ulang (upsert, tidak dobel untuk tabel berkunci). Slot PostgreSQL/posisi binlog/resume token harus masih tersedia di sumber; jika tidak, pilih **Ulangi snapshot**.

---

## Menyiapkan database sumber untuk CDC

Snapshot saja cukup dengan hak `SELECT`. Untuk **CDC** (mengikuti perubahan terus-menerus):

**PostgreSQL** (10+)

```sql
ALTER SYSTEM SET wal_level = logical;              -- lalu restart PostgreSQL
ALTER ROLE nama_user WITH REPLICATION;
-- tabel tanpa primary key:
ALTER TABLE skema.tabel REPLICA IDENTITY FULL;
```

Tools membuat replication slot (`rm_slot_…`) dan publication (`rm_pub_…`) per job, dan menghapusnya saat job dibatalkan, diselesaikan, atau dihapus. Slot yang tertinggal membuat WAL menumpuk — cek dengan `SELECT * FROM pg_replication_slots`.

Tabel berpartisi: publication buatan tools memakai `publish_via_partition_root` (PostgreSQL 13+), jadi perubahan semua partisi, partisi baru, dan `ATTACH`/`DETACH PARTITION` ikut direplikasi. Publication manual tanpa opsi itu tetap jalan (perubahan partisi dipetakan ke tabel induknya), tetapi prasyarat menyarankan `ALTER PUBLICATION … SET (publish_via_partition_root = true)`. `TRUNCATE` atau `DROP` **satu partisi** tidak direplikasi: job memberi peringatan, lalu ulangi snapshot tabel itu.

**MySQL** (5.7/8.x)

```ini
# my.cnf
[mysqld]
server-id        = 1
log_bin          = mysql-bin
binlog_format    = ROW
binlog_row_image = FULL
```

```sql
GRANT SELECT, RELOAD, LOCK TABLES, REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO 'nama_user'@'%';
```

**Foreign key `ON DELETE/UPDATE CASCADE` dan `SET NULL` di MySQL:** MySQL tidak menulis perubahan berantai ini ke binlog; yang tercatat hanya perubahan tabel induk. Tools menerapkannya sendiri di target (juga berantai sampai cucu, dan di dalam transaksi yang sama) bila tabel induk **dan** anak sama-sama ada di pipeline dan kolom kunci serta kolom FK tabel anak dipetakan apa adanya (tanpa prosesor yang mengubahnya). Bila tidak (misalnya tabel induk tidak dipilih, atau `SET DEFAULT`), baris anak di target **tidak ikut berubah**: prasyarat, pembuatan job, dan log job memberi peringatan. Butuh `binlog_row_image = FULL`.

**MySQL sebagai target:** kolom kunci teks dibuat dengan kolasi `utf8mb4_0900_bin` (MySQL 5.7: `utf8mb4_bin`), jadi kunci yang hanya beda huruf besar/kecil, aksen, atau spasi di akhir tidak saling menimpa. Tabel target yang sudah ada dengan kolasi lain pada kolom kunci diperingatkan di rencana, saat job dibuat, dan di log job.

**Kolom spasial MySQL** (`POINT`, `GEOMETRY`, `POLYGON`, …) disalin sebagai teks EWKT, misalnya `SRID=4326;POINT(106.8 -6.2)` (koordinat urutan simpan: bujur lintang; SRID 0 tanpa awalan). Kolom target bertipe teks; ubah ke tipe spasial di target bila diperlukan (`ST_GeomFromText` di MySQL, `ST_GeomFromEWKT` di PostGIS). Oracle `SDO_GEOMETRY` dan SQL Server `geometry`/`geography` disalin sebagai WKT tanpa SRID.

**MongoDB** (4.0+) — change streams hanya tersedia di **replica set** atau sharded cluster. Untuk lokal:

```bash
brew tap mongodb/brew && brew install mongodb-community
mongod --replSet rs0 --dbpath ~/data/mongo --port 27017
mongosh --eval 'rs.initiate()'
```

Di form koneksi MongoDB isi *Replica set* = `rs0` (atau pakai connection string `mongodb+srv://…` untuk Atlas).

**Oracle** (19c ke atas; diuji di Oracle Free 23ai dan Oracle XE 21c; 19c dan RAC belum diuji, kode tidak memakai fitur khusus 21c/23ai; pada RAC, CDC membaca thread redo semua instance dengan jeda jendela 3,5 dtk) — lihat [Oracle](#oracle) untuk persiapan lengkap DBA.

**SQL Server** (2019 ke atas; diuji di SQL Server 2022 dan 2019 Developer di Linux, serta 2022 Express untuk snapshot saja) — CDC bawaan SQL Server (`sp_cdc_enable_db` / `sp_cdc_enable_table`, SQL Server Agent berjalan). Edisi produksi harus mendukung CDC: Standard atau Enterprise (bukan Express; Developer hanya untuk uji). Lihat [SQL Server](#sql-server) untuk persiapan lengkap DBA.

Halaman **Koneksi → Skema → Prasyarat CDC** dan tombol **Cek rencana** di pipeline memeriksa semua ini dan menampilkan perintah perbaikannya.

---

## Oracle

Konektor Oracle memakai driver `oracledb` mode *thin* (tanpa Oracle Client). Di form koneksi:
- **Service name** = service PDB tempat tabel berada (mis. `FREEPDB1`, `ORCLPDB1`); untuk database non-CDB isi service database;
- **Service CDB (untuk CDC)** = service `CDB$ROOT` (mis. `FREE`, `ORCLCDB`); kosongkan bila database bukan CDB;
- **Schema yang dibaca** (opsional) = daftar schema; kosong = semua schema bukan bawaan Oracle;
- TLS: kedua mode TLS memakai TCPS (port listener TCPS, biasanya 2484). Driver Oracle **selalu** memeriksa sertifikat server terhadap CA tepercaya; *Wajib TLS* hanya melewati pemeriksaan nama host, sedangkan *verifikasi* juga mewajibkan nama host sama dengan nama di sertifikat. Sertifikat dari CA internal atau self-signed: pasang CA itu di server aplikasi lewat `Environment=NODE_EXTRA_CA_CERTS=/path/ca.pem` pada layanan `rm-api` (`sudo systemctl edit rm-api`), lalu restart. Tanpa itu, uji koneksi menampilkan pesan yang menjelaskan hal ini.

### Persiapan DBA

Snapshot saja (sumber) cukup user dengan `CREATE SESSION` dan `SELECT` pada tabelnya; untuk target, pemilik schema dengan `CREATE SESSION`, `CREATE TABLE`, dan kuota tablespace.

CDC memakai **LogMiner** (paket bawaan, tanpa lisensi GoldenGate). Jalankan sebagai SYSDBA di `CDB$ROOT`:

```sql
-- 1. ARCHIVELOG (butuh restart instance)
SHUTDOWN IMMEDIATE;
STARTUP MOUNT;
ALTER DATABASE ARCHIVELOG;
ALTER DATABASE OPEN;
ALTER PLUGGABLE DATABASE ALL OPEN;

-- 2. supplemental logging minimal (database) ...
ALTER DATABASE ADD SUPPLEMENTAL LOG DATA;

-- 3. user umum untuk CDC (nama boleh lain, berawalan C##)
CREATE USER C##RM_CDC IDENTIFIED BY "..." CONTAINER=ALL;
GRANT CREATE SESSION, SET CONTAINER, LOGMINING, SELECT ANY TRANSACTION, SELECT_CATALOG_ROLE TO C##RM_CDC CONTAINER=ALL;
GRANT EXECUTE ON SYS.DBMS_LOGMNR TO C##RM_CDC CONTAINER=ALL;
GRANT SELECT ON SYS.V_$DATABASE TO C##RM_CDC CONTAINER=ALL;      -- juga V_$LOG, V_$LOGFILE, V_$ARCHIVED_LOG,
                                                                 -- V_$LOGMNR_CONTENTS, V_$LOGMNR_LOGS, V_$CONTAINERS
ALTER USER C##RM_CDC QUOTA 10M ON USERS CONTAINER=ALL;
CREATE TABLE C##RM_CDC.RM_FLUSH (ID NUMBER PRIMARY KEY, SCN NUMBER);
INSERT INTO C##RM_CDC.RM_FLUSH VALUES (1, 0); COMMIT;

-- 4. di PDB: baca tabel (juga AS OF SCN)
ALTER SESSION SET CONTAINER = ORCLPDB1;
GRANT SELECT ANY TABLE, FLASHBACK ANY TABLE TO C##RM_CDC;        -- atau SELECT + FLASHBACK per tabel

-- 5. per tabel yang direplikasi: kolom kunci ikut tercatat di redo
ALTER TABLE APP.ORDERS ADD SUPPLEMENTAL LOG DATA (PRIMARY KEY) COLUMNS;
ALTER TABLE APP.LOGS   ADD SUPPLEMENTAL LOG DATA (ALL) COLUMNS;  -- tabel tanpa primary key
```

Aplikasi **tidak pernah** mengubah supplemental logging, ARCHIVELOG, atau grant sendiri: halaman **Prasyarat CDC** memeriksa semuanya dan menampilkan perintah perbaikan di atas untuk DBA. Tabel `RM_FLUSH` dipakai CDC untuk memaksa redo terbaru ditulis sebelum tiap putaran LogMiner (tanpanya CDC menunggu ±3,5 detik lebih lama). Archived log dihapus oleh kebijakan RMAN/DBA: simpan cukup lama untuk menutup masa jeda job terlama (bila archive yang dibutuhkan sudah hilang, job berhenti dengan pesan yang menyarankan *Ulangi snapshot*). Untuk VM uji, `server/scripts/oracle-uji.sh` memasang semua ini di Oracle Free (podman).

### Cara kerja CDC

- *prepare*: SCN sekarang dicatat; snapshot membaca `AS OF SCN` itu (konsisten, tanpa lock).
- Tiap putaran: sesi LogMiner per rentang SCN di `CDB$ROOT` (`DICT_FROM_ONLINE_CATALOG`, log online/arsip ditambahkan manual), disaring ke PDB dan tabel job; record dikumpulkan per transaksi (XID) dan diterapkan saat COMMIT, rollback dibuang.
- Baris yang berubah dibaca ulang `AS OF` SCN commit (nilai LOB lengkap, tanpa mem-parsing LOB dari redo). Perubahan kunci menjadi hapus kunci lama + tulis baris baru.
- Posisi = SCN awal penambangan + SCN commit terakhir + XID yang sudah diterapkan pada SCN itu, sehingga lanjut setelah jeda/restart tanpa ganda dan tanpa celah.
- `TRUNCATE` diteruskan ke target; DDL lain (kolom baru, tipe diperlebar) mengikuti aturan evolusi skema yang sama dengan PostgreSQL/MySQL. Redo yang lebih tua dari definisi tabel sekarang (ditulis LogMiner sebagai `"COL n" = HEXTORAW(…)`) didekode per posisi kolom.
- Sesi LogMiner hanya hidup selama satu putaran; jeda, restart `rm-api`, dan *Selesaikan CDC* tidak meninggalkan sesi.

### Pemetaan tipe

| Oracle (sumber) | Kanonik | Oracle (target) dari kanonik |
| --- | --- | --- |
| `NUMBER(p,0)` p ≤ 4 / ≤ 9 / ≤ 18 | int16 / int32 / int64 | `NUMBER(5)` / `NUMBER(10)` / `NUMBER(19)` |
| `NUMBER(p,s)`, `NUMBER`, `FLOAT` | decimal (teks persis) | `NUMBER(p,s)` atau `NUMBER` |
| `BINARY_FLOAT` / `BINARY_DOUBLE` | float32 / float64 | `BINARY_FLOAT` / `BINARY_DOUBLE` |
| `VARCHAR2`, `NVARCHAR2`, `CHAR`, `NCHAR` | string(n) | `VARCHAR2(n CHAR)` (n ≤ 4000), lebih panjang → `CLOB` |
| `CLOB`, `NCLOB`, `LONG`, `XMLTYPE` | text | `CLOB` |
| `BLOB`, `RAW`, `LONG RAW` | binary | `BLOB` (`RAW(2000)` bila kunci) |
| `DATE` | timestamp (detik) | `DATE` |
| `TIMESTAMP(p)` | timestamp | `TIMESTAMP(p)` |
| `TIMESTAMP WITH (LOCAL) TIME ZONE` | timestamptz (UTC) | `TIMESTAMP(p) WITH TIME ZONE` |
| `INTERVAL …`, `ROWID` | string | `VARCHAR2` |
| `JSON` (21c+) | json | `CLOB CHECK (… IS JSON)` (jalan di 19c) |
| `BOOLEAN` (23ai) | boolean | `NUMBER(1) CHECK (… IN (0,1))` (jalan di 19c) |
| — (date, time, uuid, objectid dari sumber lain) | | `DATE`, `VARCHAR2(15)`, `VARCHAR2(36)`, `VARCHAR2(24)` |

Nama dari sumber lain diubah ke HURUF BESAR saat target Oracle (dan ke huruf kecil saat sumber Oracle ke PostgreSQL/MySQL/MongoDB), bila namanya identifier sederhana; nama lain dikutip apa adanya. Batas identifier 128 karakter; daftar `IN` dipecah per 1.000.

### Batasan Oracle

- Oracle menyimpan `''` sebagai `NULL`. Ke target Oracle, kolom teks bukan-kunci dibuat `NULL`-able; validasi menganggap `''` = `NULL` bila Oracle salah satu sisinya. String kosong di kolom kunci tidak bisa disimpan (baris masuk daftar *Baris gagal*).
- Oracle sebelum 23ai tidak punya `BOOLEAN`: kolom `NUMBER(1)` sumber direplikasi sebagai bilangan (0/1), bukan boolean.
- Nilai LOB > 4.000 byte (CLOB) / > 2.000 byte (BLOB) ditulis lewat LOB sementara: ±70 baris/detik per pembaca, jauh lebih lambat dari baris biasa.
- `ALTER TABLE … MOVE`/`SHRINK` sumber saat CDC tertinggal: ROWID lama tidak berlaku, baris yang berubah sebelum MOVE dibaca dari keadaan sekarang (lihat `laporan/oracle/`).
- Redo posisional (redo yang lebih tua dari DDL terakhir) didekode tepat bila kolom hanya ditambahkan. Setelah `DROP COLUMN` posisi bergeser: karena isi baris selalu dibaca ulang dari tabel, yang terdampak hanya kunci lama dari redo (kunci yang letaknya setelah kolom yang dihapus, dan tabel tanpa kunci).
- Tabel indeks (IOT), tabel bersarang, dan tipe objek tidak didukung untuk CDC (Prasyarat CDC menandainya).

---

## SQL Server

Konektor SQL Server memakai driver `mssql` (tedious, JavaScript murni, tanpa ODBC). Di form koneksi:

- **Host** = nama server; instance bernama ditulis `server\INSTANCE` (port dicari lewat SQL Server Browser, kolom port diabaikan). Instance bernama belum diuji di VM.
- **Database** = satu database per koneksi; **Schema yang dibaca** (opsional, mis. `dbo, sales`) membatasi tabel yang ditampilkan.
- TLS: *Tidak pakai TLS* (`encrypt=false`), *Wajib TLS* (terenkripsi, sertifikat server dipercaya tanpa diperiksa — cocok untuk sertifikat self-signed bawaan SQL Server), *verifikasi* (terenkripsi dan sertifikat harus sah untuk nama host; CA internal dipasang lewat `NODE_EXTRA_CA_CERTS` di layanan `rm-api`).

### Persiapan DBA

Edisi: CDC butuh SQL Server Agent, jadi **Express tidak bisa** dipakai sebagai sumber CDC (snapshot saja tetap bisa). Untuk sumber Express, halaman Prasyarat CDC dan pembuatan job CDC (mode *Snapshot + CDC* atau *CDC saja*) langsung menolak dengan pesan "CDC butuh SQL Server Agent (Standard/Enterprise)"; job *Snapshot saja* berjalan biasa. Di Linux, Agent diaktifkan dengan `MSSQL_AGENT_ENABLED=true` atau `mssql-conf set sqlagent.enabled true`.

```sql
-- 1. sekali per database (sysadmin): CDC dan snapshot isolation untuk snapshot konsisten tanpa mengunci tabel
USE nama_db;
EXEC sys.sp_cdc_enable_db;
ALTER DATABASE nama_db SET ALLOW_SNAPSHOT_ISOLATION ON;

-- 2. per tabel yang direplikasi (db_owner); @supports_net_changes tidak dibutuhkan
EXEC sys.sp_cdc_enable_table @source_schema = N'dbo', @source_name = N'pelanggan', @role_name = NULL;

-- 3. login pembaca CDC dengan hak minimum (aplikasi tidak pernah menulis ke sumber)
CREATE LOGIN rm_cdc WITH PASSWORD = '…';
CREATE USER rm_cdc FOR LOGIN rm_cdc;
ALTER ROLE db_datareader ADD MEMBER rm_cdc;       -- membaca tabel (snapshot)
GRANT SELECT ON SCHEMA::cdc TO rm_cdc;            -- tabel cdc.*_CT, fungsi fn_cdc_get_all_changes_*, lsn_time_mapping
GRANT VIEW DATABASE STATE TO rm_cdc;              -- status job capture (sys.dm_cdc_log_scan_sessions)
GRANT VIEW DEFINITION TO rm_cdc;                  -- kolom computed, indeks, foreign key

-- 4. login target (database tujuan): membuat tabel, MERGE, IDENTITY_INSERT
CREATE USER rm_app FOR LOGIN rm_app;
ALTER ROLE db_owner ADD MEMBER rm_app;            -- atau db_ddladmin + db_datawriter + db_datareader + ALTER pada tabel ber-IDENTITY

-- retensi perubahan (default 3 hari = 4320 menit): harus lebih lama dari jeda job terlama
EXEC sys.sp_cdc_change_job @job_type = N'cleanup', @retention = 4320;
```

**Nilai besar di tabel ber-CDC:** SQL Server membatasi nilai LOB yang boleh ditulis ke tabel ber-CDC (`max text repl size`, bawaan 65.536 byte). Tanpa diubah, aplikasi sumber gagal menulis nilai `nvarchar(max)`/`varbinary(max)`/`xml` yang lebih besar. Ubah sebagai sysadmin sebelum mengaktifkan CDC: `EXEC sp_configure 'max text repl size', -1; RECONFIGURE;` (halaman Prasyarat CDC memberi peringatan).

Aplikasi **tidak pernah** mengaktifkan CDC, snapshot isolation, atau grant sendiri: halaman **Prasyarat CDC** memeriksa semuanya (edisi dan versi, snapshot isolation, CDC database, CDC per tabel, kolom yang belum ditangkap, job capture berjalan, retensi, hak `VIEW DATABASE STATE`) dan menampilkan perintah di atas untuk DBA. Untuk VM uji, `server/scripts/sqlserver-uji.sh` memasang SQL Server 2022 Developer di podman dan menyiapkan semua ini; `SQLSERVER_VERSI=2019` dan `SQLSERVER_EDISI=Express` memasang varian lain (container sendiri, port 1433 yang sama, hanya satu yang boleh hidup). Hasil uji 2019 dan Express: `laporan/sqlserver-2019/LAPORAN.md`.

**Mengubah struktur tabel sumber** (prosedur DBA):

- `ADD COLUMN`: capture instance yang ada tidak menangkap kolom baru. Buat capture instance kedua (`EXEC sys.sp_cdc_enable_table … @capture_instance = N'dbo_pelanggan_v2'`) segera setelah `ALTER TABLE`; job membaca instance baru mulai dari awalnya dan menambahkan kolom itu ke target. Nilai yang ditulis ke kolom baru sebelum instance kedua dibuat tidak tertangkap (validasi penuh menemukannya; sentuh ulang barisnya atau ulangi snapshot). Hapus instance lama (`sp_cdc_disable_table … @capture_instance = N'dbo_pelanggan'`) hanya setelah job melewati awal instance baru; bila terlalu cepat, job berhenti dengan pesan jelas (bukan kehilangan perubahan diam-diam).
- `DROP COLUMN`: diizinkan; kolom tidak dikirim lagi dan nilai lama di target dibiarkan.
- `ALTER COLUMN` (melebar, mis. `int` → `bigint`, `nvarchar(100)` → `nvarchar(400)`): diizinkan; target diperlebar otomatis.
- Ganti nama kolom: **ditolak SQL Server** untuk tabel ber-CDC (Msg 4928). Ganti nama tabel (`sp_rename`) diizinkan: capture instance tetap sama, jadi job terus membaca perubahannya ke tabel target lama dan mencatat nama barunya di log; ubah pipeline ke nama baru sebelum snapshot ulang atau validasi.
- `DROP TABLE` tabel sumber: capture instance-nya ikut terhapus; job mencatatnya di log dan tabel lain tetap berjalan.
- `TRUNCATE TABLE`: **ditolak SQL Server** untuk tabel ber-CDC (Msg 4711); pakai `DELETE` (tercatat di CDC).

### Cara kerja CDC

- Snapshot dibaca dalam transaksi `SNAPSHOT` (bukan kunci baca). Titik sambung ke CDC diambil dengan kunci tabel bersama yang sangat singkat (`TABLOCK, HOLDLOCK`, menunggu maks 5 dtk): saat kunci dipegang tidak ada transaksi tulis yang terbuka di tabel itu, jadi waktu commit di tengah kunci memisahkan tepat apa yang sudah ada di snapshot dan apa yang dibaca CDC. Bila kunci tidak didapat dalam 3 percobaan, tabel ber-kunci memakai titik 1 detik lebih awal (perubahan 1 detik itu diterapkan ulang, aman karena idempotent); tabel tanpa kunci gagal dengan pesan jelas.
- CDC membaca `cdc.fn_cdc_get_all_changes_<instance>(…, 'all update old')` per jendela LSN (maks 2.000 transaksi), menggabungkan tabel menurut LSN dan urutan di dalam transaksi. Posisi = LSN commit; lag dihitung dari `cdc.lsn_time_mapping`.
- Perubahan kunci primer tampil sebagai hapus + sisip; kolom `(max)`/LOB yang tidak diubah oleh `UPDATE` bernilai `NULL` di tabel perubahan, jadi dikirim sebagai "tidak berubah" (nilai target tetap).
- *Idle* hanya bila job capture sudah membaca log sampai ujung (sesi scan log kosong < 15 dtk). Job capture yang berhenti (> 60 dtk tanpa sesi scan) ditandai di log job, dan lag terus naik.
- Bila job cleanup CDC sudah menghapus perubahan sejak checkpoint (job dijeda lebih lama dari retensi), job berhenti dengan pesan yang menyarankan *Ulangi snapshot*.
- Tidak ada objek yang dibuat aplikasi di sumber (tanpa slot atau tabel bantu): *Selesaikan CDC* hanya menutup sesi.

### Pemetaan tipe

| SQL Server (sumber) | Kanonik | SQL Server (target) dari kanonik |
| --- | --- | --- |
| `tinyint` (0–255), `smallint` | int16 | `smallint` |
| `int` / `bigint` | int32 / int64 | `int` / `bigint` |
| `bit` | boolean | `bit` |
| `decimal(p,s)`, `numeric(p,s)` | decimal(p,s) | `decimal(p,s)` (p > 38 dipotong ke 38; tanpa presisi → `decimal(38,10)` + peringatan) |
| `money` / `smallmoney` | decimal(19,4) / decimal(10,4) | `decimal(…)` |
| `real`, `float(≤24)` / `float` | float32 / float64 | `real` / `float` (NaN/Infinity → Baris gagal) |
| `char/varchar(n)`, `nchar/nvarchar(n)` | string(n) | `nvarchar(2n)` (`nvarchar` menghitung unit UTF-16, emoji butuh dua; n > 2.000 → `nvarchar(max)`; kunci maks `nvarchar(450)`) |
| `varchar/nvarchar(max)`, `text`, `ntext`, `xml` | text | `nvarchar(max)` |
| `date` / `time(n)` | date / time | `date` / `time(n)` |
| `datetime` (1/300 dtk) / `smalldatetime` | timestamp(3) / timestamp(0) | `datetime2(p)` |
| `datetime2(n)` | timestamp(n) | `datetime2(n)` |
| `datetimeoffset(n)` | timestamptz (disimpan UTC) | `datetimeoffset(n)` |
| `uniqueidentifier` | uuid (huruf kecil) | `uniqueidentifier` |
| `binary/varbinary(n|max)`, `image`, `rowversion` | binary | `varbinary(max)` (kunci `varbinary(900)`) |
| `json` (SQL Server 2025) | json | `nvarchar(max)` |
| JSON/dokumen dari sumber lain | json | `nvarchar(max)` berisi teks JSON |
| `sql_variant` | string (nilai sebagai teks; tipe per nilai hilang) | — |
| `geography`, `geometry` | text (WKT lewat `STAsText()`, SRID hilang) | — |
| `hierarchyid` | string (`/1/2/`) | — |

- Kolom **computed** tidak dibaca ke target (Prasyarat menyebutnya); kolom `rowversion`/computed di tabel target dilewati saat menulis.
- Kolom **IDENTITY** di target: baris ditulis dengan `SET IDENTITY_INSERT … ON` agar nilai kunci sumber tetap.
- Penulisan target memakai `MERGE … WITH (HOLDLOCK)` per batch; satu perintah maks 2.100 parameter dan 1.000 baris (`VALUES`), jadi batch dipecah otomatis. Baris yang ditolak masuk daftar *Baris gagal* satu per satu.
- Nama dikutip `[…]`; batas identifier 128 karakter. Kolom kunci dan unique bertipe teks di target memakai collation `Latin1_General_100_BIN2` (peka huruf besar/kecil, seperti PostgreSQL/MySQL `utf8mb4_bin`), supaya `'Aa'` dan `'aA'` tidak bentrok.
- `''` (string kosong) tetap bukan `NULL` (berbeda dengan Oracle; ke/dari Oracle berlaku aturan Oracle).

### Batasan SQL Server

- Edisi Express tidak punya SQL Server Agent: tidak bisa menjadi sumber CDC.
- Ganti nama kolom dan `TRUNCATE` ditolak SQL Server untuk tabel ber-CDC (lihat prosedur DBA di atas); `ADD COLUMN` butuh capture instance kedua (maks 2 instance per tabel).
- `UPDATE` yang tidak mengubah nilai (`SET a = a`) tidak dicatat SQL Server, jadi tidak sampai ke target.
- `sql_variant`, `geography`/`geometry`, dan `hierarchyid` dibaca sebagai teks (tipe per nilai / SRID hilang).
- Sebagai target: kolom kunci teks dibuat dengan kolasi `Latin1_General_100_BIN2` (huruf besar/kecil dan aksen dibedakan). SQL Server selalu mengabaikan spasi di akhir saat membandingkan, jadi kunci `'x'` dan `'x '` tetap dianggap sama. Tabel target yang sudah ada dengan kolasi `_CI`/`_AI` pada kolom kunci diperingatkan di rencana, saat job dibuat, dan di log job.
- Instance bernama (`server\INSTANCE`) dan Azure SQL belum diuji.

---

## Alur pemakaian

Versi bergambar untuk pengguna baru: [docs/PANDUAN-PENGGUNA.md](docs/PANDUAN-PENGGUNA.md).

1. **Koneksi** — daftarkan database sumber dan target, tes, lihat skema dan contoh data. Skema dibaca sekali dan dipakai bersama semua pipeline (tombol *Baca ulang skema* bila struktur berubah). Job, draft pipeline, cek rencana, pratinjau, dan prasyarat hanya membaca skema tabel yang dipakai (lalu menyimpannya ke cache bersama), bukan seluruh database: pada MongoDB, membaca skema semua koleksi berarti mengambil sampel dokumen dari tiap koleksi, yang di database besar bisa makan puluhan menit dan membebani server. API: `GET /api/connections/:id/schema?tables=db.koleksi1,db.koleksi2[&refresh=1]`. Tanpa `tables`, endpoint ini mengembalikan *katalog*: pada MongoDB hanya daftar koleksi dan perkiraan jumlah dokumen (`light: true`, tanpa kolom, murah walau database berisi puluhan koleksi besar), dilengkapi skema lengkap untuk koleksi yang pernah dibaca pipeline atau job; skema koleksi lain dibaca saat dibutuhkan (dibuka di halaman Koneksi atau dipilih di pipeline). *Baca ulang skema* pada MongoDB hanya menyegarkan daftar dan koleksi yang sudah pernah dibaca, bukan seluruh database. Atur kuota: maks job bersamaan, pembaca paralel, dan batas baris/detik.
2. **Pipeline** — pilih tabel, lalu per tabel atur:
   - *Pemetaan*: nama tabel/koleksi target, kolom yang dibawa, nama dan tipe target (tipe native opsional), aksi jika tabel target sudah ada; untuk target MongoDB bisa *embed* tabel anak ke dokumen induk (ada saran otomatis dari foreign key); untuk MongoDB → relasional ada kolom sisa JSON dan pemecahan array ke tabel anak.
   - *Identitas baris*: primary key, unique index, kunci kustom (+ cek keunikan), hash baris, append-only, atau full refresh.
   - *Processor*: rangkaian langkah sebelum pemetaan — filter, kolom turunan, nilai default, ganti nama, hapus field, masking, cari & ganti, konversi tipe, lookup, flatten, parse JSON. Ekspresi memakai bahasa sederhana yang aman (bantuan tersedia di editor).
   - *Pratinjau*: 10 baris contoh dijalankan melewati setiap tahap tanpa menulis ke target.
   - Tipe bawaan pipeline baru:
     - Kolom `BOOLEAN`/`TINYINT(1)` MySQL dipetakan ke boolean. Nilai selain 0 dan 1 masuk daftar Baris gagal; pilih `int16` di pemetaan bila kolom itu berisi angka.
     - Desimal MongoDB tidak punya skala per field, jadi kolom targetnya dibuat tanpa skala tetap. Nilai disalin persis, tetapi `0.10` tampil `0.1` di PostgreSQL. *Cek rencana* menyarankan tipe asli dari sampel (mis. `numeric(18,2)`) yang bisa diisi di pemetaan.
   - **Cek rencana**: masalah yang harus diperbaiki, peringatan, tipe kolom final, perintah DDL, dan prasyarat sumber.
   Setiap simpan membuat **versi** baru; job menyimpan salinan versinya sendiri.
3. **Job** — pilih pipeline dan mode (*Snapshot sekali*, *Snapshot + CDC*, *CDC saja*), prioritas, job yang harus ditunggu, jadwal cron (untuk snapshot), dan pengaturan performa. Di detail job ada ringkasan & throughput, status per tabel, metrik per tahap, log, Baris gagal (coba ulang/abaikan), validasi, pengaturan, riwayat run, dan checkpoint CDC. Aksi: jeda, lanjutkan, selesaikan CDC, ulangi snapshot, ulangi tabel terpilih (tab Tabel: hanya tabel itu disalin ulang, CDC tabel lain lanjut dari checkpoint; lihat `docs/rancangan/ulangi-tabel.md`), aturan massal di pipeline (ganti nama tabel/kolom dengan awalan, akhiran, atau pola; ganti tipe; masking berdasarkan pola nama kolom; pratinjau sebelum diterapkan; aturan per tabel menang; lihat `docs/rancangan/aturan-massal.md`), tabel baru saat CDC (pengaturan job: abaikan, beri tahu, atau tambahkan otomatis dengan pola nama; perintah yang perlu DBA ditampilkan dan dikirim lewat notifikasi; lihat `docs/rancangan/tabel-baru-cdc.md`), profil data sebelum migrasi (tab Profil data di editor pipeline: % kosong, unik, duplikat, min/maks, panjang maks, dan nilai yang berisiko gagal di tipe target; sampel acak bawaan atau seluruh tabel, hanya membaca sumber dan ikut batas baris per detik koneksi; lihat `docs/rancangan/profil-data.md`), aturan kualitas data (tab Kualitas di editor pipeline: syarat per tabel dengan bahasa ekspresi; catat saja, masuk Baris gagal, atau jeda job; ambang jumlah/persen; notifikasi "Aturan kualitas dilanggar" tanpa membanjiri; lihat `docs/rancangan/aturan-kualitas.md`), riwayat perubahan (tab Riwayat di editor pipeline: setiap insert/update/delete CDC ke tabel `<target>_riwayat` dengan operasi, waktu commit, nilai sebelum/sesudah termasking; tanpa ganda sesudah lanjut dari checkpoint; masa simpan; lihat `docs/rancangan/riwayat-perubahan.md`), konversi view/prosedur/query ke dialek target dengan Claude (bawaan mati; kunci API admin terenkripsi; hanya definisi SQL dan skema yang dikirim, dipratinjau dan disetujui dulu; hasil berupa draf yang tidak dijalankan; lihat `docs/rancangan/konversi-sql-ai.md`), pakai versi pipeline terbaru, batalkan, hapus.
   **Yang tidak ikut disalin:** job hanya membuat tabel dengan kolom dan kunci utama. Indeks, unik, foreign key, default, check, dan sequence/identity/AUTO_INCREMENT tidak dibuat (memperlambat muat dan bisa menolak baris di tengah jalan). Tab **Siap pindah** di detail job (`GET /api/jobs/:id/cutover`) membuat skrip SQL target untuk semuanya: sequence dimulai setelah nilai terbesar, default diterjemahkan antar-dialek bila bisa, foreign key paling akhir, yang tidak bisa diterjemahkan ditandai `CATATAN`. Aplikasi tidak menjalankannya; jalankan sendiri sebelum aplikasi dialihkan.
   **Urutan, izin, dan tabel bersama:** bila tabel target punya foreign key antar-tabel job, snapshot menyalin induk lebih dulu lalu anak (bertahap); foreign key yang membentuk siklus diperingatkan di log. Izin tulis target yang dicabut menghentikan job dengan pesan "Izin ditolak…" (baris tidak masuk daftar Baris gagal); beri izinnya lagi lalu **Lanjutkan dari checkpoint**. Membuat job yang menulis tabel target yang sudah ditulis job lain (koneksi yang sama atau koneksi lain ke database yang sama) memunculkan peringatan. Menjalankan ulang job snapshot tidak mengosongkan tabel target yang punya kunci: baris ditimpa di tempat lalu baris yang sudah tidak ada di sumber dihapus, sehingga pembaca tetap melihat data, dan index, hak akses, serta view tetap ada (tabel tanpa kunci, embed/array, atau dengan processor filter tetap dikosongkan dulu). Job yang selesai dengan baris gagal tampil "Selesai dengan N baris gagal". Bila tabel target dibuat lebih dulu dengan kolom serial/identity sendiri, job memajukan sequence-nya melewati kunci yang disalin (setelah snapshot tiap tabel dan saat CDC diselesaikan; PostgreSQL dan Oracle, sedangkan MySQL dan SQL Server melakukannya sendiri).
4. **Pengaturan** — ganti password, kelola pengguna (admin), audit log, status worker. Tema terang/gelap (tombol **D**).

**Kuota per koneksi** (form koneksi, *Kuota & batas beban*):
- **Maks job bersamaan**: job yang melebihinya menunggu di antrean.
- **Maks pembaca paralel**: batas bacaan paralel per tabel saat snapshot. Pengaturan *pembaca per tabel* di job tidak bisa melewatinya, dan log job menyebut bila batas itu berlaku.
- **Batas baris/detik**: membatasi laju baca dari sumber (0 = tanpa batas).

**Dependensi antar-job:** job menunggu sampai job yang menjadi dependensinya selesai (atau, untuk job CDC, sampai snapshot-nya selesai). Bila dependensi gagal, dibatalkan, atau sudah dihapus, job berhenti dengan pesan yang jelas, bukan menunggu selamanya. Menghapus job juga menghapusnya dari dependensi job lain yang sudah selesai.

### Memantau job dan melanjutkan setelah putus

Di halaman detail job, tab **Ringkasan**:

- **Snapshot** – persen keseluruhan, plus daftar *Sedang disalin*: per tabel baris tersalin / perkiraan, kecepatan (baris/detik), dan perkiraan selesai.
- **Lag CDC** – lag saat ini = waktu sejak perubahan tertua yang belum diterapkan (0 saat idle dan sinkron). Status: *Berjalan*, *Idle · sinkron*, *Mengejar*, *Macet*, *Menyambung*, *Berhenti*, *Gagal (abend)*. Di bawahnya **lag di checkpoint** (commit sumber → tertulis untuk transaksi terakhir) dan **sejak checkpoint**, seperti `LAG` / `INFO` di Oracle GoldenGate.
- **Proses CDC** – mirip `INFO ALL` GoldenGate: kartu **Pembaca (Extract)** dan **Penulis (Replicat)** dengan status, lag, waktu sejak aktivitas/checkpoint, posisi (LSN PostgreSQL, `file:posisi` binlog MySQL, cluster time MongoDB), dan jumlah perubahan. Plus ujung log sumber, berapa yang belum diterapkan (byte), WAL yang ditahan slot (PostgreSQL), dan jendela oplog (MongoDB). Peringatan muncul bila slot hampir hilang, binlog sudah dihapus, atau posisi keluar dari oplog.
- Grafik **Baris / Lag / Backlog** per menit sampai 7 hari ke belakang.
- Waktu commit berasal dari jam server sumber. Selisih jam sumber ↔ worker diukur saat CDC mulai lalu tiap 30 detik (juga menangkap pergantian primary MongoDB yang jamnya berbeda) dan lag dikoreksi otomatis; bila selisihnya ≥ 2 detik, log dan kartu Lag CDC menampilkan peringatan agar jam sumber disinkronkan (NTP).

Tab **Log** mencatat kemajuan: tiap 10 detik (30 detik setelah 5 menit) satu baris per tabel yang sedang disalin, statistik CDC tiap menit (tiap 15 menit saat idle), perubahan status CDC, putus-sambung, dan posisi resume. Ada kolom cari.

**Kalau koneksi putus** (jaringan, restart database, worker mati):

1. Job mencoba lagi otomatis dengan jeda 10 dtk → 30 dtk → 1 mnt → 2 mnt → 5 mnt (maks. *percobaan ulang* di pengaturan job, default 5). Banner menampilkan hitung mundur, posisi checkpoint, dan tombol **Coba sekarang**.
2. Job selalu melanjutkan dari checkpoint: snapshot per bagian (chunk) tabel, CDC dari posisi terakhir yang sudah tertulis. Data yang sudah tersalin tidak diulang dan tidak dobel.
3. Hitungan percobaan direset setelah job berjalan lancar 10 menit, jadi job CDC yang berjalan berbulan-bulan tetap bisa pulih dari banyak gangguan terpisah.
4. Jika percobaan habis atau error-nya bukan gangguan sementara (mis. password salah), job berhenti dengan status *Gagal*. Perbaiki penyebabnya lalu klik **Lanjutkan dari checkpoint**.

**Kalau koneksi mati diam-diam** (firewall/NAT membuang paket tanpa memutus koneksi):

- Semua koneksi (metadata, sumber, target, aliran CDC) memakai TCP keepalive 30 detik (Oracle 1 menit, satuan terkecilnya), bukan bawaan OS yang sering 2 jam. Koneksi diam yang mati ketahuan dalam ±40 detik.
- CDC yang berstatus *Macet* (sumber punya perubahan baru tetapi tidak ada yang terbaca) lebih dari 2 menit, atau pemeriksaan log sumber yang tidak menjawab 2 menit, dianggap putus. Job menyambung ulang sendiri dari checkpoint (`RM_CDC_STUCK_MS`, default 120000).
- Penulisan ke target PostgreSQL, MySQL, dan SQL Server diawasi. Bila sebuah transaksi tulis berjalan lebih dari 2 menit (`RM_WRITE_STALL_MS`), aplikasi bertanya ke server lewat koneksi terpisah. Koneksi hanya diputus bila server melaporkan sesi itu menganggur menunggu aplikasi (atau sesinya hilang) dua kali berturut-turut (tiap `RM_WRITE_STALL_CHECK_MS`, default 15000) tanpa ada balasan di antaranya. Setelah diputus, job melanjutkan dari checkpoint. Transaksi besar yang masih dikerjakan server tidak pernah diputus, selama apa pun. Target Oracle dan MongoDB belum diawasi dengan cara ini: Oracle mengandalkan keepalive, MongoDB mengandalkan pemantauan server oleh driver-nya.

Saat CDC idle, posisi checkpoint tetap maju (keepalive PostgreSQL, resume token MongoDB), sehingga slot tidak menahan WAL dari tabel/database lain dan resume token tidak kedaluwarsa dari oplog.

### Notifikasi (Telegram, email, webhook)

**Pengaturan → Notifikasi & jadwal** (khusus admin):

- **Kanal**: Telegram (token bot dari @BotFather + chat ID grup/kanal), email lewat SMTP (STARTTLS/TLS/tanpa enkripsi), atau webhook (JSON lengkap, format Slack/Mattermost, Microsoft Teams, atau Discord). Format Teams mengirim Adaptive Card, yang diterima webhook Teams buatan Workflows (*Post to a channel when a webhook request is received*) maupun konektor lama. Tombol **Kirim uji** mengirim pesan percobaan sebelum disimpan. Token, password SMTP, dan kunci webhook disimpan terenkripsi dengan `RM_SECRET_KEY` dan tidak pernah dikirim balik ke browser.
- **Kejadian** yang bisa dipilih per kanal: *Job gagal* (setelah percobaan ulang habis), *Koneksi terputus* (sekali per rangkaian gangguan), *Lag CDC tinggi* (plus pesan saat pulih), *Validasi gagal*, *Job selesai*, *Jadwal dilewati*. Kanal bisa untuk semua job atau job tertentu saja.
- **Lag CDC**: dikabarkan bila lag ≥ *batas* (default 300 detik) dan bertahan ≥ *lama bertahan* (default 5 menit), sekali saat mulai dan sekali saat pulih.
- **Alamat aplikasi**: dipakai untuk tautan “buka job” di setiap pesan.
- Pengiriman lewat antrean (*outbox*): bila tujuan sedang tidak bisa dihubungi, dicoba lagi setelah 30 dtk, 2 mnt, 5 mnt, 15 mnt, 30 mnt, 1 jam. Error yang tidak akan hilang (token salah, chat tidak ditemukan, URL 4xx) langsung ditandai gagal. **Riwayat notifikasi** (disimpan 90 hari) menampilkan 100 kejadian terakhir, status per kanal, dan tombol **Kirim ulang**.
- Webhook JSON berisi `event`, `severity`, `title`, `message`, `link`, `jobId`, `eventId`, `createdAt`, `data`. Bila kunci tanda tangan diisi, header `X-RM-Signature: sha256=<HMAC-SHA256(kunci, "<X-RM-Timestamp>.<body>")>` bisa dipakai penerima untuk memastikan pengirimnya.
- Notifikasi dikirim oleh proses yang menjalankan worker (`WORKER_ENABLED=true`).

### Jadwal job

Job snapshot bisa dijadwalkan dengan ekspresi cron 5 bagian (menit jam tanggal bulan hari). Form job menampilkan **lima run berikutnya** dalam **zona waktu jadwal** (Pengaturan → Notifikasi & jadwal; bawaan: `SCHEDULE_TZ` atau zona waktu server). Bila zona waktu diganti, semua jadwal dihitung ulang. Bila waktu jadwal tiba saat job masih berjalan/antre/dijeda, run itu dilewati (tercatat di log dan bisa dikabarkan), dan jadwal berikutnya dihitung setelah job selesai. Dengan beberapa worker, satu waktu jadwal hanya menjalankan job sekali.

### Peran pengguna

| Peran | Bisa |
| --- | --- |
| Admin | Semua, termasuk kelola pengguna, notifikasi, zona waktu jadwal, dan audit log |
| Operator | Membuat/mengubah koneksi, pipeline, job, menjalankan validasi dan menangani Baris gagal |
| Viewer | Hanya melihat |

### Cakupan akses per pengguna

Selain peran, setiap pengguna non-admin punya **cakupan akses** (Pengaturan → Pengguna):

- **Semua koneksi** (bawaan): melihat dan memakai semua koneksi, pipeline, dan job sesuai perannya.
- **Hanya koneksi tertentu**: hanya koneksi yang dicentang admin, serta pipeline dan job yang **sumber dan targetnya** termasuk koneksi itu. Yang lain tidak terlihat sama sekali (daftar, beranda, dan API menjawab 404 seolah tidak ada), termasuk lewat ID di body permintaan, misalnya "tes koneksi" dengan password tersimpan atau membuat pipeline/job dari koneksi lain.

Peran menentukan *apa* yang boleh dilakukan, cakupan menentukan *pada apa*. Viewer terbatas hanya melihat; operator terbatas bisa membuat pipeline dan job di antara koneksinya, dan koneksi baru yang ia buat otomatis masuk cakupannya. Perubahan cakupan berlaku seketika tanpa login ulang. Admin selalu melihat semuanya; mengubah pengguna menjadi admin menghapus batasannya. Notifikasi, pengguna, pengaturan, dan audit log tetap khusus admin.

---

## Variabel lingkungan

`server/.env` (lihat `server/.env.example`):

| Variabel | Default | Keterangan |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://localhost:5432/universal_migrator` | Database metadata |
| `RM_SECRET_KEY` | dibuat otomatis | Kunci enkripsi password koneksi (32 byte base64) |
| `HOST` / `PORT` | `127.0.0.1` / `4000` | Alamat API |
| `WORKER_ENABLED` | `true` | Jalankan worker di proses ini |
| `WORKER_SLOTS` | `8` | Job yang sedang snapshot (atau bersiap) bersamaan per proses |
| `WORKER_CDC_SLOTS` | `16` | Job yang sedang streaming CDC bersamaan per proses. Job CDC berjalan sampai dihentikan, jadi tidak memakai `WORKER_SLOTS` dan tidak menahan antrean snapshot |
| `WORKER_ID` | hostname-pid | Nama worker |
| `WORKER_POLL_MS` / `WORKER_LEASE_SECONDS` | `2000` / `30` | Interval cek antrean / masa sewa job |
| `SESSION_TTL_HOURS` | `12` | Lama sesi login |
| `COOKIE_SECURE` | `false` | `true` jika hanya lewat HTTPS; `auto` bila HTTPS dan HTTP sama-sama dipakai |
| `SCHEDULE_TZ` | zona waktu komputer | Zona waktu cron bawaan, mis. `Asia/Jakarta` (bisa ditimpa di Pengaturan → Notifikasi & jadwal) |
| `NOTIFY_DISPATCH_MS` / `NOTIFY_ALERT_MS` | `5000` / `15000` | Interval kirim antrean notifikasi / cek lag CDC |
| `TELEGRAM_API_BASE` | `https://api.telegram.org` | Hanya bila Telegram harus lewat proxy/mirror internal |
| `RM_TRUSTED_PROXIES` | (kosong) | Proxy/load balancer di mesin lain di depan `rm-web` yang `X-Forwarded-For`-nya dipercaya (IP atau CIDR, dipisah koma). Loopback selalu dipercaya; format salah membuat API menolak start |
| `RM_NOTIFY_ALLOW_PRIVATE` | `0` | Webhook dan SMTP notifikasi ke alamat internal (loopback, jaringan privat, link-local/metadata cloud `169.254.169.254`, IPv6 lokal) ditolak saat kanal disimpan, diuji, dan dikirim (cegah SSRF). Set `1` bila webhook/SMTP memang di jaringan internal |
| `RM_HISTORY_PURGE_MINUTES` | `60` | Selang pembersihan masa simpan tabel riwayat perubahan selama job CDC berjalan |
| `RM_AI_BASE_URL` | (kosong) | Alamat lain untuk Claude API (hanya untuk uji dengan server tiruan). Kosong = layanan Anthropic |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `TEST_SLOW_FACTOR` | `1` | Hanya untuk tes: pengali semua timeout tes integrasi di mesin lambat |

Frontend: `API_URL` (default `http://127.0.0.1:4000`) jika API berjalan di alamat lain. Dibaca saat web start (unit `rm-web`), tidak perlu build ulang. `WEB_PORT` untuk `npm run dev:all`.

---

## Tes

```bash
npm run typecheck         # frontend + backend
npm run lint
npm test                  # tes unit + integrasi backend
```

`notifications.test.ts` menjalankan job sungguhan dan memeriksa bahwa *selesai*, *validasi gagal*, *terputus → gagal*, *lag tinggi → pulih*, dan *jadwal dilewati* sampai ke penerima webhook, bahwa rahasia kanal tidak pernah keluar dari server, serta bahwa pesan yang gagal dikirim dicoba lagi.

`monitoring.test.ts` memutus koneksi sumber di tengah snapshot, memutus walsender dan target di tengah CDC berbeban, serta memutus target MySQL, lalu memeriksa bahwa job pulih sendiri dan validasi penuh lolos.

Tes integrasi butuh PostgreSQL di `127.0.0.1:5432` (user `postgres` tanpa password — atau dengan password di `~/.pgpass`, yang dibaca node-pg bila password kosong — dan `wal_level=logical`) dan MySQL di `127.0.0.1:3306` (user `root`, password `rootpw`, binlog ROW). Tes membuat dan menghapus database uji sendiri. Yang diuji antara lain: PG→MySQL, MySQL→PG, PG→PG dengan validasi penuh; CDC insert/update/delete, perubahan kunci, filter, TOAST; tabel tanpa kunci; jeda/lanjut; job paralel dengan kuota & dependensi; error records; pembatalan membersihkan slot; worker di-kill saat snapshot dan saat CDC lalu pulih tanpa kehilangan data; DDL di sumber MySQL tidak membuat job tampak macet.

**Mesin lambat.** Semua timeout tes integrasi (per tes, menunggu job/validasi, start server) dikalikan `TEST_SLOW_FACTOR` (default 1), lewat environment atau `server/.env`. Asersi tidak berubah. Contoh: `TEST_SLOW_FACTOR=4 npm test --prefix server`.

### Hasil uji akhir Fase 2 di VM RHEL 9.5 (2 vCPU, 7,8 GB RAM, disk lambat), Desember 2026

- `main` @ `fea9d45`: `npm run typecheck` dan `npm run lint` bersih. `npm test --prefix server` dengan `TEST_SLOW_FACTOR=4` lolos 225/225 (34 file, ±22 menit).
- Uji ujung ke ujung terhadap aplikasi yang berjalan:
  - jadwal dan notifikasi: 20/20 lolos;
  - cakupan akses: 94/94 lolos;
  - `npm run mongo:smoke` terhadap replica set MongoDB 3 anggota: 12/12;
  - matriks 9 arah dan ketahanan: lihat [Laporan uji](#laporan-uji).

### Hasil uji di VM RHEL 9.5 (2 vCPU, 7,8 GB RAM, disk ~2,6 fsync/detik), November 2026

- `npm run typecheck`, `npm run lint`: bersih. `npm test --prefix server` dengan `TEST_SLOW_FACTOR=4`: **65/65 lolos** (7 file, ±30 menit). Dengan faktor 1, tes recovery dan stress kehabisan waktu di VM ini (bukan karena hasilnya salah).
- `npm run mongo:smoke` melawan replica set MongoDB 8.0.13 sungguhan (3 anggota): 12/12.
- Lewat API/UI, dengan validasi penuh lolos: MongoDB → PostgreSQL (termasuk array → tabel anak), PostgreSQL → MongoDB (termasuk embed array), MySQL → MongoDB, MongoDB → MySQL; snapshot lalu CDC insert/update/replace/delete; lag turun ke 0 saat sepi.
- Ketahanan: jeda/lanjut di tengah snapshot 300 ribu dokumen (lanjut dari checkpoint, tanpa baris ganda); `systemctl stop/start mysqld` dan `postgresql` (target sekaligus database metadata) saat CDC berbeban — job mencoba ulang dengan jeda 10 dtk → 30 dtk → 1 mnt → 2 mnt lalu pulih tanpa kehilangan data.
- Failover MongoDB: `rs.stepDown(30)` di primary saat CDC berbeban — job tetap berjalan (driver melanjutkan change stream ke primary baru), validasi penuh lolos, tanpa baris hilang/ganda.
- Deploy systemd: `systemctl restart rm-api rm-web` dan `kill -9` proses API saat CDC berbeban — service hidup lagi sendiri (`Restart=always`), job melanjutkan dari checkpoint dalam ±4 detik, validasi penuh lolos.

---

## Laporan uji

Semua uji dijalankan di VM uji (RHEL 9.5, 2 vCPU, 7,8 GB RAM, disk lambat) terhadap aplikasi yang berjalan.

| Laporan | Isi |
| --- | --- |
| `laporan/fase2/` | Fase 2: notifikasi dan jadwal. Termasuk `hasil-jadwal-notifikasi.json` dari `server/scripts/uji-jadwal-notifikasi.ts`: run cron sungguhan, run yang dilewati, semua format kanal lewat penerima lokal |
| `laporan/matriks-db/` | 9 arah PostgreSQL/MySQL/MongoDB, ditambah arah Oracle (7) dan SQL Server (9): snapshot, CDC, jeda/lanjut, validasi (`server/scripts/matrix.ts`) |
| `laporan/ketahanan/` | 33 skenario gangguan × 9 arah: DDL, target/sumber mati, kill -9, nilai ekstrem (`server/scripts/ketahanan.ts`) |
| `laporan/stres/` | Beban, batas, dan soak 60 menit (`server/scripts/stress.ts`) |
| `laporan/oracle/` | Oracle: matriks 7 arah dengan Oracle, ketahanan ora-pg/pg-ora, metrik, temuan, batasan |
| `laporan/sqlserver/` | SQL Server: matriks 9 arah, ketahanan, beban, UI, temuan, batasan |
| `laporan/hak-akses/` | Cakupan akses per pengguna: 94 pemeriksaan termasuk 32 rute di luar cakupan (`server/scripts/uji-hak-akses.ts`) |

## Catatan & batasan

- **MongoDB** sudah diimplementasikan (snapshot, change streams, embed, array → tabel anak) dan **lolos uji asap 12/12 serta uji end-to-end lewat UI (keempat arah) melawan replica set MongoDB 8.0.13 sungguhan**. Untuk menguji server Anda sendiri: `MONGO_URI='mongodb://user:pass@host1:27017,host2:27017/?replicaSet=rs0' npm run mongo:smoke --prefix server`. Skrip hanya memakai database sementara `rm_smoke_…` yang dihapus di akhir.
- Di disk yang sangat lambat, PostgreSQL/MySQL uji dijalankan dengan `synchronous_commit=off` dan `innodb_flush_log_at_trx_commit=2`, `sync_binlog=0`; stop/start yang rapi tetap aman, tetapi crash OS bisa kehilangan transaksi terakhir di database itu.
- Checkpoint CDC disimpan di database metadata. Jika database metadata mati, job yang sedang berjalan berhenti dan baru dilanjutkan (dari checkpoint) setelah database itu hidup lagi; hasil run dicoba disimpan ulang selama ±1 menit, setelah itu job diambil ulang lewat masa sewa (lease).
- Percobaan ulang otomatis (default 5) dihitung ulang dari nol hanya setelah job berjalan lancar 10 menit; beberapa gangguan berdekatan bisa menghabiskan jatah dan membuat job berstatus *Gagal* (klik **Lanjutkan**).
- MongoDB → relasional: kolom target dibuat `NULL`-able kecuali kunci, karena skema MongoDB disimpulkan dari sampel dokumen (dokumen berikutnya bisa tidak punya field tersebut).
- Perubahan struktur tabel sumber (DDL) saat CDC dari PostgreSQL/MySQL:
  - Diikuti otomatis: kolom baru dan kolom yang diganti nama, `TRUNCATE`, serta tipe yang diperlebar (mis. `int` → `bigint`). Kolom target ditambah atau diperbesar, dan pemetaan job diperbarui.
  - Tidak diterapkan ke target: penyempitan tipe (dicatat di log job) dan kolom yang dihapus.
  - Bila tabel target di-drop di luar aplikasi, job berhenti dan menyarankan *Ulangi snapshot*.
  - Lihat `laporan/ketahanan/`.
- **Regex** di ekspresi dan processor memakai mesin RE2 (waktu linear, aman dari pola yang membuat server macet). Konsekuensinya *backreference* (`\1`) dan *lookaround* (`(?<=…)`) tidak didukung. Jika modul `re2` gagal terpasang di komputer Anda, aplikasi tetap jalan dengan regex biasa yang dibatasi (pola berbahaya ditolak, teks maks 2.000 karakter).
- PostgreSQL → PostgreSQL: tipe bawaan yang tidak punya padanan kanonik persis dibuat dengan tipe yang sama di target dan nilainya disalin sebagai teks PostgreSQL apa adanya: `json` (spasi, urutan, dan kunci ganda tetap; tidak diubah ke `jsonb`), `character(n)`, `timetz`, `inet`, `cidr`, `macaddr`, `interval`, `bit`/`bit varying`, `xml`, `tsvector`/`tsquery`, tipe geometri, range/multirange, `pg_lsn`. Array, enum, domain, dan tipe ekstensi (mis. `hstore`, `geometry`) tetap mengikuti pemetaan kanonik karena belum tentu ada di database target. Ke database lain, tipe-tipe itu tetap menjadi teks.
- Nilai JSON `null` dibedakan dari SQL `NULL` di semua target relasional (MongoDB hanya punya satu `null`). `numeric` tanpa skala tetap menyimpan digit desimalnya (`1.50` tetap `1.50`), dan `-0` pada float tetap `-0` di PostgreSQL, MySQL, SQL Server, dan Oracle (`BINARY_DOUBLE`).
- MySQL tidak bisa menyimpan `NaN`/`Infinity`; baris seperti itu masuk daftar *Baris gagal* dengan pesan yang jelas, bukan hilang diam-diam.
- Penerapan CDC ke MongoDB dibatasi oleh write concern cluster target. Dengan `majority` di cluster bersama yang diuji, lajunya 1,2–3,7 ribu operasi/detik. `w=1` di URI koneksi target (bila pemilik data menerimanya) jauh lebih cepat; lihat `laporan/stres/` (B10, N1).
- Tanggal di MongoDB presisinya milidetik, jadi timestamp mikrodetik dari PostgreSQL/MySQL dibulatkan ke milidetik.
- Jumlah baris di layar memakai perkiraan statistik database, jadi persentase progres bisa sedikit meleset; validasi memakai hitungan sebenarnya.
