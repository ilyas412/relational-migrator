#!/usr/bin/env bash
# Oracle uji untuk konektor Oracle: Oracle Database Free (container podman rootless, layanan systemd user).
#
#   server/scripts/oracle-uji.sh pasang      # sekali: password acak, container, ARCHIVELOG, supplemental log, user
#   server/scripts/oracle-uji.sh mulai|henti|status
#   server/scripts/oracle-uji.sh sql [root|pdb] < perintah.sql   # SQL*Plus sebagai SYSDBA (root = CDB$ROOT)
#   server/scripts/oracle-uji.sh bersihkan-arsip [jam|Nm]        # hapus archived log lebih tua dari N jam (bawaan 6) atau N menit ("20m")
#   server/scripts/oracle-uji.sh redo <MB> [grup]                # ganti grup redo menjadi <grup> x <MB> (bawaan 3); uji ukuran redo
#   server/scripts/oracle-uji.sh url [user]                      # tulis ORACLE_TEST_URL/ORACLE_ADMIN_URL ke server/.env (tidak dicetak)
#   server/scripts/oracle-uji.sh hapus                           # hentikan dan hapus container + volume data
#   server/scripts/oracle-uji.sh tls                             # TCPS: CA uji + sertifikat server (CN=localhost), listener TCPS
#                                                                #   di 127.0.0.1:2484 (21c: 2485); CA ke ~/oracle-rm-ca.pem (bukan rahasia)
#   ORA_VERSI=21 server/scripts/oracle-uji.sh <perintah>         # sama untuk Oracle XE 21c (container oracle-rm-21, port 1522)
#
# Password dibuat acak dan disimpan di ~/oracle-rm.env (chmod 600). Skrip ini tidak pernah mencetaknya.
# Port 1521 hanya di 127.0.0.1. Container dibatasi 3 GB (--memory); SGA 1,2 GB + PGA 300 MB = 1,5 GB (batas tugas: ≤ 2 GB).
set -euo pipefail

# ORA_VERSI=21: Oracle XE 21c di container terpisah (port 1522), untuk uji kompatibilitas; bawaan 23 (Free)
case "${ORA_VERSI:-23}" in
  23) IMAGE="${ORACLE_IMAGE:-docker.io/gvenzl/oracle-free:23-slim-faststart}"; NAME=oracle-rm; PORT=1521; TLS_PORT=2484; CA_FILE="$HOME/oracle-rm-ca.pem"; CDB=FREE; PDB=FREEPDB1; VOL=oracle-rm-data; ENV_FILE="$HOME/oracle-rm.env" ;;
  21) IMAGE="${ORACLE_IMAGE:-docker.io/gvenzl/oracle-xe:21-slim-faststart}"; NAME=oracle-rm-21; PORT=1522; TLS_PORT=2485; CA_FILE="$HOME/oracle-rm-21-ca.pem"; CDB=XE; PDB=XEPDB1; VOL=oracle-rm-21-data; ENV_FILE="$HOME/oracle-rm-21.env" ;;
  *) echo "oracle-uji: ORA_VERSI tidak dikenal: ${ORA_VERSI}" >&2; exit 1 ;;
esac
DATA="/opt/oracle/oradata/$CDB"
UNIT_DIR="$HOME/.config/containers/systemd"
HERE="$(cd "$(dirname "$0")" && pwd)"

# systemctl --user dan podman butuh sesi user; di shell tanpa login (cron, ssh perintah) arahkan ke runtime dir-nya
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"

die() { echo "oracle-uji: $*" >&2; exit 1; }
need_env() { [ -f "$ENV_FILE" ] || die "$ENV_FILE belum ada; jalankan 'pasang' dulu"; }
rand() { tr -dc 'A-Za-z0-9' </dev/urandom | head -c 24; }

# SQL*Plus di dalam container sebagai SYSDBA; SQL dari stdin. Tidak memakai password (otentikasi OS di container).
sql() {
  local where="${1:-root}"
  local pre="WHENEVER SQLERROR EXIT SQL.SQLCODE
SET FEEDBACK OFF HEADING OFF PAGESIZE 0 LINESIZE 400 TRIMSPOOL ON"
  [ "$where" = pdb ] && pre="$pre
ALTER SESSION SET CONTAINER = $PDB;"
  { echo "$pre"; cat; echo "EXIT"; } | podman exec -i "$NAME" sqlplus -S -L / as sysdba
}

wait_ready() {
  echo "menunggu database siap..."
  for _ in $(seq 1 120); do
    if echo "SELECT 'SIAP' FROM dual;" | sql root 2>/dev/null | grep -q SIAP; then
      if echo "SELECT open_mode FROM v\$pdbs WHERE name = '$PDB';" | sql root 2>/dev/null | grep -q "READ WRITE"; then
        echo "database siap"
        return 0
      fi
    fi
    sleep 5
  done
  die "database tidak siap dalam 10 menit (lihat: podman logs $NAME)"
}

# unit quadlet (systemd user) untuk container ini
write_unit() {
  mkdir -p "$UNIT_DIR"
  cat >"$UNIT_DIR/$NAME.container" <<EOF
[Unit]
Description=Oracle $CDB (versi ${ORA_VERSI:-23}) untuk uji konektor Oracle (relational-migrator)

[Container]
ContainerName=$NAME
Image=$IMAGE
PublishPort=127.0.0.1:$PORT:1521
PublishPort=127.0.0.1:$TLS_PORT:2484
Volume=$VOL:/opt/oracle/oradata
EnvironmentFile=$ENV_FILE
# Oracle Free memakai paling banyak 2 thread CPU sendiri; controller cpu tidak didelegasikan ke layanan user di VM ini
PodmanArgs=--memory=3g --shm-size=1g

[Service]
Restart=on-failure
# podman stop: container keluar dengan 143 (SIGTERM); itu berhenti normal, bukan gagal
SuccessExitStatus=143
TimeoutStartSec=900

[Install]
WantedBy=default.target
EOF
}

cmd_pasang() {
  command -v podman >/dev/null || die "podman belum terpasang"
  local free_gb
  free_gb=$(df -BG --output=avail "$HOME" | tail -1 | tr -dc '0-9')
  [ "$free_gb" -ge 10 ] || die "ruang disk kosong ${free_gb} GB, butuh ±10 GB"
  if [ ! -f "$ENV_FILE" ]; then
    umask 077
    {
      echo "ORACLE_PASSWORD=$(rand)"
      echo "RM_CDC_PASSWORD=$(rand)"
      echo "RM_APP_PASSWORD=$(rand)"
    } >"$ENV_FILE"
    chmod 600 "$ENV_FILE"
    echo "password acak dibuat di $ENV_FILE (chmod 600)"
  fi
  podman image exists "$IMAGE" || podman pull "$IMAGE"
  podman volume exists "$VOL" || podman volume create "$VOL" >/dev/null

  write_unit
  # tanpa linger, layanan user berhenti saat sesi dev keluar
  loginctl show-user "$USER" -p Linger 2>/dev/null | grep -q yes || sudo -n loginctl enable-linger "$USER"
  for _ in $(seq 1 30); do [ -S "$XDG_RUNTIME_DIR/bus" ] && break; sleep 1; done
  systemctl --user daemon-reload
  systemctl --user start "$NAME.service"
  wait_ready
  configure
  echo "selesai: Oracle uji siap di 127.0.0.1:$PORT (CDB service $CDB, PDB service $PDB)"
}

# ARCHIVELOG, supplemental logging, batas memori, user CDC dan user aplikasi. Aman diulang.
configure() {
  need_env
  # shellcheck disable=SC1090
  set -a; . "$ENV_FILE"; set +a

  local mode
  mode=$(echo "SELECT log_mode FROM v\$database;" | sql root | tr -d ' \n')
  if [ "$mode" != ARCHIVELOG ]; then
    echo "mengaktifkan ARCHIVELOG (database di-restart sekali)..."
    sql root <<'SQL'
ALTER SYSTEM SET db_recovery_file_dest_size = 6G SCOPE=BOTH;
ALTER SYSTEM SET sga_target = 1200M SCOPE=SPFILE;
ALTER SYSTEM SET pga_aggregate_target = 300M SCOPE=SPFILE;
SHUTDOWN IMMEDIATE
STARTUP MOUNT
ALTER DATABASE ARCHIVELOG;
ALTER DATABASE OPEN;
ALTER PLUGGABLE DATABASE ALL OPEN;
SQL
  fi
  sql root <<'SQL'
DECLARE n NUMBER;
BEGIN
  SELECT COUNT(*) INTO n FROM v$database WHERE supplemental_log_data_min = 'YES';
  IF n = 0 THEN EXECUTE IMMEDIATE 'ALTER DATABASE ADD SUPPLEMENTAL LOG DATA'; END IF;
END;
/
ALTER PLUGGABLE DATABASE ALL SAVE STATE;
SQL

  # archived log di volume data (bawaan image: di dalam container, hilang saat container dibuat ulang)
  podman exec "$NAME" mkdir -p "$DATA/arch"
  echo "ALTER SYSTEM SET log_archive_dest_1 = 'LOCATION=$DATA/arch' SCOPE=BOTH;" | sql root

  # redo bawaan image 2 x 10 MB: log berganti tiap beberapa detik saat ada beban. Diganti 3 x 200 MB.
  local small
  small=$(echo "SELECT COUNT(*) FROM v\$log WHERE bytes < 200*1024*1024;" | sql root | tr -d ' \n')
  if [ "$small" != 0 ]; then
    echo "mengganti redo log menjadi 3 x 200 MB..."
    sql root <<SQL
DECLARE n NUMBER;
BEGIN
  FOR g IN 11 .. 13 LOOP
    SELECT COUNT(*) INTO n FROM v\$log WHERE group# = g;
    IF n = 0 THEN
      EXECUTE IMMEDIATE 'ALTER DATABASE ADD LOGFILE GROUP ' || g || ' (''$DATA/redo' || g || '.log'') SIZE 200M REUSE';
    END IF;
  END LOOP;
END;
/
SQL
    for _ in 1 2 3 4 5 6; do
      left=$(echo "SELECT COUNT(*) FROM v\$log WHERE bytes < 200*1024*1024;" | sql root | tr -d ' \n')
      [ "$left" = 0 ] && break
      sql root <<'SQL' || true
ALTER SYSTEM SWITCH LOGFILE;
ALTER SYSTEM ARCHIVE LOG CURRENT;
ALTER SYSTEM CHECKPOINT GLOBAL;
BEGIN
  FOR g IN (SELECT group# FROM v$log WHERE bytes < 200*1024*1024 AND status IN ('INACTIVE', 'UNUSED')) LOOP
    EXECUTE IMMEDIATE 'ALTER DATABASE DROP LOGFILE GROUP ' || g.group#;
  END LOOP;
END;
/
SQL
      sleep 2
    done
    podman exec "$NAME" bash -c "rm -f $DATA/redo0[0-9].log" || true
  fi

  # user umum LogMiner. Hak persis (didokumentasikan di README):
  sql root <<SQL
DECLARE n NUMBER;
BEGIN
  SELECT COUNT(*) INTO n FROM dba_users WHERE username = 'C##RM_CDC';
  IF n = 0 THEN EXECUTE IMMEDIATE 'CREATE USER C##RM_CDC IDENTIFIED BY "${RM_CDC_PASSWORD}" CONTAINER=ALL';
  ELSE EXECUTE IMMEDIATE 'ALTER USER C##RM_CDC IDENTIFIED BY "${RM_CDC_PASSWORD}" CONTAINER=ALL'; END IF;
END;
/
GRANT CREATE SESSION, SET CONTAINER TO C##RM_CDC CONTAINER=ALL;
GRANT LOGMINING TO C##RM_CDC CONTAINER=ALL;
GRANT SELECT ANY TRANSACTION TO C##RM_CDC CONTAINER=ALL;
GRANT SELECT_CATALOG_ROLE TO C##RM_CDC CONTAINER=ALL;
GRANT EXECUTE ON SYS.DBMS_LOGMNR TO C##RM_CDC CONTAINER=ALL;
GRANT SELECT ON SYS.V_\$DATABASE TO C##RM_CDC CONTAINER=ALL;
GRANT SELECT ON SYS.V_\$LOG TO C##RM_CDC CONTAINER=ALL;
GRANT SELECT ON SYS.V_\$LOGFILE TO C##RM_CDC CONTAINER=ALL;
GRANT SELECT ON SYS.V_\$ARCHIVED_LOG TO C##RM_CDC CONTAINER=ALL;
GRANT SELECT ON SYS.V_\$LOGMNR_CONTENTS TO C##RM_CDC CONTAINER=ALL;
GRANT SELECT ON SYS.V_\$LOGMNR_LOGS TO C##RM_CDC CONTAINER=ALL;
GRANT SELECT ON SYS.V_\$CONTAINERS TO C##RM_CDC CONTAINER=ALL;
-- tabel kecil untuk memaksa LGWR menulis redo sebelum tiap putaran LogMiner (lihat konektor)
ALTER USER C##RM_CDC QUOTA 10M ON USERS CONTAINER=CURRENT;
DECLARE n NUMBER;
BEGIN
  SELECT COUNT(*) INTO n FROM dba_tables WHERE owner = 'C##RM_CDC' AND table_name = 'RM_FLUSH';
  IF n = 0 THEN
    EXECUTE IMMEDIATE 'CREATE TABLE C##RM_CDC.RM_FLUSH (ID NUMBER PRIMARY KEY, SCN NUMBER) TABLESPACE USERS';
    EXECUTE IMMEDIATE 'INSERT INTO C##RM_CDC.RM_FLUSH VALUES (1, 0)';
    COMMIT;
  END IF;
END;
/
SQL

  # di PDB: membaca tabel sumber dan flashback query (snapshot AS OF SCN, baca ulang baris saat CDC).
  # Di produksi cukup GRANT SELECT, FLASHBACK ON <schema>.<tabel>; untuk uji (tabel dibuat dan dihapus terus)
  # dipakai hak ANY.
  sql pdb <<SQL
GRANT SELECT ANY TABLE, FLASHBACK ANY TABLE TO C##RM_CDC;
DECLARE n NUMBER;
BEGIN
  SELECT COUNT(*) INTO n FROM dba_users WHERE username = 'RM_APP';
  IF n = 0 THEN EXECUTE IMMEDIATE 'CREATE USER RM_APP IDENTIFIED BY "${RM_APP_PASSWORD}" QUOTA UNLIMITED ON USERS';
  ELSE EXECUTE IMMEDIATE 'ALTER USER RM_APP IDENTIFIED BY "${RM_APP_PASSWORD}"'; END IF;
END;
/
GRANT CREATE SESSION, CREATE TABLE TO RM_APP;
SQL
  echo "konfigurasi: ARCHIVELOG, supplemental log minimal, C##RM_CDC, RM_APP"
}

cmd_bersihkan_arsip() {
  # umur dalam jam ("6") atau menit ("20m")
  local umur="${1:-6}" menit
  [[ "$umur" =~ ^[0-9]+m?$ ]] || die "umur arsip tidak sah: $umur (contoh: 6 atau 20m)"
  case "$umur" in
    *m) menit="${umur%m}" ;;
    *) menit=$((umur * 60)) ;;
  esac
  # Image slim tidak membawa rman: berkas arsip dihapus langsung dari folder log_archive_dest_1 (container uji saja).
  # Entri v$archived_log tetap ada; job CDC baru mulai dari SCN sekarang sehingga tidak membutuhkannya.
  # (Dulu galat "rman: command not found" tertutup "|| true", sehingga arsip tidak pernah terhapus.)
  podman exec -i -e MENIT="$menit" "$NAME" bash -s <<'SKRIP'
set -euo pipefail
if command -v rman >/dev/null; then
  printf "DELETE NOPROMPT ARCHIVELOG ALL COMPLETED BEFORE 'SYSDATE-%s/1440';\n" "$MENIT" | rman target / | grep -E 'Deleted|deleted|no archived' || true
  exit 0
fi
dest=$(printf "SET HEADING OFF FEEDBACK OFF PAGESIZE 0\nSELECT REGEXP_REPLACE(value, '^LOCATION=', '', 1, 1, 'i') FROM v\$parameter WHERE name = 'log_archive_dest_1';\n" | sqlplus -s / as sysdba | tr -d '[:space:]')
[ -n "$dest" ] && [ -d "$dest" ] || { echo "oracle-uji: folder arsip tidak ditemukan: '$dest'" >&2; exit 1; }
n=$(find "$dest" -maxdepth 1 -type f -name '*.dbf' -mmin +"$MENIT" -print -delete | wc -l)
echo "arsip dihapus: $n berkas (lebih tua dari $MENIT menit) di $dest"
SKRIP
}

# Ganti semua grup redo (thread 1) menjadi <grup> × <MB>. Grup baru ditambah dulu, lalu log diganti sampai grup lama
# INACTIVE dan bisa dihapus; berkasnya dihapus setelah grupnya hilang dari v$logfile. Dipakai untuk uji ukuran redo.
cmd_redo() {
  local mb="${1:?ukuran MB}" groups="${2:-3}" bytes old
  bytes=$((mb * 1024 * 1024))
  old=$(echo "SELECT LISTAGG(group#, ' ') FROM v\$log WHERE bytes <> $bytes;" | sql root | tr -d '\n' | xargs)
  local have
  have=$(echo "SELECT COUNT(*) FROM v\$log WHERE bytes = $bytes;" | sql root | tr -d '[:space:]')
  if [ "$have" -lt "$groups" ]; then
    sql root <<SQL
DECLARE g NUMBER; n NUMBER := $groups - $have;
BEGIN
  FOR i IN 1 .. n LOOP
    SELECT NVL(MAX(group#), 0) + 1 INTO g FROM v\$log;
    EXECUTE IMMEDIATE 'ALTER DATABASE ADD LOGFILE GROUP ' || g || ' (''$DATA/redo' || g || '_${mb}m.log'') SIZE ${mb}M REUSE';
  END LOOP;
END;
/
SQL
  fi
  [ -z "$old" ] && { echo "redo sudah $groups x $mb MB"; return; }
  local files
  files=$(echo "SELECT LISTAGG(member, ' ') FROM v\$logfile WHERE group# IN (SELECT group# FROM v\$log WHERE bytes <> $bytes);" | sql root | tr -d '\n' | xargs)
  for _ in $(seq 1 12); do
    left=$(echo "SELECT COUNT(*) FROM v\$log WHERE bytes <> $bytes;" | sql root | tr -d '[:space:]')
    [ "$left" = 0 ] && break
    sql root <<SQL >/dev/null || true
ALTER SYSTEM SWITCH LOGFILE;
ALTER SYSTEM ARCHIVE LOG CURRENT;
ALTER SYSTEM CHECKPOINT GLOBAL;
BEGIN
  FOR g IN (SELECT group# FROM v\$log WHERE bytes <> $bytes AND status IN ('INACTIVE', 'UNUSED')) LOOP
    EXECUTE IMMEDIATE 'ALTER DATABASE DROP LOGFILE GROUP ' || g.group#;
  END LOOP;
END;
/
SQL
    sleep 2
  done
  left=$(echo "SELECT COUNT(*) FROM v\$log WHERE bytes <> $bytes;" | sql root | tr -d '[:space:]')
  [ "$left" = 0 ] || die "grup redo lama belum bisa dihapus (masih $left); ulangi perintah"
  for f in $files; do
    case "$f" in "$DATA"/redo*.log) podman exec "$NAME" rm -f "$f" ;; esac
  done
  echo "redo sekarang:"
  echo "SELECT group#, bytes/1024/1024 AS mb, status FROM v\$log ORDER BY group#;" | sql root
}

cmd_url() {
  need_env
  local user="${1:-C##RM_CDC}" var pw envf="$HERE/../.env"
  case "$user" in
    C##RM_CDC) var=RM_CDC_PASSWORD ;;
    RM_APP) var=RM_APP_PASSWORD ;;
    *) die "user tidak dikenal: $user" ;;
  esac
  pw=$(grep "^$var=" "$ENV_FILE" | cut -d= -f2-)
  touch "$envf"
  grep -v '^ORACLE_TEST_URL=' "$envf" >"$envf.tmp" || true
  grep -v '^ORACLE_ADMIN_URL=' "$envf.tmp" >"$envf.tmp2" || true
  mv "$envf.tmp2" "$envf.tmp"
  echo "ORACLE_TEST_URL=oracle://$(printf %s "$user" | sed 's/#/%23/g'):$pw@127.0.0.1:$PORT/$PDB?cdb=$CDB" >>"$envf.tmp"
  # SYSTEM di PDB: tes dan skrip matriks membuat/menghapus user uji RM_* dengannya
  echo "ORACLE_ADMIN_URL=oracle://SYSTEM:$(grep '^ORACLE_PASSWORD=' "$ENV_FILE" | cut -d= -f2-)@127.0.0.1:$PORT/$PDB" >>"$envf.tmp"
  mv "$envf.tmp" "$envf"
  chmod 600 "$envf"
  echo "ORACLE_TEST_URL ($user) dan ORACLE_ADMIN_URL ditulis ke server/.env"
}

# TCPS: wallet di volume data (/opt/oracle/oradata/tls), dibuat sekali. Konfigurasi listener ada di filesystem container
# (dibuat ulang tiap container dimulai), jadi apply_tls dijalankan lagi oleh 'mulai'.
W_DIR=/opt/oracle/oradata/tls
apply_tls() {
  podman exec -i "$NAME" bash -s <<'EOS'
# 21c memakai Oracle Home read-only: konfigurasi jaringan di $(orabasehome), bukan $ORACLE_HOME
A=$(orabasehome)/network/admin
W=/opt/oracle/oradata/tls/server
if ! grep -q TCPS "$A/listener.ora"; then
  sed -i '/PROTOCOL = TCP)/a\      (ADDRESS = (PROTOCOL = TCPS)(HOST=)(PORT = 2484))' "$A/listener.ora"
  printf '\nWALLET_LOCATION = (SOURCE = (METHOD = FILE)(METHOD_DATA = (DIRECTORY = %s)))\nSSL_CLIENT_AUTHENTICATION = FALSE\n' "$W" | tee -a "$A/listener.ora" >>"$A/sqlnet.ora"
  lsnrctl stop >/dev/null
  lsnrctl start >/dev/null
fi
EOS
  echo "ALTER SYSTEM REGISTER;" | sql root >/dev/null
  # (21c juga punya endpoint TCPS EM Express di 5500: yang dicek port 2484)
  local st
  st=$(podman exec "$NAME" bash -c 'lsnrctl status')
  # (bukan "lsnrctl | grep -q": dengan pipefail, grep -q yang berhenti duluan membuat pipa dianggap gagal)
  grep -q "PROTOCOL=tcps).*(PORT=2484)" <<<"$st" || die "listener TCPS (port 2484) tidak aktif"
}

cmd_tls() {
  need_env
  grep -q '^TLS_WALLET_PASSWORD=' "$ENV_FILE" || { umask 077; echo "TLS_WALLET_PASSWORD=Rm$(rand)1" >>"$ENV_FILE"; }
  local pw
  pw=$(grep '^TLS_WALLET_PASSWORD=' "$ENV_FILE" | cut -d= -f2-)
  # image -slim tidak punya JDK dan \$ORACLE_HOME/jlib, jadi orapki dijalankan sekali di container sementara dari image
  # lengkap dengan volume data yang sama (tanpa menjalankan database); hasilnya hanya file wallet di volume.
  local runner=(podman exec -i "$NAME" bash)
  if ! podman exec "$NAME" bash -c 'test -d $ORACLE_HOME/jlib'; then
    local tool="${ORAPKI_IMAGE:-docker.io/gvenzl/oracle-free:23-full}"
    podman image exists "$tool" || podman pull -q "$tool" >/dev/null
    runner=(podman run --rm -i --entrypoint bash -v "$VOL:/opt/oracle/oradata" "$tool")
  fi
  # password lewat stdin skrip (tidak terlihat di daftar proses host, tidak dicetak)
  "${runner[@]}" -s >/dev/null <<EOS
set -e
W=$W_DIR
if [ ! -f \$W/server/cwallet.sso ]; then
  mkdir -p \$W/ca \$W/server
  orapki wallet create -wallet \$W/ca -pwd '$pw' -auto_login
  orapki wallet add -wallet \$W/ca -dn "CN=rm-uji-ca" -keysize 2048 -self_signed -validity 3650 -sign_alg sha256 -pwd '$pw'
  orapki wallet export -wallet \$W/ca -dn "CN=rm-uji-ca" -cert \$W/ca.pem -pwd '$pw'
  orapki wallet create -wallet \$W/server -pwd '$pw' -auto_login
  orapki wallet add -wallet \$W/server -dn "CN=localhost" -keysize 2048 -pwd '$pw'
  orapki wallet export -wallet \$W/server -dn "CN=localhost" -request \$W/server.csr -pwd '$pw'
  orapki cert create -wallet \$W/ca -request \$W/server.csr -cert \$W/server.pem -validity 3650 -sign_alg sha256 -pwd '$pw'
  orapki wallet add -wallet \$W/server -trusted_cert -cert \$W/ca.pem -pwd '$pw'
  orapki wallet add -wallet \$W/server -user_cert -cert \$W/server.pem -pwd '$pw'
fi
EOS
  podman exec "$NAME" cat "$W_DIR/ca.pem" >"$CA_FILE"
  # port TCPS harus dipublikasikan: unit ditulis ulang dan container dimulai ulang bila belum
  if ! podman port "$NAME" 2>/dev/null | grep -q "^2484"; then
    write_unit
    systemctl --user daemon-reload
    systemctl --user restart "$NAME.service"
    wait_ready
  fi
  apply_tls
  echo "TCPS aktif di 127.0.0.1:$TLS_PORT (sertifikat CN=localhost, ditandatangani CA uji; CA di $CA_FILE)"
}

case "${1:-}" in
  pasang) cmd_pasang ;;
  konfigurasi) configure ;;
  mulai) systemctl --user start "$NAME.service" && wait_ready && { podman exec "$NAME" test -f "$W_DIR/server/cwallet.sso" && apply_tls || true; } ;;
  tls) cmd_tls ;;
  henti) systemctl --user stop "$NAME.service" ;;
  status) systemctl --user is-active "$NAME.service" || true; podman ps --filter name="$NAME" --format '{{.Names}} {{.Status}}' ;;
  sql) shift; sql "${1:-root}" ;;
  bersihkan-arsip) shift; cmd_bersihkan_arsip "${1:-6}" ;;
  redo) shift; cmd_redo "$@" ;;
  url) shift; cmd_url "${1:-C##RM_CDC}" ;;
  hapus) systemctl --user stop "$NAME.service" || true; rm -f "$UNIT_DIR/$NAME.container"; systemctl --user daemon-reload; podman volume rm -f "$VOL" ;;
  *) sed -n '2,12p' "$0"; exit 1 ;;
esac
