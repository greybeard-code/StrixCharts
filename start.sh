#!/bin/bash
# ======================================================================
#  StrixCharts launcher for macOS and Linux:
#      bash start.sh [--uv | --pip] [--no-browser]
#  (On a Mac you can double-click Start.command instead; on Windows use Start.bat.)
#
#  First start: sets up a private Python for this folder in .venv, using
#    1. uv, if it is installed,
#    2. else Python's own venv + pip, if Python 3.12-3.14 is installed,
#    3. else a private uv downloaded into .tools (nothing installed system-wide).
#  --uv / --pip choose the route; PYTHON=/path/to/python picks the Python for pip.
#  Later starts take a few seconds. Delete .venv to set it up again.
# ======================================================================
set -o pipefail
cd "$(dirname "$0")" || exit 1

UV_VERSION=0.13.6
ROOT="$(pwd)"
TOOLS="$ROOT/.tools"
PY="$ROOT/.venv/bin/python"

route=""
args=()
for a in "$@"; do
  case "$a" in
    --uv) route=uv ;;
    --pip) route=pip ;;
    *) args+=("$a") ;;
  esac
done

[ -t 1 ] && printf '\033]0;StrixCharts\007'   # window title
echo
echo "  StrixCharts - order flow charts for Binance USDT-M futures"
echo "  and for any market from your own trade files"
echo "  ---------------------------------------------------------"
echo

fail() {
  echo
  echo "  Something went wrong (see the messages above)."
  echo "  Check your internet connection and try again. If it keeps failing,"
  echo "  delete the \".venv\" and \".tools\" folders next to start.sh and retry."
  echo
  exit 1
}

venv_ok() { [ -x "$PY" ] && "$PY" -c '' >/dev/null 2>&1; }

usable_python() {  # Python 3.12-3.14: the versions the pinned components install on
  "$1" -c 'import sys; sys.exit(not (3, 12) <= sys.version_info[:2] <= (3, 14))' >/dev/null 2>&1
}

find_python() {
  if [ -n "$PYTHON" ]; then
    usable_python "$PYTHON" && { echo "$PYTHON"; return 0; }
    echo "  PYTHON=$PYTHON is not Python 3.12, 3.13 or 3.14; looking for another one." >&2
  fi
  local c p
  for c in python3.13 python3.12 python3.14 python3; do
    p="$(command -v "$c")" || continue
    # Apple's /usr/bin/python3 is 3.9, and without the developer tools it pops up an install dialog
    [ "$(uname -s)" = Darwin ] && [ "$p" = /usr/bin/python3 ] && continue
    usable_python "$p" && { echo "$p"; return 0; }
  done
  return 1
}

uv_setup() {  # uv_setup <uv> [uv venv options]: make .venv if needed, install the components
  local uv="$1"; shift
  if ! venv_ok; then
    echo "  Setting up a private Python for StrixCharts (one time only)..."
    rm -rf .venv
    "$uv" venv --quiet --python 3.13 "$@" .venv || return 1
  fi
  echo "  Installing components (about 60 MB to download the first time)..."
  "$uv" pip install --python "$PY" -r requirements.txt
}

pip_setup() {  # pip_setup <python>
  if ! venv_ok; then
    echo "  Setting up a private Python for StrixCharts with $1 (one time only)..."
    rm -rf .venv
    "$1" -m venv .venv || return 1
  fi
  # a .venv made by uv has no pip
  "$PY" -m pip --version >/dev/null 2>&1 || "$PY" -m ensurepip --upgrade >/dev/null || return 1
  echo "  Installing components (about 60 MB to download the first time)..."
  "$PY" -m pip install --disable-pip-version-check -r requirements.txt
}

uv_sha256() {  # SHA-256 of uv-<cpu>-<os>.tar.gz of UV_VERSION (from the .sha256 files on uv's release page).
  case "$1" in  # Change them together with UV_VERSION.
    aarch64-apple-darwin) echo 60fbd5c8a1ed681845eea28d9d622fcde03c51e91a43465b64a1e17db1ed3472 ;;
    x86_64-apple-darwin) echo 63ba17fdda55ad1a230d4b37fc6017ffa10c23688c83818bd3bfdf914c652a02 ;;
    aarch64-unknown-linux-gnu) echo 229e194255c7958d86d56e8790d969a6f74736592133f0dfd0076f754c642c1d ;;
    x86_64-unknown-linux-gnu) echo f29c3e94ffabd7e6f3ba521dba169a9b7ec12100bf3257087f0f24f6123f3645 ;;
  esac
}

sha256_of() {  # sha256_of <file>: prints the file's SHA-256, or nothing when no tool for it is installed
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

private_uv_setup() {  # like Start.bat: uv, its Python and its cache all stay in .tools
  local uv="$TOOLS/uv/uv" os cpu tgz got
  if [ ! -x "$uv" ]; then
    case "$(uname -s)" in
      Darwin) os=apple-darwin ;;
      Linux) os=unknown-linux-gnu ;;
      *) echo "  start.sh supports macOS and Linux; on Windows use Start.bat."; return 1 ;;
    esac
    case "$(uname -m)" in
      arm64 | aarch64) cpu=aarch64 ;;
      x86_64 | amd64) cpu=x86_64 ;;
      *) echo "  This computer's processor ($(uname -m)) is not supported."; return 1 ;;
    esac
    echo "  First start: downloading the setup tool (uv $UV_VERSION)..."
    mkdir -p "$TOOLS/uv" || return 1
    tgz="$TOOLS/uv.tar.gz"
    curl -fsSL -o "$tgz" "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-$cpu-$os.tar.gz" ||
      { rm -f "$tgz"; return 1; }
    # the download is only unpacked when its checksum is the expected one
    got="$(sha256_of "$tgz")"
    if [ -z "$got" ] || [ "$got" != "$(uv_sha256 "$cpu-$os")" ]; then
      rm -f "$tgz"
      if [ -z "$got" ]; then echo "  Could not check the downloaded setup tool (no sha256sum or shasum on this computer)."
      else echo "  The downloaded setup tool is not the file this app expects (its checksum does not match)."; fi
      echo "  It was deleted and nothing from it was run."
      return 1
    fi
    tar -xzf "$tgz" --strip-components 1 -C "$TOOLS/uv" || { rm -f "$tgz"; return 1; }
    rm -f "$tgz"
    [ -x "$uv" ] || return 1
  fi
  export UV_PYTHON_INSTALL_DIR="$TOOLS/python" UV_CACHE_DIR="$TOOLS/cache" UV_NO_CONFIG=1 UV_SYSTEM_CERTS=1
  uv_setup "$uv" --python-preference only-managed
}

# Already set up and up to date? Then just run.
if ! venv_ok || ! cmp -s requirements.txt .venv/requirements.installed; then
  case "$route" in
    uv)
      if command -v uv >/dev/null 2>&1; then uv_setup uv || fail
      else private_uv_setup || fail; fi ;;
    pip)
      if ! py="$(find_python)"; then
        echo "  --pip needs Python 3.12, 3.13 or 3.14, and none was found."
        echo "  Install one (for example: brew install python@3.13), set PYTHON=/path/to/python,"
        echo "  or start without --pip."
        exit 1
      fi
      pip_setup "$py" || fail ;;
    *)
      if command -v uv >/dev/null 2>&1; then uv_setup uv || fail
      elif [ -x "$TOOLS/uv/uv" ]; then private_uv_setup || fail
      elif py="$(find_python)"; then
        if ! pip_setup "$py"; then
          echo "  That did not work; setting up a private Python instead."
          rm -rf .venv
          private_uv_setup || fail
        fi
      else private_uv_setup || fail; fi ;;
  esac
  cp requirements.txt .venv/requirements.installed || fail
  echo "  Setup complete."
  echo
fi

"$PY" -m server "${args[@]}"
status=$?
if [ $status -ne 0 ] && [ $status -ne 130 ]; then   # (130 = stopped with Ctrl+C)
  echo
  echo "  StrixCharts stopped because of an error (see the messages above)."
  echo "  Start it again the same way. If it keeps happening, the messages"
  echo "  above say what went wrong."
  echo
  exit 1
fi
