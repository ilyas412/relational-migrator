# Memasang Portage dari nol

Panduan ini untuk memasang Portage di server Linux sendiri: satu proses **API + worker** (Fastify, port 4000), satu proses **web** (Next.js, port 3000), dan satu database **PostgreSQL untuk metadata**. Semua perintah siap salin. Contoh memakai RHEL/Rocky/Alma 9 dan user `dev`; untuk Debian/Ubuntu perintah paketnya disebut terpisah.

Nama paket, service, dan database lama (`universal-db-migrator`, `rm-api`, `rm-web`, `universal_migrator`) sengaja tidak diganti agar pemasangan yang sudah berjalan tidak terganggu.

Isi:

1. [Prasyarat](#1-prasyarat)
2. [Ambil kode](#2-ambil-kode)
3. [Database metadata](#3-database-metadata)
4. [Konfigurasi `server/.env`](#4-konfigurasi-serverenv)
5. [Build](#5-build)
6. [Service systemd](#6-service-systemd)
7. [Nginx dengan TLS](#7-nginx-dengan-tls)
8. [Admin pertama](#8-admin-pertama)
9. [Koneksi pertama dan job pertama](#9-koneksi-pertama-dan-job-pertama)
10. [Prasyarat database sumber](#10-prasyarat-database-sumber)
11. [Cadangan dan pemulihan](#11-cadangan-dan-pemulihan)
12. [Meningkatkan versi](#12-meningkatkan-versi)
13. [Pemecahan masalah](#13-pemecahan-masalah)

---

## 1. Prasyarat

| Komponen | Versi | Catatan |
|---|---|---|
| OS | Linux x86_64 dengan systemd | Diuji di RHEL 9.5. Mac juga bisa untuk pengembangan (lihat README). |
| Node.js | **22 LTS** (minimal 20.11) | Diuji dengan Node 22.23. Satu `node` dipakai API dan web. |
| PostgreSQL untuk metadata | 13 ke atas | Diuji dengan PostgreSQL 16. Boleh server yang sama atau terpisah. |
| git, openssl, klien `psql`/`pg_dump`/`pg_restore` | versi distro | `pg_dump` harus versi yang sama atau lebih baru dari server metadata. |
| Nginx | versi distro | Hanya bila UI dibuka lewat HTTPS (disarankan). |

**Ukuran server** (dari uji beban dan stres di VM 2 vCPU, 7,8 GB RAM, disk lambat):

| | Minimal | Disarankan |
|---|---|---|
| CPU | 2 vCPU | 4 vCPU bila banyak job paralel |
| RAM untuk Portage | 1 GB | 2 GB. RSS API tertinggi yang terukur: 604 MB (soak SQL Server 40 mnt), 520 MB (snapshot 1 juta baris), 458 MB (16 job paralel). Ditambah ±300 MB untuk web. |
| Disk | 5 GB | 20 GB. Database metadata kecil (cadangan VM uji: 1,2 MB), yang tumbuh adalah log job, baris gagal, dan journal. |

RAM database sumber/target dan PostgreSQL metadata dihitung terpisah.

**Pasang paket (RHEL/Rocky/Alma 9):**

```bash
sudo dnf module enable -y nodejs:22
sudo dnf install -y nodejs git openssl postgresql-server postgresql
node --version        # harus v22.x (atau minimal v20.11)
```

Debian/Ubuntu: pasang Node 22 dari NodeSource (`https://deb.nodesource.com`), lalu `sudo apt install -y git openssl postgresql postgresql-client`.

Bila PostgreSQL metadata baru dipasang di server ini (RHEL):

```bash
sudo postgresql-setup --initdb
sudo systemctl enable --now postgresql
```

## 2. Ambil kode

Kode dipasang di folder milik user yang menjalankan service (contoh: `/home/dev/rm`).

```bash
cd /home/dev
git clone https://github.com/ilyas412/relational-migrator.git rm
cd rm
git checkout main
npm run setup         # = npm install && npm install --prefix server
```

`npm run setup` mengunduh dependensi web dan server (±1 GB di `node_modules`).

## 3. Database metadata

Database ini menyimpan pengguna, koneksi (password terenkripsi), pipeline, job, checkpoint, log, dan baris gagal. Buat role dan database khusus:

```bash
# password acak untuk role metadata; simpan baik-baik (dipakai di ~/.pgpass, tidak di .env)
PGPASS_METADATA=$(openssl rand -base64 24 | tr -d '/+=')
sudo -u postgres psql -v ON_ERROR_STOP=1 -v pw="$PGPASS_METADATA" <<'SQL'
CREATE ROLE rm LOGIN PASSWORD :'pw';
CREATE DATABASE universal_migrator OWNER rm;
SQL
```

Simpan password di `~/.pgpass` user `dev` (bukan di `.env`), lalu cek koneksinya:

```bash
echo "127.0.0.1:5432:*:rm:$PGPASS_METADATA" >> ~/.pgpass
chmod 600 ~/.pgpass
unset PGPASS_METADATA
psql -h 127.0.0.1 -U rm -d universal_migrator -c 'SELECT 1'
```

Bila perintah terakhir gagal `Ident authentication failed`, `pg_hba.conf` distro masih memakai `ident` untuk `127.0.0.1`. Ubah baris `host all all 127.0.0.1/32 ident` (dan `::1/128`) menjadi `scram-sha-256`, lalu `sudo systemctl reload postgresql`. File-nya: `sudo -u postgres psql -tAc 'SHOW hba_file'`.

`*` di `~/.pgpass` membuat password yang sama berlaku untuk database lain milik role ini, termasuk database `postgres` yang dipakai `deploy/pulihkan.sh` untuk membuat ulang database metadata bila hilang. Untuk itu role juga perlu hak membuat database: `sudo -u postgres psql -c 'ALTER ROLE rm CREATEDB'` (opsional; tanpa hak ini, buat database kosong dulu secara manual sebelum memulihkan).

Tabel dibuat otomatis oleh migrasi saat API pertama kali start; tidak ada perintah manual.

## 4. Konfigurasi `server/.env`

```bash
cd /home/dev/rm
cp server/.env.example server/.env
chmod 600 server/.env
sed -i "s|^RM_SECRET_KEY=.*|RM_SECRET_KEY=$(openssl rand -base64 32)|" server/.env
sed -i "s|^DATABASE_URL=.*|DATABASE_URL=postgres://rm@127.0.0.1:5432/universal_migrator|" server/.env
```

Lalu buka `server/.env` dengan editor dan sesuaikan sisanya. Aplikasi membaca file ini sendiri (`server/src/config.ts`); variabel yang sudah di-set di lingkungan (mis. dari unit systemd) **tidak ditimpa** oleh file.

| Variabel | Bawaan | Arti |
|---|---|---|
| `DATABASE_URL` | `postgres://localhost:5432/universal_migrator` | Database metadata. Tanpa password: password diambil dari `~/.pgpass`. |
| `RM_SECRET_KEY` | (kosong) | Kunci AES-256-GCM, 32 byte base64, untuk mengenkripsi password koneksi sumber/target di metadata. **Lihat catatan di bawah tabel.** |
| `HOST` | `127.0.0.1` | Alamat dengar API. Biarkan `127.0.0.1`: API tidak punya TLS dan hanya perlu dijangkau proses web di server yang sama. |
| `PORT` | `4000` | Port API. Bila diubah, set `API_URL` yang sama di unit `rm-web` (bagian 6). |
| `WORKER_ENABLED` | `true` | `false` = proses ini hanya API, tidak menjalankan job (untuk memisah API dan worker). |
| `WORKER_SLOTS` | `8` | Job yang boleh snapshot/mulai bersamaan di proses ini. Job berikutnya antre ("Menunggu slot worker kosong"). |
| `WORKER_CDC_SLOTS` | `16` | Job yang boleh streaming CDC bersamaan. Terpisah dari `WORKER_SLOTS` karena job CDC berjalan sampai dihentikan. |
| `WORKER_ID` | `hostname-pid` | Identitas worker. Di unit systemd dibuat tetap (`rm-api-1`) supaya setelah restart job miliknya langsung diambil lagi. Beri nilai berbeda untuk tiap proses worker. |
| `WORKER_POLL_MS` | `2000` | Seberapa sering worker mencari job baru di antrean. |
| `WORKER_LEASE_SECONDS` | `30` | Masa sewa job. Worker yang mati lebih lama dari ini dianggap hilang dan jobnya diambil worker lain dari checkpoint. |
| `SESSION_TTL_HOURS` | `12` | Masa berlaku sesi login. |
| `COOKIE_SECURE` | `false` | `auto` bila UI dibuka lewat HTTPS dan HTTP sekaligus (bagian 7.4); `true` bila hanya HTTPS. Dengan `true`, cookie sesi tidak dikirim lewat HTTP biasa. |
| `SCHEDULE_TZ` | zona waktu server | Zona waktu jadwal cron job, mis. `Asia/Jakarta`. Admin bisa menimpanya di **Pengaturan → Notifikasi & jadwal**. |
| `NOTIFY_DISPATCH_MS` | `5000` | Interval pengiriman antrean notifikasi. |
| `NOTIFY_ALERT_MS` | `15000` | Interval pemeriksaan lag CDC untuk peringatan. |
| `TELEGRAM_API_BASE` | `https://api.telegram.org` | Hanya bila Telegram harus lewat proxy/mirror internal. |
| `RM_TRUSTED_PROXIES` | (kosong) | Proxy di mesin lain yang `X-Forwarded-For`-nya dipercaya: IP atau CIDR dipisah koma. Loopback selalu dipercaya. Lihat bagian 7. |
| `RM_NOTIFY_ALLOW_PRIVATE` | `0` | `1` = webhook/SMTP notifikasi boleh menuju alamat internal (127.0.0.1, 10/8, 172.16/12, 192.168/16, link-local, nama yang menunjuk ke sana). Bawaan diblokir untuk mencegah SSRF; kanal yang menuju alamat internal gagal permanen dengan pesan yang menyebut variabel ini. Set `1` hanya bila server notifikasi memang di jaringan lokal. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`. Log ditulis ke stdout (journal), JSON per baris. |
| `TEST_SLOW_FACTOR` | `1` | Hanya untuk tes integrasi di mesin lambat; tidak dipakai produksi. |

Variabel penyetelan lanjutan (tidak perlu diubah; hanya bila diminta saat pemecahan masalah):

| Variabel | Bawaan | Arti |
|---|---|---|
| `RM_BATCH_MAX_BYTES` | (otomatis) | Batas byte per batch tulis ke target. |
| `RM_MONGO_WRITE_PARALLEL` | (otomatis) | Jumlah bulk write paralel ke target MongoDB. |
| `RM_SQLSERVER_POLL_MS` | `1000` | Interval polling tabel perubahan CDC SQL Server. |
| `RM_SQLSERVER_WINDOW_TXS` | `2000` | Jumlah transaksi per jendela baca CDC SQL Server. |
| `RM_SQLSERVER_LOCK_WAIT_MS` | `5000` | Lama menunggu kunci tabel sesaat saat menentukan titik sambung snapshot SQL Server. |
| `RM_ORACLE_DEBUG` | (kosong) | Isi apa saja untuk mencetak baris LogMiner ke log (diagnosis saja; bisa memuat data). |

Bukan di `server/.env`:

| Variabel | Arti |
|---|---|
| `API_URL` | Alamat API tujuan Next.js untuk semua `/api/*` (bawaan `http://127.0.0.1:4000`). Dibaca saat web start, dari `Environment=API_URL=…` di unit `rm-web`; tidak perlu build ulang. Penerus `/api/*` ada di `app/api/[...path]/route.ts`: ia meneruskan rantai `X-Forwarded-For` dengan benar (alamat peminta sebenarnya ditambahkan), sehingga klien yang membuka port 3000 langsung tidak bisa memalsukan IP-nya. |
| `NODE_ENV=production` | Mode produksi Next.js dan API; di-set di kedua unit systemd. |

**Tentang `RM_SECRET_KEY`.** Password koneksi (sumber dan target) disimpan terenkripsi dengan kunci ini. Bila kunci hilang atau berubah, password yang tersimpan **tidak bisa didekripsi lagi**: semua koneksi gagal dan password tiap koneksi harus diisi ulang; cadangan database metadata saja tidak cukup untuk memulihkannya. Karena itu:

- simpan salinan `server/.env` di tempat aman (password manager, brankas). `deploy/cadangkan.sh` ikut menyalinnya ke setiap cadangan;
- jangan membuat kunci baru saat memasang ulang di server lain: salin `server/.env` lama;
- bila `RM_SECRET_KEY` dibiarkan kosong, kunci dibuat otomatis sekali di `server/.data/secret.key` (chmod 600). File itu sama pentingnya, dan juga ikut dicadangkan. Disarankan tetap mengisi `RM_SECRET_KEY` agar kunci ada di satu tempat.

## 5. Build

```bash
cd /home/dev/rm
npm run build:all     # .next/ (web) dan server/dist/ (API + worker)
```

Bila API **tidak** di `127.0.0.1:4000` (mis. `PORT=4100`, atau API di server lain), set `Environment=API_URL=http://127.0.0.1:4100` di unit `rm-web` (bagian 6); build tidak perlu diulang. Tanpa itu web meneruskan ke port 4000 (di server dengan instance lain di 4000, permintaan masuk ke instance yang salah).

Build 1–5 menit (42 dtk saat diuji di 2 vCPU, setelah `npm run setup`). Cek cepat sebelum memasang service (Ctrl+C untuk berhenti):

```bash
cd /home/dev/rm/server && node dist/index.js
# di terminal lain:
curl -s http://127.0.0.1:4000/api/health      # {"ok":true,...}
```

Saat start pertama, log menampilkan migrasi skema yang diterapkan.

## 6. Service systemd

Unit ada di `deploy/`. Sesuaikan `User`, `Group`, dan path bila tidak memakai user `dev` dan `/home/dev/rm`.

`deploy/rm-api.service`, baris per baris:

| Baris | Fungsi |
|---|---|
| `After=network-online.target postgresql.service mysqld.service` | Start setelah jaringan dan database lokal (bila ada di server yang sama). Unit yang tidak ada diabaikan. |
| `Wants=network-online.target` | Menunggu jaringan benar-benar siap. |
| `Type=simple` | Proses `node` adalah service itu sendiri. |
| `User=dev`, `Group=dev` | Berjalan sebagai user biasa; `~/.pgpass` user ini yang dipakai. |
| `WorkingDirectory=/home/dev/rm/server` | Folder server; `.env` dibaca dari sini. |
| `Environment=NODE_ENV=production` | Mode produksi. |
| `Environment=WORKER_ID=rm-api-1` | Identitas worker tetap (lihat tabel `.env`). |
| `ExecStart=/usr/bin/node dist/index.js` | Menjalankan hasil build. Sesuaikan path `node` (`command -v node`). |
| `Restart=always`, `RestartSec=3` | Hidup lagi 3 dtk setelah crash; job dilanjutkan dari checkpoint. |
| `KillSignal=SIGTERM`, `TimeoutStopSec=60` | Saat stop/restart, job diberi waktu 60 dtk untuk menulis checkpoint dan berhenti rapi. |
| `WantedBy=multi-user.target` | Start otomatis saat boot (setelah `enable`). |

`deploy/rm-web.service`: sama, dengan `WorkingDirectory=/home/dev/rm`, `Environment=API_URL=http://127.0.0.1:4000` (alamat API, dibaca saat start), dan `ExecStart=/usr/bin/node node_modules/next/dist/bin/next start -H 0.0.0.0 -p 3000` (`-H` alamat dengar, `-p` port). **Bila memakai Nginx (bagian 7), ganti `-H 0.0.0.0` menjadi `-H 127.0.0.1`** supaya UI hanya bisa dibuka lewat HTTPS.

Pasang:

```bash
cd /home/dev/rm
ss -ltnp | grep -E ':(3000|4000) '        # harus kosong; hentikan proses lama per PID (jangan pkill -f)
sudo cp deploy/rm-api.service deploy/rm-web.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rm-api rm-web
systemctl status rm-api rm-web --no-pager
curl -s http://127.0.0.1:4000/api/health
```

Log: `journalctl -u rm-api -f` dan `journalctl -u rm-web -f` (user biasa butuh grup `systemd-journal`).

## 7. Nginx dengan TLS

Nginx di server yang sama menambah HTTPS di depan `rm-web`; port 3000 (HTTP) tetap jalan. Konfigurasi di bawah sudah diuji di VM uji (Rocky Linux 9, Nginx 1.20.1): login lewat browser, cookie, HSTS, polling, body 10 MB, IP klien (laporan `laporan/tls/LAPORAN.md`).

Semua permintaan cukup diteruskan ke web (port 3000); Next.js sendiri meneruskan `/api/*` ke API. UI memakai polling HTTP biasa, tanpa WebSocket atau SSE; header `Upgrade` tetap diteruskan dan buffering dimatikan supaya tidak ada yang perlu diubah bila kelak dipakai. Body permintaan API dibatasi 10 MB; `client_max_body_size` disamakan.

### 7.1 Pasang Nginx

```bash
sudo dnf install -y nginx            # Debian/Ubuntu: sudo apt install -y nginx
sudo setsebool -P httpd_can_network_connect 1     # RHEL dengan SELinux: izinkan Nginx terhubung ke port 3000
```

Server bawaan di `/etc/nginx/nginx.conf` mendengar port 80 dan menampilkan halaman contoh. Bila port 80 tidak dipakai, matikan blok `server { listen 80; ... }` itu (beri tanda `#` di tiap barisnya; simpan salinan dulu: `sudo cp /etc/nginx/nginx.conf /etc/nginx/nginx.conf.bak`).

### 7.2 Sertifikat

**Jaringan internal / uji: self-signed.** Browser akan memperingatkan sampai sertifikat dipercaya (impor `rm-selfsigned.crt` ke perangkat pengguna, atau terima peringatannya).

```bash
sudo deploy/buat-sertifikat-selfsigned.sh            # nama host, localhost, 127.0.0.1, dan semua IPv4 mesin ini
sudo deploy/buat-sertifikat-selfsigned.sh portage.lan 10.0.0.20   # atau nama/IP tertentu
```

Hasil: `/etc/pki/tls/certs/rm-selfsigned.crt` dan `/etc/pki/tls/private/rm-selfsigned.key` (chmod 600), berlaku 825 hari (`RM_SERT_HARI` untuk mengubah). Sidik jari SHA-256 dicetak; bagikan ke pengguna untuk dicocokkan.

**Domain publik: Let's Encrypt** (belum dijalankan di VM uji; butuh nama domain yang mengarah ke server dan port 80 terbuka dari internet untuk verifikasi):

```bash
sudo dnf install -y epel-release && sudo dnf install -y certbot      # Debian/Ubuntu: sudo apt install -y certbot
sudo certbot certonly --standalone -d portage.contoh.id --agree-tos -m admin@contoh.id --no-eff-email \
  --deploy-hook "systemctl reload nginx"
sudo systemctl enable --now certbot-renew.timer      # Debian/Ubuntu: certbot.timer (sudah aktif)
sudo certbot renew --dry-run
```

`--standalone` memakai port 80 sendiri selama verifikasi; konfigurasi di bawah tidak memakai port 80, jadi Nginx tidak perlu dihentikan (bila port 80 dipakai layanan lain, pakai `--webroot`). `--deploy-hook` tersimpan di konfigurasi perpanjangan, sehingga Nginx memuat ulang sertifikat setiap kali diperpanjang.

Lalu di `/etc/nginx/conf.d/rm-tls.conf` ganti `server_name _;` dengan `server_name portage.contoh.id;`, `ssl_certificate` dengan `/etc/letsencrypt/live/portage.contoh.id/fullchain.pem`, dan `ssl_certificate_key` dengan `/etc/letsencrypt/live/portage.contoh.id/privkey.pem`, lalu `sudo nginx -t && sudo systemctl reload nginx`.

### 7.3 Konfigurasi Nginx

```bash
sudo cp deploy/nginx/rm-tls.conf /etc/nginx/conf.d/rm-tls.conf
sudo nginx -t && sudo systemctl enable --now nginx    # sesudahnya: sudo systemctl reload nginx
sudo firewall-cmd --permanent --add-port=8443/tcp && sudo firewall-cmd --reload   # bila firewalld aktif
```

Isi `deploy/nginx/rm-tls.conf` (yang diuji):

```nginx
server {
    listen 8443 ssl http2;            # Nginx 1.25+: `listen 8443 ssl;` lalu `http2 on;`
    listen [::]:8443 ssl http2;
    server_name _;
    server_tokens off;

    ssl_certificate     /etc/pki/tls/certs/rm-selfsigned.crt;
    ssl_certificate_key /etc/pki/tls/private/rm-selfsigned.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:rmtls:10m;
    ssl_session_timeout 1d;

    add_header Strict-Transport-Security "max-age=86400" always;

    client_max_body_size 10m;         # sama dengan batas body API (10 MB)

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;     # ditimpa, bukan ditambah
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Port $server_port;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $rm_connection_upgrade;
        proxy_buffering off;
        proxy_read_timeout 300s;      # ekspor dan validasi penuh bisa lama
        proxy_send_timeout 300s;
    }
}

map $http_upgrade $rm_connection_upgrade {
    default upgrade;
    ''      '';
}
```

Pilihan penting di konfigurasi ini:

- **Port 8443, port 3000 tetap.** `rm-web` tidak diubah; pengguna bisa memakai `https://<server>:8443` atau tetap `http://<server>:3000`. Untuk port standar, ganti `8443` dengan `443`.
- **`X-Forwarded-For $remote_addr`** (ditimpa): klien tidak bisa menyelipkan IP palsu lewat Nginx. Nginx di mesin yang sama adalah loopback, jadi API mempercayainya tanpa pengaturan tambahan.
- **HSTS hanya di blok HTTPS**, `max-age` 1 hari. HSTS berlaku per **nama host**, bukan per port: browser yang menyimpannya akan memaksa `http://<nama>:3000` menjadi `https://<nama>:3000` dan gagal. Browser mengabaikan HSTS dari alamat IP dan dari sertifikat yang tidak dipercaya (self-signed), jadi di VM uji tidak berdampak. Naikkan `max-age` (mis. `31536000`) hanya setelah port 3000 tidak lagi dibuka dengan nama host yang sama.
- **`server_tokens off`**: versi Nginx tidak ditampilkan.

### 7.4 `COOKIE_SECURE`

Dengan `COOKIE_SECURE=true` cookie sesi diberi atribut `Secure`, dan browser **tidak menyimpannya lewat `http://`** kecuali untuk `localhost`/`127.0.0.1`. Diuji dengan browser sungguhan:

| `COOKIE_SECURE` | `https://<server>:8443` | `http://<server>:3000` dari jaringan | `http://localhost:3000` di server |
| --- | --- | --- | --- |
| `false` (bawaan) | login berhasil (cookie tanpa `Secure`) | login berhasil | login berhasil |
| `true` | login berhasil, cookie `Secure` | **login gagal**: API menjawab 200 tetapi browser membuang cookie, pengguna kembali ke halaman login | login berhasil |
| `auto` | login berhasil, cookie `__Secure-rm_session` dengan `Secure` | login berhasil, cookie `rm_session` tanpa `Secure` | login berhasil |

Jadi selama port 3000 dipakai dari jaringan, pakai `auto` atau `false`. Pilihan:

1. **Biarkan `false`** (keadaan sekarang): HTTPS 8443 dan HTTP 3000 sama-sama bisa dipakai. Cookie lewat HTTPS tetap terenkripsi di jaringan, tetapi browser bisa mengirimnya lewat HTTP bila pengguna membuka port 3000 dengan nama host yang sama.
2. **`true` dan hanya HTTPS**: set `COOKIE_SECURE=true` di `server/.env`, ubah `-H 0.0.0.0` menjadi `-H 127.0.0.1` di `/etc/systemd/system/rm-web.service` (port 3000 hanya untuk Nginx), lalu `sudo systemctl daemon-reload && sudo systemctl restart rm-api rm-web` saat tidak ada job `running`. Pengguna harus memakai `https://<server>:8443`.
3. **`auto`** (disarankan selama port 3000 masih dibuka): cookie diberi `Secure` hanya untuk permintaan yang datang lewat HTTPS. API mengenalinya dari `X-Forwarded-Proto: https` yang dipasang Nginx, dan header itu hanya dipercaya dari proxy tepercaya (loopback dan `RM_TRUSTED_PROXIES`). Cookie HTTPS bernama `__Secure-rm_session`, jadi tidak pernah dikirim lewat `http://`. Login lewat 3000 memakai cookie `rm_session` terpisah. Ganti nilainya di `server/.env`, lalu `sudo systemctl restart rm-api` saat tidak ada job `running`. Sesi yang sudah ada tetap berlaku.

Catatan: API mempercayai `X-Forwarded-For` hanya dari proxy di mesin yang sama (loopback: `rm-web` dan Nginx di server ini), untuk audit log dan batas login per IP. Karena itu API harus tetap mendengar di `127.0.0.1` saja.

- Nginx di server yang sama (bagian ini): tidak perlu pengaturan apa pun.
- Proxy atau load balancer di **mesin lain** di depan `rm-web`: daftarkan alamatnya di `RM_TRUSTED_PROXIES` (IP atau CIDR, dipisah koma, mis. `RM_TRUSTED_PROXIES=10.0.0.5, 10.0.1.0/24`), lalu restart `rm-api`. Tanpa itu semua pengguna tercatat dengan IP proxy tersebut, dan batas 5 gagal per IP+akun serta 100 gagal per IP berlaku bersama untuk semua yang login lewat proxy itu: 100 password salah dari siapa pun dalam 15 menit memblokir login semua orang lewat proxy itu. Batas 20 gagal per akun (15 menit) berlaku apa pun pengaturannya.
- Daftarkan hanya proxy yang Anda kendalikan: peminta yang ada di daftar boleh menentukan IP klien lewat `X-Forwarded-For`. Peminta di luar daftar tidak bisa memalsukan IP-nya. Format salah membuat `rm-api` menolak start dengan pesan `RM_TRUSTED_PROXIES tidak valid: "<entri>"` di journal.

## 8. Admin pertama

Buka `https://portage.contoh.id` (atau `http://<server>:3000` tanpa Nginx). Selama belum ada pengguna, halaman **Setup** muncul: isi nama, email, dan password (minimal 10 karakter, dengan huruf dan angka, tidak memuat email atau nama, bukan kata umum seperti `password`). Akun ini menjadi **admin**. Setelah itu halaman setup tertutup permanen; pengguna lain dibuat admin di **Pengaturan → Pengguna** (peran admin, operator, viewer; cakupan akses per pengguna).

| Peran | Boleh | Tidak boleh |
| --- | --- | --- |
| viewer | melihat koneksi, skema, pipeline, job, status, jumlah baris, hasil validasi (jumlah dan kolom yang berbeda), log dan error record **tanpa nilai baris** | contoh data tabel dan pratinjau pipeline (API menjawab 403), payload error record, contoh nilai validasi; nilai di pesan galat dan log disamarkan menjadi `[nilai disembunyikan]`, dan pencarian log hanya di teks yang sudah disamarkan |
| operator | semua milik viewer, termasuk nilai baris; membuat dan menjalankan koneksi, pipeline, job | pengguna, pengaturan aplikasi, kanal notifikasi, log audit |
| admin | semuanya | - |

Cakupan "terbatas" mempersempit ketiganya ke koneksi yang dipilih.

Tanpa browser (mis. server tanpa akses UI), admin pertama bisa dibuat lewat API:

```bash
curl -s -X POST http://127.0.0.1:4000/api/auth/setup -H 'content-type: application/json' \
  -d '{"name":"Admin","email":"admin@contoh.id","password":"<password-kuat>"}'
```

## 9. Koneksi pertama dan job pertama

1. **Koneksi → Koneksi baru**: pilih jenis database, isi host, port, database, user, password, TLS. Klik **Tes koneksi**, lalu **Simpan koneksi**. Buat satu koneksi sumber dan satu target.
2. Di kartu koneksi sumber klik **Skema**: daftar tabel dan kolom terbaca, dan **Prasyarat CDC** menunjukkan apa yang kurang untuk CDC beserta perintah perbaikannya.
3. **Pipeline → Pipeline baru**: pilih sumber dan target, pilih tabel, periksa pemetaan, simpan. **Cek rencana** memeriksa prasyarat dan tipe sebelum job dibuat.
4. **Job → Job baru**: pilih pipeline dan mode (**Snapshot** saja, atau **Snapshot + CDC**). Job berjalan; pantau di halaman detail job (fase, baris, lag, log, Baris gagal).
5. Setelah snapshot selesai, jalankan **Validasi** di detail job (jumlah baris, sampel, atau penuh).

## 10. Prasyarat database sumber

Snapshot saja cukup dengan hak `SELECT`. CDC butuh persiapan di sisi DBA:

| Sumber | Ringkas | Lengkap |
|---|---|---|
| PostgreSQL 10+ | `wal_level = logical`, role dengan `REPLICATION`; tabel tanpa PK: `REPLICA IDENTITY FULL` | [README: Menyiapkan database sumber](../README.md#menyiapkan-database-sumber-untuk-cdc) |
| MySQL 5.7/8.x | binlog `ROW`, `binlog_row_image=FULL`, `server-id`; hak `REPLICATION SLAVE, REPLICATION CLIENT` | [README](../README.md#menyiapkan-database-sumber-untuk-cdc) |
| MongoDB 4.0+ | replica set atau sharded cluster (change streams) | [README](../README.md#menyiapkan-database-sumber-untuk-cdc) |
| Oracle 19c+ | ARCHIVELOG, supplemental logging, user dengan hak LogMiner | [README: Oracle](../README.md#oracle) |
| SQL Server 2019+ | edisi Standard/Enterprise (Express tidak punya Agent), CDC database dan tabel, SQL Server Agent berjalan | [README: SQL Server](../README.md#sql-server) |

Halaman **Prasyarat CDC** di aplikasi memeriksa semuanya dan menampilkan perintah perbaikan.

## 11. Cadangan dan pemulihan

Yang harus dicadangkan: **database metadata** dan **`server/.env`** (berisi `RM_SECRET_KEY`), plus `server/.data/secret.key` bila kunci dibuat otomatis. Data sumber/target tidak termasuk; itu tanggung jawab database masing-masing.

**Cadangan manual:**

```bash
/home/dev/rm/deploy/cadangkan.sh -d /home/dev/cadangan-portage -n 14
```

Hasilnya folder `portage-YYYYmmdd-HHMMSS/` berisi `metadata.dump` (`pg_dump -Fc`), `env`, `secret.key` (bila ada), dan `INFO` (waktu, versi kode, jumlah tabel). Semua chmod 600, folder chmod 700. Skrip menolak berjalan bila folder tujuan bisa dibaca grup/orang lain, menyimpan `-n` cadangan terbaru, dan tidak menghentikan `rm-api` (`pg_dump` konsisten tanpa mengunci tulisan). Isi `.env` dan password tidak pernah dicetak.

**Cadangan harian otomatis** (timer systemd, pukul 02:30):

```bash
sudo cp deploy/rm-cadangan.service deploy/rm-cadangan.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rm-cadangan.timer
systemctl list-timers rm-cadangan.timer --no-pager
sudo systemctl start rm-cadangan.service && journalctl -u rm-cadangan.service -n 5 --no-pager   # uji sekali sekarang
```

Salin folder cadangan ke mesin lain secara berkala (mis. `rsync -a --chmod=D700,F600`): cadangan di disk yang sama tidak menolong bila disknya rusak.

**Pemulihan:**

```bash
sudo systemctl stop rm-api                         # API harus mati; skrip menolak bila port API masih dipakai
/home/dev/rm/deploy/pulihkan.sh -d /home/dev/cadangan-portage terbaru     # atau nama folder tertentu
sudo systemctl start rm-api
journalctl -u rm-api -n 20 --no-pager
```

`pulihkan.sh` memeriksa cadangan, meminta konfirmasi (`YA`; lewati dengan `-y`), membuat database metadata bila belum ada, lalu `pg_restore --clean` dalam satu transaksi (gagal = database tidak berubah). `server/.env` dan `secret.key` disalin dari cadangan hanya bila belum ada; bila sudah ada tetapi `RM_SECRET_KEY` berbeda, skrip memperingatkan. Pakai `-e` untuk menimpanya (mis. memasang ulang di server baru).

Setelah pemulihan, checkpoint CDC kembali ke saat cadangan dibuat: job CDC melanjutkan dari posisi itu dan menerapkan ulang perubahan sesudahnya (upsert, tidak dobel untuk tabel berkunci). Slot replikasi PostgreSQL, binlog MySQL, oplog MongoDB, redo/archive Oracle, atau tabel perubahan SQL Server harus masih menyimpan posisi itu; bila tidak, pilih **Ulangi snapshot** di job.

**Pindah ke server baru:** pasang bagian 1–5 di server baru (tanpa membuat `RM_SECRET_KEY` baru), salin folder cadangan, jalankan `pulihkan.sh -e <folder>`, lalu bagian 6–7.

### Pemantauan disk

Disk penuh menghentikan PostgreSQL, MySQL, dan MongoDB sekaligus. `deploy/cek-disk.sh` memeriksa pemakaian ruang dan inode tiap filesystem (bawaan: `/`, folder rumah, `/var/lib/pgsql`, `/var/lib/mysql`) dan menulis peringatan ke journal bila ada yang di atas ambang (bawaan 85%). Skrip hanya membaca, tidak menghapus apa pun.

```bash
sudo cp deploy/rm-cek-disk.service deploy/rm-cek-disk.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rm-cek-disk.timer        # tiap 15 menit, mulai 5 menit setelah boot
systemctl list-timers rm-cek-disk.timer --no-pager
journalctl -u rm-cek-disk.service -p warning --since -1d --no-pager   # peringatan saja
```

- Ambang: ubah `Environment=RM_DISK_AMBANG=85` lewat `sudo systemctl edit rm-cek-disk.service`, atau jalankan manual `deploy/cek-disk.sh -p 80 / /data`.
- Saat melewati ambang, unit keluar 1 dan tampil di `systemctl --failed` sampai pemeriksaan berikutnya lolos. Pesan berprioritas *warning*, jadi alat yang membaca journal (mis. `journalctl -p warning`, rsyslog, Prometheus node exporter dengan systemd collector) bisa meneruskannya.
- Uji peringatan sekali: `deploy/cek-disk.sh -p 1` (keluar 1, mencetak baris `PERINGATAN`).

Bila disk hampir penuh, periksa berurutan:

1. `df -h` dan `sudo du -xh --max-depth=2 / | sort -rh | head -30`.
2. **Berkas terhapus yang masih dibuka proses** (`sudo lsof -nP +L1`). Ruangnya tidak tampil di `du` dan baru kembali saat proses itu berhenti; contohnya log yang dihapus tetapi masih ditulisi.
3. Binlog MySQL: `SHOW BINARY LOGS;`, lalu `PURGE BINARY LOGS BEFORE NOW() - INTERVAL 1 DAY;`. Atur `binlog_expire_logs_seconds` (mis. `172800` = 2 hari) di `my.cnf`. Jangan memangkas binlog yang masih dibutuhkan job CDC dari MySQL yang sedang dijeda.
4. Slot replikasi PostgreSQL yang tertinggal menahan WAL: `SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) FROM pg_replication_slots;`. Slot milik job yang sudah dihapus boleh di-drop.
5. Cadangan lama di folder cadangan (`-n` di `cadangkan.sh` mengatur berapa yang disimpan), `journalctl --vacuum-size=200M`, `dnf clean all`.

## 12. Meningkatkan versi

Urutan: **cadangkan → pull → build → restart → cek log migrasi.**

```bash
cd /home/dev/rm
# 1. Buka halaman Job di UI, filter "Berjalan". Sebaiknya tunggu job yang sedang SNAPSHOT selesai.
#    Job CDC aman di-restart: berhenti rapi (checkpoint) dan lanjut sendiri setelah API hidup lagi.
# 2. Cadangkan
deploy/cadangkan.sh -d /home/dev/cadangan-portage -n 14
# 3. Ambil kode baru
git fetch origin && git checkout main && git pull --ff-only origin main
# 4. Dependensi (bila package-lock berubah) dan build
npm run setup
npm run build:all          # API bukan di :4000? set API_URL di unit rm-web
# 5. Restart
sudo systemctl restart rm-api rm-web
# 6. Cek migrasi dan kesehatan
journalctl -u rm-api --since '-2 min' --no-pager | grep -iE 'migra|error' || true
curl -s http://127.0.0.1:4000/api/health; echo
```

Migrasi skema metadata berjalan otomatis saat `rm-api` start, hanya maju, dan tercatat di tabel `schema_migrations`. Bila build gagal, service lama tetap berjalan dengan build sebelumnya sampai di-restart; perbaiki dulu, jangan restart. Bila versi baru bermasalah setelah migrasi: `git checkout <hash-lama>`, build, lalu pulihkan cadangan langkah 2 (migrasi tidak bisa dibatalkan otomatis).

## 13. Pemecahan masalah

| # | Gejala | Penyebab | Solusi |
|---|---|---|---|
| 1 | `rm-api` restart terus; log `password authentication failed` atau `Ident authentication failed` | Password metadata tidak ada di `~/.pgpass` user service, atau `pg_hba.conf` memakai `ident` | Bagian 3: isi `~/.pgpass` (chmod 600) untuk user di `User=`; ubah `ident` ke `scram-sha-256`. |
| 2 | Semua koneksi gagal setelah pindah server/pasang ulang dengan `Unsupported state or unable to authenticate data` | `RM_SECRET_KEY` (atau `server/.data/secret.key`) berbeda dari saat koneksi disimpan | Pulihkan `server/.env` lama (`pulihkan.sh -e`). Bila kunci benar-benar hilang, isi ulang password tiap koneksi. |
| 3 | Login berhasil tetapi langsung keluar lagi / tidak bisa login lewat HTTP | `COOKIE_SECURE=true` sementara UI dibuka lewat `http://` | Buka lewat HTTPS (bagian 7), atau `COOKIE_SECURE=false` bila memang tanpa TLS. |
| 4 | `502 Bad Gateway` dari Nginx | `rm-web` mati, port salah, atau SELinux memblokir Nginx | `systemctl status rm-web`; `sudo setsebool -P httpd_can_network_connect 1`. |
| 5 | `EADDRINUSE` saat service start | Proses lama (manual `npm start`/`node dist/index.js`) masih memegang port | `ss -ltnp | grep -E ':(3000|4000) '`, hentikan per PID. Jangan `pkill -f` (ikut membunuh shell sendiri). |
| 6 | Disk sumber PostgreSQL penuh oleh WAL | Replication slot `rm_slot_…` tertinggal dari job yang tidak dibersihkan | Hapus job lewat aplikasi (slot ikut dihapus), atau `SELECT pg_drop_replication_slot('rm_slot_…')` untuk slot tanpa job. |
| 7 | Job CDC MySQL gagal `BINLOG_GONE` | Binlog sudah di-purge sebelum job membaca (job lama dijeda terlalu lama, `binlog_expire_logs_seconds` kecil) | **Ulangi snapshot** di job; perbesar retensi binlog. |
| 8 | Job CDC SQL Server tampak macet atau prasyarat "job capture" merah | SQL Server Agent mati, atau edisi Express (tanpa Agent) | Nyalakan Agent; CDC butuh Standard/Enterprise. Snapshot saja tetap bisa. (Laporan SQL Server, temuan 7.) |
| 9 | Snapshot sumber Oracle gagal `ORA-01466` atau `ORA-00904` | Tabel di-ALTER (atau supplemental log baru ditambahkan) tepat sebelum/saat snapshot | Tunggu beberapa detik setelah DDL lalu ulangi; job baru otomatis menunggu. (Laporan Oracle, temuan 7 dan 16.) |
| 10 | Job lambat atau "Menunggu slot worker kosong" | Semua `WORKER_SLOTS` terpakai, atau kuota per koneksi tercapai | Naikkan `WORKER_SLOTS` (RAM ±50 MB per job aktif), jalankan worker kedua dengan `WORKER_ID` berbeda, atau longgarkan kuota koneksi. (Laporan stres, T4.) |
| 11 | Baris masuk daftar **Baris gagal** setelah kolom sumber diperlebar (`int → bigint`, varchar lebih panjang) | Perubahan tipe di sumber tidak terlihat dari event CDC | Perlebar kolom target yang sama, lalu **Coba ulang** di tab Baris gagal. (Laporan ketahanan, temuan 10.) |
| 12 | Halaman `next dev` menolak dibuka dari IP lain | Mode pengembangan hanya melayani `localhost` | Pakai mode produksi (service `rm-web`), bukan `npm run dev`. |

Log lebih rinci: set `LOG_LEVEL=debug` di `server/.env`, `sudo systemctl restart rm-api`, lalu `journalctl -u rm-api -f`. Kembalikan ke `info` setelahnya.
