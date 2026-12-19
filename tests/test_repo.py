"""Futures source adapter, on small synthetic files (generic layout, no real data).

Run:  .venv/bin/python -m pytest tests/test_repo.py
"""
from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import polars as pl
import pytest

from server import archive, config, repo, store

SYM = "NQ"
BID, ASK, SELL, BUY = 1, 0, 1, 0
LAST = 2


def ns(day: str, hms: str, ms: int = 0) -> int:
    t = datetime.fromisoformat(f"{day}T{hms}").replace(tzinfo=timezone.utc)
    return int(t.timestamp() * 1000 + ms) * 1_000_000


def write_file(root: Path, day: str, events: list[tuple[int, int, float, int]], tagged_utc: bool = True) -> Path:
    """events: (timestamp_ns, MarketDataType, Price, Volume). One Eastern-day file under <root>/<year>/NQ-<year>_L1/."""
    d = root / day[:4] / f"{SYM}-{day[:4]}_L1"
    d.mkdir(parents=True, exist_ok=True)
    df = pl.DataFrame(
        {"Timestamp": [e[0] for e in events], "MarketDataType": [e[1] for e in events],
         "Price": [e[2] for e in events], "Volume": [e[3] for e in events]},
        schema={"Timestamp": pl.Datetime("ns", "UTC"), "MarketDataType": pl.Int8, "Price": pl.Float64, "Volume": pl.Int64},
    )
    path = d / f"{day.replace('-', '')}.parquet"
    df.write_parquet(path, metadata={"replay_importer.timestamps": "UTC"} if tagged_utc else None)
    return path


@pytest.fixture
def root(tmp_path, monkeypatch):
    r = tmp_path / "repo"
    r.mkdir()
    monkeypatch.setattr(config, "FUTURES_ROOT", r)
    monkeypatch.setattr(config, "SYMBOLS", {**config.SYMBOLS, SYM: {"tick": 0.25, "precision": 2, "source": "futures", "unit": "contracts", "session": "et18"}})
    monkeypatch.setattr(archive, "SYMBOLS", config.SYMBOLS)
    monkeypatch.setattr(store, "DAYS_DIR", tmp_path / "days")
    repo._scan_cache.clear()
    return r


def quotes(t, bid, ask):
    return [(t, BID, bid, 5), (t, ASK, ask, 5)]


def test_side_from_quotes_and_fallbacks(root):
    d = "2026-03-10"
    ev = [
        (ns(d, "01:00:00", 0), LAST, 100.00, 1),      # before any quote: no side from quotes, no previous price -> buy
        *quotes(ns(d, "01:00:01"), 100.00, 100.25),
        (ns(d, "01:00:02", 0), LAST, 100.25, 2),      # at the ask: buyer
        (ns(d, "01:00:02", 1), LAST, 100.00, 3),      # at the bid: seller
        *quotes(ns(d, "01:00:03"), 100.50, 100.25),   # crossed
        (ns(d, "01:00:04", 0), LAST, 100.50, 4),      # crossed quote, price up from 100.00: tick rule = buy
        (ns(d, "01:00:04", 1), LAST, 100.25, 5),      # crossed, price down: sell
        (ns(d, "01:00:04", 2), LAST, 100.25, 6),      # crossed, unchanged: same side as before (sell)
        (ns(d, "01:00:05", 0), 3, 999.0, 7),          # other event types are ignored
    ]
    write_file(root, d, ev)
    res = repo.utc_day(SYM, d)
    t = res.trades
    assert t["qty"].to_list() == [1, 2, 3, 4, 5, 6]
    assert t["buyer_maker"].to_list() == [False, False, True, False, True, True]  # buyer_maker = aggressive SELLER
    assert res.meta["side_by_tick_rule"] == 4  # the first print and the three on the crossed quote


def test_utc_day_is_stitched_from_two_files_and_clipped(root):
    # Eastern-day files: the 03-10 file starts 05:00Z; its first hours belong to UTC 03-10, the 03-09 file's tail to 03-10 too
    write_file(root, "2026-03-09", [
        *quotes(ns("2026-03-09", "23:00:00"), 50.0, 50.25),
        (ns("2026-03-09", "23:30:00"), LAST, 50.25, 1),      # UTC 03-09
        (ns("2026-03-10", "00:10:00"), LAST, 50.25, 2),      # UTC 03-10, tail of the 03-09 file
    ])
    write_file(root, "2026-03-10", [
        *quotes(ns("2026-03-10", "05:00:00"), 51.0, 51.25),
        (ns("2026-03-10", "05:30:00"), LAST, 51.25, 3),
        (ns("2026-03-10", "23:59:59", 999), LAST, 51.0, 4),
        (ns("2026-03-11", "00:00:00"), LAST, 51.0, 5),       # UTC 03-11
    ])
    res = repo.utc_day(SYM, "2026-03-10")
    assert res.trades["qty"].to_list() == [2, 3, 4]
    assert [f["name"] for f in res.meta["source_files"]] == ["20260309.parquet", "20260310.parquet"]
    assert res.trades["ts"].is_sorted()


def test_untagged_files_are_eastern_wall_clock(root):
    # stamped 09:30 "UTC" but really 09:30 Eastern (EST, +5h) = 14:30Z
    d = "2026-01-12"
    write_file(root, d, [*quotes(ns(d, "09:29:00"), 10.0, 10.25), (ns(d, "09:30:00"), LAST, 10.25, 1)], tagged_utc=False)
    t = repo.utc_day(SYM, d).trades
    assert datetime.fromtimestamp(t["ts"][0] / 1000, timezone.utc).strftime("%H:%M") == "14:30"


def test_build_day_totals_and_store(root):
    d = "2026-03-10"
    ev = [*quotes(ns(d, "05:00:00"), 100.0, 100.25)]
    for i in range(200):
        ev.append((ns(d, "05:00:01", i), LAST, 100.25 if i % 2 else 100.0, 1 + i % 3))
    write_file(root, d, ev)
    archive.ensure_day(SYM, d, lambda m, f: None)  # build_day verifies seconds = grid = trades itself
    m = store.read_meta(SYM, d)
    assert m["trades"] == 200 and m["qty_decimals"] == 0 and m["price_decimals"] == 2
    assert m["buy_units"] + m["sell_units"] == sum(1 + i % 3 for i in range(200))
    assert m["source"] == "futures-l1"


def test_empty_days_are_valid(root):
    write_file(root, "2026-03-06", [*quotes(ns("2026-03-06", "20:00:00"), 1.0, 1.25), (ns("2026-03-06", "20:00:01"), LAST, 1.25, 1)])
    write_file(root, "2026-03-09", [*quotes(ns("2026-03-09", "05:00:00"), 1.0, 1.25), (ns("2026-03-09", "05:00:01"), LAST, 1.25, 1)])
    archive.ensure_day(SYM, "2026-03-07", lambda m, f: None)  # Saturday: no file, nothing traded
    assert store.read_meta(SYM, "2026-03-07")["empty"] is True
    assert store.scan_seconds(SYM, ["2026-03-07"]).collect().height == 0
    from server import bars
    from datetime import date
    assert bars.candles(SYM, date(2026, 3, 7), date(2026, 3, 7), 60)["t"] == []
    assert bars.big_trades(SYM, date(2026, 3, 7), date(2026, 3, 7))["t"] == []
    assert bars.vwap(SYM, date(2026, 3, 7), date(2026, 3, 7), 60)["t"] == []


def test_outside_the_folder_is_an_error(root):
    write_file(root, "2026-03-09", [(ns("2026-03-09", "05:00:00"), LAST, 1.0, 1)])
    with pytest.raises(archive.ArchiveError):
        archive.ensure_day(SYM, "2026-03-20", lambda m, f: None)


def test_gaps_skip_the_daily_break(root):
    d = "2026-03-10"  # EDT: the break is 17:00-18:00 ET = 21:00-22:00Z
    ev = [*quotes(ns(d, "13:00:00"), 5.0, 5.25)]
    for hms in ("13:30:00", "20:59:50", "22:00:05", "22:05:00", "22:30:00"):
        ev.append((ns(d, hms), LAST, 5.25, 1))
    write_file(root, d, ev)
    gaps = repo.utc_day(SYM, d).meta["gaps"]
    starts = [datetime.fromtimestamp(a / 1000, timezone.utc).strftime("%H:%M") for a, _ in gaps]
    # 13:30 -> 20:59:50 is a real silence; 20:59:50 -> 22:00:05 is the break and is not reported; 22:05 -> 22:30 is 25 min
    assert starts == ["13:30", "22:05"]


@pytest.mark.skipif(sys.platform == "win32", reason="permission bits only mean 'read-only' on POSIX")
def test_source_files_are_only_read(root):
    d = "2026-03-10"
    path = write_file(root, d, [*quotes(ns(d, "05:00:00"), 1.0, 1.25), (ns(d, "05:00:01"), LAST, 1.25, 1)])
    for p in (path, path.parent, path.parent.parent, root):  # a read-only source tree: any write would raise
        p.chmod(0o555 if p.is_dir() else 0o444)
    try:
        archive.ensure_day(SYM, d, lambda m, f: None)
        assert store.read_meta(SYM, d)["trades"] == 1
    finally:
        for p in (root, path.parent.parent, path.parent):
            p.chmod(0o755)
        path.chmod(0o644)


def test_deletes_stay_inside_the_data_folder(root, tmp_path):
    outside = tmp_path / "repo" / "keep.parquet"
    outside.write_bytes(b"x")
    with pytest.raises(RuntimeError):
        archive._remove(outside)
    assert outside.exists()


# ------------------------------------------------------------------ trading-session days (18:00 US/Eastern)
def test_session_start_follows_clock_changes():
    from server import session
    z = lambda s: int(datetime.fromisoformat(s + "+00:00").timestamp())  # noqa: E731
    assert session.session_start(z("2026-01-13T12:00:00")) == z("2026-01-12T23:00:00")   # winter: 18:00 EST = 23:00Z
    assert session.session_start(z("2026-07-14T12:00:00")) == z("2026-07-13T22:00:00")   # summer: 18:00 EDT = 22:00Z
    assert session.session_start(z("2026-07-13T22:00:00")) == z("2026-07-13T22:00:00")   # exactly at the start
    assert session.session_start(z("2026-07-13T21:59:59")) == z("2026-07-12T22:00:00")   # one second before
    # Sunday evening belongs to Monday's session, also across the spring and autumn clock changes
    assert session.session_start(z("2026-03-09T03:00:00")) == z("2026-03-08T22:00:00")   # Monday 2026-03-09, 23:00 EDT Sunday
    assert session.session_start(z("2026-11-02T03:00:00")) == z("2026-11-01T23:00:00")   # Sunday 2026-11-01 18:00 EST
    # every session that trades is 24 hours: starts from Sunday evening to Thursday evening for a year
    t = z("2026-01-01T00:00:00")
    while t < z("2027-01-01T00:00:00"):
        s = session.session_start(t)
        nxt = session.session_start(s + 26 * 3600)
        wd = datetime.fromtimestamp(s, timezone.utc).weekday()
        if wd in (6, 0, 1, 2, 3):  # Sunday..Thursday evenings begin the Monday..Friday sessions
            assert nxt - s == 86400, (datetime.fromtimestamp(s, timezone.utc), nxt - s)
        t = nxt


def _session_day(root):
    """A summer UTC day (boundary 22:00Z) with buys before and after it; returns the day."""
    d = "2026-07-14"
    ev = [*quotes(ns(d, "20:00:00"), 100.0, 100.25)]
    for hms, price, q in (("21:58:00", 100.25, 3), ("21:59:00", 100.25, 2),    # session A: +5 delta
                          ("22:00:00", 100.25, 4), ("22:01:00", 100.0, 1)):    # session B: +4, then -1
        ev.append((ns(d, hms), LAST, price, q))
        ev += quotes(ns(d, hms, 500), 100.0, 100.25)
    write_file(root, d, ev)
    write_file(root, "2026-07-13", [(ns("2026-07-13", "05:00:00"), LAST, 100.0, 1)])
    return d


def test_cvd_resets_at_the_session_start_for_futures(root):
    from datetime import date
    from server import bars
    d = _session_day(root)
    archive.ensure_day(SYM, d, lambda m, f: None)
    day = date.fromisoformat(d)
    c = bars.candles(SYM, day, day, 60, "day")
    at = {t: i for i, t in enumerate(c["t"])}
    t = lambda hms: int(datetime.fromisoformat(f"{d}T{hms}+00:00").timestamp())  # noqa: E731
    assert c["cvd_c"][at[t("21:59:00")]] == 5          # the whole of session A so far
    assert c["cvd_o"][at[t("22:00:00")]] == 0          # a new session: back to zero ...
    assert c["cvd_c"][at[t("22:00:00")]] == 4          # ... and counting again
    assert c["cvd_c"][at[t("22:01:00")]] == 3
    assert bars.candles(SYM, day, day, 60, "none")["cvd_c"][at[t("22:01:00")]] == 8  # no reset: the plain running total


def test_session_vwap_restarts_at_the_session_start(root):
    from datetime import date
    from server import bars
    d = _session_day(root)
    archive.ensure_day(SYM, d, lambda m, f: None)
    day = date.fromisoformat(d)
    v = bars.vwap(SYM, day, day, 60, "session")
    t = lambda hms: int(datetime.fromisoformat(f"{d}T{hms}+00:00").timestamp())  # noqa: E731
    at = {x: i for i, x in enumerate(v["t"])}
    assert v["vwap"][at[t("21:59:00")]] == pytest.approx(100.25)
    assert v["vwap"][at[t("22:00:00")]] == pytest.approx(100.25)                  # only the 22:00 trade
    assert v["vwap"][at[t("22:01:00")]] == pytest.approx((100.25 * 4 + 100.0 * 1) / 5)  # not mixed with session A


# ------------------------------------------------------------------ marks: rolls and gaps
def _two_files(root, step, gap_s=4):
    """The Eastern-day file of 2026-03-09 ends and the one of 03-10 begins at midnight ET (04:00Z, EDT), `step` apart."""
    prev, cur = "2026-03-09", "2026-03-10"
    write_file(root, prev, [*quotes(ns(cur, "03:59:00"), 99.75, 100.00), (ns(cur, "03:59:00"), LAST, 100.0, 1),
                            (ns(cur, "03:59:58"), LAST, 100.0, 1)])
    t = 4 * 3600 + gap_s - 2  # seconds after 00:00Z
    hms = f"{t // 3600:02d}:{t % 3600 // 60:02d}:{t % 60:02d}"
    write_file(root, cur, [*quotes(ns(cur, hms), 100.0 + step, 100.25 + step), (ns(cur, hms), LAST, 100.0 + step, 1),
                           (ns(cur, "04:10:00"), LAST, 100.0 + step, 1)])


def test_a_price_step_where_the_files_meet_is_a_roll(root):
    _two_files(root, step=1.0)  # +1.0%
    (r,) = repo.utc_day(SYM, "2026-03-10").meta["rolls"]
    assert (r["from"], r["to"]) == (100.0, 101.0)
    assert datetime.fromtimestamp(r["ts"] / 1000, timezone.utc).strftime("%H:%M:%S") == "04:00:02"


def test_small_steps_and_long_silences_are_not_rolls(root):
    _two_files(root, step=0.1)  # +0.1%: ordinary
    assert repo.utc_day(SYM, "2026-03-10").meta["rolls"] == []
    _two_files(root, step=1.0, gap_s=600)  # 10 minutes between the two trades: an overnight move, not a roll
    assert repo.utc_day(SYM, "2026-03-10").meta["rolls"] == []


def test_the_market_closing_is_not_a_gap():
    et = lambda s: int(datetime.fromisoformat(s).replace(tzinfo=repo._EASTERN).timestamp() * 1000)
    assert repo.normal_closure(et("2026-03-10T16:59:50"), et("2026-03-10T18:00:05"))          # the daily break
    assert repo.normal_closure(et("2026-03-13T16:59:59"), et("2026-03-15T18:00:01"))          # Friday to Sunday
    assert repo.normal_closure(et("2026-03-14T10:18:00"), et("2026-03-15T18:00:00"))          # a stray print on Saturday, then the open
    assert not repo.normal_closure(et("2026-03-12T16:59:59"), et("2026-03-14T18:00:01"))      # Thursday to Saturday
    assert not repo.normal_closure(et("2026-03-11T09:00:00"), et("2026-03-11T09:20:00"))      # a stall in the morning
    assert not repo.normal_closure(et("2026-03-13T16:59:59"), et("2026-03-16T00:30:00"))      # reopens a day late


def test_marks_for_a_range_join_days_and_find_silences_across_midnight(root):
    from server import marks
    _two_files(root, step=1.0)  # the roll at 04:00Z on Tuesday 03-10; the Tuesday file goes on:
    t = lambda d, hms: (ns(d, hms), LAST, 101.0, 1)
    write_file(root, "2026-03-10", [*quotes(ns("2026-03-10", "04:00:00"), 100.75, 101.0), t("2026-03-10", "04:00:02"),
                                    t("2026-03-10", "04:10:00"),
                                    t("2026-03-10", "12:00:00"),   # 7 h 50 min silence inside the day
                                    t("2026-03-10", "23:30:00")])  # and 2 h 30 min to the next file (past midnight UTC)
    write_file(root, "2026-03-11", [*quotes(ns("2026-03-11", "02:00:00"), 100.75, 101.0), t("2026-03-11", "02:00:00")])
    write_file(root, "2026-03-13", [t("2026-03-13", "20:59:50")])          # Friday 16:59:50 ET
    write_file(root, "2026-03-15", [t("2026-03-15", "22:00:05")])          # Sunday 18:00:05 ET: the weekend is no gap
    for d in ("2026-03-10", "2026-03-11", "2026-03-12", "2026-03-13", "2026-03-14", "2026-03-15"):
        archive.ensure_day(SYM, d, lambda m, f: None)
    out = marks.for_range(SYM, "2026-03-10", "2026-03-15")
    h = lambda x: datetime.fromtimestamp(x, timezone.utc).strftime("%d %H:%M")
    gaps = [(h(a), h(b)) for a, b in out["gaps"]]
    assert ("10 04:10", "10 12:00") in gaps and ("10 23:30", "11 02:00") in gaps
    # Wednesday 03-11 02:00Z -> Friday 03-13 20:59Z is two days without trades: that is a gap too, the weekend is not
    assert ("11 02:00", "13 20:59") in gaps
    assert not any(b.startswith("15") for _, b in gaps)
    assert [r["to"] for r in out["rolls"]] == [101.0]


def test_days_stored_by_an_older_reader_are_rebuilt(root):
    _two_files(root, step=1.0)
    archive.ensure_day(SYM, "2026-03-10", lambda m, f: None)
    assert archive.is_cached(SYM, "2026-03-10")
    path = store.day_dir(SYM, "2026-03-10") / "meta.json"
    m = json.loads(path.read_text())
    del m["source_rev"]
    path.write_text(json.dumps(m))
    assert not archive.is_cached(SYM, "2026-03-10")
    archive.ensure_day(SYM, "2026-03-10", lambda m, f: None)
    assert archive.is_cached(SYM, "2026-03-10")


# ------------------------------------------------------------------ the market after a range (untested POCs)
def test_after_range_gives_hourly_lows_and_highs_after_the_range(root, tmp_path, monkeypatch):
    from datetime import date
    from server import after
    monkeypatch.setattr(after, "DATA_DIR", tmp_path / "data")
    after._mem.clear()
    t = lambda d, hms, p: (ns(d, hms), LAST, p, 1)
    write_file(root, "2026-03-10", [t("2026-03-10", "14:10:00", 50.0), t("2026-03-10", "14:20:00", 60.0)])   # in the range: left out
    write_file(root, "2026-03-11", [t("2026-03-11", "14:10:00", 100.0), t("2026-03-11", "14:50:00", 103.0),
                                    t("2026-03-11", "15:05:00", 101.0)])
    write_file(root, "2026-03-12", [t("2026-03-12", "09:00:00", 99.0)])
    out = after.after_range(SYM, date(2026, 3, 10))
    h = lambda x: datetime.fromtimestamp(x, timezone.utc).strftime("%d %H")
    assert [h(x) for x in out["t"]] == ["11 14", "11 15", "12 09"]
    assert out["lo"] == [100.0, 101.0, 99.0] and out["hi"] == [103.0, 101.0, 99.0]
    assert out["partial"] is False and out["interval"] == "1h"
    # the answer is remembered per file (size + time): a second call reads nothing
    monkeypatch.setattr(repo, "hourly_range", lambda *a: pytest.fail("a file was read again"))
    assert after.after_range(SYM, date(2026, 3, 10)) == out


def test_after_range_stops_reading_when_its_time_is_up(root, tmp_path, monkeypatch):
    from datetime import date
    from server import after
    monkeypatch.setattr(after, "DATA_DIR", tmp_path / "data")
    after._mem.clear()
    for d in ("2026-03-11", "2026-03-12"):
        write_file(root, d, [(ns(d, "14:10:00"), LAST, 100.0, 1)])
    out = after.after_range(SYM, date(2026, 3, 10), budget_s=-1)
    assert out["partial"] is True and out["t"] == []
    assert after.after_range(SYM, date(2026, 3, 10))["partial"] is False


def test_after_range_reads_untagged_files_as_eastern_time(root, tmp_path, monkeypatch):
    from datetime import date
    from server import after
    monkeypatch.setattr(after, "DATA_DIR", tmp_path / "data")
    after._mem.clear()
    # untagged: 10:30 on the stamps is 10:30 Eastern = 14:30Z (EDT)
    write_file(root, "2026-03-11", [(ns("2026-03-11", "10:30:00"), LAST, 100.0, 1)], tagged_utc=False)
    out = after.after_range(SYM, date(2026, 3, 10))
    assert [datetime.fromtimestamp(x, timezone.utc).strftime("%H") for x in out["t"]] == ["14"]


# ------------------------------------------------------------------ the order book (depth files)
ASKS, BIDS = 0, 1
ADD, UPD, REM = 0, 1, 2


def write_l2(root: Path, day: str, events: list[tuple[int, int, int, int, float, int]], tagged_utc: bool = True) -> Path:
    """events: (timestamp_ns, MarketDataType, Operation, Position, Price, Volume), in file order."""
    d = root / day[:4] / f"{SYM}-{day[:4]}_L2"
    d.mkdir(parents=True, exist_ok=True)
    df = pl.DataFrame(
        {"Timestamp": [e[0] for e in events], "MarketDataType": [e[1] for e in events], "Operation": [e[2] for e in events],
         "Position": [e[3] for e in events], "MarketMaker": [None] * len(events), "Price": [e[4] for e in events],
         "Volume": [e[5] for e in events]},
        schema={"Timestamp": pl.Datetime("ns", "UTC"), "MarketDataType": pl.Int8, "Operation": pl.Int8, "Position": pl.Int32,
                "MarketMaker": pl.String, "Price": pl.Float64, "Volume": pl.Int64},
    )
    path = d / f"{day.replace('-', '')}.parquet"
    df.write_parquet(path, metadata={"replay_importer.timestamps": "UTC"} if tagged_utc else None)
    return path


def snapshot_events(day: str, hms: str, mid: float = 100.0):
    """The full 10 + 10 levels a file starts with: asks above mid, bids below, sizes 1..10."""
    t = ns(day, hms)
    return ([(t, ASKS, ADD, i, mid + 0.25 * (i + 1), i + 1) for i in range(10)]
            + [(t, BIDS, ADD, i, mid - 0.25 * i, i + 1) for i in range(10)])


def oracle(events, sec_of):
    """Follow the positions by the book (an independent, plain version): {second: (bids, asks)} at the end of each second."""
    lists = {ASKS: [], BIDS: []}
    out, cur = {}, None
    for ts, m, o, pos, p, v in events:
        s = sec_of(ts)
        if cur is not None and s != cur:
            out[cur] = ([tuple(x) for x in lists[BIDS][:10]], [tuple(x) for x in lists[ASKS][:10]])
        cur = s
        L = lists[m]
        if o == ADD:
            L.insert(pos, (p, v))
        elif o == UPD:
            L[pos] = (p, v)
        else:
            del L[pos]
    out[cur] = ([tuple(x) for x in lists[BIDS][:10]], [tuple(x) for x in lists[ASKS][:10]])
    return out


def row_book(r):
    """A rows entry -> ([bids (price, size)], [asks]) in prices."""
    return ([(r[1 + k] / 100, r[21 + k]) for k in range(10) if r[1 + k]], [(r[11 + k] / 100, r[31 + k]) for k in range(10) if r[11 + k]])


@pytest.fixture
def book_root(root, tmp_path, monkeypatch):
    from server import l2
    monkeypatch.setattr(l2, "DATA_DIR", tmp_path / "data")
    return root


def scripted(day="2026-03-10"):
    t = lambda hms, ms=0: ns(day, hms, ms)
    ev = snapshot_events(day, "14:00:00")
    ev += [(t("14:00:01"), BIDS, UPD, 0, 100.0, 50)]                                   # update
    ev += [(t("14:00:02"), BIDS, ADD, 1, 99.9, 7), (t("14:00:02", 5), BIDS, REM, 10, 97.75, 10)]  # insert shifts down, the 11th goes
    ev += [(t("14:00:03"), ASKS, REM, 0, 100.25, 0), (t("14:00:03", 9), ASKS, ADD, 9, 102.75, 4),  # remove shifts up, new tail
           (t("14:00:03", 20), ASKS, UPD, 0, 100.5, 99)]
    return ev


def test_book_follows_the_positions_second_by_second(book_root):
    from server import l2
    ev = scripted()
    path = write_l2(book_root, "2026-03-10", ev)
    rows, facts = l2.build_rows(path, "2026-03-10", 2)
    want = oracle(ev, lambda ts: ts // 1_000_000_000)
    by_sec = {r[0]: r for r in rows}
    for sec, (b, a) in want.items():
        assert row_book(by_sec[sec]) == (b, a), sec
    # hand-checked: after second 2 the bids are 100.0 (50), 99.9 (7), then the old levels pushed down; the old 10th is gone
    b = row_book(by_sec[ns("2026-03-10", "14:00:02") // 10**9])[0]
    assert b[:3] == [(100.0, 50), (99.9, 7), (99.75, 2)] and len(b) == 10 and b[-1] == (98.0, 9)
    assert facts["rows"] == len(rows)


def test_a_row_only_when_the_book_changed_and_not_known_after_a_silence(book_root):
    from server import l2
    d = "2026-03-10"
    ev = snapshot_events(d, "14:00:00")
    ev += [(ns(d, "14:00:05"), BIDS, UPD, 0, 100.0, 1)]                  # same size as before: no change, no row
    ev += [(ns(d, "14:10:00"), ASKS, UPD, 0, 100.25, 9)]                 # ten minutes later: the book was not known in between
    path = write_l2(book_root, d, ev)
    rows, _ = l2.build_rows(path, d, 2)
    secs = [r[0] - ns(d, "14:00:00") // 10**9 for r in rows]
    # (the update of 14:00:05 changes nothing: no row; but it is a message: the silence counts from it, so zeros at 5 + 60 s)
    assert secs == [0, 5 + 60, 600, 600 + 60]
    zero = rows[1]
    assert not any(zero[1:]) and rows[3][1:] == zero[1:]
    assert row_book(rows[2])[1][0] == (100.25, 9)


def test_untagged_depth_files_are_eastern_time(book_root):
    from server import l2
    d = "2026-03-10"  # 10:00 stamped as UTC is 10:00 Eastern = 14:00Z (EDT)
    path = write_l2(book_root, d, snapshot_events(d, "10:00:00"), tagged_utc=False)
    rows, _ = l2.build_rows(path, d, 2)
    assert rows[0][0] == ns(d, "14:00:00") // 10**9


def decode_book(data: bytes):
    from array import array
    h = array("i"); h.frombytes(data[:16])
    n = h[0]
    cols = array("i"); cols.frombytes(data[16:])
    ts = list(cols[:n]); rest = cols[n:]
    take = lambda k: [list(rest[(k * n + i) * 10:(k * n + i + 1) * 10]) for i in range(n)]
    return n, h[1], ts, take(0), take(1), take(2), take(3)


def test_feed_stitches_two_files_and_carries_the_row_in_force(book_root):
    from server import l2
    # Eastern day 03-09 ends at 04:00Z on 03-10 (EDT); the file of 03-10 starts then. A UTC day = both.
    a, b = "2026-03-09", "2026-03-10"
    write_l2(book_root, a, snapshot_events(b, "03:50:00", 99.0))               # the book at 03:50:00Z on the 10th
    write_l2(book_root, b, snapshot_events(b, "04:00:00", 100.0))              # a fresh snapshot at 04:00:00Z
    with pytest.raises(FileNotFoundError):                                     # not built yet
        l2.feed_bytes(SYM, 2, 0, ns(b, "00:00:00") // 10**9, ns(b, "00:00:00") // 10**9 + 86400)
    l2.ensure_day(SYM, b)
    assert l2.day_ready(SYM, b)
    t0 = ns(b, "03:55:00") // 10**9
    n, tag, ts, bp, ap, bq, aq = decode_book(l2.feed_bytes(SYM, 2, 0, t0, t0 + 3600))
    # rows: the zero row of 03:51:00 (the 03:50 book went silent: it is the one in force at 03:55, so it is carried in), the
    # 04:00:00 snapshot, and the zero row 60 s after it
    h = lambda hms: ns(b, hms) // 10**9
    assert ts == [h("03:51:00"), h("04:00:00"), h("04:01:00")]
    assert not any(bp[0]) and not any(ap[0]) and bp[1][0] == 10000 and ap[1][0] == 10025 and bq[1][:3] == [1, 2, 3] and aq[1][0] == 1
    assert not any(bp[2])
    # the same in other units: prices in 3 decimals
    n3, tag3, *_rest = decode_book(l2.feed_bytes(SYM, 3, 0, t0, t0 + 3600))
    assert _rest[1][1][0] == 100000 and tag3 != tag


def test_empty_depth_file_and_rebuild_when_the_source_changes(book_root):
    from server import l2
    d = "2026-03-10"
    path = write_l2(book_root, d, [])
    l2.ensure_day(SYM, d)
    rows_path, meta_path = l2._paths(SYM, d)
    assert pl.read_parquet(rows_path).height == 0 and l2.day_ready(SYM, d)
    t0 = ns(d, "00:00:00") // 10**9
    assert decode_book(l2.feed_bytes(SYM, 2, 0, t0, t0 + 3600))[0] == 0
    write_l2(book_root, d, snapshot_events(d, "14:00:00"))                      # the file is replaced
    assert not l2.day_ready(SYM, d)
    l2.ensure_day(SYM, d)
    assert pl.read_parquet(rows_path).height == 2  # the snapshot and the "not known" row after it


def test_a_files_closing_row_does_not_reach_into_the_next_file(book_root):
    from server import l2
    a, b = "2026-03-09", "2026-03-10"
    write_l2(book_root, a, snapshot_events(b, "03:59:59", 99.0))   # the last second of this file: its closing row would be 04:00:59
    write_l2(book_root, b, snapshot_events(b, "04:00:00", 100.0))  # the next one starts right away
    l2.ensure_day(SYM, b)
    t0 = ns(b, "04:00:30") // 10**9
    n, tag, ts, bp, ap, bq, aq = decode_book(l2.feed_bytes(SYM, 2, 0, t0, t0 + 3600))
    assert ts[0] == ns(b, "04:00:00") // 10**9 and bp[0][0] == 10000   # the book in force at 04:00:30 is the new file's, not zeros
    assert all(any(r) for r in bp[:1])
