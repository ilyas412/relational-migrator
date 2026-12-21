#!/usr/bin/env bash
# Ulangi skenario ketahanan throughput_cdc N kali untuk satu arah; tiap hasil disimpan terpisah di
# laporan/stabilitas/hasil/throughput/<arah>-<n>.json, ringkasan per putaran di <arah>.tsv.
#   server/scripts/ulang-throughput.sh <arah> [N=15]
set -uo pipefail
ARAH="$1"; N="${2:-15}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/laporan/stabilitas/hasil/throughput"; mkdir -p "$OUT"
SRC="$ROOT/laporan/ketahanan/hasil/$ARAH.json"
cd "$ROOT/server"
for ((i = 1; i <= N; i++)); do
  [[ -f "$OUT/$ARAH-$i.json" ]] && continue   # lanjut dari putaran terakhir bila skrip diulang
  t0=$(date +%s)
  log=$(npx tsx scripts/ketahanan.ts "$ARAH" throughput_cdc 2>&1)
  rc=$?
  node -e '
    const fs = require("fs"); const [src, dst, i, rc, secs] = process.argv.slice(1)
    const all = fs.existsSync(src) ? JSON.parse(fs.readFileSync(src, "utf8")) : {}
    const r = all.scenarios?.throughput_cdc ?? { verdict: "GAGAL", note: "hasil tidak tertulis" }
    fs.writeFileSync(dst, JSON.stringify({ putaran: +i, exit: +rc, detik: +secs, waktu: new Date().toISOString(), ...r }, null, 2))
    console.log([i, r.verdict, secs, (r.note || "").replace(/\s+/g, " ").slice(0, 300)].join("\t"))
  ' "$SRC" "$OUT/$ARAH-$i.json" "$i" "$rc" "$(( $(date +%s) - t0 ))" | tee -a "$OUT/$ARAH.tsv"
  if ! grep -q "LOLOS" <<<"$(tail -n1 "$OUT/$ARAH.tsv")"; then printf '%s\n' "$log" | tail -n 40 > "$OUT/$ARAH-$i.log"; fi
done
git -C "$ROOT" checkout -q -- "laporan/ketahanan/hasil/$ARAH.json" 2>/dev/null || true
