#!/usr/bin/env bash
# Pulihkan Portage dari cadangan deploy/cadangkan.sh.
#
#   deploy/pulihkan.sh [-d FOLDER] [-y] [-e] <nama-cadangan | path | terbaru>
#
#   -d FOLDER   folder cadangan (bawaan: $HOME/cadangan-portage)
#   -y          jangan minta konfirmasi (isi database metadata DITIMPA)
#   -e          timpa server/.env dan server/.data/secret.key dengan salinan dari cadangan,
#               walau sudah ada (tanpa -e: hanya disalin bila belum ada)
#
# Langkah: periksa cadangan, pastikan API tidak berjalan di PORT dari server/.env, buat database metadata
# bila belum ada, pg_restore --clean, lalu pulihkan .env/secret.key bila perlu. Aman diulang.
# Setelah selesai jalankan API lagi (mis. sudo systemctl start rm-api); migrasi skema jalan otomatis.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/server/.env"
KEY_FILE="$ROOT/server/.data/secret.key"
DEST="$HOME/cadangan-portage"
YES=0; TIMPA_ENV=0

while getopts "d:yeh" opt; do
  case "$opt" in
    d) DEST="$OPTARG" ;;
    y) YES=1 ;;
    e) TIMPA_ENV=1 ;;
    h) sed -n '2,14p' "$0"; exit 0 ;;
    *) exit 2 ;;
  esac
done
shift $((OPTIND - 1))
[[ $# -eq 1 ]] || { sed -n '2,14p' "$0"; exit 2; }

gagal() { echo "galat: $*" >&2; exit 1; }

case "$1" in
  terbaru) SRC=$(find "$DEST" -mindepth 1 -maxdepth 1 -type d -name 'portage-2*' | sort | tail -n 1)
           [[ -n "$SRC" ]] || gagal "tidak ada cadangan di $DEST" ;;
  */*)     SRC="$1" ;;
  *)       SRC="$DEST/$1" ;;
esac
[[ -f "$SRC/metadata.dump" ]] || gagal "$SRC/metadata.dump tidak ada"
for cmd in pg_restore psql node; do command -v "$cmd" >/dev/null || gagal "$cmd tidak ditemukan"; done
pg_restore --list "$SRC/metadata.dump" >/dev/null || gagal "metadata.dump rusak"

nilai_env() { # $1 = file, $2 = variabel; tidak dicetak ke layar
  [[ -f "$1" ]] || return 0
  sed -n "s/^[[:space:]]*$2[[:space:]]*=[[:space:]]*//p" "$1" | tail -n 1 | sed -E "s/^[\"'](.*)[\"']\$/\1/"
}

# .env dulu: tanpa .env, DATABASE_URL dan kunci diambil dari cadangan.
if [[ -f "$SRC/env" ]] && { [[ ! -f "$ENV_FILE" ]] || (( TIMPA_ENV )); }; then
  install -m 600 "$SRC/env" "$ENV_FILE"; echo "server/.env dipulihkan dari cadangan"
elif [[ -f "$SRC/env" ]]; then
  a=$(nilai_env "$SRC/env" RM_SECRET_KEY | sha256sum); b=$(nilai_env "$ENV_FILE" RM_SECRET_KEY | sha256sum)
  [[ "$a" == "$b" ]] || echo "PERINGATAN: RM_SECRET_KEY di server/.env berbeda dengan cadangan; password koneksi tersimpan tidak akan terbaca. Ulangi dengan -e untuk memakai .env dari cadangan." >&2
fi
if [[ -f "$SRC/secret.key" ]] && { [[ ! -f "$KEY_FILE" ]] || (( TIMPA_ENV )); }; then
  mkdir -p -m 700 "$(dirname "$KEY_FILE")"; install -m 600 "$SRC/secret.key" "$KEY_FILE"; echo "server/.data/secret.key dipulihkan dari cadangan"
fi

URL="${DATABASE_URL:-$(nilai_env "$ENV_FILE" DATABASE_URL)}"
URL="${URL:-postgres://localhost:5432/universal_migrator}"
HOST_API=$(nilai_env "$ENV_FILE" HOST); PORT_API=$(nilai_env "$ENV_FILE" PORT); PORT_API="${PORT_API:-4000}"

# API yang masih berjalan akan menulis ke database saat dipulihkan: tolak.
if ss -ltnH "sport = :$PORT_API" 2>/dev/null | grep -q .; then
  gagal "ada proses yang mendengar di port $PORT_API (API Portage?). Hentikan dulu, mis. sudo systemctl stop rm-api"
fi

DBNAME=$(node -e 'const u=new URL(process.argv[1]);process.stdout.write(decodeURIComponent(u.pathname.slice(1)))' "$URL")
ADMIN_URL=$(node -e 'const u=new URL(process.argv[1]);u.pathname="/postgres";process.stdout.write(u.toString())' "$URL")
[[ -n "$DBNAME" ]] || gagal "nama database tidak ada di DATABASE_URL"

echo "cadangan : $SRC"
sed 's/^/  /' "$SRC/INFO" 2>/dev/null || true
echo "tujuan   : database $DBNAME (API ${HOST_API:-127.0.0.1}:$PORT_API)"
if (( ! YES )); then
  read -r -p "Isi database $DBNAME akan DITIMPA. Ketik YA untuk lanjut: " jawab
  [[ "$jawab" == "YA" ]] || gagal "dibatalkan"
fi

ada=$(psql "$ADMIN_URL" --no-password -tAc "SELECT 1 FROM pg_database WHERE datname = '${DBNAME//\'/\'\'}'" ) \
  || gagal "tidak bisa terhubung ke database postgres di server metadata (cek ~/.pgpass)"
if [[ "$ada" != "1" ]]; then
  psql "$ADMIN_URL" --no-password -q -c "CREATE DATABASE \"${DBNAME//\"/\"\"}\"" || gagal "tidak bisa membuat database $DBNAME (user butuh hak CREATEDB)"
  echo "database $DBNAME dibuat"
fi

pg_restore --clean --if-exists --no-owner --exit-on-error --single-transaction --no-password -d "$URL" "$SRC/metadata.dump" \
  || gagal "pg_restore gagal; database tidak berubah (satu transaksi)"

n=$(psql "$URL" --no-password -tAc "SELECT count(*) FROM users")
echo "pemulihan ok: $DBNAME dari $(basename "$SRC") ($n pengguna). Jalankan API lagi, mis. sudo systemctl start rm-api"
