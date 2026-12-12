"""Order flow from trade files on your own disk (history and replay, no live mode).

A local symbol is a folder of trade files plus a few settings, kept in data/local_symbols.json:

    {"NQ": {"folder": "D:/Data/NQ/trades", "tick": 0.25, "point_value": 20, "tz": "UTC"}}

Files: .csv or .csv.gz, any names, any number, any time span each (one per day, per week, one big file...). The
layout is recognised from the header row:

  * Databento trades (MBP-0 / "trades" schema): ts_event, price, size, side (B = buyer aggressor, A = seller
    aggressor, N = unknown: skipped), optionally instrument_id.
  * Generic: a timestamp column (timestamp / time / ts / datetime / date_time), price, a size column
    (size / qty / quantity / volume) and who was the aggressor: a side column (side / aggressor / aggressor_side) with
    B/buy/bid = buyer, S/A/sell/ask = seller, or a column is_buyer_maker (true = the seller was the aggressor).

Timestamps: ISO 8601 text (with Z or an offset, or without: then in the symbol's `tz`, UTC by default) or epoch
numbers in seconds, ms, µs or ns (told apart by their size). Rows are taken in file order: that is the trade sequence.

Which UTC days a file holds is read from its timestamps once and cached in data/local/<SYMBOL>/index.json (until the
file changes). A day is then built into the same day store as Binance days (store.build_day), so every feature works
the same. When a source file changes, the days it holds are built again.
"""
from __future__ import annotations

import json
import re
import threading
from datetime import date, timedelta
from pathlib import Path

import polars as pl

from .config import DATA_DIR, SYMBOLS

SETTINGS_FILE = DATA_DIR / "local_symbols.json"
LOCAL_DIR = DATA_DIR / "local"
EXTENSIONS = (".csv", ".csv.gz")
NAME_RE = re.compile(r"^[A-Z0-9][A-Z0-9_-]{0,19}$")
DATE_IN_NAME = re.compile(r"(\d{4})-?(\d{2})-?(\d{2})")
DAY_MS = 86_400_000
INDEX_VERSION = 1

TIME_COLS = ("ts_event", "timestamp", "time", "ts", "datetime", "date_time")
SIZE_COLS = ("size", "qty", "quantity", "volume")
SIDE_COLS = ("side", "aggressor", "aggressor_side")
BUY_WORDS = {"b", "buy", "bid", "buyer"}
SELL_WORDS = {"s", "a", "sell", "ask", "seller"}

_lock = threading.RLock()


class LocalError(Exception):
    pass


# ------------------------------------------------------------------ settings
def load_settings() -> dict[str, dict]:
    try:
        raw = json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {k: v for k, v in raw.items() if isinstance(v, dict) and NAME_RE.match(k)}


def symbol_info(cfg: dict) -> dict:
    """What /api/symbols tells the browser about a local symbol."""
    tick = float(cfg["tick"])
    return {"tick": tick, "precision": precision_of(tick), "source": "local",
            "point_value": float(cfg.get("point_value", 1)), "folder": cfg["folder"], "tz": cfg.get("tz", "UTC")}


def precision_of(tick: float) -> int:
    for d in range(9):
        if abs(tick * 10**d - round(tick * 10**d)) < 1e-9:
            return d
    return 8


def register_all() -> None:
    """Put the local symbols from the settings file into SYMBOLS (at start)."""
    for name, cfg in load_settings().items():
        if name not in SYMBOLS or SYMBOLS[name].get("source") == "local":
            try:
                SYMBOLS[name] = symbol_info(cfg)
            except (KeyError, TypeError, ValueError):
                pass


def is_local(symbol: str) -> bool:
    return SYMBOLS.get(symbol, {}).get("source") == "local"


def check_settings(name: str, folder: str, tick: float, point_value: float, tz: str) -> dict:
    name = name.strip().upper()
    if not NAME_RE.match(name):
        raise LocalError("The name can have up to 20 letters, digits, - and _, and must start with a letter or digit.")
    if name in SYMBOLS and SYMBOLS[name].get("source") != "local":
        raise LocalError(f"{name} is already one of the Binance symbols. Choose another name.")
    if not (tick > 0 and tick < 1e6):
        raise LocalError("The tick size must be a positive number, for example 0.25.")
    if not (point_value > 0 and point_value < 1e9):
        raise LocalError("The value of one point must be a positive number (1 if you do not need it).")
    tz = (tz or "UTC").strip()
    try:
        pl.Series(["2025-01-01 00:00:00"]).str.to_datetime(time_unit="ms").dt.replace_time_zone(tz)
    except Exception:
        raise LocalError(f"Unknown time zone {tz!r}. Use a name like UTC, America/New_York or Europe/London.")
    p = Path(folder.strip().strip('"'))
    if not p.is_dir():
        raise LocalError(f"Folder not found: {p}")
    return {"name": name, "folder": str(p), "tick": tick, "point_value": point_value, "tz": tz}


def save_symbol(cfg: dict) -> None:
    with _lock:
        settings = load_settings()
        name = cfg["name"]
        old = settings.get(name)
        settings[name] = {k: cfg[k] for k in ("folder", "tick", "point_value", "tz")}
        _write_settings(settings)
        SYMBOLS[name] = symbol_info(settings[name])
        if old and (old.get("folder") != cfg["folder"] or old.get("tz", "UTC") != cfg["tz"]):
            _drop_index(name)  # another folder or time zone: the days the files hold must be read again


def remove_symbol(name: str) -> None:
    """Forget a local symbol. The source files are never touched; its built days and drawings stay on disk."""
    with _lock:
        settings = load_settings()
        settings.pop(name, None)
        _write_settings(settings)
        if is_local(name):
            del SYMBOLS[name]
        _drop_index(name)


def _write_settings(settings: dict) -> None:
    SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = SETTINGS_FILE.with_suffix(".json.part")
    tmp.write_text(json.dumps(settings, indent=2), encoding="utf-8")
    tmp.replace(SETTINGS_FILE)


def _cfg(symbol: str) -> dict:
    cfg = load_settings().get(symbol)
    if not cfg:
        raise LocalError(f"{symbol} is not set up as local data.")
    return cfg


# ------------------------------------------------------------------ files and their layout
def list_files(folder: str) -> list[Path]:
    p = Path(folder)
    if not p.is_dir():
        raise LocalError(f"Folder not found: {p}")
    return sorted(f for f in p.iterdir() if f.is_file() and f.name.lower().endswith(EXTENSIONS))


def name_day(f: Path) -> date | None:
    """A date written in the file name (only a hint for which files to look at first)."""
    for m in DATE_IN_NAME.finditer(f.name):
        try:
            return date(int(m[1]), int(m[2]), int(m[3]))
        except ValueError:
            continue
    return None


def symbols_view() -> dict:
    """SYMBOLS for the browser: local symbols also say which days their file names span (a hint for the dates)."""
    out = {}
    for name, info in SYMBOLS.items():
        out[name] = dict(info)
        if info.get("source") == "local":
            try:
                days = {d.isoformat() for d in (name_day(f) for f in list_files(info["folder"])) if d}
            except LocalError:
                days = set()
            for e in _load_index(name)["files"].values():  # (files already read: the days they really hold)
                days.update(e["days"])
            out[name]["first_day"] = min(days) if days else None
            out[name]["last_day"] = max(days) if days else None
    return out


def _header(f: Path) -> list[str]:
    try:
        cols = pl.read_csv(f, n_rows=1, infer_schema_length=0).columns
    except Exception as e:
        raise LocalError(f"{f.name}: cannot be read as CSV ({type(e).__name__}).")
    return [c.strip() for c in cols]


def layout(f: Path) -> dict:
    """Which columns hold time, price, size and aggressor side. Raises LocalError saying what is missing."""
    cols = _header(f)
    low = {c.lower(): c for c in cols}

    def pick(names: tuple[str, ...]) -> str | None:
        return next((low[n] for n in names if n in low), None)

    out = {"time": pick(TIME_COLS), "price": low.get("price"), "size": pick(SIZE_COLS),
           "side": pick(SIDE_COLS), "buyer_maker": pick(("is_buyer_maker", "buyer_maker")),
           "instrument": low.get("instrument_id"),
           "kind": "databento" if "ts_event" in low and "side" in low else "generic"}
    missing = []
    if not out["time"]:
        missing.append("a time column (timestamp, time, ts or ts_event)")
    if not out["price"]:
        missing.append("'price'")
    if not out["size"]:
        missing.append("a size column (size, qty, quantity or volume)")
    if not out["side"] and not out["buyer_maker"]:
        missing.append("who was the aggressor ('side' with buy/sell or B/A, or 'is_buyer_maker'), needed for delta")
    if missing:
        raise LocalError(f"{f.name} is missing: {'; '.join(missing)}. Columns found: {', '.join(cols) or 'none'}.")
    return out


def _time_ms(col: str, sample: str, tz: str) -> pl.Expr:
    """Expression: the time column as UTC epoch milliseconds (Int64)."""
    s = sample.strip()
    c = pl.col(col).str.strip_chars()
    if re.fullmatch(r"-?\d+(\.\d+)?", s):
        v = c.cast(pl.Float64) if "." in s else c.cast(pl.Int64)
        mag = abs(float(s))
        div = 1e6 if mag > 1e17 else 1e3 if mag > 1e14 else 1 if mag > 1e11 else 1e-3
        return (v.cast(pl.Float64) / div).floor().cast(pl.Int64) if div != 1e6 else (v // 1_000_000).cast(pl.Int64)
    if re.search(r"(Z|[+-]\d{2}:?\d{2})$", s):
        return c.str.to_datetime(time_unit="ns", time_zone="UTC").dt.epoch("ms")
    return c.str.to_datetime(time_unit="ns").dt.replace_time_zone(tz, ambiguous="earliest",
                                                                 non_existent="null").dt.epoch("ms")


def read_times(f: Path, tz: str) -> pl.Series:
    """Only the time column of a file, as UTC ms."""
    lay = layout(f)
    df = pl.read_csv(f, columns=[lay["time"]], infer_schema_length=0)
    if df.height == 0:
        return pl.Series("t", [], pl.Int64)
    sample = next((v for v in df[lay["time"]].head(50).to_list() if v), "")
    try:
        return df.select(t=_time_ms(lay["time"], sample, tz))["t"]
    except Exception as e:
        raise LocalError(f"{f.name}: the times in '{lay['time']}' cannot be read (first one: {sample!r}). {e}"[:400])


def read_trades(f: Path, tz: str) -> tuple[pl.DataFrame, int]:
    """A whole file -> (trades: ts ms, price, qty, buyer_maker, instrument; in file order), rows skipped."""
    lay = layout(f)
    cols = [c for c in (lay["time"], lay["price"], lay["size"], lay["side"], lay["buyer_maker"], lay["instrument"]) if c]
    df = pl.read_csv(f, columns=cols, infer_schema_length=0)
    if df.height == 0:
        return pl.DataFrame(schema={"ts": pl.Int64, "price": pl.Float64, "qty": pl.Float64,
                                    "buyer_maker": pl.Boolean, "instrument": pl.String}), 0
    sample = next((v for v in df[lay["time"]].head(50).to_list() if v), "")
    if lay["side"]:
        word = pl.col(lay["side"]).str.strip_chars().str.to_lowercase()
        bm = pl.when(word.is_in(list(SELL_WORDS))).then(True).when(word.is_in(list(BUY_WORDS))).then(False)
    else:
        word = pl.col(lay["buyer_maker"]).str.strip_chars().str.to_lowercase()
        bm = pl.when(word.is_in(["true", "1", "t", "yes"])).then(True).when(word.is_in(["false", "0", "f", "no"])).then(False)
    try:
        out = df.select(
            ts=_time_ms(lay["time"], sample, tz),
            price=pl.col(lay["price"]).str.strip_chars().cast(pl.Float64),
            qty=pl.col(lay["size"]).str.strip_chars().cast(pl.Float64),
            buyer_maker=bm,
            instrument=pl.col(lay["instrument"]) if lay["instrument"] else pl.lit(""),
        )
    except Exception as e:
        raise LocalError(f"{f.name}: a value cannot be read ({type(e).__name__}: {str(e)[:200]}).")
    # Databento without pretty prices: integers in units of 1e-9
    if lay["kind"] == "databento" and out.height and out["price"].median() > 1e8:
        out = out.with_columns(price=pl.col("price") / 1e9)
    good = out.filter(pl.col("buyer_maker").is_not_null() & pl.col("ts").is_not_null()
                      & (pl.col("qty") > 0) & (pl.col("price") > 0))
    return good, out.height - good.height


# ------------------------------------------------------------------ index: which UTC days each file holds
def _index_path(symbol: str) -> Path:
    return LOCAL_DIR / symbol / "index.json"


def _drop_index(symbol: str) -> None:
    _index_path(symbol).unlink(missing_ok=True)


def _load_index(symbol: str) -> dict:
    try:
        ix = json.loads(_index_path(symbol).read_text(encoding="utf-8"))
        if ix.get("version") == INDEX_VERSION:
            return ix
    except (OSError, ValueError):
        pass
    return {"version": INDEX_VERSION, "files": {}}


def _save_index(symbol: str, ix: dict) -> None:
    p = _index_path(symbol)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".json.part")
    tmp.write_text(json.dumps(ix), encoding="utf-8")
    tmp.replace(p)


def _sig(f: Path) -> list:
    st = f.stat()
    return [st.st_size, int(st.st_mtime)]


def _file_days(f: Path, tz: str) -> dict:
    """{"sig", "first", "last", "days": {iso day: trades}} for one file."""
    t = read_times(f, tz)
    if t.len() == 0:
        return {"sig": _sig(f), "first": None, "last": None, "days": {}}
    days = (t // DAY_MS).value_counts().sort(t.name)
    return {"sig": _sig(f), "first": int(t.min()), "last": int(t.max()),
            "days": {_iso(int(d)): int(n) for d, n in zip(days[t.name].to_list(), days["count"].to_list())}}


def _iso(day_number: int) -> str:
    return (date(1970, 1, 1) + timedelta(days=day_number)).isoformat()


def files_for(symbol: str, days: list[str], progress=None) -> dict[str, list[Path]]:
    """For each day: the files that hold trades of it (in time order). Indexes the files that may hold those days:
    those whose name has a date within a day of them, and those without a date in their name."""
    cfg = _cfg(symbol)
    tz = cfg.get("tz", "UTC")
    files = list_files(cfg["folder"])
    want = {date.fromisoformat(d) for d in days}
    near = {d + timedelta(days=k) for d in want for k in (-1, 0, 1)}
    with _lock:
        ix = _load_index(symbol)
        changed = False
        todo = []
        for f in files:
            e = ix["files"].get(f.name)
            if e and e["sig"] == _sig(f):
                continue
            nd = name_day(f)
            if nd is None or nd in near:
                todo.append(f)
        for i, f in enumerate(todo):
            if progress:
                progress(f"Reading {symbol} file {i + 1} of {len(todo)}: {f.name}", (i + 1) / len(todo))
            ix["files"][f.name] = _file_days(f, tz)
            changed = True
        names = {f.name for f in files}
        for gone in [n for n in ix["files"] if n not in names]:
            del ix["files"][gone]
            changed = True
        if changed:
            _save_index(symbol, ix)
    out: dict[str, list[Path]] = {d: [] for d in days}
    by_name = {f.name: f for f in files}
    for name, e in sorted(ix["files"].items(), key=lambda kv: (kv[1]["first"] or 0, kv[0])):
        for d in days:
            if d in e["days"] and name in by_name:
                out[d].append(by_name[name])
    return out


def source_sig(files: list[Path]) -> list:
    """What a built day was made from (it is built again when this changes)."""
    return [[f.name, *_sig(f)] for f in files]


def read_day(symbol: str, day: str, files: list[Path]) -> tuple[pl.DataFrame, dict]:
    """All trades of one UTC day from the files that hold it -> (ts ms, price, qty, buyer_maker), notes."""
    tz = _cfg(symbol).get("tz", "UTC")
    d0 = (date.fromisoformat(day) - date(1970, 1, 1)).days * DAY_MS
    parts, skipped = [], 0
    for f in files:
        df, bad = read_trades(f, tz)
        skipped += bad
        parts.append(df.filter(pl.col("ts").is_between(d0, d0 + DAY_MS - 1)))
    df = pl.concat(parts) if parts else pl.DataFrame()
    notes = {"skipped_rows": skipped}
    if df.height and df["instrument"].n_unique() > 1:
        # several contracts in one day (a continuous series around a roll): keep the most traded one
        counts = df.group_by("instrument").len().sort("len", descending=True)
        keep = counts["instrument"][0]
        notes["dropped_other_contracts"] = int(df.height - counts["len"][0])
        df = df.filter(pl.col("instrument") == keep)
    # time order, keeping the file order of trades within the same millisecond (= the trade sequence)
    df = df.drop("instrument").sort("ts", maintain_order=True) if df.height else df
    return df, notes


# ------------------------------------------------------------------ preview (the Add local data dialog)
def preview(folder: str, tz: str) -> dict:
    files = list_files(folder)
    if not files:
        raise LocalError(f"No .csv or .csv.gz files in {folder}.")
    named = sorted(d for d in (name_day(f) for f in files) if d)
    f = files[0]
    lay = layout(f)
    df, skipped = read_trades(f, tz)
    head = df.head(5)
    sample = [{"time_ms": r["ts"], "price": r["price"], "size": r["qty"], "aggressor": "sell" if r["buyer_maker"] else "buy"}
              for r in head.iter_rows(named=True)]
    prices = df["price"].unique().sort() if df.height else pl.Series([], dtype=pl.Float64)
    gaps = prices.diff().drop_nulls().filter(prices.diff().drop_nulls() > 1e-12) if prices.len() > 1 else prices.head(0)
    tick = round(float(gaps.min()), 10) if gaps.len() else None
    return {
        "files": len(files), "first_file": f.name, "format": lay["kind"],
        "columns": {k: lay[k] for k in ("time", "price", "size", "side", "buyer_maker", "instrument") if lay[k]},
        "named_from": named[0].isoformat() if named else None, "named_to": named[-1].isoformat() if named else None,
        "trades_in_first": df.height, "skipped_in_first": skipped, "sample": sample, "tick_guess": tick,
    }
