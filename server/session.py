"""Trading-session days for futures: a "day" runs from 18:00 US/Eastern to 18:00 the next day (the evening session
belongs to the next calendar date), so session VWAP, the daily CVD reset and per-day profiles follow the session instead
of 00:00 UTC. The store itself stays keyed by UTC day; only these resets move.

The boundary is 22:00 UTC in winter and 23:00 UTC in summer. Clocks change on Sunday 02:00 local, when the market is
closed, so every session that trades is exactly 24 hours long.
"""
from __future__ import annotations

from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo

import polars as pl

from . import config

ET = ZoneInfo("America/New_York")
START_HOUR = 18


def anchored(symbol: str) -> bool:
    """Whether this symbol's days are trading sessions (else UTC days)."""
    return config.SYMBOLS.get(symbol, {}).get("session") == "et18"


def session_start(ts: int) -> int:
    """Epoch seconds of the most recent 18:00 US/Eastern at or before ts."""
    dt = datetime.fromtimestamp(ts, ET)
    start = datetime.combine(dt.date(), time(START_HOUR), ET)
    if start > dt:
        start = datetime.combine(dt.date() - timedelta(days=1), time(START_HOUR), ET)
    return int(start.timestamp())


def boundaries(lo: int, hi: int) -> pl.DataFrame:
    """Every session start from the one at or before `lo` up to `hi` (epoch seconds), as a sorted one-column frame."""
    out, t = [], session_start(lo)
    while t <= hi:
        out.append(t)
        t = session_start(t + 26 * 3600)  # (a session is at most 25 hours long, even on the empty days of a clock change)
    return pl.DataFrame({"sess": out}, schema={"sess": pl.Int64})


def with_session(frame, col: str, lo: int, hi: int):
    """Add `sess` = start of the session each `col` timestamp falls in (DataFrame or LazyFrame, sorted by `col`)."""
    return frame.join_asof(boundaries(lo, hi).lazy() if isinstance(frame, pl.LazyFrame) else boundaries(lo, hi),
                           left_on=col, right_on="sess", strategy="backward")
