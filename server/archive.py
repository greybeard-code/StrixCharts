"""Download Binance USDT-M futures aggTrades archives and turn them into the compact day store.

Flow per day: download zip (checksum verified) -> read trades -> store.build_day (verified)
-> delete the zip. Days saved by m01/m02 (data/trades/*.parquet) are migrated without re-downloading.
"""
from __future__ import annotations

import hashlib
import shutil
import ssl
import threading
import zipfile
from datetime import date, timedelta
from pathlib import Path
from typing import Callable

import httpx
import polars as pl
import truststore

from . import local, repo, store
from .config import ARCHIVE_BASE, DATA_DIR, OLD_TRADES_DIR, RAW_DIR, SYMBOLS, TMP_DIR

Progress = Callable[[str, float | None], None]  # (message, fraction 0..1 or None)

_day_locks: dict[tuple[str, str], threading.Lock] = {}
_locks_guard = threading.Lock()


class ArchiveError(Exception):
    pass


def _remove(path: Path) -> None:
    """Delete a file, but only inside this app's own data folder (your source files are never touched)."""
    if not path.resolve().is_relative_to(DATA_DIR.resolve()):
        raise RuntimeError(f"Refusing to delete {path}: it is outside the data folder")
    path.unlink(missing_ok=True)


def _lock_for(symbol: str, day: str) -> threading.Lock:
    with _locks_guard:
        return _day_locks.setdefault((symbol, day), threading.Lock())


def day_range(start: date, end: date) -> list[date]:
    return [start + timedelta(days=i) for i in range((end - start).days + 1)]


def data_days(symbol: str, start: date, end: date) -> list[str]:
    """The days of a range that have data to show. Binance: every day (each must be prepared). Local data: the days
    that were built from the files (weekends, holidays and days without a file are simply not there)."""
    days = [d.isoformat() for d in day_range(start, end)]
    if local.is_local(symbol):
        return [d for d in days if store.is_complete(symbol, d)]
    return days


def ensure_local(symbol: str, days: list[str], progress: Progress) -> tuple[list[str], bool]:
    """Local data: build every day of `days` that the files hold and that is not built yet (or whose files changed).
    Returns the days that have data, and whether anything was built or removed."""
    changed = False
    try:
        files = local.files_for(symbol, days, progress)
        have = [d for d in days if files[d]]
        if not have:
            span = days[0] if len(days) == 1 else f"{days[0]} to {days[-1]}"
            raise ArchiveError(f"No {symbol} trades for {span} in the data folder (weekend, holiday or no file for it).")
        for i, d in enumerate(have):
            sig = local.source_sig(files[d])
            with _lock_for(symbol, d):
                if store.is_complete(symbol, d) and store.read_meta(symbol, d).get("source") == sig:
                    continue
                progress(f"Building {symbol} {d} from local files ({i + 1} of {len(have)})...", i / len(have))
                trades, notes = local.read_day(symbol, d, files[d])
                store.build_day(symbol, d, trades, {"source": sig, **notes})
                changed = True
        # a day built earlier whose files are gone: not shown any more
        for d in days:
            if not files[d] and store.is_complete(symbol, d) and "source" in store.read_meta(symbol, d):
                shutil.rmtree(store.day_dir(symbol, d), ignore_errors=True)
                changed = True
        return have, changed
    except (local.LocalError, store.StoreError) as e:
        raise ArchiveError(str(e)) from e


def old_trades_path(symbol: str, day: str) -> Path:
    return OLD_TRADES_DIR / symbol / f"{day}.parquet"


def is_cached(symbol: str, day: str) -> bool:
    if not store.is_complete(symbol, day):
        return False
    if SYMBOLS.get(symbol, {}).get("source") == "futures":  # (days stored before a newer version of the reader are rebuilt)
        try:
            return store.read_meta(symbol, day).get("source_rev", 0) >= repo.REV
        except (OSError, ValueError):
            return False
    return True


def _download(symbol: str, day: str, progress: Progress) -> Path:
    name = f"{symbol}-aggTrades-{day}.zip"
    url = f"{ARCHIVE_BASE}/{symbol}/{name}"
    dest = RAW_DIR / symbol / name
    if dest.exists():
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)

    # truststore = use the Windows certificate store (works behind antivirus / company HTTPS inspection)
    ssl_ctx = truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    with httpx.Client(timeout=httpx.Timeout(30.0, read=120.0), follow_redirects=True,
                      verify=ssl_ctx) as client:
        cs = client.get(url + ".CHECKSUM")
        if cs.status_code == 404:
            raise ArchiveError(
                f"No Binance archive for {symbol} on {day}. Archives appear the day after; "
                "very recent dates or dates before the symbol was listed are not available."
            )
        cs.raise_for_status()
        expected = cs.text.split()[0].strip().lower()

        part = dest.with_suffix(".zip.part")
        sha = hashlib.sha256()
        with client.stream("GET", url) as r:
            r.raise_for_status()
            total = int(r.headers.get("Content-Length", 0)) or None
            done = 0
            with open(part, "wb") as f:
                for chunk in r.iter_bytes(1 << 20):
                    f.write(chunk)
                    sha.update(chunk)
                    done += len(chunk)
                    mb = f"{done / 1e6:.0f}" + (f" / {total / 1e6:.0f}" if total else "")
                    progress(f"Downloading {symbol} {day}: {mb} MB", done / total if total else None)

    if sha.hexdigest() != expected:
        _remove(part)
        raise ArchiveError(f"Checksum mismatch for {name}; please try again.")
    part.replace(dest)
    return dest


def _read_zip(symbol: str, day: str, zip_path: Path) -> pl.DataFrame:
    work = TMP_DIR / f"{symbol}-{day}"
    work.mkdir(parents=True, exist_ok=True)
    try:
        with zipfile.ZipFile(zip_path) as zf:
            member = next(n for n in zf.namelist() if n.endswith(".csv"))
            csv_path = work / "trades.csv"
            with zf.open(member) as src, open(csv_path, "wb") as dst:
                shutil.copyfileobj(src, dst, 1 << 20)

        # Older archives have no header row; newer ones do.
        with open(csv_path, "r", encoding="utf-8") as f:
            has_header = not f.readline()[:1].isdigit()

        cols = ["agg_trade_id", "price", "quantity", "first_trade_id",
                "last_trade_id", "transact_time", "is_buyer_maker"]
        lf = pl.scan_csv(
            csv_path,
            has_header=has_header,
            new_columns=cols,
            schema_overrides={"agg_trade_id": pl.Int64, "price": pl.Float64, "quantity": pl.Float64,
                              "transact_time": pl.Int64, "is_buyer_maker": pl.String},
        )
        ts = pl.col("transact_time")
        df = (
            lf.select(
                id=pl.col("agg_trade_id"),
                # guard: some Binance archives use microseconds
                ts=pl.when(ts > 10**14).then(ts // 1000).otherwise(ts),
                price=pl.col("price"),
                qty=pl.col("quantity"),
                buyer_maker=pl.col("is_buyer_maker").str.to_lowercase() == "true",
            )
            .collect()
            .sort("id")  # exchange order = true trade sequence
            .drop("id")
        )
    finally:
        shutil.rmtree(work, ignore_errors=True)
    if df.height == 0:
        raise ArchiveError(f"Archive for {symbol} {day} is empty.")
    return df


def cleanup_raw() -> int:
    """Delete downloaded zips (and m01/m02 files) whose day is already in the new store. Returns bytes freed."""
    freed = 0
    for z in RAW_DIR.glob("*/*-aggTrades-*.zip"):
        symbol, day = z.parent.name, z.stem.rsplit("-aggTrades-", 1)[-1]
        if is_cached(symbol, day):
            freed += z.stat().st_size
            _remove(z)
    for f in OLD_TRADES_DIR.glob("*/*.parquet"):
        if is_cached(f.parent.name, f.stem):
            freed += f.stat().st_size
            _remove(f)
    return freed


def ensure_day(symbol: str, day: str, progress: Progress) -> None:
    """Make sure one day is in the store. Raw inputs are deleted once the day is built and verified."""
    with _lock_for(symbol, day):
        if is_cached(symbol, day):
            return
        if SYMBOLS.get(symbol, {}).get("source") == "futures":
            return _ensure_futures_day(symbol, day, progress)
        old = old_trades_path(symbol, day)
        try:
            if old.exists():
                progress(f"Upgrading stored data for {symbol} {day}...", None)
                store.build_day(symbol, day, pl.read_parquet(old))
                _remove(old)
            else:
                # (days stored by m03-m07 come through here too: they lack data the replay needs)
                zip_path = _download(symbol, day, progress)
                progress(f"Processing {symbol} {day}...", None)
                store.build_day(symbol, day, _read_zip(symbol, day, zip_path))
                _remove(zip_path)
        except store.StoreError as e:
            raise ArchiveError(str(e)) from e


def _ensure_futures_day(symbol: str, day: str, progress: Progress) -> None:
    """Build one UTC day from the futures tick files (read only). A day without trades becomes a valid empty day."""
    progress(f"Reading {symbol} {day} from the data folder...", None)
    try:
        res = repo.utc_day(symbol, day)
        if res.trades.height == 0:
            sym = SYMBOLS[symbol]
            store.build_empty_day(symbol, day, sym["precision"], 0, res.meta)
        else:
            progress(f"Processing {symbol} {day}...", None)
            store.build_day(symbol, day, res.trades, res.meta)
    except (repo.RepoError, store.StoreError) as e:
        raise ArchiveError(str(e)) from e
