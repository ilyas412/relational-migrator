#!/usr/bin/env bash
# uji-bocor-target-lain: 3 soak berurutan ke unit uji rm-api-uji (commit d12ab4a), sampler RSS/fd/koneksi tiap 60 dtk.
set -u
B=~/antrian/bukti-tmp/uji-bocor-target-lain; S=/tmp/claude-1000/s/102948799881/scratchpad
cd ~/rm-test/server
echo "commit $(git rev-parse HEAD); mulai $(date -Is); rm-api produksi PID $(systemctl show rm-api -p MainPID --value)" | tee $B/run.log
psql -h 127.0.0.1 -U postgres -d postgres -qc "DROP DATABASE IF EXISTS rm_test_meta" -c "CREATE DATABASE rm_test_meta"
sudo -n systemd-run --unit=rm-api-uji --uid=dev --gid=$(id -g) -p WorkingDirectory=/home/dev/rm-test/server -p Restart=no --setenv=WORKER_ID=rm-test --setenv=HOME=/home/dev /usr/bin/env node dist/index.js
for i in $(seq 1 60); do curl -sf http://127.0.0.1:4700/api/auth/status >/dev/null && break; sleep 2; done
node -e '
const fs=require("fs"); const t=fs.readFileSync(process.env.HOME+"/rahasia.txt","utf8");
const g=k=>t.split("\n").find(l=>l.startsWith(k+"=")).slice(k.length+1).trim().split(/\s+/)[0];
fetch("http://127.0.0.1:4700/api/auth/setup",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:"Admin Uji",email:g("app_admin_email"),password:g("app_admin_password")})}).then(r=>console.log("setup admin:",r.status))' | tee -a $B/run.log
( echo -e "waktu\ttahap\tpid\trss_mb\tfd\tsock_5432\tsock_3306\tsock_27017\tsock_1521\tsock_1433\tprod_pid"
  while [ ! -f $B/.selesai ]; do p=$(systemctl show rm-api-uji -p MainPID --value); t=$(cat $B/.tahap 2>/dev/null)
    if [ "$p" != 0 ] && [ -d /proc/$p ]; then r=$(awk '/VmRSS/{print int($2/1024)}' /proc/$p/status); f=$(ls /proc/$p/fd 2>/dev/null | wc -l)
      c=""; for port in 5432 3306 27017 1521 1433; do c="$c\t$(ss -tnp 2>/dev/null | grep "pid=$p," | grep -c ":$port ")"; done
      echo -e "$(date +%T)\t$t\t$p\t$r\t$f$c\t$(systemctl show rm-api -p MainPID --value)"; fi; sleep 60; done ) > $B/sampler.tsv &
SP=$!
export PATH=$S/shim:$PATH; : > $S/shim/panggilan.log
echo stress > $B/.tahap; echo "$(date -Is) mulai stress t7 pg-my,pg-mg 180" | tee -a $B/run.log
STRESS_API=http://127.0.0.1:4700 STRESS_API_UNIT=rm-api-uji STRESS_META_DB=rm_test_meta npx tsx scripts/stress.ts t7 --dirs=pg-my,pg-mg --minutes=180 --rate=300 > $B/01-stress-t7.log 2>&1; echo "$(date -Is) stress exit $?" | tee -a $B/run.log
cp ../laporan/stres/hasil/t7.json $B/t7.json 2>/dev/null
echo oracle > $B/.tahap; echo "$(date -Is) mulai beban-oracle soak pg-ora 120" | tee -a $B/run.log
BEBAN_API=http://127.0.0.1:4700 BEBAN_API_UNIT=rm-api-uji npx tsx scripts/beban-oracle.ts soak pg-ora --menit=120 > $B/02-beban-oracle-soak.log 2>&1; echo "$(date -Is) oracle exit $?" | tee -a $B/run.log
echo sqlserver > $B/.tahap; echo "$(date -Is) mulai beban-sqlserver soak pg-sql 120" | tee -a $B/run.log
BEBAN_API=http://127.0.0.1:4700 BEBAN_API_UNIT=rm-api-uji npx tsx scripts/beban-sqlserver.ts soak pg-sql --menit=120 > $B/03-beban-sqlserver-soak.log 2>&1; echo "$(date -Is) sqlserver exit $?" | tee -a $B/run.log
touch $B/.selesai; wait $SP
cp $S/shim/panggilan.log $B/04-panggilan-sudo.log
cd ~/rm-test; for f in $(git status --short | awk '{print $2}'); do mkdir -p $B/hasil/$(dirname $f); cp $f $B/hasil/$f; done; git status --short > $B/05-worktree-sebelum-bersih.txt
git checkout -q -- laporan 2>/dev/null; git clean -fdq laporan
sudo -n systemctl stop rm-api-uji
echo "selesai $(date -Is); rm-api produksi PID $(systemctl show rm-api -p MainPID --value); slot $(psql -h 127.0.0.1 -U postgres -d postgres -Atc 'select count(*) from pg_replication_slots')" | tee -a $B/run.log
