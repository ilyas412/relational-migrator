#!/usr/bin/env bash
# Cadangkan Portage: database metadata (pg_dump -Fc), server/.env, dan server/.data/secret.key (bila ada)
# ke satu folder bertanggal, lalu simpan N cadangan terakhir.
#
#   deploy/cadangkan.sh [-d FOLDER] [-n JUMLAH]
#
#   -d FOLDER   folder tujuan (bawaan: $HOME/cadangan-portage). Dibuat chmod 700 bila belum ada;
#               skrip MENOLAK berjalan bila folder itu bisa dibaca/ditulis grup atau orang lain.
#   -n JUMLAH   jumlah cadangan yang disimpan (bawaan: 7). Yang lebih lama dihapus.
#
# DATABASE_URL dibaca dari server/.env (atau dari lingkungan bila sudah di-set). Password database metadata
# sebaiknya di ~/.pgpass. Isi .env dan password tidak pernah dicetak. Aman dijalankan berulang.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/server/.env"
KEY_FILE="$ROOT/server/.data/secret.key"
DEST="$HOME/cadangan-portage"
KEEP=7

while getopts "d:n:h" opt; do
  case "$opt" in
    d) DEST="$OPTARG" ;;
    n) KEEP="$OPTARG" ;;
    h) sed -n '2,13p' "$0"; exit 0 ;;
    *) exit 2 ;;
  esac
done
[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || { echo "galat: -n harus bilangan bulat >= 1" >&2; exit 2; }

gagal() { echo "galat: $*" >&2; exit 1; }

# Nilai satu variabel dari server/.env tanpa mencetaknya (tanda kutip pembungkus dibuang).
nilai_env() {
  [[ -f "$ENV_FILE" ]] || return 0
  sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1 | sed -E "s/^[\"'](.*)[\"']\$/\1/"
}

URL="${DATABASE_URL:-$(nilai_env DATABASE_URL)}"
URL="${URL:-postgres://localhost:5432/universal_migrator}"

for cmd in pg_dump pg_restore; do command -v "$cmd" >/dev/null || gagal "$cmd tidak ditemukan (pasang klien PostgreSQL)"; done

# Folder tujuan: buat privat, atau tolak bila sudah ada dan terbuka untuk orang lain.
if [[ -e "$DEST" ]]; then
  [[ -d "$DEST" ]] || gagal "$DEST bukan folder"
  mode=$(stat -c '%a' "$DEST")
  (( (8#$mode & 8#077) == 0 )) || gagal "$DEST bisa diakses grup/orang lain (mode $mode). Jalankan: chmod 700 $DEST"
else
  mkdir -p -m 700 "$DEST"
fi

stamp=$(date +%Y%m%d-%H%M%S)
nama="portage-$stamp"; i=1
while [[ -e "$DEST/$nama" ]]; do nama="portage-$stamp-$i"; i=$((i + 1)); done
tmp="$DEST/.$nama.tmp"
rm -rf "$DEST"/.portage-*.tmp   # sisa cadangan yang terputus
mkdir -m 700 "$tmp"
trap 'rm -rf "$tmp"' EXIT

pg_dump --format=custom --no-password --file="$tmp/metadata.dump" "$URL" || gagal "pg_dump gagal (cek DATABASE_URL dan ~/.pgpass)"
tabel=$(pg_restore --list "$tmp/metadata.dump" | grep -c "TABLE DATA" || true)
(( tabel > 0 )) || gagal "cadangan tidak berisi data tabel"

if [[ -f "$ENV_FILE" ]]; then cp "$ENV_FILE" "$tmp/env"; chmod 600 "$tmp/env"; fi
if [[ -f "$KEY_FILE" ]]; then cp "$KEY_FILE" "$tmp/secret.key"; chmod 600 "$tmp/secret.key"; fi
if [[ ! -f "$ENV_FILE" || -z "$(nilai_env RM_SECRET_KEY)" ]] && [[ ! -f "$KEY_FILE" ]]; then
  echo "peringatan: RM_SECRET_KEY tidak ada di server/.env dan server/.data/secret.key tidak ada; password koneksi tidak bisa dipulihkan tanpa kunci" >&2
fi

{
  echo "dibuat=$(date -Iseconds)"
  echo "host=$(hostname)"
  echo "versi=$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo tidak-diketahui)"
  echo "tabel_berisi_data=$tabel"
  echo "env=$([[ -f $tmp/env ]] && echo ada || echo tidak)"
  echo "secret_key_file=$([[ -f $tmp/secret.key ]] && echo ada || echo tidak)"
} > "$tmp/INFO"

mv "$tmp" "$DEST/$nama"
trap - EXIT

# Simpan KEEP cadangan terbaru.
mapfile -t semua < <(find "$DEST" -mindepth 1 -maxdepth 1 -type d -name 'portage-2*' -printf '%f\n' | sort)
hapus=$(( ${#semua[@]} - KEEP ))
for (( j = 0; j < hapus; j++ )); do rm -rf -- "${DEST:?}/${semua[$j]}"; done

echo "cadangan ok: $DEST/$nama ($(du -sh "$DEST/$nama" | cut -f1), $tabel tabel berisi data; disimpan $(( ${#semua[@]} - (hapus > 0 ? hapus : 0) )) cadangan)"
