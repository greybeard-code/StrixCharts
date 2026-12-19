"""Chart marks for futures days: stretches without any trades (gaps) and steps in the price where the data changes
contract (rolls). Both were found while the day was stored (repo.utc_day) and sit in the day's meta.json."""
from __future__ import annotations

from datetime import date

from . import archive, repo, store


def for_range(symbol: str, start: str, end: str) -> dict:
    """{"gaps": [[from_s, to_s], ...], "rolls": [{"t": s, "from": price, "to": price}, ...]} for the stored days of the range.
    A silence across midnight (UTC) is found here: the days only know the trades inside them."""
    gaps: list[list[float]] = []
    rolls: list[dict] = []
    prev_last: int | None = None
    for d in archive.day_range(date.fromisoformat(start), date.fromisoformat(end)):
        day = d.isoformat()
        try:
            m = store.read_meta(symbol, day)
        except (OSError, ValueError):
            prev_last = None  # not stored (yet): do not bridge it
            continue
        first, last = m.get("first_ts_ms"), m.get("last_ts_ms")
        if first is None:
            continue  # an empty day: the next one measures from the last trade before it
        if prev_last is not None and first - prev_last >= repo.MIN_GAP_S * 1000 and not repo.normal_closure(prev_last, first):
            gaps.append([prev_last / 1000, first / 1000])
        prev_last = last
        gaps += [[a / 1000, b / 1000] for a, b in m.get("gaps", [])]
        rolls += [{"t": r["ts"] / 1000, "from": r["from"], "to": r["to"]} for r in m.get("rolls", [])]
    gaps.sort()
    return {"gaps": gaps, "rolls": rolls}

