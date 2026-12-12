"""One full hour of a day that has an archive, fetched the live way (REST, through the live code), must equal the
archive exactly. Usage: python -m tests.live_hour_test SYMBOL DAY HOUR  (the day must be within the last 2 days)."""
import asyncio
import sys
import time
from datetime import datetime, timezone

import polars as pl

from server import archive, live, store


async def main(symbol: str, day: str, hour: int):
    archive.ensure_day(symbol, day, lambda m, f: None)
    api = live.Binance()
    api.symbol = symbol
    await api.sync_clock()
    dp, dq = await api.symbol_info(symbol)
    t0 = int(datetime.fromisoformat(day).replace(tzinfo=timezone.utc).timestamp() * 1000) + hour * live.HOUR
    t = time.monotonic()
    rows = await api.trades_between(t0, t0 + live.HOUR)
    secs = time.monotonic() - t
    print(f"{symbol} {day} {hour:02d}:00-{hour + 1:02d}:00: {len(rows):,} trades fetched in {secs:.0f} s "
          f"({len(rows) / 1000:.0f} requests, budget {api.budget} weight/min)")
    ids = [x["a"] for x in rows]
    print("  ids continuous:", all(b == a + 1 for a, b in zip(ids, ids[1:])))
    trades = live.to_trades(rows, dp, dq)
    _, sec, grid, orders = store.trade_parts(live.trade_frame(trades.frame(dp, dq), dp, dq), dp, dq)

    path = store.day_dir(symbol, day)
    m = store.read_meta(symbol, day)
    ps, qs = 10 ** (dp - m["price_decimals"]), 10 ** (dq - m["qty_decimals"])
    a_sec = pl.read_parquet(path / "seconds.parquet").filter(pl.col("ts").is_between(t0 // 1000, (t0 + live.HOUR) // 1000 - 1))
    a_grid = pl.read_parquet(path / "grid.parquet").filter(pl.col("ts").is_between(t0 // 1000, (t0 + live.HOUR) // 1000 - 1))
    a_big = pl.read_parquet(path / "big.parquet").filter(pl.col("ts").is_between(t0, t0 + live.HOUR - 1))
    scale = lambda df, cols, k: df.with_columns([pl.col(c) * k for c in cols])  # noqa: E731
    a_sec = scale(scale(a_sec, ["o", "h", "l", "c"], ps), ["bv", "sv", "dhi", "dlo"], qs)
    a_grid = scale(scale(a_grid, ["p"], ps), ["b", "s"], qs)
    print("  seconds identical:", sec.select(a_sec.columns).equals(a_sec), f"({sec.height:,} seconds)")
    print("  price grid identical:", grid.select(a_grid.columns).equals(a_grid), f"({grid.height:,} rows)")
    mine = orders.rename({"ts_ms": "ts"}).join(a_big.select("ts", "sell"), on=["ts", "sell"], how="semi")
    a_big = scale(scale(a_big, ["pmin", "pmax"], ps), ["q"], qs)
    mine = mine.select(a_big.columns)
    exact = [c for c in a_big.columns if c != "vwap"]
    worst = (mine["vwap"] - a_big["vwap"]).abs().max() if a_big.height else 0
    print("  big orders identical:", mine.select(exact).equals(a_big.select(exact)),
          f"({a_big.height:,} big orders in the archive, {orders.height:,} orders in all);",
          f"their average fill price differs by at most {worst:.1e} (sums added in another order)")
    print("  orders per second identical:", (sec["no"] == a_sec["no"]).all())


asyncio.run(main(sys.argv[1], sys.argv[2], int(sys.argv[3])))
