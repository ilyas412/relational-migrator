#!/usr/bin/env bash
# Oracle uji untuk konektor Oracle: Oracle Database Free (container podman rootless, layanan systemd user).
#
#   server/scripts/oracle-uji.sh pasang      # sekali: password acak, container, ARCHIVELOG, supplemental log, user
#   server/scripts/oracle-uji.sh mulai|henti|status
#   server/scripts/oracle-uji.sh sql [root|pdb] < perintah.sql   # SQL*Plus sebagai SYSDBA (root = CDB$ROOT)
#   server/scripts/oracle-uji.sh bersihkan-arsip [jam]           # hapus archived log lebih tua dari N jam (bawaan 6)
#   server/scripts/oracle-uji.sh url [user]                      # tulis ORACLE_TEST_URL/ORACLE_ADMIN_URL ke server/.env (tidak dicetak)
#   server/scripts/oracle-uji.sh hapus                           # hentikan dan hapus container + volume data
#
# Password dibuat acak dan disimpan di ~/oracle-rm.env (chmod 600). Skrip ini tidak pernah mencetaknya.
# Port 1521 hanya di 127.0.0.1. Container dibatasi 3 GB (--memory); SGA 1,2 GB + PGA 300 MB = 1,5 GB (batas tugas: ≤ 2 GB).
set -euo pipefail

IMAGE="${ORACLE_IMAGE:-docker.io/gvenzl/oracle-free:23-slim-faststart}"
NAME=oracle-rm
ENV_FILE="$HOME/oracle-rm.env"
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
ALTER SESSION SET CONTAINER = FREEPDB1;"
  { echo "$pre"; cat; echo "EXIT"; } | podman exec -i "$NAME" sqlplus -S -L / as sysdba
}

wait_ready() {
  echo "menunggu database siap..."
  for _ in $(seq 1 120); do
    if echo "SELECT 'SIAP' FROM dual;" | sql root 2>/dev/null | grep -q SIAP; then
      if echo "SELECT open_mode FROM v\$pdbs WHERE name = 'FREEPDB1';" | sql root 2>/dev/null | grep -q "READ WRITE"; then
        echo "database siap"
        return 0
      fi
    fi
    sleep 5
  done
  die "database tidak siap dalam 10 menit (lihat: podman logs $NAME)"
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
  podman volume exists oracle-rm-data || podman volume create oracle-rm-data >/dev/null

  mkdir -p "$UNIT_DIR"
  cat >"$UNIT_DIR/$NAME.container" <<EOF
[Unit]
Description=Oracle Database Free untuk uji konektor Oracle (relational-migrator)

[Container]
ContainerName=$NAME
Image=$IMAGE
PublishPort=127.0.0.1:1521:1521
Volume=oracle-rm-data:/opt/oracle/oradata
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
  # tanpa linger, layanan user berhenti saat sesi dev keluar
  loginctl show-user "$USER" -p Linger 2>/dev/null | grep -q yes || sudo -n loginctl enable-linger "$USER"
  for _ in $(seq 1 30); do [ -S "$XDG_RUNTIME_DIR/bus" ] && break; sleep 1; done
  systemctl --user daemon-reload
  systemctl --user start "$NAME.service"
  wait_ready
  configure
  echo "selesai: Oracle uji siap di 127.0.0.1:1521 (CDB service FREE, PDB service FREEPDB1)"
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
ALTER PLUGGABLE DATABASE FREEPDB1 SAVE STATE;
SQL

  # archived log di volume data (bawaan image: di dalam container, hilang saat container dibuat ulang)
  podman exec "$NAME" mkdir -p /opt/oracle/oradata/FREE/arch
  echo "ALTER SYSTEM SET log_archive_dest_1 = 'LOCATION=/opt/oracle/oradata/FREE/arch' SCOPE=BOTH;" | sql root

  # redo bawaan image 2 x 10 MB: log berganti tiap beberapa detik saat ada beban. Diganti 3 x 200 MB.
  local small
  small=$(echo "SELECT COUNT(*) FROM v\$log WHERE bytes < 200*1024*1024;" | sql root | tr -d ' \n')
  if [ "$small" != 0 ]; then
    echo "mengganti redo log menjadi 3 x 200 MB..."
    sql root <<'SQL'
DECLARE n NUMBER;
BEGIN
  FOR g IN 11 .. 13 LOOP
    SELECT COUNT(*) INTO n FROM v$log WHERE group# = g;
    IF n = 0 THEN
      EXECUTE IMMEDIATE 'ALTER DATABASE ADD LOGFILE GROUP ' || g || ' (''/opt/oracle/oradata/FREE/redo' || g || '.log'') SIZE 200M REUSE';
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
    podman exec "$NAME" bash -c 'rm -f /opt/oracle/oradata/FREE/redo0[0-9].log' || true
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
  local jam="${1:-6}"
  podman exec -i "$NAME" bash -lc "rman target / <<EOF
DELETE NOPROMPT ARCHIVELOG ALL COMPLETED BEFORE 'SYSDATE-${jam}/24';
EOF" | grep -E "Deleted|deleted|no archived" || true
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
  echo "ORACLE_TEST_URL=oracle://$(printf %s "$user" | sed 's/#/%23/g'):$pw@127.0.0.1:1521/FREEPDB1?cdb=FREE" >>"$envf.tmp"
  # SYSTEM di PDB: tes dan skrip matriks membuat/menghapus user uji RM_* dengannya
  echo "ORACLE_ADMIN_URL=oracle://SYSTEM:$(grep '^ORACLE_PASSWORD=' "$ENV_FILE" | cut -d= -f2-)@127.0.0.1:1521/FREEPDB1" >>"$envf.tmp"
  mv "$envf.tmp" "$envf"
  chmod 600 "$envf"
  echo "ORACLE_TEST_URL ($user) dan ORACLE_ADMIN_URL ditulis ke server/.env"
}

case "${1:-}" in
  pasang) cmd_pasang ;;
  konfigurasi) configure ;;
  mulai) systemctl --user start "$NAME.service" && wait_ready ;;
  henti) systemctl --user stop "$NAME.service" ;;
  status) systemctl --user is-active "$NAME.service" || true; podman ps --filter name="$NAME" --format '{{.Names}} {{.Status}}' ;;
  sql) shift; sql "${1:-root}" ;;
  bersihkan-arsip) shift; cmd_bersihkan_arsip "${1:-6}" ;;
  url) shift; cmd_url "${1:-C##RM_CDC}" ;;
  hapus) systemctl --user stop "$NAME.service" || true; rm -f "$UNIT_DIR/$NAME.container"; systemctl --user daemon-reload; podman volume rm -f oracle-rm-data ;;
  *) sed -n '2,12p' "$0"; exit 1 ;;
esac
