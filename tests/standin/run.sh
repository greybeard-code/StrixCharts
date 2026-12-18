#!/bin/bash
# run.sh <stand-in args...>: a fresh copy of this repo's app (own empty data folder) talking to the stand-in Binance.
# Ports: stand-in 8790, app 8780. Needs Python with the app's requirements plus numpy (PY=... to choose it). Windows (Git Bash) or Linux.
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
if [ -x "$ROOT/.venv/Scripts/python" ]; then PY=${PY:-"$ROOT/.venv/Scripts/python"}; else PY=${PY:-"$ROOT/.venv/bin/python"}; fi
TMPD="${TEMP:-${TMPDIR:-/tmp}}"; command -v cygpath >/dev/null 2>&1 && TMPD="$(cygpath -m "$TMPD")"  # (Git Bash on Windows)
export APP_DIR=${APP_DIR:-"$TMPD/orderflow-standin-app"}
rm -rf "$APP_DIR" && mkdir -p "$APP_DIR" && cp -r "$ROOT/server" "$ROOT/web" "$APP_DIR/"
cd "$HERE" && "$PY" mock_binance.py "$@" > "$APP_DIR/standin.log" 2>&1 &
for i in $(seq 60); do sleep 1; curl -s localhost:8790/ctl/stats >/dev/null && break; done
cd "$APP_DIR" && ORDERFLOW_PORT=8780 ORDERFLOW_BINANCE_REST=http://127.0.0.1:8790 ORDERFLOW_BINANCE_WS=ws://127.0.0.1:8790/market/ws \
  ORDERFLOW_ARCHIVE_BASE=http://127.0.0.1:8790/archive ORDERFLOW_ARCHIVE_CHECK_S=10 "$PY" -m server --no-browser > app.log 2>&1 &
for i in $(seq 30); do sleep 1; curl -s localhost:8780/api/health >/dev/null && break; done
echo ready; wait
