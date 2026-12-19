"""Candles and footprints, built from the compact day store (see store.py)."""
from __future__ import annotations

from collections import OrderedDict
from datetime import date, datetime, timezone
from threading import Lock

import polars as pl

from . import session, store
from .archive import data_days

_cache: OrderedDict[tuple, dict] = OrderedDict()
_cache_lock = Lock()
_CACHE_SIZE = 24

DAY_S = 86_400
MAX_FOOTPRINT_CELLS = 400_000


def _cached(key: tuple, build):
    with _cache_lock:
        if key in _cache:
            _cache.move_to_end(key)
            return _cache[key]
    out = build()
    with _cache_lock:
        _cache[key] = out
        while len(_cache) > _CACHE_SIZE:
            _cache.popitem(last=False)
    return out


def clear_cache(symbol: str) -> None:
    """Forget what was calculated for a symbol (local data: its days were built again or removed)."""
    with _cache_lock:
        for k in [k for k in _cache if k[1] == symbol]:
            del _cache[k]
    with _day_cache_lock:
        for k in [k for k in _day_cache if k[0] == symbol]:
            del _day_cache[k]


def _days(symbol: str, start: date, end: date) -> list[str]:
    """The days of the range that have data (local data: there may be none, and every function copes with that)."""
    return data_days(symbol, start, end)


def candles(symbol: str, start: date, end: date, tf_seconds: int, cvd_reset: str = "none") -> dict:
    """OHLCV candles with taker buy/sell volume and CVD candles, returned column-wise.

    Per bar:
      o h l c      price
      v bv sv      total / taker-buy / taker-sell volume (base asset)
      n            number of aggregated trades
      cvd_o/h/l/c  cumulative volume delta, with its real intrabar high/low
    cvd_reset: "none" = CVD accumulates from the first loaded day, "day" = restarts at 00:00 UTC (futures: at the start
    of each trading session, 18:00 US/Eastern).
    """
    cols = ("o", "h", "l", "c", "v", "bv", "sv", "cvd_o", "cvd_h", "cvd_l", "cvd_c")

    def build():
        days = _days(symbol, start, end)
        if not days:
            return {"t": [], **{k: [] for k in cols}, "n": []}
        cum = (pl.col("bv") - pl.col("sv")).cum_sum()
        lf = store.scan_seconds(symbol, days)
        if cvd_reset == "day":
            if session.anchored(symbol):
                lo = int(datetime_utc(start))
                lf = session.with_session(lf, "ts", lo, int(datetime_utc(end)) + DAY_S)
                cum = cum.over("sess")
            else:
                cum = cum.over(pl.col("ts") // DAY_S)
        df = (
            lf
            .with_columns(bucket=(pl.col("ts") // tf_seconds) * tf_seconds, cvd=cum)
            .with_columns(cvd0=pl.col("cvd") - (pl.col("bv") - pl.col("sv")))  # CVD at the second's start
            .group_by("bucket", maintain_order=True)
            .agg(
                o=pl.col("o").first(), h=pl.col("h").max(), l=pl.col("l").min(), c=pl.col("c").last(),
                bv=pl.col("bv").sum(), sv=pl.col("sv").sum(), n=pl.col("n").sum(),
                cvd_o=pl.col("cvd0").first(),
                cvd_h=(pl.col("cvd0") + pl.col("dhi")).max(),
                cvd_l=(pl.col("cvd0") + pl.col("dlo")).min(),
                cvd_c=pl.col("cvd").last(),
            )
            .with_columns(
                v=pl.col("bv") + pl.col("sv"),
                cvd_h=pl.max_horizontal("cvd_h", "cvd_o"),
                cvd_l=pl.min_horizontal("cvd_l", "cvd_o"),
            )
            .sort("bucket")
            .collect()
        )
        return {
            "t": df["bucket"].to_list(),  # seconds, UTC
            **{k: df[k].round(6).to_list() for k in cols},
            "n": df["n"].to_list(),
        }

    return _cached(("candles", symbol, start, end, tf_seconds, cvd_reset), build)


class TooMuchData(Exception):
    pass


def footprint(symbol: str, start: date, end: date, tf_seconds: int, row: float,
              t_from: int, t_to: int) -> dict:
    """Bid x ask volume per price row for every candle starting in [t_from, t_to) (UTC seconds).

    Rows are price buckets of size `row`; row index r covers [r*row, (r+1)*row).
    Sparse, column-wise output (only rows that traded):
      t    candle start times
      off  offsets into r/b/s for each candle (len(t) + 1 entries)
      r    row index, b = taker buy volume (lifting the ask), s = taker sell volume (hitting the bid)
    """
    t_from = (t_from // tf_seconds) * tf_seconds
    lo = max(t_from, int(datetime_utc(start)))
    hi = min(t_to, int(datetime_utc(end)) + DAY_S) - 1
    days = [d for d in _days(symbol, start, end)
            if int(datetime_utc(date.fromisoformat(d))) <= hi and int(datetime_utc(date.fromisoformat(d))) + DAY_S > lo]

    def build():
        if not days or hi < lo:
            return {"row": row, "t": [], "off": [0], "r": [], "b": [], "s": []}
        df = (
            store.scan_grid(symbol, days, lo, hi, row)
            .with_columns(bucket=(pl.col("ts") // tf_seconds) * tf_seconds)
            .group_by(["bucket", "r"])
            .agg(b=pl.col("b").sum(), s=pl.col("s").sum())
            .sort(["bucket", "r"])
            .collect()
        )
        if df.height > MAX_FOOTPRINT_CELLS:
            raise TooMuchData(
                f"Row size {row:g} is too small for this view ({df.height:,} cells). "
                "Choose a bigger row size (or Auto)."
            )
        counts = df.group_by("bucket", maintain_order=True).agg(n=pl.len())
        off = [0]
        for n in counts["n"].to_list():
            off.append(off[-1] + n)
        return {
            "row": row,
            "t": counts["bucket"].to_list(),
            "off": off,
            "r": df["r"].to_list(),
            "b": df["b"].round(6).to_list(),
            "s": df["s"].round(6).to_list(),
        }

    return _cached(("fp", symbol, start, end, tf_seconds, row, lo, hi), build)


def datetime_utc(d: date) -> float:
    return datetime(d.year, d.month, d.day, tzinfo=timezone.utc).timestamp()


# ------------------------------------------------------------------ stretches with data (replay skips the gaps)
SPAN_GAP_S = 1800


def spans(symbol: str, start: date, end: date) -> list[list[int]]:
    """[from, to) stretches (UTC seconds) of the range that have trades, split wherever nothing traded for half an
    hour or more: a session break, a night, a weekend, a day without a file."""
    def build():
        days = _days(symbol, start, end)
        if not days:
            return []
        ts = store.scan_seconds(symbol, days).select("ts").collect()["ts"].sort()
        cut = (ts.diff() >= SPAN_GAP_S).fill_null(True)
        starts, ends = ts.filter(cut).to_list(), ts.filter(cut.shift(-1, fill_value=True)).to_list()
        return [[a, b + 1] for a, b in zip(starts, ends)]

    return _cached(("spans", symbol, start, end), build)


# ------------------------------------------------------------------ big trades
# Automatic bubble filter strengths: the biggest X % of each UTC day's orders.
BUBBLE_STRENGTHS = {"low": 0.05, "medium": 0.01, "strong": 0.005}


def big_trades(symbol: str, start: date, end: date) -> dict:
    """Big orders in the range (column-wise), plus each day's size thresholds for the automatic filter.

    An order = every fill of one aggressor side in the same millisecond. `n` = number of exchange prints
    (aggregated trades) it was filled in: 1 = filled as one block at one price, >1 = built from several fills.
    """
    def build():
        cols: dict[str, list] = {k: [] for k in ("t", "sell", "q", "n", "p", "pmin", "pmax")}
        info = []
        for d in _days(symbol, start, end):
            m = store.read_meta(symbol, d)
            if m["orders"] == 0:  # a day without trades
                info.append({"t": int(datetime_utc(date.fromisoformat(d))), "orders": 0, "floor": 0,
                             "thresholds": {k: 0 for k in BUBBLE_STRENGTHS}})
                continue
            df = store.scan_big(symbol, [d]).sort(["ts", "sell"]).collect()
            sizes = df["q"].sort(descending=True)

            def kth(pct: float, sizes=sizes, orders=m["orders"]) -> float:
                return round(float(sizes[min(store.top_count(orders, pct), len(sizes)) - 1]), 6)

            floor = kth(store.BIG_ORDER_TOP_PCT)
            df = df.filter(pl.col("q") >= floor - 1e-9)
            cols["t"] += df["ts"].to_list()                      # milliseconds
            cols["sell"] += df["sell"].cast(pl.Int8).to_list()   # 1 = aggressive seller
            cols["q"] += df["q"].round(6).to_list()
            cols["n"] += df["n"].to_list()
            cols["p"] += df["vwap"].round(8).to_list()           # average fill price
            cols["pmin"] += df["pmin"].to_list()
            cols["pmax"] += df["pmax"].to_list()
            info.append({
                "t": int(datetime_utc(date.fromisoformat(d))), "orders": m["orders"], "floor": floor,
                "thresholds": {k: kth(v) for k, v in BUBBLE_STRENGTHS.items()},
            })
        return {**cols, "days": info}

    return _cached(("big", symbol, start, end), build)


# ------------------------------------------------------------------ VWAP
def vwap(symbol: str, start: date, end: date, tf_seconds: int, mode: str = "session", window_s: int = 3600) -> dict:
    """VWAP and volume-weighted standard deviation at the close of every candle.

    mode "session": resets at 00:00 UTC.  mode "rolling": the last `window_s` seconds (needs that much loaded
    history to be complete; `full_from` = first candle time where the window is fully covered).
    """
    days = _days(symbol, start, end)
    days_end = end
    range_start = int(datetime_utc(start))

    def build():
        if not days:
            return {"t": [], "vwap": [], "sd": [], "full_from": range_start + (window_s if mode == "rolling" else 0)}
        first = store.scan_seconds(symbol, days).select(pl.col("o").first()).collect().item()
        if first is None:  # nothing traded in the whole range
            return {"t": [], "vwap": [], "sd": [], "full_from": range_start + (window_s if mode == "rolling" else 0)}
        sec = pl.concat([store.vwap_seconds(symbol, d, first) for d in days]).sort("ts")
        cum = sec.select(
            "ts",
            cv=pl.col("v").cum_sum(), cpv=pl.col("pv").cum_sum(), cpv2=pl.col("pv2").cum_sum(),
        )
        candle_t = (
            sec.select(t=(pl.col("ts") // tf_seconds) * tf_seconds).unique(maintain_order=True)
        )
        q = candle_t.with_columns(end=pl.col("t") + tf_seconds - 1)
        if mode == "session" and session.anchored(symbol):
            q = session.with_session(q.sort("end"), "end", int(datetime_utc(start)), int(datetime_utc(days_end)) + DAY_S)
            q = q.with_columns(begin=pl.col("sess") - 1).drop("sess")
        elif mode == "session":
            q = q.with_columns(begin=(pl.col("end") // DAY_S) * DAY_S - 1)
        else:
            q = q.with_columns(begin=pl.col("end") - window_s)

        def asof(frame: pl.DataFrame, key: str, suffix: str) -> pl.DataFrame:
            j = frame.sort(key).join_asof(cum, left_on=key, right_on="ts", strategy="backward")
            return j.rename({"cv": f"cv{suffix}", "cpv": f"cpv{suffix}", "cpv2": f"cpv2{suffix}"}).drop("ts", strict=False)

        j = asof(q, "end", "_e")
        j = asof(j, "begin", "_b").fill_null(0.0).sort("t")
        v = pl.col("cv_e") - pl.col("cv_b")
        mean = (pl.col("cpv_e") - pl.col("cpv_b")) / v
        var = (pl.col("cpv2_e") - pl.col("cpv2_b")) / v - mean * mean
        out = j.select(
            "t",
            vwap=pl.when(v > 0).then(mean + first),
            sd=pl.when(v > 0).then(pl.max_horizontal(var, 0.0).sqrt()),
        )
        return {
            "t": out["t"].to_list(),
            "vwap": out["vwap"].round(6).to_list(),
            "sd": out["sd"].round(6).to_list(),
            "full_from": range_start + (window_s if mode == "rolling" else 0),
        }

    return _cached(("vwap", symbol, start, end, tf_seconds, mode, window_s), build)


# ------------------------------------------------------------------ volume / delta profiles
MAX_PROFILE_ROWS = 40_000
_day_cache: OrderedDict[tuple, pl.DataFrame] = OrderedDict()
_day_cache_lock = Lock()
_DAY_CACHE_SIZE = 160


def _day_rows(symbol: str, day: str, row: float, lo: int, hi: int,
              r_lo: int | None, r_hi: int | None) -> pl.DataFrame:
    """Volume per price row for one UTC day, only seconds lo..hi. Whole days are cached."""
    d0 = int(datetime_utc(date.fromisoformat(day)))
    whole = lo <= d0 and hi >= d0 + DAY_S - 1
    key = (symbol, day, row, r_lo, r_hi)
    if whole:
        with _day_cache_lock:
            if key in _day_cache:
                _day_cache.move_to_end(key)
                return _day_cache[key]
    lf = store.scan_grid(symbol, [day], lo, hi, row)
    if r_lo is not None:
        lf = lf.filter(pl.col("r").is_between(r_lo, r_hi))
    df = lf.group_by("r").agg(b=pl.col("b").sum(), s=pl.col("s").sum()).collect()
    if whole:
        with _day_cache_lock:
            _day_cache[key] = df
            while len(_day_cache) > _DAY_CACHE_SIZE:
                _day_cache.popitem(last=False)
    return df


def profile(symbol: str, start: date, end: date, row: float, t_from: int, t_to: int,
            p_from: float | None = None, p_to: float | None = None) -> dict:
    """Buy and sell volume per price row over [t_from, t_to) (UTC seconds), dense from row index r0.

    Row r covers prices [r*row, (r+1)*row). b = aggressive buy volume, s = aggressive sell volume.
    p_from / p_to: only rows in this price window (used when zoomed in so far that a whole day would be too much).
    """
    lo = max(t_from, int(datetime_utc(start)))
    hi = min(t_to, int(datetime_utc(end)) + DAY_S) - 1
    empty = {"from": t_from, "to": t_to, "row": row, "r0": 0, "b": [], "s": []}
    if hi < lo:
        return empty
    r_lo = r_hi = None
    if p_from is not None and p_to is not None:
        r_lo, r_hi = int(p_from // row), int(p_to // row)

    def build():
        parts = []
        for d in _days(symbol, start, end):
            d0 = int(datetime_utc(date.fromisoformat(d)))
            if d0 <= hi and d0 + DAY_S > lo:
                parts.append(_day_rows(symbol, d, row, max(lo, d0), min(hi, d0 + DAY_S - 1), r_lo, r_hi))
        if not parts:  # (local data: a day without trades in the range)
            return empty
        df = pl.concat(parts).group_by("r").agg(b=pl.col("b").sum(), s=pl.col("s").sum()).sort("r")
        if df.height == 0:
            return empty
        r0, r1 = int(df["r"][0]), int(df["r"][-1])
        if r1 - r0 + 1 > MAX_PROFILE_ROWS:
            raise TooMuchData(f"Row size {row:g} gives {r1 - r0 + 1:,} rows. Choose a bigger row size (or Auto).")
        dense = pl.DataFrame({"r": pl.int_range(r0, r1 + 1, eager=True)}).join(
            df.with_columns(pl.col("r").cast(pl.Int64)), on="r", how="left", maintain_order="left").fill_null(0.0)
        return {"from": t_from, "to": t_to, "row": row, "r0": r0,
                "b": dense["b"].round(4).to_list(), "s": dense["s"].round(4).to_list()}

    return _cached(("prof", symbol, start, end, row, t_from, t_to, r_lo, r_hi), build)
