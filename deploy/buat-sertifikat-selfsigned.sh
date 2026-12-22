#!/usr/bin/env bash
# Sertifikat self-signed untuk Nginx 8443 (uji / jaringan internal). Jalankan dengan sudo.
#   sudo deploy/buat-sertifikat-selfsigned.sh [nama-atau-IP ...]
# Tanpa argumen: nama host, localhost, 127.0.0.1, dan semua IPv4 global mesin ini.
# Untuk domain publik pakai Let's Encrypt (docs/PEMASANGAN.md bagian 7), bukan skrip ini.
set -euo pipefail
CRT=/etc/pki/tls/certs/rm-selfsigned.crt
KEY=/etc/pki/tls/private/rm-selfsigned.key
HARI=${RM_SERT_HARI:-825}
names=("$@")
if [ ${#names[@]} -eq 0 ]; then
  names=("$(hostname -s)" "$(hostname -f)" localhost 127.0.0.1)
  while read -r ip; do names+=("$ip"); done < <(ip -4 -o addr show scope global | awk '{split($4, a, "/"); print a[1]}')
fi
san=""
for n in $(printf '%s\n' "${names[@]}" | sort -u); do
  if [[ $n =~ ^[0-9.]+$ || $n == *:* ]]; then san+="IP:$n,"; else san+="DNS:$n,"; fi
done
san=${san%,}
umask 077
openssl req -x509 -newkey rsa:3072 -sha256 -nodes -days "$HARI" \
  -subj "/CN=${names[0]}/O=Portage" -addext "subjectAltName=$san" \
  -addext "keyUsage=digitalSignature,keyEncipherment" -addext "extendedKeyUsage=serverAuth" \
  -keyout "$KEY" -out "$CRT" 2>/dev/null
chmod 600 "$KEY"; chmod 644 "$CRT"
command -v restorecon >/dev/null && restorecon "$KEY" "$CRT" || true
echo "sertifikat: $CRT (berlaku $HARI hari)"
echo "SAN: $san"
openssl x509 -in "$CRT" -noout -fingerprint -sha256
