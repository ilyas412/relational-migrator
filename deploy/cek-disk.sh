#!/usr/bin/env bash
# Cek ruang disk Portage: tulis peringatan ke journal bila pemakaian disk (atau inode) melewati ambang.
#
#   deploy/cek-disk.sh [-p PERSEN] [FOLDER ...]
#
#   -p PERSEN   ambang pemakaian, bawaan 85 (atau RM_DISK_AMBANG).
#   FOLDER      folder yang diperiksa (tiap filesystem sekali), bawaan: / dan folder rumah pengguna,
#               /var/lib/pgsql, /var/lib/mysql bila ada.
#
# Keluar 0 bila semua di bawah ambang, 1 bila ada yang melewati (unit systemd lalu tampil "failed" di
# `systemctl --failed` sampai pemeriksaan berikutnya lolos), 2 bila argumen salah.
# Baris peringatan diawali <4> (prioritas warning) supaya `journalctl -p warning` menampilkannya.
# Hanya membaca; tidak menghapus apa pun.
set -uo pipefail

ambang=${RM_DISK_AMBANG:-85}
while getopts "p:h" o; do
  case $o in
    p) ambang=$OPTARG ;;
    *) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
  esac
done
shift $((OPTIND - 1))
[[ $ambang =~ ^[0-9]+$ ]] && (( ambang >= 1 && ambang <= 99 )) || { echo "<3>cek-disk: ambang harus 1-99, bukan '$ambang'" >&2; exit 2; }

if (( $# == 0 )); then
  set -- / "$HOME"
  for d in /var/lib/pgsql /var/lib/mysql; do [ -d "$d" ] && set -- "$@" "$d"; done
fi

declare -A seen=()
lewat=0
for dir in "$@"; do
  [ -e "$dir" ] || { echo "<4>cek-disk: $dir tidak ada, dilewati"; continue; }
  # df -P: satu baris per filesystem; kolom 5 = persen pakai, 6 = titik kait
  read -r fs _ used avail pct mnt < <(df -P -k "$dir" | tail -1)
  [ -n "${seen[$mnt]:-}" ] && continue
  seen[$mnt]=1
  pct=${pct%\%}
  ipct=$(df -P -i "$dir" | tail -1 | awk '{gsub("%","",$5); print ($5=="-"?0:$5)}')
  sisa=$(awk -v k="$avail" 'BEGIN{printf "%.1f GB", k/1048576}')
  if (( pct > ambang )) || (( ipct > ambang )); then
    lewat=1
    echo "<4>PERINGATAN disk $mnt ($fs): terpakai ${pct}%, inode ${ipct}%, sisa $sisa (ambang ${ambang}%)."
  else
    echo "<6>disk $mnt: terpakai ${pct}%, inode ${ipct}%, sisa $sisa (ambang ${ambang}%)"
  fi
done

if (( lewat )); then
  echo "<4>Langkah: lihat docs/PEMASANGAN.md bagian 'Pemantauan disk' (du per folder, binlog MySQL, cadangan lama, berkas terhapus yang masih dibuka: sudo lsof +L1)."
  exit 1
fi
exit 0
