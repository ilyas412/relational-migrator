# Tugas VM: konektor Oracle (snapshot + CDC LogMiner), dua arah dengan PG, MySQL, MongoDB

Kerjakan sebagai user `dev` di `~/rm`, mulai dari `main` terbaru. Baca `AGENTS.md`, `HANDOFF.md`, `README.md`, lalu pelajari konektor yang ada (`server/src/connectors/types.ts`, `registry.ts`, `postgres/`, `mysql/`, `mongodb/`) dan cara uji matriks (`server/scripts/matrix.ts`, `laporan/matriks-db/`) sebelum menulis kode. Kerjakan bertahap sampai selesai tanpa menunggu persetujuan untuk tiap langkah. Penggabungan ke `main` bukan bagian tugas ini: hasilnya di-push ke cabang dan direview lebih dulu.

Keputusan pengguna: target **Oracle 19c** (kode juga harus jalan di 21c/23ai), CDC lewat **LogMiner**, uji dengan **Oracle Free di VM** (container). SQL Server menyusul di tugas terpisah setelah ini.

## Aturan
- Jangan cetak password, isi `~/rahasia.txt`, `~/mongo-rm.uri`, atau `.env`. Password Oracle uji dibuat acak, disimpan di `~/oracle-rm.env` (chmod 600), tidak dicetak, tidak di-commit.
- Uji PG/MySQL hanya database `st_*`/`mx_*`; Mongo hanya `rm_mx_*` (batas 20 rb dokumen per koleksi) dan semuanya dibersihkan. Di Oracle hanya schema/user uji berawalan `RM_` di PDB uji.
- Jangan push ke `main`, jangan force push. Kerjakan di cabang `fase2/oracle`, push sering (tiap tahap yang lolos tes).
- Sumber daya VM kecil (2 CPU, 7,8 GB): batasi Oracle (SGA+PGA ≤ 2 GB). Hentikan container Oracle saat tidak dipakai. Cek disk sebelum memasang (butuh ±10 GB kosong); bila kurang, berhenti dan laporkan.
- Bila sesuatu di luar kode menghalangi (image container tidak bisa diunduh, paket tidak bisa dipasang, sudo ditolak), berhenti di situ dan laporkan apa yang dibutuhkan; jangan mencari jalan pintas.

## Tahap 0 — Oracle uji
1. Pasang `podman` (`sudo dnf install -y podman`) bila belum ada. Unduh `docker.io/gvenzl/oracle-free:23-slim-faststart` (cadangan: `container-registry.oracle.com/database/free:latest`). Jalankan sebagai layanan user/systemd dengan volume data, port 1521 hanya di 127.0.0.1, memori dibatasi.
2. Siapkan untuk CDC: `ARCHIVELOG` aktif, `ALTER DATABASE ADD SUPPLEMENTAL LOG DATA`, user umum LogMiner (`C##RM_CDC`) dengan hak minimum yang didokumentasikan (`LOGMINING`, `SELECT ANY TRANSACTION`, `SELECT_CATALOG_ROLE`, `FLASHBACK ANY TABLE` bila dipakai, `EXECUTE ON DBMS_LOGMNR`, dsb. — catat persis), serta user aplikasi uji di PDB `FREEPDB1`.
3. Tulis skrip penyiapan yang bisa diulang di `server/scripts/oracle-uji.sh` (tanpa password di dalamnya).

## Tahap 1 — konektor dasar (`server/src/connectors/oracle/`)
- Driver `oracledb` mode **thin** (tanpa Instant Client). Tambahkan `"oracle"` ke `DbType`, registry, `DEFAULT_PORTS` (1521), validasi API koneksi, dan UI (form koneksi: host, port, **service name** sebagai `database`, user, password, opsi SSL/TCPS; label/ikon "Oracle"). Koneksi ke service name PDB.
- `test`, `introspect`/`listTables` (satu kueri per schema dari `ALL_TAB_COLUMNS`, `ALL_CONSTRAINTS`, `ALL_CONS_COLUMNS`, `ALL_IND_COLUMNS`; jangan per tabel — ingat temuan B9), `sampleRows`, `countRows` (perkiraan dari `ALL_TABLES.NUM_ROWS` bila ada), `checkPrerequisites` (ARCHIVELOG, supplemental logging minimal + per tabel, hak user, versi, ukuran redo/retensi arsip; pesan perbaikan dalam bahasa Indonesia untuk DBA).
- **Pemetaan tipe** ke tipe kanonik (lihat konektor lain) dan sebaliknya sebagai target: `NUMBER(p,s)` (termasuk `NUMBER` tanpa presisi → decimal tanpa kehilangan presisi; `NUMBER(1)`/`NUMBER(p,0)` kecil → integer), `FLOAT`, `BINARY_FLOAT/DOUBLE`, `VARCHAR2/NVARCHAR2/CHAR/NCHAR` (byte vs char semantics), `CLOB/NCLOB`, `BLOB/RAW`, **`DATE` (berisi jam!)**, `TIMESTAMP`, `TIMESTAMP WITH TIME ZONE`, `WITH LOCAL TIME ZONE`, `INTERVAL`, `ROWID`, `JSON` dan `BOOLEAN` (23ai saja; di 19c target boolean → `NUMBER(1)` dengan CHECK), `XMLTYPE` (boleh sebagai teks). Perhatikan: **di Oracle string kosong = NULL** (dokumentasikan dan tangani di validasi agar `''` dari sumber lain tidak dihitung beda palsu, atau laporkan sebagai peringatan pemetaan); identifier huruf besar dan quoting; panjang identifier 128; batas 1.000 item untuk `IN`.
- **Snapshot**: chunk berdasarkan kunci (seperti PG/MySQL), konsisten dengan `AS OF SCN` (flashback query) pada SCN awal snapshot; pembaca paralel mematuhi `maxParallelReaders`; LOB dibaca sebagai string/Buffer tanpa memakan memori berlebih (ingat B1: baris besar).
- **Target**: buat tabel (DDL dengan tipe hasil pemetaan, kunci utama), tulis dengan `executeMany` + `MERGE` untuk upsert dan delete per kunci, batch sesuai ukuran; error per baris masuk error records (pola `writeWithIsolation`).

## Tahap 2 — CDC LogMiner
- `prepareCdc`: catat SCN awal (`CURRENT_SCN`), pastikan supplemental logging (minimal `PRIMARY KEY` per tabel, atau `ALL` bila tidak ada kunci) — jangan mengubah database tanpa izin: bila belum aktif, `checkPrerequisites` memberi perintah untuk DBA.
- `streamChanges`: sesi LogMiner berulang per rentang SCN dari CDB root dengan user `C##RM_CDC` (kalau sumber PDB: filter `SRC_CON_NAME`/`CON_ID`), `DICT_FROM_ONLINE_CATALOG`, `COMMITTED_DATA_ONLY`; tambahkan sendiri file log online/arsip yang relevan (19c+ tidak punya `CONTINUOUS_MINE`). Kelompokkan per transaksi (`XID`), posisi = `{ scn, commitScn, … }` sehingga resume dari checkpoint tidak menggandakan atau melewatkan transaksi.
- Rekonstruksi baris: hindari parser SQL_REDO penuh yang rapuh. Saran: untuk insert/update baca baris lengkap per kunci dengan `AS OF SCN <commit_scn>` (gabungkan per batch), untuk delete ambil nilai kunci dari redo (kolom kunci ada karena supplemental logging PK). Bila memilih parser SQL_REDO, uji tipe tepi (kutip, `TO_DATE`, `HEXTORAW`, `TO_TIMESTAMP_TZ`, LOB) dengan tes unit.
- DDL saat CDC berjalan (tambah kolom, rename) mengikuti `schema-evolution.ts` seperti PG/MySQL; `TRUNCATE` diteruskan.
- `cdcBacklog` (dipakai lag B2): selisih `CURRENT_SCN` terhadap SCN yang sudah diterapkan, plus waktu SCN (`SCN_TO_TIMESTAMP`), dan peringatan bila arsip yang dibutuhkan sudah terhapus (resume tidak mungkin → pesan jelas, bukan error samar).
- Jeda/lanjutkan, restart `rm-api`, dan "Selesaikan CDC" harus aman; tidak ada sesi LogMiner yang tertinggal.

## Tahap 3 — tes dan uji
- Tes unit (pemetaan tipe, parser/rekonstruksi, posisi) dan tes integrasi `server/test/integration/oracle.test.ts` yang otomatis dilewati bila `ORACLE_TEST_URL` tidak ada (supaya sandbox/CI tanpa Oracle tetap hijau), plus pola tes e2e yang ada (snapshot, CDC, jeda/lanjutkan, validasi 0 beda).
- Perluas `server/scripts/matrix.ts` dengan arah Oracle: **ora-pg, pg-ora, ora-my, my-ora, ora-mg, mg-ora, ora-ora** — data uji yang sama seperti laporan matriks (baris tepi: NULL, Unicode, kutip/backslash/baris baru, teks 10 KB, decimal ekstrem, tanggal 1970/2038/2099/29 Feb), langkah yang sama (snapshot → validasi full → CDC 100/100/50 + batch 2.000 + ubah kunci → validasi → jeda/lanjut → validasi → selesaikan → tanpa sisa). Jalankan satu per satu, catat metrik.
- Jalankan juga sebagian uji ketahanan yang relevan untuk Oracle (`ketahanan.ts`): sumber mati/restart container, `kill -9` rm-api, tambah kolom, password diganti — minimal 8 skenario, ×2 arah (ora-pg, pg-ora).
- Semua tes lama tetap lolos (`npm run typecheck`, `npm run lint`, `npm test`).

## Tahap 4 — dokumen
- README: Oracle di daftar database, persiapan DBA (ARCHIVELOG, supplemental logging, hak user CDC — persis), pemetaan tipe, keterbatasan (string kosong = NULL, LOB besar, retensi arsip).
- HANDOFF: betulkan status. Fase 2 belum selesai sampai Oracle **dan** SQL Server ada; tulis "Fase 2: notifikasi, jadwal, hak akses selesai; Oracle (cabang `fase2/oracle`) dalam review; SQL Server berikutnya". Jangan tulis "selesai" untuk sesuatu yang belum digabung.

## Laporan
`laporan/oracle/LAPORAN.md`: versi Oracle uji, cara penyiapan, tabel hasil 7 arah × langkah, ketahanan, metrik (baris/dtk, lag), temuan dan keterbatasan, daftar hal yang belum. Push semuanya ke `fase2/oracle`. Di akhir tampilkan satu layar: hasil per arah, hasil tes, temuan terpenting, dan link compare https://github.com/ilyas412/relational-migrator/compare/main...fase2/oracle?expand=1 (jangan dibuat PR atau digabung sendiri).
