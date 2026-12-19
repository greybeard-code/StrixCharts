import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# Set ORDERFLOW_DATA_DIR to keep the data somewhere else (tests use it to stay away from your data).
DATA_DIR = Path(os.environ.get("ORDERFLOW_DATA_DIR") or ROOT / "data")
RAW_DIR = DATA_DIR / "raw"            # downloaded zip archives
DAYS_DIR = DATA_DIR / "days"          # one folder per symbol per day (see store.py)
OLD_TRADES_DIR = DATA_DIR / "trades"  # m01/m02 format, migrated automatically
LIVE_DIR = DATA_DIR / "live"          # trades fetched live for days without an archive yet (see live.py)
TMP_DIR = DATA_DIR / "tmp"
WEB_DIR = ROOT / "web"                # built frontend (shipped, no Node needed)

VERSION = "v1.1"

HOST = "127.0.0.1"
# Set ORDERFLOW_PORT to run a second copy (e.g. an older version) side by side.
PORT = int(os.environ.get("ORDERFLOW_PORT", "8765"))

ARCHIVE_BASE = os.environ.get("ORDERFLOW_ARCHIVE_BASE", "https://data.binance.vision/data/futures/um/daily/aggTrades")

# Live data (the environment variables only exist for tests against a local stand-in for Binance)
BINANCE_REST = os.environ.get("ORDERFLOW_BINANCE_REST", "https://fapi.binance.com")
BINANCE_WS = os.environ.get("ORDERFLOW_BINANCE_WS", "wss://fstream.binance.com/market/ws")
# the order book's depth stream is on Binance's "public" address (the "market" one does not carry it)
BINANCE_DEPTH_WS = os.environ.get("ORDERFLOW_BINANCE_DEPTH_WS", "wss://fstream.binance.com/public/ws")
# test hooks (losing an order book update on purpose): only when this is set
TEST_HOOKS = os.environ.get("ORDERFLOW_TEST") == "1"
LIVE_WEIGHT_SHARE = 0.95         # Binance counts request weight per minute for the whole connection (other programs
                                 # on it too) and reports it with every answer: stay below this share of the limit
LIVE_FILL_SHARE = 0.90           # background filling stops here, so what the chart waits for never queues behind it
LIVE_ARCHIVE_CHECK_S = int(os.environ.get("ORDERFLOW_ARCHIVE_CHECK_S", "600"))
LIVE_CLOCK_SYNC_S = int(os.environ.get("ORDERFLOW_CLOCK_SYNC_S", "300"))
LIVE_TRADES_DAYS = 2             # Binance only hands out single trades for the last 2 days


def _futures_root() -> Path | None:
    """Folder with your own futures tick Parquet files (see repo.py for the layout). Never written to.
    STRIX_DATA_ROOT, else BACKTESTER_DATA_ROOT, else the first line of data_root.txt next to Start.bat."""
    for name in ("STRIX_DATA_ROOT", "BACKTESTER_DATA_ROOT"):
        v = os.environ.get(name, "").strip()
        if v:
            return Path(v).expanduser()
    f = ROOT / "data_root.txt"
    if f.exists():
        lines = f.read_text(encoding="utf-8").strip().splitlines()
        if lines and lines[0].strip():
            return Path(lines[0].strip()).expanduser()
    return None


FUTURES_ROOT = _futures_root()

# Binance symbols. tick = exchange price tick size. source: "binance" (archive + live), "futures" (your own tick
# Parquet files, see repo.py) or "local" (your own trade files, see local.py).
# point_value = money per 1.00 of price for one contract / coin.
SYMBOLS = {
    "BTCUSDT": {"tick": 0.1, "precision": 1, "source": "binance", "unit": "BTC", "point_value": 1},
    "ETHUSDT": {"tick": 0.01, "precision": 2, "source": "binance", "unit": "ETH", "point_value": 1},
    "SOLUSDT": {"tick": 0.01, "precision": 2, "source": "binance", "unit": "SOL", "point_value": 1},
}
if FUTURES_ROOT is not None and FUTURES_ROOT.is_dir():
    # E-mini and Micro E-mini Nasdaq-100: 0.25 index points per tick, volume in whole contracts
    for _sym, _pv in (("NQ", 20), ("MNQ", 2)):
        SYMBOLS[_sym] = {"tick": 0.25, "precision": 2, "source": "futures", "unit": "contracts", "session": "et18",
                         "point_value": _pv}
# Symbols from trade files on your own disk are added to this at start and by the app's "Local data" dialog
# (source "local", see local.py).

# Timeframes in seconds. Candles are built directly from trades, so sub-minute works too.
TIMEFRAMES = {
    "5s": 5, "15s": 15, "30s": 30,
    "1m": 60, "5m": 300, "15m": 900, "30m": 1800,
    "1h": 3600, "4h": 14400, "1d": 86400,
}

MAX_DAYS = 31

# Big orders kept per day for trade bubbles: the largest X% of orders
# (an "order" = all fills on one side in the same millisecond, i.e. one market order sweeping levels).
BIG_ORDER_TOP_PCT = 0.1
