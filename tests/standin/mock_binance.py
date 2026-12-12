"""A stand-in for Binance (REST, websocket, archive) that replays stored trades on a controllable clock (tests only;
needs numpy).

python mock_binance.py zip <path.zip> <shift_hours> <start_iso> [port]
python mock_binance.py raw <raw.bin> 0 <start_iso> [port]
Control: POST /ctl/outage?secs=  /ctl/release?day=  /ctl/block?on=  /ctl/clock?speed=&stop_at=   GET /ctl/stats
speed=0 means: send trades as fast as the connection takes them (the clock follows the newest trade sent).
"""
import asyncio
import hashlib
import io
import json
import sys
import time
import zipfile
from datetime import datetime, timezone

import numpy as np
import polars as pl
import uvicorn
from fastapi import FastAPI, Request, WebSocket
from fastapi.responses import JSONResponse, PlainTextResponse, Response

DP, DQ, SYM = 1, 3, "BTCUSDT"
LIMIT = int(__import__("os").environ.get("MOCK_LIMIT", 2400 * 50))


def iso_ms(s):
    return int(datetime.fromisoformat(s).replace(tzinfo=timezone.utc).timestamp() * 1000)


mode = sys.argv[1]
if mode == "zip":
    with zipfile.ZipFile(sys.argv[2]) as z:
        raw = z.read(next(n for n in z.namelist() if n.endswith(".csv")))
    df = pl.read_csv(io.BytesIO(raw), schema_overrides={"price": pl.Utf8, "quantity": pl.Utf8})
    shift = int(float(sys.argv[3]) * 3600_000)
    ID = df["agg_trade_id"].to_numpy().astype(np.int64)
    T = df["transact_time"].to_numpy().astype(np.int64) + shift
    P = (df["price"].cast(pl.Float64) * 10**DP).round().cast(pl.Int64).to_numpy()
    Q = (df["quantity"].cast(pl.Float64) * 10**DQ).round().cast(pl.Int64).to_numpy()
    M = (df["is_buyer_maker"].cast(pl.Utf8).str.to_lowercase() == "true").to_numpy()
else:
    b = open(sys.argv[2], "rb").read()
    n = len(b) // 17
    T = np.frombuffer(b, np.float64, n, 0).astype(np.int64)
    P = np.frombuffer(b, np.int32, n, n * 8).astype(np.int64)
    Q = np.frombuffer(b, np.int32, n, n * 12).astype(np.int64)
    M = np.frombuffer(b, np.uint8, n, n * 16).astype(bool)
    ID = np.arange(n, dtype=np.int64) + 6_000_000_000
order = np.argsort(ID, kind="stable")
ID, T, P, Q, M = ID[order], T[order], P[order], Q[order], M[order]
assert (np.diff(T) >= 0).all(), "trade times must not go back"
print(f"{len(ID):,} trades {datetime.fromtimestamp(T[0] / 1000, timezone.utc)} .. "
      f"{datetime.fromtimestamp(T[-1] / 1000, timezone.utc)}", flush=True)


def fmt(v, d):
    return f"{v / 10**d:.{d}f}"


class Clock:
    def __init__(self, start_ms):
        self.wall, self.mock, self.speed, self.stop_at = time.time(), start_ms, 1.0, None
        self.max_sent = start_ms

    def now(self):
        t = self.max_sent if self.speed == 0 else self.mock + (time.time() - self.wall) * 1000 * self.speed
        return int(min(t, self.stop_at) if self.stop_at else t)

    def set(self, speed, stop_at):
        self.mock, self.wall = self.now(), time.time()
        self.max_sent = self.mock
        self.speed, self.stop_at = speed, stop_at


clock = Clock(iso_ms(sys.argv[4]))
outage_until = 0.0
blocked = False
released: dict[str, tuple[bytes, str]] = {}
weights: dict[int, int] = {}
socks: set = set()
stats = {"rest": 0, "ws_connects": 0, "ws_sent": 0, "max_weight_minute": 0, "over_limit": 0, "during_pause": 0, "failed": 0}
others = 0                 # weight other programs on the same connection use each minute
inject_429 = None          # (after n more requests, retry-after s)
pause_until = 0.0          # a 429 was sent: requests before this time count as violations
fail = None                # (after n more requests, fail for s seconds)
fail_until = 0.0
app = FastAPI()


def visible_end():
    return int(np.searchsorted(T, clock.now(), side="right"))


def guard(weight):
    global inject_429, pause_until, fail, fail_until
    if blocked:
        return JSONResponse({"code": 0, "msg": "Service unavailable from a restricted location"}, status_code=451)
    if time.time() < outage_until:
        return JSONResponse({"msg": "outage"}, status_code=503)
    if time.time() < pause_until:
        stats["during_pause"] += 1
    if fail is not None:
        n, secs = fail
        fail = (n - 1, secs) if n > 0 else None
        if n <= 0:
            fail_until = time.time() + secs
    if time.time() < fail_until:
        stats["failed"] += 1
        return JSONResponse({"msg": "internal error"}, status_code=500)
    m = int(clock_minute())
    weights.setdefault(m, others)
    weights[m] += weight
    stats["max_weight_minute"] = max(stats["max_weight_minute"], weights[m])
    stats["rest"] += 1
    if inject_429 is not None:
        n, secs = inject_429
        inject_429 = (n - 1, secs) if n > 0 else None
        if n <= 0:
            pause_until = time.time() + secs
            return JSONResponse({"code": -1003, "msg": "Too many requests"}, status_code=429, headers={**hdr(), "Retry-After": str(secs)})
    if weights[m] > LIMIT:  # like Binance: over the limit is 429
        stats["over_limit"] += 1
        return JSONResponse({"code": -1003, "msg": "Too many requests"}, status_code=429, headers={**hdr(), "Retry-After": "5"})
    return None


def clock_minute():
    """Binance counts per minute of its own clock."""
    return clock.now() // 60000 if clock.speed == 1 else time.time() // 60


def hdr():
    return {"x-mbx-used-weight-1m": str(weights.get(int(clock_minute()), others))}


@app.get("/fapi/v1/time")
def t_time():
    return guard(1) or JSONResponse({"serverTime": clock.now()}, headers=hdr())


@app.get("/fapi/v1/exchangeInfo")
def t_info():
    return guard(1) or JSONResponse({
        "rateLimits": [{"rateLimitType": "REQUEST_WEIGHT", "interval": "MINUTE", "intervalNum": 1, "limit": LIMIT}],
        "symbols": [{"symbol": SYM, "filters": [{"filterType": "PRICE_FILTER", "tickSize": "0.10"},
                                                {"filterType": "LOT_SIZE", "stepSize": "0.001"}]}]}, headers=hdr())


def row(i):
    return {"a": int(ID[i]), "p": fmt(P[i], DP), "q": fmt(Q[i], DQ), "nq": fmt(Q[i], DQ), "f": 0, "l": 0,
            "T": int(T[i]), "m": bool(M[i])}


@app.get("/fapi/v1/aggTrades")
def t_agg(symbol: str, limit: int = 500, fromId: int | None = None, startTime: int | None = None, endTime: int | None = None):
    g = guard(20)
    if g:
        return g
    end = visible_end()
    if fromId is not None:
        i = int(np.searchsorted(ID, fromId))
    else:
        i = int(np.searchsorted(T, startTime))
        if endTime is not None:
            end = min(end, int(np.searchsorted(T, endTime, side="right")))
    return JSONResponse([row(k) for k in range(i, min(end, i + limit))], headers=hdr())


@app.get("/fapi/v1/klines")
def t_klines(symbol: str, interval: str, startTime: int, endTime: int, limit: int = 500):
    g = guard(10)
    if g:
        return g
    out = []
    m = startTime // 60000 * 60000
    vend = visible_end()
    while m <= endTime and len(out) < limit:
        a, b = int(np.searchsorted(T, m)), min(vend, int(np.searchsorted(T, m + 60000)))
        if a < b:
            p, q, s = P[a:b], Q[a:b], M[a:b]
            qv = float((p * q).sum()) / 10**(DP + DQ)
            bq = q[~s]
            out.append([m, fmt(p[0], DP), fmt(p.max(), DP), fmt(p.min(), DP), fmt(p[-1], DP), fmt(q.sum(), DQ), m + 59999,
                        f"{qv:.8f}", int(b - a), fmt(bq.sum(), DQ), f"{float((p[~s] * bq).sum()) / 10**(DP + DQ):.8f}", "0"])
        elif a >= vend:
            break
        m += 60000
    return JSONResponse(out, headers=hdr())


@app.websocket("/market/ws/{stream}")
async def t_ws(ws: WebSocket, stream: str):
    await ws.accept()
    if time.time() < outage_until or blocked:
        await ws.close(1011)
        return
    stats["ws_connects"] += 1
    socks.add(ws)
    i = visible_end()
    try:
        while True:
            if time.time() < outage_until:
                await ws.close(1011)
                return
            if clock.speed == 0:  # as fast as it goes
                lim = len(T) if not clock.stop_at else int(np.searchsorted(T, clock.stop_at, side="left"))
                k = min(lim, i + 500)
                if k <= i:
                    await asyncio.sleep(0.05)
                    continue
            else:
                k = visible_end()
            for j in range(i, k):
                x = row(j)
                x.update(e="aggTrade", E=int(T[j]) + 3, s=SYM)
                await ws.send_text(json.dumps(x))
            stats["ws_sent"] += max(0, k - i)
            if k > i and clock.speed == 0:
                clock.max_sent = max(clock.max_sent, int(T[k - 1]))
            i = max(i, k)
            await asyncio.sleep(0 if clock.speed == 0 else 0.01)
    except Exception:
        pass
    finally:
        socks.discard(ws)


@app.api_route("/archive/{sym}/{name}", methods=["GET", "HEAD"])
def t_archive(sym: str, name: str, request: Request):
    day = name.split("-aggTrades-")[1][:10]
    if day not in released:
        return PlainTextResponse("not found", status_code=404)
    data, sha = released[day]
    if name.endswith(".CHECKSUM"):
        return PlainTextResponse(f"{sha}  {sym}-aggTrades-{day}.zip\n")
    return Response(data if request.method == "GET" else b"", media_type="application/zip",
                    headers={"Content-Length": str(len(data))})


@app.post("/ctl/release")
def c_release(day: str, odd: int = 0):
    """odd=1: one trade of the archive gets a price with one more decimal (Binance's archives do contain such prints)."""
    d0 = iso_ms(day)
    a, b = int(np.searchsorted(T, d0)), int(np.searchsorted(T, d0 + 86400_000))
    prices = [fmt(v, DP) for v in P[a:b]]
    if odd and prices:
        prices[len(prices) // 2] += "3"
    csv = pl.DataFrame({"agg_trade_id": ID[a:b], "price": prices, "quantity": [fmt(v, DQ) for v in Q[a:b]],
                        "first_trade_id": ID[a:b], "last_trade_id": ID[a:b], "transact_time": T[a:b],
                        "is_buyer_maker": ["true" if v else "false" for v in M[a:b]]}).write_csv()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(f"{SYM}-aggTrades-{day}.csv", csv)
    released[day] = (buf.getvalue(), hashlib.sha256(buf.getvalue()).hexdigest())
    return {"day": day, "trades": b - a}


@app.post("/ctl/outage")
async def c_outage(secs: float):
    global outage_until
    outage_until = time.time() + secs
    for w in list(socks):
        try:
            await w.close(1011)
        except Exception:
            pass
    return {"until": outage_until}


@app.get("/ctl/trades")
def c_trades(start: int, end: int):
    """The tests' own reference: every trade with time in [start, end) ms (not counted against the limit)."""
    a, b = int(np.searchsorted(T, start)), int(np.searchsorted(T, end))
    b = min(b, visible_end())
    return {"T": T[a:b].tolist(), "p": P[a:b].tolist(), "q": Q[a:b].tolist(), "m": M[a:b].tolist(), "dp": DP, "dq": DQ}


@app.post("/ctl/others")
def c_others(weight: int):
    global others
    others = weight
    return {"others": others}


@app.post("/ctl/limit")
def c_limit(limit: int):
    global LIMIT
    LIMIT = limit
    return {"limit": LIMIT}


@app.post("/ctl/429")
def c_429(after: int, secs: int):
    global inject_429
    inject_429 = (after, secs)
    return {"after": after, "secs": secs}


@app.post("/ctl/fail")
def c_fail(after: int, secs: float):
    global fail
    fail = (after, secs)
    return {"after": after, "secs": secs}


@app.post("/ctl/block")
def c_block(on: int):
    global blocked
    blocked = bool(on)
    return {"blocked": blocked}


@app.post("/ctl/clock")
def c_clock(speed: float, stop_at: str | None = None):
    clock.set(speed, iso_ms(stop_at) if stop_at else None)
    return {"now": clock.now()}


@app.get("/ctl/stats")
def c_stats():
    return {**stats, "now": clock.now(), "now_iso": datetime.fromtimestamp(clock.now() / 1000, timezone.utc).isoformat(),
            "socks": len(socks), "weights": {str(k): v for k, v in list(weights.items())[-5:]}}


uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[5]) if len(sys.argv) > 5 else 8790, log_level="warning")
