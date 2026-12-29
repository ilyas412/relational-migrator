#!/usr/bin/env bash
# Ulangi satu skenario ketahanan N kali untuk satu arah; tiap hasil disimpan terpisah, ringkasan per putaran di
# <arah>.tsv. throughput_cdc (bawaan) ke laporan/stabilitas/hasil/throughput/, skenario lain ke
# laporan/stabilitas/hasil/ulang/<skenario>/.
#   server/scripts/ulang-throughput.sh <arah> [N=15] [skenario=throughput_cdc]
set -uo pipefail
ARAH="$1"; N="${2:-15}"; SKENARIO="${3:-throughput_cdc}"
[[ "$SKENARIO" =~ ^[a-z0-9_]+$ ]] || { echo "nama skenario tidak valid: $SKENARIO" >&2; exit 2; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if [[ "$SKENARIO" == throughput_cdc ]]; then OUT="$ROOT/laporan/stabilitas/hasil/throughput"
else OUT="$ROOT/laporan/stabilitas/hasil/ulang/$SKENARIO"; fi
mkdir -p "$OUT"
SRC="$ROOT/laporan/ketahanan/hasil/$ARAH.json"
cd "$ROOT/server"
for ((i = 1; i <= N; i++)); do
  [[ -f "$OUT/$ARAH-$i.json" ]] && continue   # lanjut dari putaran terakhir bila skrip diulang
  t0=$(date +%s)
  log=$(npx tsx scripts/ketahanan.ts "$ARAH" "$SKENARIO" 2>&1)
  rc=$?
  node -e '
    const fs = require("fs"); const [src, dst, i, rc, secs, sk] = process.argv.slice(1)
    const all = fs.existsSync(src) ? JSON.parse(fs.readFileSync(src, "utf8")) : {}
    const r = all.scenarios?.[sk] ?? { verdict: "GAGAL", note: "hasil tidak tertulis" }
    fs.writeFileSync(dst, JSON.stringify({ putaran: +i, exit: +rc, detik: +secs, waktu: new Date().toISOString(), ...r }, null, 2))
    console.log([i, r.verdict, secs, (r.note || "").replace(/\s+/g, " ").slice(0, 300)].join("\t"))
  ' "$SRC" "$OUT/$ARAH-$i.json" "$i" "$rc" "$(( $(date +%s) - t0 ))" "$SKENARIO" | tee -a "$OUT/$ARAH.tsv"
  if ! grep -q "LOLOS" <<<"$(tail -n1 "$OUT/$ARAH.tsv")"; then printf '%s\n' "$log" | tail -n 40 > "$OUT/$ARAH-$i.log"; fi
done
git -C "$ROOT" checkout -q -- "laporan/ketahanan/hasil/$ARAH.json" 2>/dev/null || true
