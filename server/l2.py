"""Order book (depth) from the futures L2 files: the book as it stood, second by second, for the replay's DOM.

Layout under the data root, next to the tick files: <ROOT>/<YEAR>/<SYMBOL>-<YEAR>_L2/<YYYYMMDD>.parquet (one US/Eastern day each).
Columns: Timestamp (ns), MarketDataType (0 ask, 1 bid), Operation (0 add, 1 update, 2 remove), Position (0-9, 10 = pushed out),
MarketMaker, Price, Volume. Every file starts with a full snapshot of the 10 best levels a side.

The book follows the positions, as the files define them: an add inserts a level at its position (the levels below move down), an
update changes the level there, a remove deletes it (the levels below move up). Only the 10 best levels of each side matter.

One file becomes data/book/<SYMBOL>/<YYYYMMDD>.parquet: a row for every second in which the book changed, holding the whole book at the
END of that second (ts, then bp0..bp9 / ap0..ap9 / bq0..bq9 / aq0..aq9: bid prices, ask prices, bid sizes, ask sizes, best first;
prices as whole units, price * 10^decimals; a level that does not exist is 0). A second is a lookup: no replaying from the start of
the file. Where the files say nothing for GAP_S seconds or more (the daily break, a hole in the recording) the book is not known: a
row of zeros says so, and it holds until the next real row. The source files are only read.
"""
from __future__ import annotations

import json
import threading
from array import array
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import polars as pl

from . import repo, store
from .config import DATA_DIR, SYMBOLS

BOOK_REV = 2           # data/book files of an older version are built again
LEVELS = 10
GAP_S = 60             # no depth message for this long = the book is not known
SLICE = 4_000_000      # source rows handled at a time
COLS = [f"{side}{kind}{i}" for kind in ("p", "q") for side in ("b", "a") for i in range(LEVELS)]  # bp*, ap*, bq*, aq*

_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def _lock_for(key: str) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(key, threading.Lock())


def _paths(symbol: str, file_day: str) -> tuple[Path, Path]:
    d = DATA_DIR / "book" / symbol
    stem = file_day.replace("-", "")
    return d / f"{stem}.parquet", d / f"{stem}.json"


def _sig(path: Path) -> list[int]:
    st = path.stat()
    return [st.st_size, st.st_mtime_ns]


def is_built(symbol: str, file_day: str, source: Path) -> bool:
    out, meta = _paths(symbol, file_day)
    try:
        m = json.loads(meta.read_text())
        return out.exists() and m.get("book_rev") == BOOK_REV and m.get("sig") == _sig(source)
    except (OSError, ValueError):
        return False


# ------------------------------------------------------------------ building
def build_rows(path: Path, file_day: str, dp: int, progress=None) -> tuple[list[list[int]], dict]:
    """[[second, bp0..bp9, ap0..ap9, bq0..bq9, aq0..aq9], ...] for one file (see the module text), and facts about it."""
    offset = repo._stamp_offset_ms(path, file_day)
    scale = 10 ** dp
    n = pl.scan_parquet(path).select(pl.len()).collect().item()
    book: tuple[list, list] = ([], [])            # asks (MarketDataType 0), bids (1): lists of (price, size), best first
    rows: list[list[int]] = []
    cur = last_sec = last_state = None

    def put(sec: int, b: list, a: list):
        b = b + [(0, 0)] * (LEVELS - len(b))
        a = a + [(0, 0)] * (LEVELS - len(a))
        rows.append([sec, *[round(x[0] * scale) for x in b], *[round(x[0] * scale) for x in a], *[x[1] for x in b], *[x[1] for x in a]])

    for off in range(0, max(n, 1), SLICE):
        if progress:
            progress(off / max(n, 1))
        ev = (
            pl.scan_parquet(path).slice(off, SLICE)
            .filter(pl.col("MarketDataType").is_in([0, 1]))
            .select(sec=(pl.col("Timestamp").dt.epoch("ms") - offset) // 1000, m="MarketDataType", o="Operation",
                    pos="Position", p="Price", v="Volume")
            .collect()
        )
        asks, bids = book
        for sec, m, o, pos, p, v in ev.iter_rows():
            if sec != cur:
                if cur is not None:  # the end of second `cur`: write the book if it changed
                    state = (bids[:LEVELS], asks[:LEVELS])
                    if last_sec is not None and cur - last_sec > GAP_S:  # silence: not known from last + GAP_S on
                        put(last_sec + GAP_S, [], [])
                        last_state = None
                    if state != last_state:
                        put(cur, state[0], state[1])
                        last_state = (list(state[0]), list(state[1]))
                    last_sec = cur
                cur = sec
            lv = asks if m == 0 else bids
            if o == 0:
                lv.insert(pos, (p, v))
            elif o == 1:
                if pos < len(lv):
                    lv[pos] = (p, v)
                else:
                    lv.append((p, v))
            elif pos < len(lv):
                del lv[pos]
    if cur is not None:
        state = (book[1][:LEVELS], book[0][:LEVELS])
        if last_sec is not None and cur - last_sec > GAP_S:
            put(last_sec + GAP_S, [], [])
            last_state = None
        if state != last_state:
            put(cur, state[0], state[1])
        put(cur + GAP_S, [], [])
    facts = {"rows": len(rows), "first": rows[0][0] if rows else None, "last": rows[-1][0] if rows else None}
    return rows, facts


def ensure_file(symbol: str, file_day: str, progress=None) -> None:
    """Build data/book/<symbol>/<file_day> from its L2 file if it is missing or the source changed. progress(0..1)."""
    src = repo.day_files(symbol, "2").get(file_day)
    if src is None:
        return
    with _lock_for(f"{symbol}|{file_day}"):
        if is_built(symbol, file_day, src):
            return
        dp = SYMBOLS[symbol]["precision"]
        rows, facts = build_rows(src, file_day, dp, progress)
        schema = {"ts": pl.Int64, **{c: pl.Int32 for c in COLS}}
        df = pl.DataFrame({c: [r[i] for r in rows] for i, c in enumerate(["ts", *COLS])}, schema=schema)
        out, meta = _paths(symbol, file_day)
        out.parent.mkdir(parents=True, exist_ok=True)
        tmp = out.with_name(out.name + ".part")
        df.write_parquet(tmp, compression="zstd")
        tmp.replace(out)
        meta.write_text(json.dumps({"book_rev": BOOK_REV, "sig": _sig(src), "decimals": dp, **facts}))


def _files_of(day: str) -> list[str]:
    """The Eastern-day files a UTC day is made of: the one before and the one of its own date."""
    d = date.fromisoformat(day)
    return [(d - timedelta(days=1)).isoformat(), day]


def ensure_day(symbol: str, day: str, progress=None) -> None:
    """Build what the UTC day `day` needs. progress(message, fraction)."""
    files = repo.day_files(symbol, "2")
    todo = [fd for fd in _files_of(day) if fd in files and not is_built(symbol, fd, files[fd])]
    for i, fd in enumerate(todo):
        label = f"Building the {symbol} order book from {fd}..."
        if progress:
            progress(label, i / len(todo))
        ensure_file(symbol, fd, (lambda f, i=i, label=label: progress(label, (i + f) / len(todo))) if progress else None)


def day_ready(symbol: str, day: str) -> bool:
    files = repo.day_files(symbol, "2")
    return all(is_built(symbol, fd, files[fd]) for fd in _files_of(day) if fd in files)


# ------------------------------------------------------------------ serving
def feed_bytes(symbol: str, dp: int, dq: int, t_from: int, t_to: int) -> bytes:
    """The book rows of [t_from, t_to) (one UTC day at most), plus the row in force at t_from, as binary for the browser:
    int32 n, units tag, 0, 0; then int32 ts[n], bp[n*10], ap[n*10], bq[n*10], aq[n*10] (row after row, best level first).
    A row of zeros: the book is not known from there. Raises FileNotFoundError if a source file has not been built yet."""
    day = datetime.fromtimestamp(t_from, timezone.utc).date().isoformat()
    files = repo.day_files(symbol, "2")
    frames = []
    for fd in _files_of(day):
        if fd not in files:
            continue
        if not is_built(symbol, fd, files[fd]):
            raise FileNotFoundError(f"The {symbol} order book of {fd} has not been built yet.")
        frames.append(pl.read_parquet(_paths(symbol, fd)[0]))
    # a file's closing "not known" row must not reach into the next file (it begins where the last one ended)
    frames = [f.filter(pl.col("ts") < nxt["ts"][0]) if nxt.height else f for f, nxt in zip(frames, frames[1:])] + frames[-1:]
    have = SYMBOLS[symbol]["precision"]
    ps, qs = store.unit_scale(have, dp, "Prices"), store.unit_scale(0, dq, "Quantities")
    if not frames:
        return array("i", [0, store.units_tag(dp, dq), 0, 0]).tobytes()
    df = pl.concat(frames).sort("ts")
    out = pl.concat([df.filter(pl.col("ts") < t_from).tail(1), df.filter(pl.col("ts").is_between(t_from, t_to - 1))])

    def flat(prefix: str, scale: int) -> bytes:
        return array("i", [x * scale for row in out.select([f"{prefix}{i}" for i in range(LEVELS)]).iter_rows() for x in row]).tobytes()

    return b"".join([
        array("i", [out.height, store.units_tag(dp, dq), 0, 0]).tobytes(),
        array("i", out["ts"].to_list()).tobytes(),
        flat("bp", ps), flat("ap", ps), flat("bq", qs), flat("aq", qs),
    ])
