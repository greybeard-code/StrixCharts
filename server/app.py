"""HTTP API + static file server for the built frontend."""
from __future__ import annotations

import asyncio
import threading
import traceback
import uuid
import json
import time
from datetime import date, datetime, timezone

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import after, archive, bars, l2, live, local, marks, repo, store
from .config import DATA_DIR, MAX_DAYS, ROOT, SYMBOLS, TEST_HOOKS, TIMEFRAMES, VERSION, WEB_DIR

app = FastAPI(title="StrixCharts")
local.register_all()

# ---------------------------------------------------------------- jobs
# A "prepare" job downloads + converts every missing day in a range, reporting progress.
_jobs: dict[str, dict] = {}


class PrepareRequest(BaseModel):
    symbol: str
    start: date
    end: date


def _validate(symbol: str, start: date, end: date) -> None:
    if symbol not in SYMBOLS:
        raise HTTPException(400, f"Unknown symbol {symbol}")
    if end < start:
        raise HTTPException(400, "End date is before start date")
    if (end - start).days + 1 > MAX_DAYS:
        raise HTTPException(400, f"Please choose at most {MAX_DAYS} days")
    if SYMBOLS[symbol].get("source") == "futures":
        try:
            first, last = repo.available(symbol)
        except repo.RepoError as e:
            raise HTTPException(409, str(e))
        if start.isoformat() < first or end.isoformat() > last:
            raise HTTPException(400, f"{symbol} data in your folder covers {first} to {last}")
    elif end >= datetime.now(timezone.utc).date() and not local.is_local(symbol):
        raise HTTPException(400, "Archives only exist for completed days (up to yesterday, UTC)")


def _run_job(job_id: str, symbol: str, days: list[date]) -> None:
    job = _jobs[job_id]
    try:
        if local.is_local(symbol):
            def note(msg: str, frac: float | None):
                job["message"] = msg
                job["day_progress"] = frac
            have, changed = archive.ensure_local(symbol, [d.isoformat() for d in days], note)
            if changed:
                bars.clear_cache(symbol)
            job.update(state="done", message="Ready", day_index=1,
                       empty_days=[d.isoformat() for d in days if d.isoformat() not in have])
            return
        for i, d in enumerate(days):
            def progress(msg: str, frac: float | None, i=i):
                job["message"] = msg
                job["day_progress"] = frac
                job["day_index"] = i
            archive.ensure_day(symbol, d.isoformat(), progress)
        job.update(state="done", message="Ready", day_index=len(days))
    except archive.ArchiveError as e:
        job.update(state="error", message=str(e))
    except Exception as e:  # network trouble etc.
        traceback.print_exc()
        job.update(state="error", message=f"{type(e).__name__}: {e}")


@app.post("/api/prepare")
def prepare(req: PrepareRequest):
    _validate(req.symbol, req.start, req.end)
    days = archive.day_range(req.start, req.end)
    job_id = uuid.uuid4().hex[:12]
    if local.is_local(req.symbol):
        # which days the files hold (and whether a file changed) is only known after looking: always a job
        _jobs[job_id] = {"id": job_id, "state": "running", "message": f"Looking for {req.symbol} files...",
                         "days": 1, "day_index": 0, "day_progress": None}
        threading.Thread(target=_run_job, args=(job_id, req.symbol, days), daemon=True).start()
        return _jobs[job_id]
    missing = [d for d in days if not archive.is_cached(req.symbol, d.isoformat())]
    _jobs[job_id] = {"id": job_id, "state": "running", "message": "Starting...",
                     "days": len(days), "day_index": 0, "day_progress": None}
    if not missing:
        _jobs[job_id].update(state="done", message="Ready (cached)", day_index=len(days))
    else:
        threading.Thread(target=_run_job, args=(job_id, req.symbol, missing), daemon=True).start()
        _jobs[job_id]["days"] = len(missing)
    return _jobs[job_id]


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str):
    if job_id not in _jobs:
        raise HTTPException(404, "Unknown job")
    return _jobs[job_id]


# ---------------------------------------------------------------- data
@app.get("/api/symbols")
def symbols():
    out = {}
    for name, info in local.symbols_view().items():
        out[name] = {**info, "live": info.get("source") == "binance"}
        if info.get("source") == "futures":
            out[name]["book"] = repo.has_book(name)  # order book (depth) files: the DOM in a replay
            try:
                out[name]["first_day"], out[name]["last_day"] = repo.available(name)
            except repo.RepoError:
                pass
    return {"symbols": out, "timeframes": list(TIMEFRAMES), "version": VERSION}


@app.get("/api/candles")
def get_candles(symbol: str, start: date, end: date, tf: str = "1m", cvd: str = "none"):
    _validate(symbol, start, end)
    if tf not in TIMEFRAMES:
        raise HTTPException(400, f"Unknown timeframe {tf}")
    if cvd not in ("none", "day"):
        raise HTTPException(400, "cvd must be 'none' or 'day'")
    try:
        return JSONResponse(bars.candles(symbol, start, end, TIMEFRAMES[tf], cvd))
    except FileNotFoundError as e:
        raise HTTPException(409, str(e))


@app.get("/api/marks")
def get_marks(symbol: str, start: date, end: date):
    """Silences and contract steps found in the data of a futures range (empty for other symbols)."""
    _validate(symbol, start, end)
    if SYMBOLS[symbol].get("source") != "futures":
        return {"gaps": [], "rolls": []}
    return JSONResponse(marks.for_range(symbol, start.isoformat(), end.isoformat()))


@app.get("/api/footprint")
def get_footprint(symbol: str, start: date, end: date, tf: str, row: float, t_from: int, t_to: int):
    _validate(symbol, start, end)
    if tf not in TIMEFRAMES:
        raise HTTPException(400, f"Unknown timeframe {tf}")
    tick = SYMBOLS[symbol]["tick"]
    if row < tick * 0.999 or abs(row / tick - round(row / tick)) > 1e-6:
        raise HTTPException(400, f"Row size must be a multiple of the tick size {tick}")
    try:
        return JSONResponse(bars.footprint(symbol, start, end, TIMEFRAMES[tf], row, t_from, t_to))
    except FileNotFoundError as e:
        raise HTTPException(409, str(e))
    except bars.TooMuchData as e:
        raise HTTPException(413, str(e))


@app.get("/api/bigtrades")
def get_big_trades(symbol: str, start: date, end: date):
    _validate(symbol, start, end)
    try:
        return JSONResponse(bars.big_trades(symbol, start, end))
    except FileNotFoundError as e:
        raise HTTPException(409, str(e))


@app.get("/api/vwap")
def get_vwap(symbol: str, start: date, end: date, tf: str, mode: str = "session", window: int = 3600):
    _validate(symbol, start, end)
    if tf not in TIMEFRAMES:
        raise HTTPException(400, f"Unknown timeframe {tf}")
    if mode not in ("session", "rolling"):
        raise HTTPException(400, "mode must be 'session' or 'rolling'")
    if not 60 <= window <= MAX_DAYS * 86400:
        raise HTTPException(400, "window must be between 1 minute and 31 days")
    try:
        return JSONResponse(bars.vwap(symbol, start, end, TIMEFRAMES[tf], mode, window))
    except FileNotFoundError as e:
        raise HTTPException(409, str(e))


@app.get("/api/profiles")
def get_profiles(symbol: str, start: date, end: date, row: float, ranges: str,
                 p_from: float | None = None, p_to: float | None = None):
    """ranges: comma-separated "from-to" pairs in UTC seconds, e.g. 1760054400-1760140800,1760140800-1760227200"""
    _validate(symbol, start, end)
    tick = SYMBOLS[symbol]["tick"]
    if row < tick * 0.999 or abs(row / tick - round(row / tick)) > 1e-6:
        raise HTTPException(400, f"Row size must be a multiple of the tick size {tick}")
    try:
        pairs = [tuple(int(x) for x in r.split("-")) for r in ranges.split(",") if r]
    except ValueError:
        raise HTTPException(400, "ranges must look like 1760054400-1760140800,...")
    if not pairs or len(pairs) > 64 or any(len(p) != 2 or p[1] <= p[0] for p in pairs):
        raise HTTPException(400, "Give 1 to 64 ranges, each as from-to with to > from")
    try:
        return JSONResponse({"profiles": [bars.profile(symbol, start, end, row, a, b, p_from, p_to) for a, b in pairs]})
    except FileNotFoundError as e:
        raise HTTPException(409, str(e))
    except bars.TooMuchData as e:
        raise HTTPException(413, str(e))


# ---------------------------------------------------------------- replay feed (binary, see store.feed_chunk)
@app.get("/api/feed_info")
def feed_info(symbol: str, start: date, end: date):
    _validate(symbol, start, end)
    try:
        dp, dq = store.range_decimals(symbol, archive.data_days(symbol, start, end))
    except FileNotFoundError as e:
        raise HTTPException(409, str(e))
    out = {"dp": dp, "dq": dq, "strengths": bars.BUBBLE_STRENGTHS, "floor_pct": store.BIG_ORDER_TOP_PCT}
    if SYMBOLS[symbol].get("source") != "binance":  # (sessions with nights and weekends between them: the replay jumps over the gaps)
        out["spans"] = bars.spans(symbol, start, end)
    return out


@app.get("/api/feed")
def feed(symbol: str, start: date, end: date, dp: int, dq: int, t_from: int, t_to: int):
    _validate(symbol, start, end)
    if not (0 < t_to - t_from <= 86400 and t_from // 86400 == (t_to - 1) // 86400 and 0 <= dp <= 8 and 0 <= dq <= 8):
        raise HTTPException(400, "a feed chunk must lie within one UTC day")
    days = archive.data_days(symbol, start, end)
    try:
        return Response(store.feed_chunk(symbol, days, dp, dq, t_from, t_to), media_type="application/octet-stream")
    except FileNotFoundError as e:
        raise HTTPException(409, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/vwap_seconds")
def vwap_seconds(symbol: str, day: date, ref: float):
    _validate(symbol, day, day)
    if local.is_local(symbol) and not store.is_complete(symbol, day.isoformat()):
        return Response(b"", media_type="application/octet-stream")  # (a day without trades)
    try:
        return Response(store.vwap_seconds_bytes(symbol, day.isoformat(), ref), media_type="application/octet-stream")
    except FileNotFoundError as e:
        raise HTTPException(409, str(e))


# ---------------------------------------------------------------- live mode (see live.py)
class FillRequest(BaseModel):
    symbol: str
    hours: float | None = None   # None = the whole gap


# ---------------------------------------------------------------- order book of a replay (futures with depth files)
class BookRequest(BaseModel):
    symbol: str
    day: date


def _book_symbol(symbol: str) -> None:
    if SYMBOLS.get(symbol, {}).get("source") != "futures" or not repo.has_book(symbol):
        raise HTTPException(400, f"{symbol} has no order book files")


@app.post("/api/book/prepare")
def book_prepare(req: BookRequest):
    """Build what the order book of one UTC day needs (a few seconds to a minute per day the first time). Progress: /api/jobs/<id>."""
    _book_symbol(req.symbol)
    day = req.day.isoformat()
    job_id = uuid.uuid4().hex[:12]
    _jobs[job_id] = {"id": job_id, "state": "running", "message": "Starting...", "days": 1, "day_index": 0, "day_progress": None}
    if l2.day_ready(req.symbol, day):
        _jobs[job_id].update(state="done", message="Ready (cached)", day_index=1)
        return _jobs[job_id]

    def run():
        job = _jobs[job_id]

        def progress(msg: str, frac: float | None):
            job["message"], job["day_progress"] = msg, frac
        try:
            l2.ensure_day(req.symbol, day, progress)
            job.update(state="done", message="Ready", day_index=1)
        except Exception as e:
            traceback.print_exc()
            job.update(state="error", message=f"{type(e).__name__}: {e}")
    threading.Thread(target=run, daemon=True).start()
    return _jobs[job_id]


@app.get("/api/book_feed")
def book_feed(symbol: str, dp: int, dq: int, t_from: int, t_to: int):
    """The order book of [t_from, t_to) within one UTC day as binary (see l2.feed_bytes); 409 if it was not built yet."""
    _book_symbol(symbol)
    if not (0 < t_to - t_from <= 86400 and t_from // 86400 == (t_to - 1) // 86400 and 0 <= dp <= 8 and 0 <= dq <= 8):
        raise HTTPException(400, "a book chunk must lie within one UTC day")
    try:
        return Response(l2.feed_bytes(symbol, dp, dq, t_from, t_to), media_type="application/octet-stream")
    except FileNotFoundError as e:
        raise HTTPException(409, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))



async def _service(symbol: str) -> "live.LiveService":
    if symbol not in SYMBOLS:
        raise HTTPException(400, f"Unknown symbol {symbol}")
    if SYMBOLS[symbol].get("source") != "binance":
        raise HTTPException(400, f"{symbol} comes from files on this computer: history and replay only (no live mode)")
    try:
        s = await live.hub.get(symbol)
        s.last_client = time.monotonic()  # (a replay of today uses it without a live socket: keep it running)
    except asyncio.TimeoutError:
        raise HTTPException(504, "Binance did not answer in time. Check the internet connection and try again.")
    if s.error:
        raise HTTPException(451 if "location" in s.error else 502, s.error)
    return s


@app.get("/api/live/plan")
async def live_plan(symbol: str, back: int):
    """Where everything comes from for a live view starting `back` days before today (Binance's clock): archive days,
    saved/streamed trades, and stretches only covered by 1-minute candles (yet)."""
    s = await _service(symbol)
    now = s.api.now()
    today = live.day_start(now)
    t_start = today - max(0, back) * live.DAY
    if t_start > today:
        raise HTTPException(400, "The start date is in the future")
    if (today - t_start) // live.DAY + 1 > MAX_DAYS:
        raise HTTPException(400, f"Please choose at most {MAX_DAYS} days")
    s.range_from = t_start
    days, base = [], None
    for d0 in range(t_start, today + live.DAY, live.DAY):
        day = live.iso_day(d0)
        archived = s.is_archived(day)
        if not archived and base is None:
            base = d0
        days.append({"day": day, "t": d0, "archived": archived})
    archived_days = [d["day"] for d in days if d["archived"]]
    if base is not None and any(d["day"] > live.iso_day(base) for d in days if d["archived"]):
        base = today  # (an archive newer than a missing one: should not happen; keep it simple)
    adp, adq = store.range_decimals(symbol, archived_days) if archived_days else (0, 0)
    upto, last_id = s.snapshot()
    covered = []
    for d in days:
        if not d["archived"]:
            covered += s.covered(d["day"])
    return {
        "symbol": symbol, "now": now, "today": today, "start": live.iso_day(t_start), "base": base, "days": days,
        "dp": max(adp, s.dp), "dq": max(adq, s.dq), "upto": upto, "last_id": last_id,
        "covered": [[a, b] for a, b in covered if a < upto], "status": s.status(),
        "strengths": bars.BUBBLE_STRENGTHS, "floor_pct": store.BIG_ORDER_TOP_PCT,
    }


@app.get("/api/live/feed")
async def live_feed(symbol: str, dp: int, dq: int, t_from: int, t_to: int):
    """Trades of a live day in [t_from, t_to) seconds (must be covered), in the replay feed format."""
    s = await _service(symbol)
    if not (0 < t_to - t_from <= 86400 and t_from // 86400 == (t_to - 1) // 86400):
        raise HTTPException(400, "a feed chunk must lie within one UTC day")
    if gaps := s.gaps(t_from * 1000, t_to * 1000):  # never hand out a stretch with trades missing
        a, b = gaps[0]
        raise HTTPException(409, f"Trades from {datetime.fromtimestamp(a / 1000, timezone.utc):%H:%M:%S} to "
                                 f"{datetime.fromtimestamp(b / 1000, timezone.utc):%H:%M:%S} UTC are not loaded yet")
    try:
        data = await asyncio.to_thread(live.feed_bytes, s, t_from, t_to, dp, dq)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return Response(data, media_type="application/octet-stream")


@app.get("/api/live/minutes")
async def live_minutes(symbol: str, dp: int, dq: int, t_from: int, t_to: int):
    """Binance's 1-minute candles for [t_from, t_to) seconds (whole minutes), in whole price/quantity units."""
    s = await _service(symbol)
    if t_to <= t_from or t_to - t_from > 31 * 86400:
        raise HTTPException(400, "bad range")
    rows = await s.api.minutes(t_from * 1000, t_to * 1000)
    u = live.units
    return {
        "dp": dp, "dq": dq,
        "t": [r[0] // 1000 for r in rows], "o": [u(r[1], dp) for r in rows], "h": [u(r[2], dp) for r in rows],
        "l": [u(r[3], dp) for r in rows], "c": [u(r[4], dp) for r in rows], "v": [u(r[5], dq) for r in rows],
        "bv": [u(r[9], dq) for r in rows], "qv": [float(r[7]) for r in rows], "n": [r[8] for r in rows],
    }


class ReplayRequest(BaseModel):
    symbol: str
    start: date
    end: date


@app.post("/api/live/replay")
async def live_replay(req: ReplayRequest):
    """Getting a replay ready whose range reaches days without an archive (today, or yesterday early in the day).
    Each day is "stored", "archive" (to download first, as usual) or "live" (trades from Binance, saved by live mode;
    what is missing gets filled now). Call again to follow the filling; ready when `left` is 0."""
    s = await _service(req.symbol)
    now = s.api.now()
    today = live.day_start(now)
    t_start = int(datetime(req.start.year, req.start.month, req.start.day, tzinfo=timezone.utc).timestamp() * 1000)
    t_end = int(datetime(req.end.year, req.end.month, req.end.day, tzinfo=timezone.utc).timestamp() * 1000)
    if req.end < req.start or t_end > today or (t_end - t_start) // live.DAY + 1 > MAX_DAYS:
        raise HTTPException(400, "Choose days up to today")
    days = []
    for d0 in range(t_start, t_end + live.DAY, live.DAY):
        day = live.iso_day(d0)
        kind = "stored" if s.is_archived(day) else "live"
        if kind == "live" and d0 < today and await live.archive_out(req.symbol, day):
            kind = "archive"  # out already: downloaded first, like any history day
        days.append({"day": day, "t": d0, "kind": kind})
    first_live = next((d["t"] for d in days if d["kind"] == "live"), None)
    if first_live is not None:
        if any(d["kind"] != "live" for d in days if d["t"] > first_live):
            raise HTTPException(409, "Days without an archive can only be at the end of the range")
        if first_live < today - (live.LIVE_TRADES_DAYS - 1) * live.DAY:
            raise HTTPException(409, f"{live.iso_day(first_live)} has no archive yet, and Binance only hands out "
                                     "single trades for the last 2 days")
        s.need_from = first_live if s.need_from is None else min(s.need_from, first_live)
    upto, _ = s.snapshot()
    missing = s.gaps(first_live, upto) if first_live is not None else []
    stored = [d["day"] for d in days if d["kind"] == "stored"]
    adp, adq = store.range_decimals(req.symbol, stored) if stored else (0, 0)
    return {
        "days": days, "live_from": first_live, "upto": upto,
        "dp": max(adp, s.dp), "dq": max(adq, s.dq),
        "left": sum(b - a for a, b in missing), "total": (upto - first_live) if first_live is not None else 0,
        "rate": s.fill_rate, "error": s.error, "notice": s.notice_text(),
        "strengths": bars.BUBBLE_STRENGTHS, "floor_pct": store.BIG_ORDER_TOP_PCT,
    }


class SymbolRequest(BaseModel):
    symbol: str


@app.post("/api/live/replay_cancel")
async def live_replay_cancel(req: SymbolRequest):
    """The replay was cancelled while its trades were being fetched: stop fetching beyond what Fill last asks for."""
    s = await _service(req.symbol)
    s.need_from = None
    return s.status()


@app.get("/api/live/upto")
async def live_upto(symbol: str):
    """Up to which whole second (ms) the live trades of `symbol` are available."""
    s = await _service(symbol)
    return {"upto": s.snapshot()[0], "connected": s.connected}


@app.post("/api/live/fill")
async def live_fill(req: FillRequest):
    s = await _service(req.symbol)
    s.fill_hours = None if req.hours is None else max(0.0, min(48.0, req.hours))
    return s.status()


@app.websocket("/api/live/ws")
async def live_ws(ws: WebSocket, symbol: str, after: int | None = None):
    await ws.accept()
    try:
        s = await _service(symbol)
    except HTTPException as e:
        await ws.send_json({"type": "error", "message": e.detail})
        await ws.close()
        return
    q: asyncio.Queue = asyncio.Queue()
    try:
        first = s.trades_after(after)
    except LookupError:
        await ws.send_json({"type": "reset"})  # too far behind: the browser reloads
        await ws.close()
        return
    s.clients.add(q)  # (no await since trades_after: nothing published in between)
    reader = None
    try:
        await ws.send_json({"type": "status", **s.status()})
        if first:
            await ws.send_json(first)
        reader = asyncio.create_task(ws.receive_text())
        while True:
            getter = asyncio.create_task(q.get())
            done, _ = await asyncio.wait({getter, reader}, return_when=asyncio.FIRST_COMPLETED)
            if reader in done:
                getter.cancel()
                try:
                    ask = json.loads(reader.result())
                except (WebSocketDisconnect, RuntimeError, ValueError):
                    break
                # the browser asks for the order book (ladder shown / hidden / a change went missing)
                if ask.get("type") == "book_on":
                    s.book.subscribe(q)
                elif ask.get("type") == "book_off":
                    s.book.unsubscribe(q)
                elif ask.get("type") == "book_resync":
                    s.book.resend(q)
                reader = asyncio.create_task(ws.receive_text())
                continue
            msg = getter.result()
            if msg is None:
                break
            await ws.send_text(json.dumps(msg))
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        if reader is not None:
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)
        s.clients.discard(q)
        s.book.unsubscribe(q)
        s.last_client = time.monotonic()


_after_api: "live.Binance | None" = None
_after_cache: dict[tuple[str, str], tuple[float, dict]] = {}


@app.get("/api/after_range")
async def after_range(symbol: str, end: date):
    """Low/high of the market from the day after `end` until now: whether a POC of the loaded range was traded again later.
    Binance: its candles (1m up to 3 days back, then 1h, then 1d), today included. Futures: hourly, from the tick files up to
    the newest one (`partial` = still reading files, ask again)."""
    global _after_api
    if symbol not in SYMBOLS:
        raise HTTPException(400, f"Unknown symbol {symbol}")
    if SYMBOLS[symbol].get("source") == "futures":
        try:  # (reads files: not on the event loop)
            return await asyncio.to_thread(after.after_range, symbol, end)
        except repo.RepoError as e:
            return {"interval": None, "t": [], "lo": [], "hi": [], "error": str(e)}
    if local.is_local(symbol):  # (no market to ask: the chart counts only what is loaded)
        return {"interval": None, "t": [], "lo": [], "hi": []}
    hit = _after_cache.get((symbol, end.isoformat()))
    if hit and time.monotonic() - hit[0] < 30:
        return hit[1]
    t0 = int(datetime(end.year, end.month, end.day, tzinfo=timezone.utc).timestamp() * 1000) + live.DAY
    now = int(time.time() * 1000)
    span = now - t0
    out = {"interval": None, "t": [], "lo": [], "hi": []}
    if span > 0:
        interval, step = ("1m", live.MIN) if span <= 3 * live.DAY else ("1h", live.HOUR) if span <= 120 * live.DAY else ("1d", live.DAY)
        if _after_api is None:
            _after_api = live.Binance()
        rows: list = []
        try:
            t = t0
            while t < now and len(rows) < 20000:
                part = await _after_api.get("/fapi/v1/klines", {"symbol": symbol, "interval": interval, "startTime": t, "limit": 1500}, 10)
                if not part:
                    break
                rows += part
                t = part[-1][0] + step
        except Exception as e:  # no answer from Binance: the chart counts only what is loaded
            return {**out, "error": str(e)}
        out = {"interval": interval, "t": [r[0] // 1000 for r in rows], "lo": [float(r[3]) for r in rows], "hi": [float(r[2]) for r in rows]}
    _after_cache[(symbol, end.isoformat())] = (time.monotonic(), out)
    return out


@app.post("/api/test/book_drop")
async def test_book_drop(symbol: str, where: str):
    """Tests only (ORDERFLOW_TEST=1): lose one order book update, at the server ("server": as if Binance's update
    never arrived) or on the way to the browsers ("browser")."""
    if not TEST_HOOKS:
        raise HTTPException(404, "Not available")
    s = await _service(symbol)
    s.book.test_drop = where
    return s.book.status()


@app.get("/api/live/book_state")
async def book_state(symbol: str, depth: int = 20):
    """The server's order book right now (top levels, real prices), for checking it."""
    s = await _service(symbol)
    b = s.book
    f = lambda items: [[p / 10 ** s.dp, q / 10 ** s.dq] for p, q in items[:depth]]  # noqa: E731
    return {"u": b.u, "ready": b.ready, "bids": f(sorted(b.bids.items(), reverse=True)), "asks": f(sorted(b.asks.items())),
            **b.status()}


# ---------------------------------------------------------------- local data (see local.py)
class LocalPreview(BaseModel):
    folder: str
    tz: str = "UTC"


class LocalSymbol(BaseModel):
    name: str
    folder: str
    tick: float
    point_value: float = 1
    tz: str = "UTC"


@app.post("/api/local/preview")
def local_preview(req: LocalPreview):
    """What the app finds in a folder of trade files: how many, the layout, the first trades as it reads them."""
    try:
        return local.preview(req.folder.strip().strip('"'), req.tz or "UTC")
    except local.LocalError as e:
        raise HTTPException(400, str(e))


@app.post("/api/local/save")
def local_save(req: LocalSymbol):
    """Add a local symbol, or change its settings."""
    try:
        cfg = local.check_settings(req.name, req.folder, req.tick, req.point_value, req.tz)
        local.preview(cfg["folder"], cfg["tz"])  # (refuses a folder whose files cannot be read)
        local.save_symbol(cfg)
        local.files_for(cfg["name"], [])  # (reads the files without a date in their name: which days they hold)
    except local.LocalError as e:
        raise HTTPException(400, str(e))
    bars.clear_cache(cfg["name"])
    return {"symbol": cfg["name"], "symbols": local.symbols_view()}


@app.delete("/api/local")
def local_remove(symbol: str):
    if not local.is_local(symbol):
        raise HTTPException(400, f"{symbol} is not a local symbol")
    local.remove_symbol(symbol)
    bars.clear_cache(symbol)
    return {"symbols": local.symbols_view()}


DRAWINGS_DIR = DATA_DIR / "drawings"


@app.get("/api/drawings")
def get_drawings(symbol: str):
    """The symbol's drawings (trend lines, levels, rectangles, notes), as the chart saved them."""
    if symbol not in SYMBOLS:
        raise HTTPException(400, f"Unknown symbol {symbol}")
    f = DRAWINGS_DIR / f"{symbol}.json"
    return json.loads(f.read_text(encoding="utf-8")) if f.exists() else []


@app.put("/api/drawings")
async def put_drawings(symbol: str, request: Request):
    if symbol not in SYMBOLS:
        raise HTTPException(400, f"Unknown symbol {symbol}")
    body = await request.body()
    if len(body) > 2_000_000:
        raise HTTPException(413, "Too many drawings")
    items = json.loads(body)
    if not isinstance(items, list):
        raise HTTPException(400, "Expected a list of drawings")
    DRAWINGS_DIR.mkdir(parents=True, exist_ok=True)
    tmp = DRAWINGS_DIR / f"{symbol}.json.part"
    tmp.write_text(json.dumps(items), encoding="utf-8")
    tmp.replace(DRAWINGS_DIR / f"{symbol}.json")
    return {"saved": len(items)}


class ClientError(BaseModel):
    what: str
    message: str
    stack: str = ""
    view: str = ""


@app.post("/api/client_error")
def client_error(e: ClientError):
    """The page reports what failed in it: kept in data/client_errors.log for finding the cause later."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with open(DATA_DIR / "client_errors.log", "a", encoding="utf-8") as f:
        f.write(json.dumps({"at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "version": VERSION,
                            **e.model_dump()}) + "\n")
    return {"ok": True}


@app.get("/api/health")
def health():
    return {"ok": True, "app": "strixcharts", "version": VERSION, "root": str(ROOT)}


# ---------------------------------------------------------------- frontend
if (WEB_DIR / "index.html").exists():
    app.mount("/assets", StaticFiles(directory=WEB_DIR / "assets"), name="assets")

    @app.get("/")
    def index():
        return FileResponse(WEB_DIR / "index.html", headers={"Cache-Control": "no-cache"})

    @app.get("/favicon.svg")
    def favicon():
        return FileResponse(WEB_DIR / "favicon.svg")

    @app.get("/strix-mark.svg")
    def strix_mark():
        return FileResponse(WEB_DIR / "strix-mark.svg")

    @app.get("/owl-192.png")
    def owl():
        return FileResponse(WEB_DIR / "owl-192.png")


@app.get("/help")
def help_page():
    """The README as a web page (the Help link in the app)."""
    from . import help as help_md
    return Response(help_md.page(), media_type="text/html; charset=utf-8", headers={"Cache-Control": "no-cache"})

