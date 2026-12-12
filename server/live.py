"""Live mode. The local server is the hub between Binance and the browser.

- One LiveService per symbol, started when a browser asks and stopped 10 minutes after the last one leaves.
- Trades stream in from Binance's websocket (aggregated trades, each with a running id).
- The gap between the newest archive and the stream is filled from the REST API, newest first, using at most
  80% of the request weight Binance allows per minute. Unfilled time is covered by 1-minute candles in the browser.
- After a disconnect it reconnects by itself and fetches the missing trades by id: none missing, none twice.
- Everything fetched is saved per hour in data/live/<SYMBOL>/<DAY>/, so a restart only fetches what is missing.
- When the archive of a day appears, the day is switched over to it and its live files are deleted.

Times are milliseconds (Binance's clock) unless a name ends in _s.
"""
from __future__ import annotations

import asyncio
import json
import math
import shutil
import ssl
import statistics
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

import httpx
import polars as pl
import truststore
import websockets

from . import archive, store
from .book import DepthBook
from .config import (
    ARCHIVE_BASE, BINANCE_REST, BINANCE_WS, LIVE_ARCHIVE_CHECK_S, LIVE_CLOCK_SYNC_S, LIVE_DIR,
    LIVE_FILL_SHARE, LIVE_TRADES_DAYS, LIVE_WEIGHT_SHARE,
)

MIN, HOUR, DAY = 60_000, 3_600_000, 86_400_000
IDLE_STOP_S = 600          # stop a symbol's stream this long after the last browser left
MEMORY_KEEP = 15 * MIN     # trades kept in memory for browsers that (re)connect
HOLD_MS = 300              # the last millisecond's trades wait this long for more fills of the same order
BATCH_S = 0.02             # trades go to the browsers at most this often (a fast market would flood them otherwise)


def iso_day(t: int) -> str:
    return datetime.fromtimestamp(t / 1000, timezone.utc).date().isoformat()


def day_start(t: int) -> int:
    return t // DAY * DAY


class Partial(Exception):
    """A fetch failed after some pages: `rows` holds what arrived (in id order), `cause` the failure."""

    def __init__(self, rows: list[dict], cause: Exception):
        super().__init__(str(cause))
        self.rows, self.cause = rows, cause


class Blocked(Exception):
    """Binance refuses access from this location (HTTP 451) or has banned the IP for a while (418)."""


BLOCKED_TEXT = ("Binance does not allow access to its futures market data from your location "
                "(it answered \"{code}\"). Live mode needs a connection Binance accepts; history and replay still work.")


async def archive_out(symbol: str, day: str) -> bool:
    """Is the archive of this day on data.binance.vision yet?"""
    try:
        async with httpx.AsyncClient(verify=truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT), timeout=20) as c:
            r = await c.head(f"{ARCHIVE_BASE}/{symbol}/{symbol}-aggTrades-{day}.zip.CHECKSUM")
        return r.status_code == 200
    except httpx.HTTPError:
        return False


# ------------------------------------------------------------------ Binance REST
class Limiter:
    """Binance's request weight limit, shared by every symbol: Binance counts per clock minute for the whole internet
    connection (other programs on it too) and sends its count with every answer (x-mbx-used-weight-1m).

    A request is sent only if that count plus its weight stays within its share of the limit: 95% for what the chart
    is waiting for (starting a symbol, the clock, 1-minute candles, missed trades), 90% for background filling, so
    those never queue behind filling. Nobody waits for the next minute while holding the lock. "Too many requests"
    (429) stops every request for as long as Binance asks.
    """

    def __init__(self):
        self.limit = 2400                # weight per minute, updated from exchangeInfo
        self.lock = asyncio.Lock()       # one request at a time: Binance's count in each answer is then up to date
        self.used = 0                    # Binance's count of weight used in minute `used_minute` (all programs)
        self.used_minute = -1
        self.pause_until = 0.0           # monotonic time: no requests before (Binance said 429)
        self.pauses = 0

    def used_now(self, now_ms: int) -> int:
        return self.used if now_ms // 60_000 == self.used_minute else 0

    def paused_for(self) -> float:
        return max(0.0, self.pause_until - time.monotonic())

    def wait_for(self, weight: int, share: float, now_ms: int) -> float:
        """Seconds to wait before a request of this weight may go (0 = now)."""
        if self.paused_for() > 0:
            return self.paused_for()
        if self.used_now(now_ms) + weight > int(self.limit * share):
            return max(0.05, 60 - (now_ms / 1000) % 60 + 0.25)  # Binance's next minute
        return 0.0


LIMITER = Limiter()


class Binance:
    """REST access within Binance's request weight limit (see Limiter), plus Binance's clock."""

    def __init__(self):
        self.client = httpx.AsyncClient(
            base_url=BINANCE_REST, timeout=httpx.Timeout(20.0),
            verify=truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT), headers={"User-Agent": "orderflow-app"})
        self.offset = 0.0                # Binance clock minus this computer's clock (ms)
        self.blocked: str | None = None

    @property
    def limit(self) -> int:
        return LIMITER.limit

    @property
    def budget(self) -> int:
        return int(LIMITER.limit * LIVE_WEIGHT_SHARE)

    @property
    def pauses(self) -> int:
        return LIMITER.pauses

    def now(self) -> int:
        return int(time.time() * 1000 + self.offset)

    def used_now(self) -> int:
        """Weight used this minute as far as known (Binance's count from the last answer, if it is this minute's)."""
        return LIMITER.used_now(self.now())

    def paused_for(self) -> float:
        return LIMITER.paused_for()

    async def get(self, path: str, params: dict, weight: int, background: bool = False):
        lim, share = LIMITER, LIVE_FILL_SHARE if background else LIVE_WEIGHT_SHARE
        while True:
            if self.blocked:
                raise Blocked(self.blocked)
            wait = lim.wait_for(weight, share, self.now())
            if wait > 0:
                await asyncio.sleep(wait)
                continue
            async with lim.lock:
                if lim.wait_for(weight, share, self.now()) > 0:
                    continue  # someone else used it meanwhile: wait outside the lock
                r = await self.client.get(path, params=params)
                header = r.headers.get("x-mbx-used-weight-1m")
                lim.used = int(header) if header else lim.used_now(self.now()) + weight
                lim.used_minute = self.now() // 60_000
                if r.status_code == 429:  # too many requests: nothing at all until Binance says
                    lim.pauses += 1
                    lim.pause_until = time.monotonic() + max(1, int(r.headers.get("retry-after", "60") or 60))
                    continue
            break
        if r.status_code in (451, 403):
            self.blocked = BLOCKED_TEXT.format(code=f"{r.status_code} {r.reason_phrase}")
            raise Blocked(self.blocked)
        if r.status_code == 418:
            self.blocked = "Binance has blocked this connection for a while (too many requests). Live mode pauses."
            raise Blocked(self.blocked)
        r.raise_for_status()
        return r.json()

    async def sync_clock(self):
        best = None
        for _ in range(5):
            a = time.time() * 1000
            body = await self.get("/fapi/v1/time", {}, 1)
            b = time.time() * 1000
            if best is None or b - a < best[0]:
                best = (b - a, body["serverTime"] - (a + b) / 2)
        self.offset = best[1]

    async def symbol_info(self, symbol: str) -> tuple[int, int]:
        info = await self.get("/fapi/v1/exchangeInfo", {}, 1)
        for x in info.get("rateLimits", []):
            if x["rateLimitType"] == "REQUEST_WEIGHT" and x["interval"] == "MINUTE":
                LIMITER.limit = int(x["limit"]) // int(x.get("intervalNum", 1))
        for s in info["symbols"]:
            if s["symbol"] == symbol:
                f = {x["filterType"]: x for x in s["filters"]}
                dec = lambda v: max(0, -Decimal(v).normalize().as_tuple().exponent)  # noqa: E731
                return dec(f["PRICE_FILTER"]["tickSize"]), dec(f["LOT_SIZE"]["stepSize"])
        raise ValueError(f"{symbol} is not traded on Binance USDT-M futures")

    async def trades_between(self, t0: int, t1: int, stop_id: int | None = None, background: bool = False,
                             progress=None) -> list[dict]:
        """All aggregated trades with time in [t0, t1) (or, with stop_id, from t0 up to but not including that id).
        `progress(t)` hears how far (trade time) it got after each page."""
        rows = await self.get("/fapi/v1/aggTrades", {"symbol": self.symbol, "startTime": t0,
                                                    "endTime": min(t1, t0 + HOUR) - 1, "limit": 1000}, 20, background)
        out = []
        while rows:
            for x in rows:
                if x["T"] >= t1 or (stop_id is not None and x["a"] >= stop_id):
                    return out
                out.append(x)
            if len(rows) < 1000 and stop_id is None and t1 <= t0 + HOUR:
                return out  # the whole window fitted in this page
            if progress and out:
                progress(out[-1]["T"])
            try:
                rows = await self.get("/fapi/v1/aggTrades", {"symbol": self.symbol, "fromId": out[-1]["a"] + 1, "limit": 1000}, 20, background)
            except Blocked:
                raise
            except Exception as e:  # keep what arrived: the caller saves it and fetches only the rest
                raise Partial(out, e) from e
        return out

    async def trades_ids(self, first: int, stop: int) -> list[dict]:
        """Trades with id in [first, stop)."""
        out: list[dict] = []
        while first < stop:
            rows = await self.get("/fapi/v1/aggTrades", {"symbol": self.symbol, "fromId": first, "limit": 1000}, 20)
            if not rows:
                break
            for x in rows:
                if x["a"] >= stop:
                    return out
                out.append(x)
            first = out[-1]["a"] + 1
        return out

    async def minutes(self, t0: int, t1: int) -> list[list]:
        out: list[list] = []
        while t0 < t1:
            rows = await self.get("/fapi/v1/klines", {"symbol": self.symbol, "interval": "1m", "startTime": t0,
                                                      "endTime": t1 - 1, "limit": 1500}, 10)
            if not rows:
                break
            out += [r for r in rows if r[0] < t1]
            t0 = rows[-1][0] + MIN
        return out


# ------------------------------------------------------------------ trades in memory
@dataclass
class Trades:
    """Trades in exchange order, prices and quantities in whole units."""
    a: list[int] = field(default_factory=list)
    T: list[int] = field(default_factory=list)
    p: list[int] = field(default_factory=list)
    q: list[int] = field(default_factory=list)
    m: list[bool] = field(default_factory=list)

    def add(self, a, T, p, q, m):
        self.a.append(a); self.T.append(T); self.p.append(p); self.q.append(q); self.m.append(m)

    def __len__(self):
        return len(self.a)

    def frame(self, dp: int, dq: int) -> pl.DataFrame:
        return pl.DataFrame({"id": self.a, "ts": self.T, "pu": self.p, "qu": self.q, "m": self.m},
                            schema={"id": pl.Int64, "ts": pl.Int64, "pu": pl.Int64, "qu": pl.Int64, "m": pl.Boolean})


def units(v: str, d: int) -> int:
    x = Decimal(v).scaleb(d)
    if x != x.to_integral_value():
        raise ValueError(f"{v} has more than {d} decimals")
    return int(x)


def to_trades(rows: list[dict], dp: int, dq: int) -> Trades:
    t = Trades()
    for x in rows:
        t.add(x["a"], x["T"], units(x["p"], dp), units(x["q"], dq), bool(x["m"]))
    return t


def trade_frame(df: pl.DataFrame, dp: int, dq: int) -> pl.DataFrame:
    """Stored trades -> the columns store.trade_parts works on (exactly as an archive file would give them)."""
    return df.sort("id").select(ts="ts", price=pl.col("pu") / 10**dp, qty=pl.col("qu") / 10**dq, buyer_maker="m")


# ------------------------------------------------------------------ saved trades of days without an archive
class DayFiles:
    """data/live/<SYMBOL>/<DAY>/: <HH>.parquet trades + runs.json = which stretches of time are complete.

    A run is a stretch [t0, t1) of which every trade is saved; first/last are its trade ids (None if no trades).
    Runs that touch are merged, after checking that the ids continue without a gap.
    """

    def __init__(self, symbol: str, day: str, dp: int, dq: int):
        self.dir = LIVE_DIR / symbol / day
        self.day0 = int(datetime.fromisoformat(day).replace(tzinfo=timezone.utc).timestamp() * 1000)
        self.dp, self.dq = dp, dq
        self.lock = threading.Lock()
        self.runs: list[dict] = []
        f = self.dir / "runs.json"
        if f.exists():
            saved = json.loads(f.read_text())
            if saved.get("dp") == dp and saved.get("dq") == dq:
                self.runs = saved["runs"]
            else:  # saved in other units (Binance changed the tick size): never mix them, fetch again
                shutil.rmtree(self.dir, ignore_errors=True)

    def add(self, t: Trades, t0: int, t1: int):
        """Save trades covering exactly [t0, t1) (within this day)."""
        if t1 <= t0:
            return
        with self.lock:
            self.dir.mkdir(parents=True, exist_ok=True)
            df = t.frame(self.dp, self.dq).filter(pl.col("ts").is_between(t0, t1 - 1))
            for h in range((t0 - self.day0) // HOUR, (t1 - 1 - self.day0) // HOUR + 1):
                part = df.filter((pl.col("ts") - self.day0) // HOUR == h)
                if part.height == 0:
                    continue
                path = self.dir / f"{h:02d}.parquet"
                if path.exists():
                    part = pl.concat([pl.read_parquet(path), part]).unique("id", keep="first")
                tmp = path.with_suffix(".part")
                part.sort("id").write_parquet(tmp, compression="zstd")
                tmp.replace(path)
            ids = df["id"]
            run = {"t0": t0, "t1": t1, "first": int(ids.min()) if len(ids) else None, "last": int(ids.max()) if len(ids) else None}
            self.runs = merge_runs(self.runs + [run])
            tmp = self.dir / "runs.json.part"
            tmp.write_text(json.dumps({"dp": self.dp, "dq": self.dq, "runs": self.runs}))
            tmp.replace(self.dir / "runs.json")

    def covered(self) -> list[tuple[int, int]]:
        return [(r["t0"], r["t1"]) for r in self.runs]

    def read(self, t0: int, t1: int) -> pl.DataFrame:
        frames = []
        for h in range(max(0, (t0 - self.day0) // HOUR), min(23, (t1 - 1 - self.day0) // HOUR) + 1):
            path = self.dir / f"{h:02d}.parquet"
            if path.exists():
                frames.append(pl.scan_parquet(path).filter(pl.col("ts").is_between(t0, t1 - 1)))
        if not frames:
            return Trades().frame(self.dp, self.dq)
        return pl.concat(frames).collect()


def merge_runs(runs: list[dict]) -> list[dict]:
    """Sort and merge touching/overlapping runs; ids must continue across a join."""
    out: list[dict] = []
    for r in sorted(runs, key=lambda x: x["t0"]):
        if out and r["t0"] <= out[-1]["t1"]:
            prev = out[-1]
            if r["t0"] == prev["t1"] and prev["last"] is not None and r["first"] is not None and r["first"] != prev["last"] + 1:
                raise ValueError(f"trade ids jump from {prev['last']} to {r['first']} at {r['t0']}")
            prev["t1"] = max(prev["t1"], r["t1"])
            prev["first"] = r["first"] if prev["first"] is None else prev["first"] if r["first"] is None else min(prev["first"], r["first"])
            prev["last"] = r["last"] if prev["last"] is None else prev["last"] if r["last"] is None else max(prev["last"], r["last"])
        else:
            out.append(dict(r))
    return out


def subtract(span: tuple[int, int], covered: list[tuple[int, int]]) -> list[tuple[int, int]]:
    out, a = [], span[0]
    for c0, c1 in sorted(covered):
        if c1 <= a or c0 >= span[1]:
            continue
        if c0 > a:
            out.append((a, c0))
        a = max(a, c1)
    if a < span[1]:
        out.append((a, span[1]))
    return out


# ------------------------------------------------------------------ one symbol
class LiveService:
    def __init__(self, symbol: str):
        self.symbol = symbol
        self.api = Binance()
        self.api.symbol = symbol
        self.dp = self.dq = 0
        self.tasks: list[asyncio.Task] = []
        self.clients: set[asyncio.Queue] = set()
        self.last_client = time.monotonic()
        self.ready = asyncio.Event()
        self.error: str | None = None
        # the live run: trades from run_t0 on, all in memory (older ones are also saved to disk)
        self.run_t0 = 0
        self.mem = Trades()
        self.mem_lock = threading.Lock()
        self.saved_to = 0            # trades before this time are on disk
        self.sent_to = 0             # index into mem: trades handed to browsers
        self.held_since = 0.0
        self.published_at = 0.0
        self.connected = False
        self.disconnects = 0
        self.delays: deque[float] = deque(maxlen=300)
        self.last_trade_at = 0.0
        self.files: dict[str, DayFiles] = {}
        self.range_from = 0          # earliest day the browsers look at
        self.fill_hours: float | None = 4.0
        self.starting: asyncio.Task | None = None
        self.book = DepthBook(self)  # followed only while a browser shows the ladder
        self.need_from: int | None = None
        self.fill_pos = 0                # how far (trade time) the hour being fetched has got
        self.fill_samples: deque[tuple[float, int]] = deque()  # (monotonic time, market time filled): for the speed
        self.fill_samples_total = 0  # a replay needs every trade from here on (filled whatever fill_hours says)
        self.fill_task: tuple[int, int] | None = None
        self.fill_rate = 0.0         # seconds of market time filled per second
        self.archived: set[str] = set()
        self.notice = ""
        self.fill_notice = ""        # why filling is stuck, if it is

    # ---------------------------------------------------------------- lifecycle
    async def start(self):
        try:
            await self.api.sync_clock()
            self.dp, self.dq = await self.api.symbol_info(self.symbol)
        except Blocked as e:
            self.error = str(e)
            self.ready.set()
            return
        except Exception as e:  # network trouble
            self.error = f"Cannot reach Binance: {type(e).__name__}: {e}"
            self.ready.set()
            return
        self.tasks = [asyncio.create_task(c) for c in (self.stream(), self.fill_loop(), self.housekeeping())]

    def unit_pair(self, p: str, q: str) -> tuple[int, int]:
        return units(p, self.dp), units(q, self.dq)

    async def stop(self):
        await self.book.stop()
        for t in self.tasks:
            t.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        await asyncio.to_thread(self.save, True)
        await self.api.client.aclose()

    def day_files(self, day: str) -> DayFiles:
        f = self.files.get(day)
        if f is None:
            f = self.files[day] = DayFiles(self.symbol, day, self.dp, self.dq)
        return f

    def is_archived(self, day: str) -> bool:
        return day in self.archived or store.is_complete(self.symbol, day)

    # ---------------------------------------------------------------- websocket
    async def stream(self):
        url = f"{BINANCE_WS}/{self.symbol.lower()}@aggTrade"
        backoff = 1.0
        while True:
            pending: list[dict] = []
            try:
                async with websockets.connect(url, open_timeout=15, ping_interval=20, ping_timeout=20, max_queue=None) as ws:
                    first = json.loads(await asyncio.wait_for(ws.recv(), 30))
                    pending.append(first)
                    self._pending = pending
                    receiver = asyncio.create_task(self._receive(ws, pending))
                    try:
                        await self._join(first)          # head of a new run, or the hole after a disconnect
                        self.connected = True
                        self.ready.set()
                        backoff = 1.0
                        await receiver                   # returns when the connection ends
                    finally:
                        receiver.cancel()
            except asyncio.CancelledError:
                raise
            except websockets.InvalidStatus as e:
                code = e.response.status_code
                if code in (451, 403):
                    self.error = self.api.blocked = BLOCKED_TEXT.format(code=f"{code}")
                    self.ready.set()
                    return
                self.notice = f"Binance refused the connection ({code}); trying again"
            except Blocked as e:
                self.error = str(e)
                self.ready.set()
                return
            except Exception as e:
                self.notice = f"Connection to Binance lost ({type(e).__name__}); reconnecting"
            if self.connected:
                self.disconnects += 1
            self.connected = False
            await asyncio.sleep(backoff)
            backoff = min(30.0, backoff * 2)

    async def _receive(self, ws, pending: list[dict]):
        """Read messages; while a hole is being fetched they wait in `pending`, then they are taken in order."""
        async for msg in ws:
            x = json.loads(msg)
            if x.get("e") != "aggTrade":
                continue
            self.delays.append(time.time() * 1000 + self.api.offset - x["E"])
            if self._pending is not None:
                self._pending.append(x)
            else:
                self.take([x])

    async def _join(self, first: dict):
        with self.mem_lock:
            last = self.mem.a[-1] if len(self.mem) else None
        if last is None:
            # a new run: its first minute is completed from the REST API, so the run starts on a whole minute
            t0 = first["T"] // MIN * MIN
            head = await self.api.trades_between(t0, first["T"] + 1, stop_id=first["a"])
            with self.mem_lock:
                self.run_t0 = self.saved_to = t0
            self.take(head)
        elif first["a"] > last + 1:
            hole = await self.api.trades_ids(last + 1, first["a"])
            self.take(hole)
            if (hole[-1]["a"] if hole else last) != first["a"] - 1:
                raise RuntimeError("could not fetch every missing trade")
        pending, self._pending = self._pending, None
        self.take(pending)

    def take(self, rows: list[dict]):
        """Append trades in id order (anything already there is skipped)."""
        if not rows:
            return
        with self.mem_lock:
            last = self.mem.a[-1] if len(self.mem) else -1
            for x in rows:
                if x["a"] <= last:
                    continue
                if last >= 0 and x["a"] != last + 1:
                    raise RuntimeError(f"trade id {last + 1} is missing")
                self.mem.add(x["a"], x["T"], units(x["p"], self.dp), units(x["q"], self.dq), bool(x["m"]))
                last = x["a"]
            self.last_trade_at = time.monotonic()
        if time.monotonic() - self.published_at >= BATCH_S:
            self.publish()

    def publish(self, force: bool = False):
        """Hand new trades to the browsers. The last millisecond waits briefly: an order's fills share one."""
        with self.mem_lock:
            n = len(self.mem)
            if self.sent_to >= n:
                return
            k = n
            if not force:
                last = self.mem.T[-1]
                while k > self.sent_to and self.mem.T[k - 1] == last:
                    k -= 1
                if k == self.sent_to:
                    if not self.held_since:
                        self.held_since = time.monotonic()
                    if time.monotonic() - self.held_since < HOLD_MS / 1000:
                        return
                    k = n
            i0, self.sent_to, self.held_since, self.published_at = self.sent_to, k, 0.0, time.monotonic()
            msg = {"type": "trades", "dp": self.dp, "dq": self.dq, "a0": self.mem.a[i0], "T": self.mem.T[i0:k], "p": self.mem.p[i0:k],
                   "q": self.mem.q[i0:k], "m": "".join("1" if v else "0" for v in self.mem.m[i0:k]),
                   "now": self.mem.T[k - 1] + 1}
        self.broadcast(msg)

    def broadcast(self, msg: dict):
        for q in list(self.clients):
            if q.qsize() > 20000:  # a browser that stopped reading: drop it, it reconnects and catches up
                self.clients.discard(q)
                q.put_nowait(None)
            else:
                q.put_nowait(msg)

    def sent_upto(self) -> tuple[int, int | None]:
        """(time, id): every trade before `time` has been handed out, the last of them has id `id`."""
        with self.mem_lock:
            if self.sent_to == 0:
                return self.run_t0, None
            return self.mem.T[self.sent_to - 1] // 1000 * 1000, None

    def snapshot(self) -> tuple[int, int | None]:
        """A whole second up to which a browser loads saved data; trades after `last_id` follow on its socket."""
        with self.mem_lock:
            if not self.sent_to:
                return self.run_t0, None
            upto = self.mem.T[self.sent_to - 1] // 1000 * 1000
            k = self.sent_to
            while k > 0 and self.mem.T[k - 1] >= upto:
                k -= 1
            upto = max(upto, self.run_t0)
            return upto, (self.mem.a[k - 1] if k > 0 else None)

    def trades_after(self, after: int | None) -> dict | None:
        with self.mem_lock:
            if not len(self.mem):
                return None
            i = 0 if after is None else after - self.mem.a[0] + 1
            if i < 0:
                raise LookupError("those trades are no longer in memory")
            k = self.sent_to
            if i >= k:
                return None
            return {"type": "trades", "dp": self.dp, "dq": self.dq, "a0": self.mem.a[i], "T": self.mem.T[i:k], "p": self.mem.p[i:k], "q": self.mem.q[i:k],
                    "m": "".join("1" if v else "0" for v in self.mem.m[i:k]), "now": self.mem.T[k - 1] + 1}

    # ---------------------------------------------------------------- saving
    def save(self, all_of_it: bool = False):
        """Write finished minutes of the live run to disk; keep the last 15 minutes in memory too."""
        with self.mem_lock:
            if not len(self.mem):
                return
            upto = self.mem.T[-1] // MIN * MIN  # whole minutes only, also when stopping: the chart joins stretches on minutes
            if upto <= self.saved_to:
                return
            lo = self.saved_to
            sel = [i for i in range(len(self.mem)) if lo <= self.mem.T[i] < upto]
            part = Trades([self.mem.a[i] for i in sel], [self.mem.T[i] for i in sel], [self.mem.p[i] for i in sel],
                          [self.mem.q[i] for i in sel], [self.mem.m[i] for i in sel])
        for d0 in range(day_start(lo), upto, DAY):
            a, b = max(lo, d0), min(upto, d0 + DAY)
            day = iso_day(d0)
            if not self.is_archived(day):
                self.day_files(day).add(part, a, b)
        with self.mem_lock:
            self.saved_to = upto
            # forget trades that are saved and older than the memory window
            cut = 0
            while cut < len(self.mem) and self.mem.T[cut] < min(self.saved_to, self.mem.T[-1] - MEMORY_KEEP) and cut < self.sent_to:
                cut += 1
            if cut:
                for col in (self.mem.a, self.mem.T, self.mem.p, self.mem.q, self.mem.m):
                    del col[:cut]
                self.sent_to -= cut

    # ---------------------------------------------------------------- what is known where
    def covered(self, day: str) -> list[tuple[int, int]]:
        """Stretches of a day whose every trade is available (saved, or in memory up to the snapshot)."""
        cov = list(self.day_files(day).covered())
        upto, _ = self.snapshot()
        if upto > self.saved_to:
            cov.append((max(self.saved_to, self.run_t0), upto))
        d0 = int(datetime.fromisoformat(day).replace(tzinfo=timezone.utc).timestamp() * 1000)
        cov = [(max(a, d0), min(b, d0 + DAY)) for a, b in cov if b > d0 and a < d0 + DAY]
        return [(r["t0"], r["t1"]) for r in merge_runs([{"t0": a, "t1": b, "first": None, "last": None} for a, b in cov])]

    def trades(self, t0: int, t1: int) -> pl.DataFrame:
        """All trades in [t0, t1) of one day, from disk and memory (only ask for covered time)."""
        day = iso_day(t0)
        df = self.day_files(day).read(t0, t1)
        with self.mem_lock:
            sel = [i for i in range(len(self.mem)) if t0 <= self.mem.T[i] < t1]
            mem = Trades([self.mem.a[i] for i in sel], [self.mem.T[i] for i in sel], [self.mem.p[i] for i in sel],
                         [self.mem.q[i] for i in sel], [self.mem.m[i] for i in sel])
        if len(mem):
            df = pl.concat([df, mem.frame(self.dp, self.dq)]).unique("id", keep="first")
        return df.sort("id")

    def fill_window(self) -> tuple[int, int]:
        """What the background fill aims to cover: from (now - hours) or the range start, but at most 2 days back."""
        now = self.api.now()
        lo = max(self.range_from, day_start(now) - (LIVE_TRADES_DAYS - 1) * DAY, now - LIVE_TRADES_DAYS * DAY + 10 * MIN)
        floor = lo
        if self.fill_hours is not None:
            lo = max(lo, now - int(self.fill_hours * HOUR))
        if self.need_from is not None:
            lo = min(lo, max(floor, self.need_from))
        return lo, self.run_t0

    def missing(self) -> list[tuple[int, int]]:
        lo, hi = self.fill_window()
        lo = lo // MIN * MIN
        out = []
        for d0 in range(day_start(lo), hi, DAY):
            day = iso_day(d0)
            if self.is_archived(day):
                continue
            out += subtract((max(lo, d0), min(hi, d0 + DAY)), self.day_files(day).covered())
        return out

    def gaps(self, t0: int, t1: int) -> list[tuple[int, int]]:
        """Stretches of [t0, t1) of days without an archive whose trades are not all here (yet)."""
        out = []
        for d0 in range(day_start(t0), t1, DAY):
            day = iso_day(d0)
            if not self.is_archived(day):
                out += subtract((max(t0, d0), min(t1, d0 + DAY)), self.covered(day))
        return out

    # ---------------------------------------------------------------- background fill
    async def fill_loop(self):
        await self.ready.wait()
        while True:
            todo = self.missing() if self.connected or self.run_t0 else []
            if not todo:
                self.fill_task = None
                await asyncio.sleep(1)
                continue
            a, b = todo[-1]                      # newest first, one hour (or less) at a time
            a = max(a, (b - 1) // HOUR * HOUR)
            self.fill_task, self.fill_pos = (a, b), a
            t = time.monotonic()
            try:
                rows = await self.api.trades_between(a, b, background=True, progress=self.fill_progress)
            except Blocked as e:
                self.error = str(e)
                return
            except Exception as e:
                cause = e.cause if isinstance(e, Partial) else e
                what = f"error {cause.response.status_code}" if isinstance(cause, httpx.HTTPStatusError) else type(cause).__name__
                self.fill_notice = f"Binance did not answer ({what}); trying again, nothing fetched so far is lost"
                if isinstance(e, Partial) and e.rows:
                    # save the complete part: every whole minute that arrived
                    cut = e.rows[-1]["T"] // MIN * MIN  # whole minutes (the chart joins pieces on minutes)
                    part = [x for x in e.rows if x["T"] < cut]
                    if cut > a and part:
                        try:
                            await asyncio.to_thread(self.day_files(iso_day(a)).add, to_trades(part, self.dp, self.dq), a, cut)
                            self.broadcast({"type": "covered", "day": iso_day(a), "t0": a, "t1": cut})
                        except ValueError:
                            pass
                await asyncio.sleep(5)
                continue
            self.fill_notice = ""
            day = iso_day(a)
            try:
                await asyncio.to_thread(self.day_files(day).add, to_trades(rows, self.dp, self.dq), a, b)
            except ValueError as e:  # ids do not join up: fetch again next round
                self.notice = f"Filling: {e}; fetching again"
                continue
            self.fill_rate = (b - a) / 1000 / max(0.1, time.monotonic() - t)
            self.broadcast({"type": "covered", "day": day, "t0": a, "t1": b})

    # ---------------------------------------------------------------- clock, saving, archives, idle stop
    async def housekeeping(self):
        last_clock = last_archive = time.monotonic()
        while True:
            await asyncio.sleep(BATCH_S)
            self.publish()
            if not hasattr(self, "_status_at") or time.monotonic() - self._status_at > 1:
                self._status_at = time.monotonic()
                self.broadcast({"type": "status", **self.status()})
                await asyncio.to_thread(self.save)
            if time.monotonic() - last_clock > LIVE_CLOCK_SYNC_S:
                last_clock = time.monotonic()
                try:
                    await self.api.sync_clock()
                except Exception:
                    pass
            if time.monotonic() - last_archive > LIVE_ARCHIVE_CHECK_S:
                last_archive = time.monotonic()
                await self.check_archives()

    async def check_archives(self):
        today = day_start(self.api.now())
        for d0 in range(max(self.range_from, today - 7 * DAY), today, DAY):
            day = iso_day(d0)
            if self.is_archived(day):
                continue
            try:
                if not await archive_out(self.symbol, day):
                    continue
                await asyncio.to_thread(archive.ensure_day, self.symbol, day, lambda m, f: None)
            except Exception as e:
                self.notice = f"Archive of {day} not ready yet ({type(e).__name__})"
                continue
            self.archived.add(day)
            f = self.files.pop(day, None)
            shutil.rmtree((f.dir if f else LIVE_DIR / self.symbol / day), ignore_errors=True)
            self.broadcast({"type": "archived", "day": day})

    def notice_text(self) -> str:
        if self.api.paused_for() > 0:
            return f"Binance asked to slow down: no requests for {math.ceil(self.api.paused_for())} s"
        if not self.connected:
            return self.notice
        return self.fill_notice

    def fill_total(self, lo: int, hi: int) -> int:
        """Market time the filling covers in all (days that have an archive do not count)."""
        lo = lo // MIN * MIN
        out = 0
        for d0 in range(day_start(lo), hi, DAY):
            if not self.is_archived(iso_day(d0)):
                out += max(0, min(hi, d0 + DAY) - max(lo, d0))
        return out

    def fill_progress(self, t: int):
        if self.fill_task and self.fill_task[0] <= t < self.fill_task[1]:
            self.fill_pos = t

    def fill_details(self, total: int, left: int, upto: int) -> dict:
        """What the filling is doing right now, for the live bar's panel (times in ms of market time)."""
        task = self.fill_task if left else None
        in_piece = max(0, self.fill_pos - task[0]) if task else 0
        done = max(0, total - left) + in_piece
        now = time.monotonic()
        if total != self.fill_samples_total or (self.fill_samples and done < self.fill_samples[-1][1]):
            self.fill_samples.clear()  # what is being filled changed (Fill last, a replay): measure anew
            self.fill_samples_total = total
        self.fill_samples.append((now, done))
        # (over 90 s: Binance's budget is per minute, so filling runs in bursts at the start of each minute)
        while len(self.fill_samples) > 2 and now - self.fill_samples[0][0] > 90:
            self.fill_samples.popleft()
        t0, d0 = self.fill_samples[0]
        speed = (done - d0) / 1000 / (now - t0) if now - t0 >= 10 and done > d0 else self.fill_rate
        if not left:
            speed = 0.0
        # footprints of the last hour: complete when every trade of the last hour is here
        bnow = self.api.now()
        gaps_last = self.gaps(max(bnow - HOUR, self.range_from or 0), upto) if upto else []
        missing_last = sum(b - a for a, b in gaps_last)
        # an hour is fetched from its start and only counts once all of it is in: until the end of the current piece
        # if it holds part of the last hour, else that piece plus what the last hour still misses
        if task and missing_last:
            rest = task[1] - self.fill_pos
            overlaps = any(a < task[1] and b > task[0] for a, b in gaps_last)
            wait_last = rest if overlaps else rest + missing_last
        else:
            wait_last = missing_last
        return {"done": done, "task": task, "pos": self.fill_pos if task else None,
                "piece": (self.fill_pos - task[0]) / (task[1] - task[0]) if task else None,
                "speed": speed, "eta": (left - in_piece) / 1000 / speed if speed > 0 and left else None,
                "last_hour": {"missing": missing_last,
                              "eta": wait_last / 1000 / speed if speed > 0 and missing_last else None}}

    def status(self) -> dict:
        upto, _ = self.snapshot()
        lo, hi = self.fill_window()
        total = self.fill_total(lo, hi)
        left = sum(b - a for a, b in self.missing())
        details = self.fill_details(total, left, upto)
        return {
            "connected": self.connected, "error": self.error, "notice": self.notice_text(),
            "offset": self.api.offset, "delay": statistics.median(self.delays) if self.delays else None,
            "upto": upto, "disconnects": self.disconnects,
            "fill": {"hours": self.fill_hours, "from": lo, "to": hi, "total": total, "left": left,
                     "task": self.fill_task, "rate": self.fill_rate, **details},
            "weight": {"used": self.api.used_now(), "budget": self.api.budget, "limit": self.api.limit,
                       "paused": self.api.paused_for(), "pauses": self.api.pauses},
            # every stretch with all its trades (days without an archive): browsers that missed a "covered"
            # message (it came while they were loading or reconnecting) catch up from this
            "covered": self.covered_all(),
            "book": self.book.status(),
        }

    def covered_all(self) -> list[list[int]]:
        if not self.range_from or not self.dp:
            return []
        out = []
        for d0 in range(self.range_from, day_start(self.api.now()) + DAY, DAY):
            day = iso_day(d0)
            if not self.is_archived(day):
                out += [[a, b] for a, b in self.covered(day)]
        return out


# ------------------------------------------------------------------ all symbols
class Hub:
    def __init__(self):
        self.services: dict[str, LiveService] = {}
        self.lock = asyncio.Lock()
        self.reaper: asyncio.Task | None = None

    async def get(self, symbol: str) -> LiveService:
        async with self.lock:  # (held only briefly: starting a symbol must not hold up the others)
            s = self.services.get(symbol)
            if s is None or (s.error and s.starting.done()):
                old = s
                s = self.services[symbol] = LiveService(symbol)
                s.starting = asyncio.create_task(self._start(s, old))
            if self.reaper is None:
                self.reaper = asyncio.create_task(self.reap())
        await asyncio.shield(s.starting)
        await asyncio.wait_for(s.ready.wait(), 45)
        return s

    @staticmethod
    async def _start(s: LiveService, old: LiveService | None):
        if old is not None:
            await old.stop()
        await s.start()

    async def reap(self):
        while True:
            await asyncio.sleep(30)
            async with self.lock:
                for sym, s in list(self.services.items()):
                    if not s.clients and time.monotonic() - s.last_client > IDLE_STOP_S:
                        await s.stop()
                        del self.services[sym]

    async def stop_all(self):
        for s in self.services.values():
            await s.stop()
        self.services.clear()


hub = Hub()


def feed_bytes(s: LiveService, t0_s: int, t1_s: int, dp: int, dq: int) -> bytes:
    """A live day's trades in [t0, t1) in the browser's feed format (calculated like an archive day)."""
    df = s.trades(t0_s * 1000, t1_s * 1000)
    if df.height == 0:
        return store.feed_bytes(*_empty(), (s.dp, s.dq), (dp, dq))
    _, sec, grid, orders = store.trade_parts(trade_frame(df, s.dp, s.dq), s.dp, s.dq)
    return store.feed_bytes(sec, grid, orders.rename({"ts_ms": "ts"}), (s.dp, s.dq), (dp, dq))


def _empty():
    sec = pl.DataFrame(schema={k: pl.Int64 for k in ("ts", "o", "h", "l", "c", "dhi", "dlo", "bv", "sv", "n", "no")})
    grid = pl.DataFrame(schema={"ts": pl.Int64, "p": pl.Int64, "b": pl.Int64, "s": pl.Int64})
    big = pl.DataFrame(schema={"ts": pl.Int64, "sell": pl.Boolean, "q": pl.Int64, "n": pl.Int64, "vwap": pl.Float64,
                               "pmin": pl.Int64, "pmax": pl.Int64})
    return sec, grid, big
