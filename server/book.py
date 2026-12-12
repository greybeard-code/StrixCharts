"""The live order book of one symbol (for the ladder now, for a liquidity heatmap later).

Binance's procedure (USDT-M futures): open the diff stream <symbol>@depth@100ms, buffer its events, take a REST
snapshot (/fapi/v1/depth, 1000 levels a side, lastUpdateId L), drop events with u < L, the first event used must have
U <= L <= u, and from then on every event's pu must equal the previous event's u. If not, an update was missed: the
book is rebuilt from a new snapshot rather than shown wrong.

Browsers get the book over their live socket: a full copy ("snap") when they ask, then every change ("diff"), each
numbered. A browser that sees a number missing asks for a full copy again. Prices and quantities travel as whole
units (dp / dq decimals, stated in every message), like trades.
"""
from __future__ import annotations

import asyncio
import json
import time

import websockets

from .config import BINANCE_DEPTH_WS

IDLE_STOP_S = 30   # stop following the book this long after the last browser stopped looking
KEEP_SHARE = 0.05  # levels further than 5% from the price are dropped now and then (they only grow the book)


class Resync(Exception):
    """An update is missing: the book has to be rebuilt from a new snapshot."""


class DepthBook:
    def __init__(self, svc):
        self.svc = svc                       # the symbol's LiveService (Binance REST, units, browsers)
        self.bids: dict[int, int] = {}       # price units -> quantity units
        self.asks: dict[int, int] = {}
        self.u = 0                           # Binance's update id the book is at
        self.event_ms = 0                    # Binance's time of that update
        self.seq = 0                         # our own change counter for the browsers
        self.ready = False
        self.resyncs = 0
        self.events = 0
        self.subs: set[asyncio.Queue] = set()
        self.task: asyncio.Task | None = None
        self.idle_since: float | None = None
        self.notice = ""
        self.test_drop = None                # tests: "server" = lose one Binance update, "browser" = skip one diff

    # ---------------------------------------------------------------- browsers
    def subscribe(self, q: asyncio.Queue):
        self.subs.add(q)
        self.idle_since = None
        if self.task is None or self.task.done():
            self.task = asyncio.create_task(self.run())
        if self.ready:
            q.put_nowait(self.snapshot())

    def unsubscribe(self, q: asyncio.Queue):
        self.subs.discard(q)
        if not self.subs:
            self.idle_since = time.monotonic()

    def resend(self, q: asyncio.Queue):
        if self.ready and q in self.subs:
            q.put_nowait(self.snapshot())

    def snapshot(self) -> dict:
        return {"type": "book", "kind": "snap", "seq": self.seq, "u": self.u, "E": self.event_ms,
                "dp": self.svc.dp, "dq": self.svc.dq,
                "b": sorted(self.bids.items(), reverse=True), "a": sorted(self.asks.items())}

    def _send(self, msg: dict):
        for q in list(self.subs):
            q.put_nowait(msg)

    def status(self) -> dict:
        return {"ready": self.ready, "u": self.u, "levels": [len(self.bids), len(self.asks)], "resyncs": self.resyncs,
                "events": self.events, "notice": self.notice, "following": self.task is not None and not self.task.done()}

    # ---------------------------------------------------------------- Binance
    async def run(self):
        url = f"{BINANCE_DEPTH_WS}/{self.svc.symbol.lower()}@depth@100ms"
        backoff = 1.0
        while True:
            if self.idle_since is not None and time.monotonic() - self.idle_since > IDLE_STOP_S:
                self.ready, self.task = False, None
                return
            events: asyncio.Queue = asyncio.Queue()
            try:
                async with websockets.connect(url, open_timeout=15, ping_interval=20, ping_timeout=20, max_queue=None) as ws:
                    reader = asyncio.create_task(self._read(ws, events))
                    try:
                        await self._follow(events, reader)
                    finally:
                        reader.cancel()
                backoff = 1.0
            except asyncio.CancelledError:
                raise
            except Exception as e:
                self.notice = f"Order book connection lost ({type(e).__name__}); reconnecting"
                self.ready = False
                await asyncio.sleep(backoff)
                backoff = min(30.0, backoff * 2)

    @staticmethod
    async def _read(ws, events: asyncio.Queue):
        async for msg in ws:
            events.put_nowait(json.loads(msg))
        events.put_nowait(None)  # connection closed

    async def _sync(self, events: asyncio.Queue) -> None:
        """Snapshot, then the first event that covers it."""
        first = await asyncio.wait_for(events.get(), 30)  # the stream runs (events now wait in the queue)
        if first is None:
            raise ConnectionError("depth stream closed")
        snap = await self.svc.api.get("/fapi/v1/depth", {"symbol": self.svc.symbol, "limit": 1000}, 20)
        last = snap["lastUpdateId"]
        unit = self.svc.unit_pair
        self.bids = dict(unit(p, q) for p, q in snap["bids"])
        self.asks = dict(unit(p, q) for p, q in snap["asks"])
        self.u, self.event_ms = last, snap.get("E", 0)
        ev = first
        while True:
            if ev is None:
                raise ConnectionError("depth stream closed")
            if ev["u"] >= last:
                if ev["U"] > last:
                    raise Resync("the stream is ahead of the snapshot")
                self._apply(ev)  # (re-applying updates the snapshot already has is harmless: levels are absolute)
                break
            ev = await events.get()
        self.ready = True
        self.notice = ""
        self.seq += 1
        self._send(self.snapshot())  # a new full copy for everyone

    async def _follow(self, events: asyncio.Queue, reader: asyncio.Task):
        await self._sync(events)
        while True:
            if self.idle_since is not None and time.monotonic() - self.idle_since > IDLE_STOP_S:
                return
            ev = await events.get()
            if ev is None:
                raise ConnectionError("depth stream closed")
            if ev.get("e") != "depthUpdate":
                continue
            if self.test_drop == "server":  # tests: this update never arrived
                self.test_drop = None
                continue
            if ev["pu"] != self.u:
                self.resyncs += 1
                self.ready = False
                self.notice = f"An order book update was missed (expected {self.u}, got {ev['pu']}); rebuilding the book"
                await self._sync(events)
                continue
            changes = self._apply(ev)
            self.seq += 1
            if self.test_drop == "browser":  # tests: this change never reaches the browsers
                self.test_drop = None
                continue
            self._send({"type": "book", "kind": "diff", "seq": self.seq, "prev": self.seq - 1, "u": self.u,
                        "E": self.event_ms, "dp": self.svc.dp, "dq": self.svc.dq, **changes})

    def _apply(self, ev: dict) -> dict:
        unit = self.svc.unit_pair
        out = {"b": [], "a": []}
        for side, key in ((self.bids, "b"), (self.asks, "a")):
            for p, q in ev[key]:
                pu, qu = unit(p, q)
                if qu:
                    side[pu] = qu
                else:
                    side.pop(pu, None)
                out[key].append((pu, qu))
        self.u, self.event_ms = ev["u"], ev["E"]
        self.events += 1
        if self.events % 600 == 0:
            self._prune()
        return out

    def _prune(self):
        if not self.bids or not self.asks:
            return
        mid = (max(self.bids) + min(self.asks)) / 2
        lo, hi = mid * (1 - KEEP_SHARE), mid * (1 + KEEP_SHARE)
        self.bids = {p: q for p, q in self.bids.items() if p >= lo}
        self.asks = {p: q for p, q in self.asks.items() if p <= hi}

    async def stop(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
            self.task = None
        self.ready = False
