"""Compact per-day storage built from the raw trades.

data/days/<SYMBOL>/<YYYY-MM-DD>/
    seconds.parquet  one row per second that had trades
        ts       Int64   second (UTC epoch seconds)
        o h l c  Int64   price, as integer units (price * 10**price_decimals)
        bv sv    Int64   taker buy / taker sell volume, integer units (qty * 10**qty_decimals)
        n        UInt32  number of aggregated trades
        no       UInt32  number of orders (all fills of one side in one millisecond = one order)
        dhi dlo  Int64   highest / lowest running delta inside the second (for exact CVD high/low)
    grid.parquet     footprint grid: one row per (second, price) that traded
        ts Int64, p Int64, b Int64 (buy), s Int64 (sell), n UInt32
    big.parquet      big orders, unaggregated: every order that is among the largest BIG_ORDER_TOP_PCT % of the
                     day's orders at the end of the day OR at any earlier moment of it. A replay at 09:00 must
                     show what was big by 09:00, not what still looks big after the whole day is known.
        ts Int64 (ms), sell Boolean (True = aggressor sold), q Int64, n UInt32 (fills),
        vwap Float64, pmin Int64, pmax Int64
    meta.json        decimals, totals and checks. Written last: a day is complete only if it exists.

Integer units make the files smaller and the totals exact. Everything a footprint needs is kept at
1-second resolution; individual trades are kept only for big orders.
"""
from __future__ import annotations

import heapq
import json
import math
import shutil
from pathlib import Path

import polars as pl

from .config import BIG_ORDER_TOP_PCT, DAYS_DIR

FORMAT_VERSION = 3


class StoreError(Exception):
    pass


def day_dir(symbol: str, day: str) -> Path:
    return DAYS_DIR / symbol / day


def is_complete(symbol: str, day: str) -> bool:
    try:
        return read_meta(symbol, day).get("format", 0) >= FORMAT_VERSION
    except (OSError, ValueError):
        return False


def read_meta(symbol: str, day: str) -> dict:
    return json.loads((day_dir(symbol, day) / "meta.json").read_text())


def _decimals(s: pl.Series, max_dec: int = 8) -> int:
    """Smallest number of decimals that represents every value exactly."""
    for d in range(max_dec + 1):
        scaled = s * (10 ** d)
        if (scaled - scaled.round()).abs().max() < 1e-6:
            return d
    raise StoreError("Values have more than 8 decimals")


def top_count(orders: int, pct: float) -> int:
    """How many orders are "the top pct %" (the browser engine uses the same formula)."""
    return max(1, math.floor(orders * pct / 100 + 0.5))


def ever_big(sizes: list[int], pct: float) -> list[bool]:
    """For orders in time order: was this order among the top pct % at its own time or at any later moment?

    Walk through the day keeping the size of the k-th largest order so far (k grows with the order count).
    An order qualifies if its size reaches that threshold at some moment from its arrival on.
    """
    top: list[int] = []    # min-heap: the k largest so far
    rest: list[int] = []   # max-heap (negated): all others
    thr = []
    for i, q in enumerate(sizes):
        if top and q > top[0]:
            q = heapq.heappushpop(top, q)
        heapq.heappush(rest, -q)
        while len(top) < top_count(i + 1, pct):
            heapq.heappush(top, -heapq.heappop(rest))
        thr.append(top[0])
    lowest = math.inf
    out = [False] * len(sizes)
    for i in range(len(sizes) - 1, -1, -1):
        lowest = min(lowest, thr[i])
        out[i] = sizes[i] >= lowest
    return out


def trade_parts(trades: pl.DataFrame, dp: int, dq: int):
    """Trades (in exchange order: ts ms, price, qty, buyer_maker) -> per-second bars, price grid and all orders.

    Archive days and trades fetched live both go through here, so they are calculated the same way.
    Returns (trades in integer units, seconds, grid, orders sorted by time).
    """
    bm = pl.col("buyer_maker")
    t = trades.select(
        ts_ms=pl.col("ts"),
        ts=pl.col("ts") // 1000,
        p=(pl.col("price") * 10**dp).round().cast(pl.Int64),
        q=(pl.col("qty") * 10**dq).round().cast(pl.Int64),
        sell=bm,
        price=pl.col("price"),
    ).with_columns(sq=pl.when(pl.col("sell")).then(-pl.col("q")).otherwise(pl.col("q")))
    buy_q, sell_q = pl.col("q").filter(~pl.col("sell")).sum(), pl.col("q").filter(pl.col("sell")).sum()
    seconds = (
        t.group_by("ts", maintain_order=True)
        .agg(
            o=pl.col("p").first(), h=pl.col("p").max(), l=pl.col("p").min(), c=pl.col("p").last(),
            bv=buy_q, sv=sell_q, n=pl.len().cast(pl.UInt32),
            dhi=pl.col("sq").cum_sum().max(), dlo=pl.col("sq").cum_sum().min(),
        )
        .sort("ts")
    )
    grid = t.group_by(["ts", "p"]).agg(b=buy_q, s=sell_q, n=pl.len().cast(pl.UInt32)).sort(["ts", "p"])
    orders = t.group_by(["ts_ms", "sell"]).agg(
        q=pl.col("q").sum(),
        n=pl.len().cast(pl.UInt32),
        vwap=(pl.col("price") * pl.col("q")).sum() / pl.col("q").sum(),
        pmin=pl.col("p").min(),
        pmax=pl.col("p").max(),
    ).sort(["ts_ms", "sell"])
    per_sec = orders.group_by(ts=pl.col("ts_ms") // 1000).agg(no=pl.len().cast(pl.UInt32))
    seconds = seconds.join(per_sec, on="ts", how="left", maintain_order="left")
    return t, seconds, grid, orders


def build_day(symbol: str, day: str, trades: pl.DataFrame, extra: dict | None = None) -> dict:
    """trades: time-sorted columns ts (ms), price, qty, buyer_maker. Writes the day folder, returns meta.
    extra: more fields for meta.json, stored as it is (local data: which source files the day was built from;
    futures files: known gaps)."""
    if trades.height == 0:
        raise StoreError(f"No trades for {symbol} {day}")
    dp, dq = _decimals(trades["price"]), _decimals(trades["qty"])
    t, seconds, grid, orders = trade_parts(trades, dp, dq)
    buy_q, sell_q = pl.col("q").filter(~pl.col("sell")).sum(), pl.col("q").filter(pl.col("sell")).sum()
    big = orders.filter(pl.Series(ever_big(orders["q"].to_list(), BIG_ORDER_TOP_PCT))).rename({"ts_ms": "ts"})
    threshold = orders["q"].sort(descending=True)[top_count(orders.height, BIG_ORDER_TOP_PCT) - 1]

    # ---- checks: every view of the day must add up to the same totals
    tot = t.select(b=buy_q, s=sell_q, n=pl.len(), hi=pl.col("p").max(), lo=pl.col("p").min()).row(0, named=True)
    sec_tot = seconds.select(b=pl.col("bv").sum(), s=pl.col("sv").sum(), n=pl.col("n").sum(),
                             hi=pl.col("h").max(), lo=pl.col("l").min()).row(0, named=True)
    grid_tot = grid.select(b=pl.col("b").sum(), s=pl.col("s").sum(), n=pl.col("n").sum(),
                           hi=pl.col("p").max(), lo=pl.col("p").min()).row(0, named=True)
    if not (tot == sec_tot == grid_tot):
        raise StoreError(f"Totals do not match for {symbol} {day}: {tot} / {sec_tot} / {grid_tot}")
    if seconds["no"].null_count() or seconds["no"].sum() != orders.height:
        raise StoreError(f"Order counts do not add up for {symbol} {day}")
    if seconds["c"][-1] != t["p"][-1] or seconds["o"][0] != t["p"][0]:
        raise StoreError(f"Open/close mismatch for {symbol} {day}")

    out = day_dir(symbol, day)
    tmp = out.with_name(out.name + ".part")
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    seconds.write_parquet(tmp / "seconds.parquet", compression="zstd", compression_level=9)
    grid.write_parquet(tmp / "grid.parquet", compression="zstd", compression_level=9, row_group_size=200_000)
    big.write_parquet(tmp / "big.parquet", compression="zstd", compression_level=9)

    # read back and re-check before declaring the day complete
    rb = pl.scan_parquet(tmp / "grid.parquet").select(b=pl.col("b").sum(), s=pl.col("s").sum(),
                                                       n=pl.col("n").sum()).collect().row(0, named=True)
    rs = pl.scan_parquet(tmp / "seconds.parquet").select(pl.len()).collect().item()
    if (rb["b"], rb["s"], rb["n"]) != (tot["b"], tot["s"], tot["n"]) or rs != seconds.height:
        shutil.rmtree(tmp, ignore_errors=True)
        raise StoreError(f"Written files for {symbol} {day} failed verification")

    meta = {
        "format": FORMAT_VERSION,
        "symbol": symbol,
        "day": day,
        "price_decimals": dp,
        "qty_decimals": dq,
        "trades": tot["n"],
        "orders": orders.height,
        "buy_units": tot["b"],
        "sell_units": tot["s"],
        "first_ts_ms": int(t["ts_ms"][0]),
        "last_ts_ms": int(t["ts_ms"][-1]),
        "big_top_pct": BIG_ORDER_TOP_PCT,
        "big_threshold_qty": threshold / 10**dq,
        "big_orders": big.height,
        "bytes": {f.name: f.stat().st_size for f in tmp.iterdir()},
        **(extra or {}),
    }
    (tmp / "meta.json").write_text(json.dumps(meta, indent=2))
    shutil.rmtree(out, ignore_errors=True)
    tmp.rename(out)
    return meta


def build_empty_day(symbol: str, day: str, dp: int, dq: int, extra: dict | None = None) -> dict:
    """A day with no trades at all (weekend, holiday, a hole in the source): complete, with empty files."""
    out = day_dir(symbol, day)
    tmp = out.with_name(out.name + ".part")
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    i64, u32 = pl.Int64, pl.UInt32
    schemas = {
        "seconds": {"ts": i64, "o": i64, "h": i64, "l": i64, "c": i64, "bv": i64, "sv": i64, "n": u32,
                    "dhi": i64, "dlo": i64, "no": u32},
        "grid": {"ts": i64, "p": i64, "b": i64, "s": i64, "n": u32},
        "big": {"ts": i64, "sell": pl.Boolean, "q": i64, "n": u32, "vwap": pl.Float64, "pmin": i64, "pmax": i64},
    }
    for name, schema in schemas.items():
        pl.DataFrame(schema=schema).write_parquet(tmp / f"{name}.parquet")
    meta = {
        "format": FORMAT_VERSION, "symbol": symbol, "day": day, "price_decimals": dp, "qty_decimals": dq,
        "trades": 0, "orders": 0, "buy_units": 0, "sell_units": 0, "first_ts_ms": None, "last_ts_ms": None,
        "big_top_pct": BIG_ORDER_TOP_PCT, "big_threshold_qty": 0, "big_orders": 0, "empty": True,
        "bytes": {f.name: f.stat().st_size for f in tmp.iterdir()}, **(extra or {}),
    }
    (tmp / "meta.json").write_text(json.dumps(meta, indent=2))
    shutil.rmtree(out, ignore_errors=True)
    tmp.rename(out)
    return meta


# ------------------------------------------------------------------ reading helpers
def _days_with_meta(symbol: str, days: list[str]) -> list[tuple[Path, dict]]:
    missing = [d for d in days if not is_complete(symbol, d)]
    if missing:
        raise FileNotFoundError(f"Data not prepared for {symbol}: {', '.join(missing)}")
    return [(day_dir(symbol, d), read_meta(symbol, d)) for d in days]


def scan_seconds(symbol: str, days: list[str]) -> pl.LazyFrame:
    """Per-second bars for the days, with prices and volumes converted back to real numbers."""
    frames = []
    for path, m in _days_with_meta(symbol, days):
        ps, qs = 10.0 ** m["price_decimals"], 10.0 ** m["qty_decimals"]
        frames.append(
            pl.scan_parquet(path / "seconds.parquet").select(
                "ts",
                *[(pl.col(k) / ps).alias(k) for k in ("o", "h", "l", "c")],
                *[(pl.col(k) / qs).alias(k) for k in ("bv", "sv", "dhi", "dlo")],
                "n",
            )
        )
    return pl.concat(frames)


def scan_grid(symbol: str, days: list[str], t_from: int, t_to: int, row: float) -> pl.LazyFrame:
    """Footprint grid rows in [t_from, t_to] (seconds), with price bucketed to `row` (row index r)."""
    frames = []
    for path, m in _days_with_meta(symbol, days):
        ps, qs = 10 ** m["price_decimals"], 10.0 ** m["qty_decimals"]
        row_units = max(1, round(row * ps))
        frames.append(
            pl.scan_parquet(path / "grid.parquet")
            .filter(pl.col("ts").is_between(t_from, t_to))
            .select(
                "ts",
                r=pl.col("p") // row_units,
                b=pl.col("b") / qs,
                s=pl.col("s") / qs,
            )
        )
    return pl.concat(frames)


def scan_big(symbol: str, days: list[str]) -> pl.LazyFrame:
    frames = []
    for path, m in _days_with_meta(symbol, days):
        ps, qs = 10.0 ** m["price_decimals"], 10.0 ** m["qty_decimals"]
        frames.append(
            pl.scan_parquet(path / "big.parquet").select(
                "ts", "sell", q=pl.col("q") / qs, n="n", vwap="vwap",
                pmin=pl.col("pmin") / ps, pmax=pl.col("pmax") / ps,
            )
        )
    return pl.concat(frames)


def vwap_seconds(symbol: str, day: str, p_ref: float) -> pl.DataFrame:
    """Per second: volume v, and sums of (price - p_ref) * volume and (price - p_ref)^2 * volume.

    Built from the exact per-price grid, so VWAP and its standard deviation are exact.
    Prices are centred on p_ref to keep the squared sums numerically precise.
    """
    (path, m), = _days_with_meta(symbol, [day])
    ps, qs = 10.0 ** m["price_decimals"], 10.0 ** m["qty_decimals"]
    vol = (pl.col("b") + pl.col("s")) / qs
    dp = pl.col("p") / ps - p_ref
    return (
        pl.scan_parquet(path / "grid.parquet")
        .group_by("ts")
        .agg(v=vol.sum(), pv=(dp * vol).sum(), pv2=(dp * dp * vol).sum())
        .sort("ts")
        .collect()
    )


# ------------------------------------------------------------------ replay feed
def range_decimals(symbol: str, days: list[str]) -> tuple[int, int]:
    """Price and quantity decimals that fit every day (the feed uses one unit size throughout)."""
    metas = [m for _, m in _days_with_meta(symbol, days)]
    if not metas:
        raise FileNotFoundError(f"No {symbol} data in this range")
    return max(m["price_decimals"] for m in metas), max(m["qty_decimals"] for m in metas)


def feed_chunk(symbol: str, days: list[str], dp: int, dq: int, t_from: int, t_to: int) -> bytes:
    """Everything that happened in [t_from, t_to) within one UTC day, as compact binary for the browser engine.

    Header: int32 nSeconds, nCells, nBig, 0. Then columns (each padded by using 8-byte columns first):
      big     float64 ms, vwap, q                          (nBig each)
      seconds int32 ts o h l c dhi dlo, uint32 bv sv n no cells   (nSeconds each; cells = price rows in that second)
      cells   int32 p, uint32 b s                          (nCells each)
      big     int32 pmin pmax, uint32 n sell               (nBig each)
    """
    from array import array
    from datetime import datetime, timezone

    day = datetime.fromtimestamp(t_from, timezone.utc).date().isoformat()
    if day not in days:
        return array("i", [0, 0, 0, units_tag(dp, dq)]).tobytes()
    (path, m), = _days_with_meta(symbol, [day])
    sec = pl.scan_parquet(path / "seconds.parquet").filter(pl.col("ts").is_between(t_from, t_to - 1)).collect()
    grid = pl.scan_parquet(path / "grid.parquet").filter(pl.col("ts").is_between(t_from, t_to - 1)).collect()
    big = pl.scan_parquet(path / "big.parquet").filter(
        pl.col("ts").is_between(t_from * 1000, t_to * 1000 - 1)).collect()
    return feed_bytes(sec, grid, big, (m["price_decimals"], m["qty_decimals"]), (dp, dq))


def unit_scale(have: int, want: int, what: str) -> int:
    """Factor from whole units with `have` decimals to units with `want` decimals. Never rounds: asking for fewer
    decimals than the data has is an error, not a silent rescale."""
    if want < have:
        raise ValueError(f"{what} have {have} decimals, {want} were asked for")
    return 10 ** (want - have)


def units_tag(dp: int, dq: int) -> int:
    """Header field 4 of a feed: which units it is in (the browser checks it against what it asked for)."""
    return 1000 + dp * 10 + dq


def feed_bytes(sec: pl.DataFrame, grid: pl.DataFrame, big: pl.DataFrame, have: tuple[int, int], want: tuple[int, int]) -> bytes:
    """seconds / grid / orders (big: columns ts ms, sell, q, n, vwap, pmin, pmax) in units with `have` = (price,
    quantity) decimals -> the browser's binary feed in units with `want` decimals."""
    from array import array

    ps, qs = unit_scale(have[0], want[0], "Prices"), unit_scale(have[1], want[1], "Quantities")

    counts = grid.group_by("ts").agg(cells=pl.len())
    sec = sec.join(counts, on="ts", how="left", maintain_order="left").with_columns(pl.col("cells").fill_null(0))

    def col(code: str, series: pl.Series, scale: int = 1) -> bytes:
        return array(code, (series * scale if scale != 1 else series).to_list()).tobytes()

    return b"".join([
        array("i", [sec.height, grid.height, big.height, units_tag(*want)]).tobytes(),
        col("d", big["ts"]), col("d", big["vwap"]), col("d", big["q"], qs),
        col("i", sec["ts"]), *[col("i", sec[k], ps) for k in ("o", "h", "l", "c")],
        *[col("i", sec[k], qs) for k in ("dhi", "dlo")], *[col("I", sec[k], qs) for k in ("bv", "sv")],
        *[col("I", sec[k]) for k in ("n", "no", "cells")],
        col("i", grid["p"], ps), col("I", grid["b"], qs), col("I", grid["s"], qs),
        col("i", big["pmin"], ps), col("i", big["pmax"], ps), col("I", big["n"]),
        array("I", [1 if x else 0 for x in big["sell"].to_list()]).tobytes(),
    ])


def vwap_seconds_bytes(symbol: str, day: str, p_ref: float) -> bytes:
    """vwap_seconds as binary float64 columns: ts, v, pv, pv2."""
    from array import array

    df = vwap_seconds(symbol, day, p_ref)
    return b"".join(array("d", df[k].to_list()).tobytes() for k in ("ts", "v", "pv", "pv2"))
