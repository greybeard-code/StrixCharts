"""Local trade files -> day store. Usage: python -m tests.local_data_test [a real Databento trades file]

Runs in a temporary data folder (ORDERFLOW_DATA_DIR), never in the app's own data.
"""
import gzip
import os
import shutil
import sys
import tempfile
from datetime import date
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="strix-local-test-"))
os.environ["ORDERFLOW_DATA_DIR"] = str(TMP / "data")

import polars as pl  # noqa: E402

from server import archive, bars, local, store  # noqa: E402

fails = 0


def check(what: str, ok: bool, detail: str = ""):
    global fails
    fails += not ok
    print(("  ok   " if ok else "  FAIL ") + what + (f"  ({detail})" if detail else ""))


def write(folder: Path, name: str, text: str):
    folder.mkdir(parents=True, exist_ok=True)
    if name.endswith(".gz"):
        with gzip.open(folder / name, "wt", encoding="utf-8", newline="") as f:
            f.write(text)
    else:
        (folder / name).write_text(text, encoding="utf-8", newline="")


def add(name: str, folder: Path, tick: float, tz: str = "UTC", pv: float = 1):
    local.save_symbol(local.check_settings(name, str(folder), tick, pv, tz))


def quiet(msg, frac):
    pass


def main(real: str | None):
    # ---- generic CSV: ISO times with Z, buy/sell words, a file that crosses UTC midnight
    g = TMP / "generic"
    write(g, "my trades.csv",
          "timestamp,price,size,side\n"
          "2025-03-03T23:59:58.100Z,100.25,2,buy\n"
          "2025-03-03T23:59:59.900Z,100.50,1,SELL\n"
          "2025-03-04T00:00:00.000Z,100.75,3,b\n"
          "2025-03-04T00:00:01.500Z,100.50,4,s\n"
          "2025-03-04T00:00:01.500Z,100.25,1,s\n")
    add("GEN", g, 0.25)
    have, changed = archive.ensure_local("GEN", ["2025-03-02", "2025-03-03", "2025-03-04"], quiet)
    check("generic: days found from the timestamps", have == ["2025-03-03", "2025-03-04"], str(have))
    m3, m4 = store.read_meta("GEN", "2025-03-03"), store.read_meta("GEN", "2025-03-04")
    check("generic: trades split at UTC midnight", (m3["trades"], m4["trades"]) == (2, 3))
    check("generic: buy/sell volume", (m3["buy_units"], m3["sell_units"], m4["buy_units"], m4["sell_units"]) == (2, 1, 3, 5))
    check("generic: two fills in one ms on one side = one order", m4["orders"] == 2)
    c = bars.candles("GEN", date(2025, 3, 2), date(2025, 3, 4), 60)
    check("generic: candles over a range with an empty day", len(c["t"]) == 2 and c["c"] == [100.5, 100.25], str(c["c"]))
    _, changed = archive.ensure_local("GEN", ["2025-03-03", "2025-03-04"], quiet)
    check("generic: nothing rebuilt when the files did not change", changed is False)
    try:
        archive.ensure_local("GEN", ["2025-03-08", "2025-03-09"], quiet)
        check("generic: a range without data is refused", False)
    except archive.ArchiveError as e:
        check("generic: a range without data is refused", "No GEN trades" in str(e), str(e))

    # ---- epoch times (ms and ns), is_buyer_maker, gz, several files for one day, a changed file
    e = TMP / "epoch"
    t0 = 1741046400000  # 2025-03-04 00:00:00 UTC
    write(e, "a-2025-03-04.csv.gz", f"time,price,qty,is_buyer_maker\n{t0 + 1000},50.1,0.5,true\n{t0 + 2000},50.2,0.25,false\n")
    write(e, "b-2025-03-04.csv", f"ts,price,volume,aggressor\n{(t0 + 3000) * 1_000_000},50.3,1.5,Bid\n")
    add("EPO", e, 0.1)
    have, _ = archive.ensure_local("EPO", ["2025-03-04"], quiet)
    m = store.read_meta("EPO", "2025-03-04")
    check("epoch: ms and ns files joined into one day", have == ["2025-03-04"] and m["trades"] == 3, str(m.get("trades")))
    check("epoch: decimals and sides", (m["qty_decimals"], m["buy_units"], m["sell_units"]) == (2, 175, 50))
    check("epoch: time order across files", (m["first_ts_ms"], m["last_ts_ms"]) == (t0 + 1000, t0 + 3000))
    write(e, "b-2025-03-04.csv", f"ts,price,volume,aggressor\n{(t0 + 3000) * 1_000_000},50.3,1.5,Bid\n{(t0 + 4000) * 1_000_000},50.4,2,ask\n")
    _, changed = archive.ensure_local("EPO", ["2025-03-04"], quiet)
    check("epoch: a changed file rebuilds its day", changed and store.read_meta("EPO", "2025-03-04")["trades"] == 4)

    # ---- times without a zone, in the symbol's time zone; an unknown side is skipped
    z = TMP / "zone"
    write(z, "x.csv", "datetime,price,size,side\n2025-06-02 09:30:00.250,10,1,B\n2025-06-02 09:30:01,10.5,1,N\n2025-06-02 09:30:02,11,2,A\n")
    add("ZON", z, 0.5, "America/New_York")
    archive.ensure_local("ZON", ["2025-06-02"], quiet)
    m = store.read_meta("ZON", "2025-06-02")
    check("zone: 09:30 New York = 13:30 UTC", m["first_ts_ms"] == 1748871000250, str(m["first_ts_ms"]))
    check("zone: the row without a side is skipped and counted", m["trades"] == 2 and m["skipped_rows"] == 1)

    # ---- Databento layout with two contracts in a day: the most traded one is kept
    d = TMP / "dbn"
    head = "ts_recv,ts_event,rtype,publisher_id,instrument_id,action,side,depth,price,size,flags,ts_in_delta,sequence,symbol\n"
    row = lambda s, inst, side, px, q: f"2025-06-02T13:30:0{s}.1Z,2025-06-02T13:30:0{s}.000109621Z,0,1,{inst},T,{side},0,{px},{q},0,1,1,NQ.v.0\n"  # noqa: E731
    write(d, "NQ_trades_2025-06-02.csv.gz", head + row(0, 1, "B", "21287.750000000", 2) + row(1, 1, "A", "21287.500000000", 1)
          + row(2, 2, "B", "21500.000000000", 9) + row(3, 1, "A", "21287.250000000", 3))
    add("DBN", d, 0.25, pv=20)
    archive.ensure_local("DBN", ["2025-06-02"], quiet)
    m = store.read_meta("DBN", "2025-06-02")
    check("databento: B = buyer aggressor, A = seller aggressor", (m["buy_units"], m["sell_units"]) == (2, 4))
    check("databento: the other contract's trades are left out", m["trades"] == 3 and m["dropped_other_contracts"] == 1)
    p = local.preview(str(d), "UTC")
    check("preview: layout, tick guess", p["format"] == "databento" and p["tick_guess"] == 0.25, str(p["tick_guess"]))

    # ---- bad input says what is wrong
    b = TMP / "bad"
    write(b, "noside.csv", "timestamp,price,size\n2025-03-03T00:00:00Z,1,1\n")
    try:
        local.preview(str(b), "UTC")
        check("bad: a file without a side column is refused", False)
    except local.LocalError as err:
        check("bad: a file without a side column is refused", "aggressor" in str(err), str(err)[:90])
    for name, why in (("btcusdt", "Binance"), ("a b", "letters"), ("", "letters")):
        try:
            local.check_settings(name, str(g), 0.25, 1, "UTC")
            check(f"bad: name {name!r} refused", False)
        except local.LocalError as err:
            check(f"bad: name {name!r} refused", why in str(err))
    try:
        local.check_settings("OK", str(g), 0.25, 1, "Mars/Phobos")
        check("bad: unknown time zone refused", False)
    except local.LocalError:
        check("bad: unknown time zone refused", True)

    # ---- removing a symbol leaves the source files alone
    local.remove_symbol("GEN")
    check("remove: symbol gone, files still there", not local.is_local("GEN") and (g / "my trades.csv").exists())

    # ---- a real Databento file: the built day equals the CSV
    if real:
        src = Path(real)
        r = TMP / "real"
        r.mkdir()
        shutil.copy(src, r / src.name)
        add("REAL", r, 0.25, pv=20)
        day = local.name_day(src).isoformat()
        archive.ensure_local("REAL", [day], quiet)
        m = store.read_meta("REAL", day)
        raw = pl.read_csv(src, columns=["side", "size"])
        n, buy, sell = raw.height, raw.filter(pl.col("side") == "B")["size"].sum(), raw.filter(pl.col("side") == "A")["size"].sum()
        check(f"real {src.name}: trade count equals the CSV", m["trades"] == n, f"{m['trades']:,} trades")
        check("real: buy and sell volume equal the CSV", (m["buy_units"], m["sell_units"]) == (buy, sell), f"{buy:,} / {sell:,}")
        c = bars.candles("REAL", date.fromisoformat(day), date.fromisoformat(day), 60)
        check("real: 1-minute candles", len(c["t"]) >= 149 and sum(c["v"]) == buy + sell, f"{len(c['t'])} candles")
        big = bars.big_trades("REAL", date.fromisoformat(day), date.fromisoformat(day))
        fp = bars.footprint("REAL", date.fromisoformat(day), date.fromisoformat(day), 300, 1.0, c["t"][0], c["t"][0] + 3600)
        check("real: big trades and footprint", len(big["t"]) > 10 and len(fp["t"]) == 12, f"{len(big['t'])} big orders")

    print("FAILED" if fails else "all passed")
    return 1 if fails else 0


if __name__ == "__main__":
    try:
        code = main(sys.argv[1] if len(sys.argv) > 1 else None)
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
    sys.exit(code)
