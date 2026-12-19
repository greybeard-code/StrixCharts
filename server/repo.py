"""Futures source: tick (L1) Parquet files you already have, read in place and never written to.

Expected layout under the data root (see config.FUTURES_ROOT):

    <ROOT>/<YEAR>/<SYMBOL>-<YEAR>_L1/<YYYYMMDD>.parquet      (or <ROOT>/<SYMBOL>-<YEAR>_L1/... without the year folder)

Columns: Timestamp (ns), MarketDataType (int8: 0 ask, 1 bid, 2 last trade, other values ignored), Price, Volume.
Each file holds one *US/Eastern calendar day*. The app's store is keyed by UTC day, so a UTC day is built from the tail of
the previous file and the head of its own file, clipped to [00:00, 24:00) UTC.

The files carry no aggressor flag. The side of every trade comes from the prevailing quotes: at or above the ask = buyer
(taker), at or below the bid = seller. A crossed quote (bid > ask) or a trade before the first quote falls back to the tick
rule (up from the previous price = buy, down = sell, unchanged = same side as before). The number of such trades is
written to the day's meta.json.
"""
from __future__ import annotations

import re
import threading
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import polars as pl

from . import config

_EASTERN = ZoneInfo("America/New_York")
_DIR_RE = re.compile(r"^(?P<sym>[A-Z0-9]+)-(?P<year>\d{4})_L(?P<kind>[12])$")
_TS_KEY = "replay_importer.timestamps"   # "UTC" = true UTC stamps; absent = US/Eastern wall clock stamps
MIN_GAP_S = 600                          # silences of 10 minutes or more are written to meta.json (up to MAX_GAPS)
MAX_GAPS = 40
ROLL_MAX_GAP_S = 300                     # a contract roll: the price steps by ROLL_MIN_JUMP or more where one file ends and the
ROLL_MIN_JUMP = 0.003                    # next begins, with at most this long between the two trades
REV = 3                                  # meta.json "source_rev": days stored with an older one are rebuilt (3: rolls, gaps)


class RepoError(Exception):
    pass


@dataclass
class DayResult:
    trades: pl.DataFrame                 # ts (ms), price, qty, buyer_maker; time-sorted, inside the UTC day
    meta: dict = field(default_factory=dict)


# ------------------------------------------------------------------ finding files
_scan_lock = threading.Lock()
_scan_cache: dict[str, tuple[float, dict[str, Path]]] = {}
_SCAN_TTL_S = 120


def day_files(symbol: str, kind: str = "1") -> dict[str, Path]:
    """YYYY-MM-DD -> file, merged across year folders. `kind` "1": the tick files, "2": the order book (depth) files.
    Re-scanned every couple of minutes (the folder grows weekly)."""
    root = config.FUTURES_ROOT
    if root is None or not root.is_dir():
        raise RepoError("The futures data folder is not available. Set STRIX_DATA_ROOT (or put its path in data_root.txt).")
    cache_key = f"{symbol}|{kind}"
    with _scan_lock:
        hit = _scan_cache.get(cache_key)
        if hit and time.monotonic() - hit[0] < _SCAN_TTL_S:
            return hit[1]
    roots = [root, *sorted(d for d in root.iterdir() if d.is_dir() and re.fullmatch(r"\d{4}", d.name))]
    out: dict[str, Path] = {}
    for r in roots:
        for d in sorted(r.iterdir()):
            m = _DIR_RE.match(d.name)
            if not m or m.group("sym") != symbol or m.group("kind") != kind or not d.is_dir():
                continue
            for f in d.glob("*.parquet"):
                if re.fullmatch(r"\d{8}", f.stem):
                    out[f"{f.stem[:4]}-{f.stem[4:6]}-{f.stem[6:]}"] = f
    out = dict(sorted(out.items()))
    with _scan_lock:
        _scan_cache[cache_key] = (time.monotonic(), out)
    return out


def has_book(symbol: str) -> bool:
    """Are there order book (depth) files for this symbol?"""
    try:
        return bool(day_files(symbol, "2"))
    except RepoError:
        return False


def available(symbol: str) -> tuple[str, str]:
    """First and last UTC day that can be built (a UTC day needs the file of its own date, or the one before it)."""
    files = day_files(symbol)
    if not files:
        raise RepoError(f"No {symbol} files found in the futures data folder.")
    days = list(files)
    return days[0], days[-1]


# ------------------------------------------------------------------ reading one file
def _eastern_offset_ms(day: str) -> int:
    d = date.fromisoformat(day)
    return int(datetime(d.year, d.month, d.day, 12, tzinfo=_EASTERN).utcoffset().total_seconds() * 1000)


def _stamp_offset_ms(path: Path, file_day: str) -> int:
    """What to subtract from a file's stamps to get true UTC: nothing if they are tagged UTC, else the Eastern offset
    (such files hold Eastern wall clock stamped as if UTC)."""
    try:
        tagged_utc = pl.read_parquet_metadata(path).get(_TS_KEY) == "UTC"
    except Exception as e:  # unreadable footer = unreadable file
        raise RepoError(f"Cannot read {path.name}: {e}") from e
    return 0 if tagged_utc else _eastern_offset_ms(file_day)


def hourly_range(path: Path, file_day: str) -> list[list[float]]:
    """Lowest and highest trade price of every UTC hour in one file: [[hour_start_s, low, high], ...] (cheap: two columns)."""
    offset = _stamp_offset_ms(path, file_day)
    df = (
        pl.scan_parquet(path)
        .filter(pl.col("MarketDataType") == 2)
        .select(ts=pl.col("Timestamp").dt.epoch("ms") - offset, p=pl.col("Price"))
        .group_by(t=(pl.col("ts") // 3_600_000) * 3600)
        .agg(lo=pl.col("p").min(), hi=pl.col("p").max())
        .sort("t")
        .collect()
    )
    return [[int(t), float(lo), float(hi)] for t, lo, hi in df.iter_rows()]


def _file_trades(path: Path, file_day: str) -> pl.DataFrame:
    """Last-trade events of one file: ts (ms, true UTC), price, qty, buyer_maker, and `by_tick` (side from the tick rule)."""
    offset = _stamp_offset_ms(path, file_day)
    mdt, px = pl.col("MarketDataType"), pl.col("Price")
    ev = (
        pl.scan_parquet(path)
        .select(ts=pl.col("Timestamp").dt.epoch("ms") - offset, mdt=mdt, p=px, q=pl.col("Volume"))
        .with_columns(
            bid=pl.when(pl.col("mdt") == 1).then(pl.col("p")).forward_fill(),
            ask=pl.when(pl.col("mdt") == 0).then(pl.col("p")).forward_fill(),
        )
        .filter(pl.col("mdt") == 2)
        .collect()
    )
    p, bid, ask = pl.col("p"), pl.col("bid"), pl.col("ask")
    ok = (bid <= ask).fill_null(False)  # no quote yet, or a crossed one: not usable
    quote_side = (
        pl.when(ok & (p <= bid)).then(-1)
        .when(ok & (p >= ask)).then(1)
        .otherwise(None)
    )
    tick = (p - p.shift(1)).sign().cast(pl.Int8)
    ev = ev.with_columns(quote_side=quote_side.cast(pl.Int8), tick=pl.when(tick != 0).then(tick))
    ev = ev.with_columns(side=pl.coalesce("quote_side", "tick").forward_fill().fill_null(1))
    return ev.select(ts="ts", price=pl.col("p"), qty=pl.col("q").cast(pl.Float64), buyer_maker=pl.col("side") == -1,
                     by_tick=pl.col("quote_side").is_null())


# ------------------------------------------------------------------ one UTC day
def utc_day(symbol: str, day: str) -> DayResult:
    """All trades of one UTC day, from the files of the day before and of the day itself."""
    files = day_files(symbol)
    first, last = list(files)[0], list(files)[-1]
    d = date.fromisoformat(day)
    prev = (d - timedelta(days=1)).isoformat()
    if not (first <= day <= last):
        raise RepoError(f"No {symbol} data for {day} (the folder covers {first} to {last}).")
    lo = int(datetime(d.year, d.month, d.day, tzinfo=timezone.utc).timestamp() * 1000)
    hi = lo + 86_400_000
    parts, used, whole = [], [], []
    for fd in (prev, day):
        path = files.get(fd)
        if path is None:
            whole.append(None)
            continue
        full = _file_trades(path, fd)
        whole.append(full)
        df = full.filter(pl.col("ts").is_between(lo, hi - 1))
        if df.height:
            parts.append(df)
        st = path.stat()
        used.append({"name": path.name, "size": st.st_size, "mtime_ns": st.st_mtime_ns})
    trades = (pl.concat(parts) if parts else pl.DataFrame(schema={
        "ts": pl.Int64, "price": pl.Float64, "qty": pl.Float64, "buyer_maker": pl.Boolean, "by_tick": pl.Boolean}))
    trades = trades.sort("ts", maintain_order=True)
    meta = {"source": "futures-l1", "source_rev": REV, "source_files": used,
            "side_by_tick_rule": int(trades["by_tick"].sum() or 0),
            "gaps": _gaps(trades, day), "rolls": _rolls(whole[0], whole[1], lo, hi)}
    return DayResult(trades.drop("by_tick"), meta)


def normal_closure(a_ms: int, b_ms: int) -> bool:
    """Is the silence from a to b (epoch ms) just the market being closed: inside the daily 17:00-18:00 US/Eastern break, or
    inside the weekend (Friday 17:00 to Sunday 18:00, a stray print while closed does not start a gap)? Five minutes of slack."""
    a = datetime.fromtimestamp(a_ms / 1000, _EASTERN)
    b = datetime.fromtimestamp(b_ms / 1000, _EASTERN)
    slack = 5 * 60
    secs = lambda t: t.hour * 3600 + t.minute * 60 + t.second
    if a.date() == b.date() and secs(a) >= 17 * 3600 - slack and secs(b) <= 18 * 3600 + slack:
        return True
    # the weekend that b is in: from the Friday 17:00 before it to Sunday 18:00
    if b.weekday() not in (4, 5, 6) or (b.weekday() == 4 and secs(b) < 17 * 3600 - slack) or (b.weekday() == 6 and secs(b) > 18 * 3600 + slack):
        return False
    friday = (b - timedelta(days=b.weekday() - 4)).replace(hour=17, minute=0, second=0, microsecond=0)
    return a_ms / 1000 >= friday.timestamp() - slack


def _gaps(trades: pl.DataFrame, day: str) -> list[list[int]]:
    """Silences of MIN_GAP_S or more between two trades of the day, leaving out the market closing. [[from_ms, to_ms], ...]"""
    if trades.height < 2:
        return []
    g = (
        trades.select(a=pl.col("ts"), b=pl.col("ts").shift(-1))
        .drop_nulls()
        .filter(pl.col("b") - pl.col("a") >= MIN_GAP_S * 1000)
    )
    out = [[int(a), int(b)] for a, b in g.iter_rows() if not normal_closure(a, b)]
    return out[:MAX_GAPS]


def _rolls(prev: pl.DataFrame | None, cur: pl.DataFrame | None, lo: int, hi: int) -> list[dict]:
    """Where one file ends and the next begins with the price stepping at once (the files can be of different contracts, and
    the step is then the difference between the two): [{"ts": ms, "from": price, "to": price}]. Only a step within
    ROLL_MAX_GAP_S of trading on both sides counts: a weekend or an overnight move is not one."""
    if prev is None or cur is None or not prev.height or not cur.height:
        return []
    a_ts, a_p = prev["ts"][-1], prev["price"][-1]
    b_ts, b_p = cur["ts"][0], cur["price"][0]
    if not (lo <= b_ts < hi and 0 <= b_ts - a_ts <= ROLL_MAX_GAP_S * 1000 and a_p > 0):
        return []
    if abs(b_p - a_p) / a_p < ROLL_MIN_JUMP:
        return []
    return [{"ts": int(b_ts), "from": float(a_p), "to": float(b_p)}]
