"""What the futures market did after a loaded range, for the untested-POC check: the lowest and highest price of every
hour from the day after the range to the newest file. Computed from the tick files (two columns each, read only) and
remembered in data/after/<SYMBOL>.json, one entry per file with the file's size and time, so a changed file is read again."""
from __future__ import annotations

import json
import threading
import time
from datetime import date, datetime, timezone

from . import repo
from .config import DATA_DIR

_lock = threading.Lock()
_mem: dict[str, dict] = {}


def _path(symbol: str):
    return DATA_DIR / "after" / f"{symbol}.json"


def _load(symbol: str) -> dict:
    if symbol not in _mem:
        try:
            _mem[symbol] = json.loads(_path(symbol).read_text())
        except (OSError, ValueError):
            _mem[symbol] = {}
    return _mem[symbol]


def _save(symbol: str) -> None:
    p = _path(symbol)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".part")
    tmp.write_text(json.dumps(_mem[symbol]))
    tmp.replace(p)


def after_range(symbol: str, end: date, budget_s: float = 20.0) -> dict:
    """{"interval": "1h", "t": [...], "lo": [...], "hi": [...], "partial": bool}. Reads at most about `budget_s` seconds
    worth of files per call (newest data last); `partial` says some files are still to be read: ask again."""
    files = repo.day_files(symbol)
    t0 = int(datetime(end.year, end.month, end.day, tzinfo=timezone.utc).timestamp()) + 86400
    todo = [(d, p) for d, p in files.items() if d >= end.isoformat()]
    t_end = time.monotonic() + budget_s
    partial = False
    with _lock:
        cache = _load(symbol)
        dirty = False
        for d, p in todo:
            st = p.stat()
            sig = [st.st_size, st.st_mtime_ns]
            if cache.get(d, {}).get("sig") == sig:
                continue
            if time.monotonic() > t_end:
                partial = True
                break
            cache[d] = {"sig": sig, "rows": repo.hourly_range(p, d)}
            dirty = True
        if dirty:
            _save(symbol)
        rows: dict[int, list[float]] = {}
        for d, _ in todo:
            for t, lo, hi in cache.get(d, {}).get("rows", []):
                if t >= t0:
                    r = rows.setdefault(t, [lo, hi])
                    r[0], r[1] = min(r[0], lo), max(r[1], hi)
    ts = sorted(rows)
    return {"interval": "1h", "t": ts, "lo": [rows[t][0] for t in ts], "hi": [rows[t][1] for t in ts], "partial": partial}
