#!/usr/bin/env bash
# SQL Server uji untuk konektor SQL Server: SQL Server 2022 Developer (container podman rootless, layanan systemd user).
# Versi/edisi lain lewat variabel lingkungan (container dan volume sendiri, port tetap 1433, hanya satu yang boleh hidup):
#   SQLSERVER_VERSI=2019 server/scripts/sqlserver-uji.sh pasang       # mcr.microsoft.com/mssql/server:2019-latest
#   SQLSERVER_EDISI=Express server/scripts/sqlserver-uji.sh pasang     # Express: tanpa SQL Server Agent, tanpa CDC
#
#   server/scripts/sqlserver-uji.sh pasang       # sekali: password acak, container, lalu konfigurasi
#   server/scripts/sqlserver-uji.sh konfigurasi  # database rm_uji, CDC database, login/user rm_cdc dan rm_app (aman diulang)
#   server/scripts/sqlserver-uji.sh mulai|henti|status
#   server/scripts/sqlserver-uji.sh sql [database] < perintah.sql   # sqlcmd sebagai sa (bawaan: master)
#   server/scripts/sqlserver-uji.sh url                             # tulis SQLSERVER_TEST_URL/SQLSERVER_ADMIN_URL ke server/.env
#   server/scripts/sqlserver-uji.sh hapus                           # hentikan dan hapus container + volume data
#
# Password dibuat acak dan disimpan di ~/sqlserver-rm.env (chmod 600). Skrip ini tidak pernah mencetaknya; sqlcmd di dalam
# container membaca password sa dari variabel lingkungan container (SQLCMDPASSWORD), bukan dari baris perintah.
# Port 1433 hanya di 127.0.0.1. Memori: MSSQL_MEMORY_LIMIT_MB=2048, container --memory=3g.
# Edisi Developer (MSSQL_PID=Developer): gratis untuk uji, punya CDC. Produksi butuh Standard/Enterprise (Express tidak punya CDC).
set -euo pipefail

VERSI="${SQLSERVER_VERSI:-2022}"
EDISI="${SQLSERVER_EDISI:-Developer}"
case "$VERSI" in 2019|2022) ;; *) echo "sqlserver-uji: SQLSERVER_VERSI harus 2019 atau 2022" >&2; exit 2 ;; esac
case "$EDISI" in Developer|Express) ;; *) echo "sqlserver-uji: SQLSERVER_EDISI harus Developer atau Express" >&2; exit 2 ;; esac
IMAGE="${SQLSERVER_IMAGE:-mcr.microsoft.com/mssql/server:${VERSI}-latest}"
# varian bawaan (2022 Developer) tetap memakai nama lama; varian lain mendapat akhiran
SUFFIX=""
[ "$VERSI" = 2022 ] || SUFFIX="-$VERSI"
[ "$EDISI" = Developer ] || SUFFIX="$SUFFIX-$(echo "$EDISI" | tr 'A-Z' 'a-z')"
NAME="sqlserver-rm$SUFFIX"
PORT=1433
VOL="$NAME-data"
# Express tidak punya SQL Server Agent (job capture/cleanup CDC), jadi CDC tidak bisa diaktifkan
AGENT=true
[ "$EDISI" = Express ] && AGENT=false
ENV_FILE="$HOME/sqlserver-rm.env"
UNIT_DIR="$HOME/.config/containers/systemd"
HERE="$(cd "$(dirname "$0")" && pwd)"
SQLCMD=/opt/mssql-tools18/bin/sqlcmd

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"

die() { echo "sqlserver-uji: $*" >&2; exit 1; }
need_env() { [ -f "$ENV_FILE" ] || die "$ENV_FILE belum ada; jalankan 'pasang' dulu"; }
# kebijakan password SQL Server: huruf besar, kecil, dan angka; awalan tetap menjamin ketiganya
rand() { printf 'Rm7%s' "$(tr -dc 'A-Za-z0-9' </dev/urandom | head -c 24)"; }

# sqlcmd di dalam container sebagai sa; SQL dari stdin. -b: keluar dengan kode galat bila ada error SQL.
sql() {
  local db="${1:-master}"
  podman exec -i "$NAME" bash -c "SQLCMDPASSWORD=\"\$MSSQL_SA_PASSWORD\" $SQLCMD -S localhost -U sa -C -b -d '$db' -h -1 -W -s '|' -I"
}

wait_ready() {
  echo "menunggu SQL Server siap..."
  for _ in $(seq 1 90); do
    if echo "SET NOCOUNT ON; SELECT 'SIAP';" | sql master 2>/dev/null | grep -q SIAP; then
      echo "SQL Server siap"
      return 0
    fi
    sleep 4
  done
  die "SQL Server tidak siap dalam 6 menit (lihat: podman logs $NAME)"
}

write_unit() {
  mkdir -p "$UNIT_DIR"
  cat >"$UNIT_DIR/$NAME.container" <<EOF
[Unit]
Description=SQL Server $VERSI $EDISI untuk uji konektor SQL Server (Portage)

[Container]
ContainerName=$NAME
Image=$IMAGE
PublishPort=127.0.0.1:$PORT:1433
Volume=$VOL:/var/opt/mssql
Environment=ACCEPT_EULA=Y
Environment=MSSQL_PID=$EDISI
# SQL Server Agent menjalankan job capture dan cleanup CDC (Express: tidak ada)
Environment=MSSQL_AGENT_ENABLED=$AGENT
Environment=MSSQL_MEMORY_LIMIT_MB=2048
Environment=TZ=UTC
# hanya MSSQL_SA_PASSWORD yang dipakai container; berkas lengkap tetap di ~/sqlserver-rm.env
EnvironmentFile=$HOME/.config/sqlserver-rm/container.env
PodmanArgs=--memory=3g

[Service]
Restart=on-failure
SuccessExitStatus=143
TimeoutStartSec=600

[Install]
WantedBy=default.target
EOF
}

write_container_env() {
  mkdir -p "$HOME/.config/sqlserver-rm"
  chmod 700 "$HOME/.config/sqlserver-rm"
  ( umask 077; grep '^MSSQL_SA_PASSWORD=' "$ENV_FILE" >"$HOME/.config/sqlserver-rm/container.env" )
}

cmd_pasang() {
  command -v podman >/dev/null || die "podman belum terpasang"
  local free_gb need=8
  free_gb=$(df -BG --output=avail "$HOME" | tail -1 | tr -dc '0-9')
  # image ±1,5 GB (sudah ada = tidak diunduh) + data dan log uji ±2 GB + cadangan
  podman image exists "$IMAGE" && need=3
  [ "$free_gb" -ge "$need" ] || die "ruang disk kosong ${free_gb} GB, butuh ±${need} GB"
  other_running
  if [ ! -f "$ENV_FILE" ]; then
    umask 077
    {
      echo "MSSQL_SA_PASSWORD=$(rand)"
      echo "RM_CDC_PASSWORD=$(rand)"
      echo "RM_APP_PASSWORD=$(rand)"
    } >"$ENV_FILE"
    chmod 600 "$ENV_FILE"
    echo "password acak dibuat di $ENV_FILE (chmod 600)"
  fi
  write_container_env
  podman image exists "$IMAGE" || podman pull "$IMAGE"
  podman volume exists "$VOL" || podman volume create "$VOL" >/dev/null
  write_unit
  loginctl show-user "$USER" -p Linger 2>/dev/null | grep -q yes || sudo -n loginctl enable-linger "$USER"
  systemctl --user daemon-reload
  systemctl --user start "$NAME.service"
  wait_ready
  configure
  echo "selesai: SQL Server $VERSI $EDISI uji siap di 127.0.0.1:$PORT (database rm_uji)"
}

# Oracle atau varian SQL Server lain yang masih hidup: RAM tidak cukup, dan port 1433 dipakai bersama.
other_running() {
  if podman ps --format '{{.Names}}' | grep -qx 'oracle-rm\(-21\)\?'; then
    die "container Oracle masih hidup; RAM VM tidak cukup untuk keduanya (bash server/scripts/oracle-uji.sh henti)"
  fi
  local other
  other=$(podman ps --format '{{.Names}}' | grep -x 'sqlserver-rm.*' | grep -vx "$NAME" | head -1 || true)
  [ -z "$other" ] || die "container $other masih hidup (port 1433 dipakai bersama); hentikan dulu varian itu"
}

# Database uji rm_uji, CDC database, snapshot isolation, login rm_cdc (pembaca CDC, hak minimum) dan rm_app (target).
configure() {
  need_env
  local cdc_pw app_pw
  cdc_pw=$(grep '^RM_CDC_PASSWORD=' "$ENV_FILE" | cut -d= -f2-)
  app_pw=$(grep '^RM_APP_PASSWORD=' "$ENV_FILE" | cut -d= -f2-)
  # password lewat stdin (bukan argumen), jadi tidak terlihat di daftar proses
  sql master <<SQL >/dev/null
SET NOCOUNT ON;
IF DB_ID('rm_uji') IS NULL CREATE DATABASE rm_uji;
IF SUSER_ID('rm_cdc') IS NULL CREATE LOGIN rm_cdc WITH PASSWORD = '${cdc_pw}', CHECK_POLICY = OFF;
ELSE ALTER LOGIN rm_cdc WITH PASSWORD = '${cdc_pw}';
IF SUSER_ID('rm_app') IS NULL CREATE LOGIN rm_app WITH PASSWORD = '${app_pw}', CHECK_POLICY = OFF;
ELSE ALTER LOGIN rm_app WITH PASSWORD = '${app_pw}';
ALTER DATABASE rm_uji SET ALLOW_SNAPSHOT_ISOLATION ON;
SQL
  db_users rm_uji
  echo "konfigurasi: rm_uji (snapshot isolation$([ "$AGENT" = true ] && echo ", CDC aktif")), login rm_cdc (pembaca CDC) dan rm_app (target)"
}

# Hak di satu database uji (dipanggil juga oleh skrip uji untuk database rm_* baru):
#   rm_cdc: db_datareader, SELECT pada skema cdc (tabel _CT dan fungsi fn_cdc_get_*_changes_*), VIEW DATABASE STATE
#           (sys.dm_cdc_log_scan_sessions, dm_db_partition_stats), VIEW DEFINITION (sys.columns kolom computed/identity).
#           Fungsi sys.fn_cdc_get_max_lsn/min_lsn/map_lsn_to_time terbuka untuk public.
#   rm_app: db_owner di database target (membuat tabel, IDENTITY_INSERT, membaca untuk validasi).
db_users() {
  local db="$1"
  case "$db" in rm_*) ;; *) die "hanya database uji berawalan rm_ ($db)" ;; esac
  sql "$db" <<'SQL' >/dev/null
SET NOCOUNT ON;
-- Express (EngineEdition 4) tidak bisa CDC: database tetap dipakai untuk uji snapshot dan pesan prasyarat
IF (SELECT is_cdc_enabled FROM sys.databases WHERE name = DB_NAME()) = 0 AND CAST(SERVERPROPERTY('EngineEdition') AS int) <> 4 EXEC sys.sp_cdc_enable_db;
IF USER_ID('rm_cdc') IS NULL CREATE USER rm_cdc FOR LOGIN rm_cdc;
IF USER_ID('rm_app') IS NULL CREATE USER rm_app FOR LOGIN rm_app;
ALTER ROLE db_datareader ADD MEMBER rm_cdc;
GRANT SELECT ON SCHEMA::cdc TO rm_cdc;
GRANT VIEW DATABASE STATE TO rm_cdc;
GRANT VIEW DEFINITION TO rm_cdc;
ALTER ROLE db_owner ADD MEMBER rm_app;
SQL
}

cmd_db() {
  local db="${1:?nama database rm_*}"
  case "$db" in rm_*) ;; *) die "hanya database uji berawalan rm_ ($db)" ;; esac
  echo "IF DB_ID('$db') IS NULL CREATE DATABASE [$db]; ALTER DATABASE [$db] SET ALLOW_SNAPSHOT_ISOLATION ON;" | sql master >/dev/null
  db_users "$db"
  echo "database $db siap (CDC aktif, snapshot isolation, rm_cdc/rm_app)"
}

cmd_url() {
  need_env
  local envf="$HERE/../.env" cdc_pw sa_pw
  cdc_pw=$(grep '^RM_CDC_PASSWORD=' "$ENV_FILE" | cut -d= -f2-)
  sa_pw=$(grep '^MSSQL_SA_PASSWORD=' "$ENV_FILE" | cut -d= -f2-)
  touch "$envf"
  grep -v '^SQLSERVER_TEST_URL=\|^SQLSERVER_ADMIN_URL=' "$envf" >"$envf.tmp" || true
  echo "SQLSERVER_TEST_URL=sqlserver://rm_cdc:$cdc_pw@127.0.0.1:$PORT/rm_uji" >>"$envf.tmp"
  echo "SQLSERVER_ADMIN_URL=sqlserver://sa:$sa_pw@127.0.0.1:$PORT/master" >>"$envf.tmp"
  mv "$envf.tmp" "$envf"
  chmod 600 "$envf"
  echo "SQLSERVER_TEST_URL (rm_cdc) dan SQLSERVER_ADMIN_URL (sa) ditulis ke server/.env"
}

cmd_status() {
  systemctl --user --no-pager status "$NAME.service" 2>/dev/null | head -3 || true
  if podman ps --format '{{.Names}}' | grep -qx "$NAME"; then
    sql master <<'SQL'
SET NOCOUNT ON;
SELECT 'versi', SERVERPROPERTY('ProductVersion'), SERVERPROPERTY('Edition');
SELECT 'agent', status_desc FROM sys.dm_server_services WHERE servicename LIKE 'SQL Server Agent%';
SELECT 'database', name, is_cdc_enabled, snapshot_isolation_state_desc FROM sys.databases WHERE name LIKE 'rm[_]%';
SQL
    podman stats --no-stream --format 'memori container: {{.MemUsage}}' "$NAME" 2>/dev/null || true
  fi
}

cmd="${1:-}"
case "$cmd" in
  pasang) cmd_pasang ;;
  konfigurasi) configure ;;
  db) shift; cmd_db "$@" ;;
  mulai)
    other_running
    systemctl --user start "$NAME.service"; wait_ready ;;
  henti) systemctl --user stop "$NAME.service" ;;
  status) cmd_status ;;
  sql) shift; sql "${1:-master}" ;;
  url) cmd_url ;;
  hapus)
    systemctl --user stop "$NAME.service" 2>/dev/null || true
    rm -f "$UNIT_DIR/$NAME.container"
    systemctl --user daemon-reload
    podman rm -f "$NAME" 2>/dev/null || true
    podman volume rm -f "$VOL" 2>/dev/null || true
    echo "container dan volume $VOL dihapus (image tetap; ~/sqlserver-rm.env tetap)" ;;
  *) sed -n '2,13p' "$0"; exit 2 ;;
esac
