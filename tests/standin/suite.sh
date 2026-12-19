#!/bin/bash
# Live mode against a stand-in Binance (Windows with Git Bash and Edge, or Linux with Chrome/Chromium; STRIX_BROWSER=... to choose):
#   tests/standin/suite.sh <BTCUSDT-aggTrades-2026-11-22.zip> [test ...]
# The zip is Binance's archive of 2026-11-22 (data.binance.vision); its trades are replayed 12 hours earlier.
# Tests (all by default):
#   units     an archived day stored with 2 price decimals next to live trades with 1 (the m09 bug: prices / 10)
#   midnight  a minute without connection, midnight, a new archive arriving while live
#   replay    replay of today: fill, play until it catches up with the present, Go live
#   limits    request weight at the real limit: filling 90%, the rest 95%, other programs, "too many requests", failures
#   fetch     replay of today while fetching: Cancel (from live), Binance failing halfway (from history)
#   safety    a chart call made to fail while live: the page says what failed and starts live over by itself
# Needs Python with the app's requirements plus numpy (PY=... to choose it).
HERE="$(cd "$(dirname "$0")" && pwd)"; ZIP="$1"; shift; cd "$HERE"
TESTS="${*:-units midnight replay limits fetch safety}"
TMPD="${TEMP:-${TMPDIR:-/tmp}}"; command -v cygpath >/dev/null 2>&1 && TMPD="$(cygpath -m "$TMPD")"
export APP_DIR="$TMPD/orderflow-standin-app"
export STANDIN_SHIFT=1  # the browser's date follows the stand-in's day (see cdp.mjs)
stop() {
  if command -v powershell >/dev/null 2>&1; then
    powershell -NoProfile -Command "\$ids = netstat -ano | Select-String ':(8780|8790) .*LISTEN' | ForEach-Object { (\$_ -split '\s+')[-1] }; foreach (\$p in \$ids) { Stop-Process -Id \$p -Force -ErrorAction SilentlyContinue }; Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { \$_.CommandLine -like '*orderflow-standin*' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force -ErrorAction SilentlyContinue }" >/dev/null 2>&1; 
  else  # Linux / macOS: whatever listens on the two ports, and the throwaway browser
    for port in 8780 8790; do
      for pid in $(ss -ltnp 2>/dev/null | grep ":$port " | sed -E 's/.*pid=([0-9]+).*/\1/'); do kill "$pid" 2>/dev/null; done
    done
    pkill -f 'user-data-dir=.*orderflow-standin' 2>/dev/null
  fi
  sleep 2
}
# up <limit> <stand-in args...>
up() { stop; local limit=$1; shift; (MOCK_LIMIT=$limit ./run.sh "$@" > /dev/null 2>&1 &); sleep 3; for i in $(seq 90); do sleep 1; curl -s localhost:8780/api/health >/dev/null && return; done; }
for t in $TESTS; do
  case $t in
    units)    echo "=== units";    up 120000 zip "$ZIP" -12 2026-11-22T00:20:00; node units.mjs ;;
    midnight) echo "=== outage, midnight, new archive"; up 120000 zip "$ZIP" -12 2026-11-21T23:53:00; node midnight.mjs ;;
    replay)   echo "=== replay of today"; up 120000 zip "$ZIP" -12 2026-11-22T01:00:00; node replay_today.mjs http://localhost:8780 00:50 50 http://127.0.0.1:8790 ;;
    limits)   echo "=== request limit"; up 2400 zip "$ZIP" -12 2026-11-22T11:00:00; node limits.mjs ;;
    fetch)    echo "=== fetching for a replay: Cancel, failure"; up 2400 zip "$ZIP" -12 2026-11-22T06:00:00; node fetch_cases.mjs ;;
    safety)   echo "=== something fails while live"; up 120000 zip "$ZIP" -12 2026-11-22T01:00:00; node inject.mjs ;;
  esac
done
stop
