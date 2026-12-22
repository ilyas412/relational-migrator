# Fase 4 Tahap 4: TLS lewat Nginx (8443, self-signed)

Cabang `fase4/tls`, dari `origin/main` e9d3cea. Tanggal uji: 22 Desember 2026.

## Ringkasan

| Hal | Hasil |
| --- | --- |
| Nginx TLS di 8443 untuk `rm-web` | **Terpasang dan aktif di VM** (Nginx 1.20.1, TLS 1.2/1.3, HTTP/2). Port 3000 (HTTP) tidak diubah |
| Sertifikat | self-signed RSA 3072, SAN `127.0.0.1`, `192.168.0.62`, `localhost`, `training3`, berlaku sampai 26 Mar 2029 |
| Login curl `-k` lewat 8443 (produksi) | 200, `/api/auth/me` 200 (peran admin) |
| Login Playwright `ignoreHTTPSErrors` lewat 8443 (produksi, akun admin nyata) | masuk ke beranda, 6 halaman 0 pelanggaran CSP, polling API 5 respons 0 gagal |
| Cookie `Secure` | `COOKIE_SECURE=true` → cookie `Secure` tersimpan lewat HTTPS; **merusak login HTTP :3000 dari jaringan** → produksi tetap `false`, pilihan di bagian 4 |
| HSTS hanya di HTTPS | 8443: `max-age=86400`; :3000: tidak ada |
| SSE/WebSocket lewat proxy | **tidak berlaku**: aplikasi memakai polling HTTP (SWR), tanpa SSE/WebSocket; `Upgrade` tetap diteruskan, buffering mati; polling lewat proxy diuji |
| `RM_TRUSTED_PROXIES` dengan Nginx lokal | IP klien asli tercatat, `X-Forwarded-For` palsu lewat Nginx diabaikan, proxy terdaftar dipercaya, format salah ditolak. Uji memakai kode cabang `fase4/keamanan-lanjutan` |
| Temuan | rewrite `/api` Next.js membuat IP bisa dipalsukan lewat port 3000 langsung (sudah ada di main); **diperbaiki di cabang `fase4/keamanan-lanjutan`** (commit 78804690), diuji di sini |
| PEMASANGAN | bagian 7 ditulis ulang: konfigurasi yang diuji, sertifikat self-signed, Let's Encrypt (tidak dijalankan), `COOKIE_SECURE`, HSTS |

## 1. Yang dipasang di VM

| Perubahan | Rincian |
| --- | --- |
| Paket | `nginx-1.20.1-32.el9_9.2.rocky.0.1` dari repo Rocky AppStream; `systemctl enable --now nginx` |
| Konfigurasi | `/etc/nginx/conf.d/rm-tls.conf` = `deploy/nginx/rm-tls.conf` (identik, dicek `diff`) |
| Server bawaan port 80 | blok `server { listen 80; … }` di `/etc/nginx/nginx.conf` diberi `#` (cadangan `/etc/nginx/nginx.conf.bak-20261222`). Port 80 tidak terbuka |
| Sertifikat | `deploy/buat-sertifikat-selfsigned.sh` → `/etc/pki/tls/certs/rm-selfsigned.crt`, kunci `/etc/pki/tls/private/rm-selfsigned.key` (600). SHA-256 `34:7C:70:F5:EF:40:C0:5A:E0:B6:BE:FD:0A:0A:4E:A4:DC:60:BA:50:8B:1F:C5:43:FA:5B:05:22:BC:E9:68:1C` |
| SELinux | `setsebool -P httpd_can_network_connect 1` (SELinux saat ini permissive; boolean disiapkan agar tetap jalan bila enforcing) |
| firewalld | tidak aktif, tidak diubah |
| `rm-web`, `rm-api`, `server/.env` | **tidak diubah, tidak di-restart** |

Port yang mendengar setelah pemasangan: `127.0.0.1:4000` (API), `0.0.0.0:3000` (web), `0.0.0.0:8443` dan `[::]:8443` (Nginx).

## 2. Uji di produksi (`rm-web` :3000 di belakang Nginx :8443)

Bukti lengkap: `hasil/produksi.txt`, `hasil/produksi-https-8443.json`.

| Uji | Hasil |
| --- | --- |
| `nginx -t` | ok |
| TLS | TLSv1.3, `TLS_AES_256_GCM_SHA384`; TLS 1.1 ditolak; verifikasi 18 (self-signed, sesuai harapan) |
| `GET https://192.168.0.62:8443/login` | HTTP/2 200; `server: nginx` (tanpa versi); CSP, `X-Frame-Options`, `nosniff` dari aplikasi utuh; `strict-transport-security: max-age=86400` |
| `GET http://192.168.0.62:3000/login` | HTTP/1.1 200, tanpa HSTS |
| `GET https://…:8443/api/health` | 200 lewat HTTP/2 |
| Port 80 | tertutup |
| Login curl lewat 8443 / lewat 3000 | 200 / 200; `/api/auth/me` 200 |
| Playwright lewat 8443 (login form, akun admin nyata) | masuk ke `/`; `/`, `/connections`, `/pipelines`, `/pipelines/new`, `/jobs`, `/settings` 0 pelanggaran CSP; polling 8 detik di `/jobs`: 5 respons API, 0 gagal; HSTS ada; 0 galat halaman |

## 3. Uji di instans uji (API cabang `fase4/keamanan-lanjutan` :4100, web :3100, Nginx uji :8444 → :3100)

Klien memakai alamat LAN mesin (192.168.0.62), bukan loopback, agar mewakili pengguna di jaringan. Nginx uji memakai salinan `deploy/nginx/rm-tls.conf` dengan port 8444 → 3100, dihapus setelah uji. Bukti: `hasil/uji-instans.txt`, `hasil/A-*.json`, `hasil/D-*.json`, tangkapan layar.

### 3.1 IP klien dan `RM_TRUSTED_PROXIES`

| Skenario | `RM_TRUSTED_PROXIES` | Login | IP tercatat di sesi |
| --- | --- | --- | --- |
| lewat Nginx `https://192.168.0.62:8444`, `X-Forwarded-For` palsu 203.0.113.7 | kosong | 200 | **192.168.0.62** (asli) |
| langsung `http://192.168.0.62:3100` (Next.js), `X-Forwarded-For` palsu 203.0.113.8 | kosong | 200 | **192.168.0.62** (asli) |
| lewat Nginx dari loopback `https://127.0.0.1:8444`, palsu 203.0.113.9 | kosong | 200 | 127.0.0.1 (Nginx menimpa header) |
| langsung `http://192.168.0.62:3100`, `X-Forwarded-For` 203.0.113.10 | `192.168.0.62` | 200 | **203.0.113.10** (peminta terdaftar dipercaya) |
| lewat Nginx `https://192.168.0.62:8444`, palsu 203.0.113.11 | `192.168.0.62` | 200 | 192.168.0.62 (Nginx menimpa header) |
| API start dengan `RM_TRUSTED_PROXIES=10.0.0.5,bukan-ip` | - | - | API berhenti, exit 1: `RM_TRUSTED_PROXIES tidak valid: "bukan-ip"` |

Batas login per IP+akun lewat Nginx dengan `X-Forwarded-For` berganti di setiap percobaan: `401 401 401 401 401 429 429` (pemalsuan tidak mengelakkan batas).

**Temuan.** Putaran pertama uji ini memakai web dari build cabang `fase4/keamanan-lanjutan` sebelum perbaikan: permintaan langsung ke 3100 dengan `X-Forwarded-For: 203.0.113.8` tercatat sebagai **203.0.113.8**. Penyebab: rewrite `/api` Next.js meneruskan `X-Forwarded-For` klien apa adanya tanpa menambah alamat peminta (dibuktikan dengan server gema). Celah ini juga ada di main/produksi untuk akses langsung ke port 3000; lewat Nginx 8443 aman karena Nginx menimpa header. Perbaikan (penerus `/api` sendiri yang membangun rantai `X-Forwarded-For` dengan benar) masuk ke cabang `fase4/keamanan-lanjutan`, dijelaskan di `laporan/keamanan-lanjutan/LAPORAN.md` bagian 2b. Tabel di atas adalah hasil setelah perbaikan.

### 3.2 `COOKIE_SECURE`

| `COOKIE_SECURE` | Alamat | Login API | Cookie tersimpan di browser | Hasil |
| --- | --- | --- | --- | --- |
| false | `https://192.168.0.62:8444` | 200 | ya, tanpa `Secure` | masuk; HSTS ada |
| false | `http://192.168.0.62:3100` | 200 | ya, tanpa `Secure` | masuk; tanpa HSTS |
| true | `https://192.168.0.62:8444` | 200, `Set-Cookie` dengan `Secure` | ya, `Secure`, HttpOnly, SameSite=Lax | masuk, 0 pelanggaran CSP, polling 5/0 |
| true | `http://192.168.0.62:3100` | 200, `Set-Cookie` dengan `Secure` | **tidak** (dibuang browser) | **kembali ke halaman login** (`hasil/D-http-3100-setelah-login.png`) |
| true | `http://127.0.0.1:3100` | 200 | ya (`localhost` dianggap aman oleh browser) | masuk |

### 3.3 Lain-lain lewat proxy

| Uji | Hasil |
| --- | --- |
| Body 9 MB / 11 MB ke `/api/auth/login` lewat Nginx + Next | 400 / 413, sama dengan langsung ke API (batas 10 MB) |
| Header respons API lewat 8444 | `x-frame-options: DENY`, `x-content-type-options: nosniff`, HSTS |
| Logout lewat 8444 | 200, `Set-Cookie: rm_session=; Max-Age=0` utuh |
| API mati, `/api` lewat 8444 | 502 `{"error":"API tidak dapat dihubungi. Periksa service rm-api."}` |
| Polling SWR halaman Job lewat 8444 | 5 respons dalam 8 detik, 0 gagal |

## 4. `COOKIE_SECURE`: pilihan (butuh keputusan)

`COOKIE_SECURE=true` merusak login lewat `http://<server>:3000` dari jaringan (bagian 3.2), dan port 3000 harus tetap jalan (keputusan pemilik), jadi produksi **tetap `false`**. Pilihan:

1. **Biarkan `false`** (sekarang): 8443 dan 3000 sama-sama bisa dipakai. Cookie terenkripsi lewat HTTPS, tetapi browser bisa mengirimnya lewat HTTP bila pengguna membuka port 3000 dengan nama host yang sama.
2. **`true` + hanya HTTPS**: `COOKIE_SECURE=true`, `rm-web` dengar di `127.0.0.1` saja, pengguna wajib `https://…:8443`. Bertentangan dengan keputusan "port 3000 tetap jalan" untuk akses dari jaringan.
3. **Mode otomatis** (perlu kode): cookie `Secure` hanya untuk permintaan yang datang lewat HTTPS (berdasarkan `X-Forwarded-Proto` dari proxy tepercaya).

## 5. Dokumentasi

`docs/PEMASANGAN.md` bagian 7 ditulis ulang: 7.1 pasang Nginx (SELinux, mematikan server port 80 bawaan), 7.2 sertifikat (self-signed dengan skrip; Let's Encrypt dengan certbot `--standalone` dan `--deploy-hook`, **tidak dijalankan** karena VM tanpa domain publik), 7.3 konfigurasi yang diuji beserta alasan tiap pilihan (header ditimpa, HSTS per nama host, `server_tokens off`), 7.4 `COOKIE_SECURE` dengan tabel hasil uji. Catatan proxy tepercaya di akhir bagian 7 sengaja tidak diubah di cabang ini karena cabang `fase4/keamanan-lanjutan` mengubahnya (`RM_TRUSTED_PROXIES`); setelah keduanya digabung, catatan itu berlaku untuk keduanya.

Berkas baru: `deploy/nginx/rm-tls.conf`, `deploy/buat-sertifikat-selfsigned.sh`.

## 6. Insiden kecil selama uji

Satu putaran uji (web cabang dengan penerus `/api` baru) dijalankan tanpa `API_URL`. Penerus baru membaca `API_URL` saat start dan bawaannya `127.0.0.1:4000`, sehingga permintaan uji itu masuk ke **API produksi**: sekitar 17 percobaan login gagal (sebagian 429) untuk akun `admin@tls.uji` yang tidak ada, 2 body besar (ditolak 400/413), dan 1 logout tanpa sesi. Diperiksa di database produksi (hanya baca): login gagal tidak dicatat di `audit_log`, tidak ada sesi atau data baru. Pencatat gagal login ada di memori dan kedaluwarsa dalam 15 menit; akun nyata tidak terdampak. Skrip uji diperbaiki dan putaran diulang.

## Butuh keputusan

- `COOKIE_SECURE` (bagian 4).
- `max-age` HSTS: 1 hari selama port 3000 dipakai dengan nama host yang sama; naikkan setelah port 3000 tidak dibuka lagi.
- Port 8443 atau 443 untuk HTTPS, dan domain untuk Let's Encrypt.
- Urutan merge: `fase4/keamanan-lanjutan` sebelum `fase4/tls` (perbaikan IP palsu dan `RM_TRUSTED_PROXIES` ada di sana). Setelah keduanya digabung, kalimat di bagian 6 PEMASANGAN "Bila memakai Nginx, ganti `-H 0.0.0.0` menjadi `-H 127.0.0.1`" sebaiknya dibaca bersama bagian 7.4 (sekarang pilihan, bukan keharusan); tidak diubah di sini agar tidak bentrok dengan cabang lain.
