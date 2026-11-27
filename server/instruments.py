"""Search and page locally over shared Tushare instrument snapshots."""
from dataclasses import dataclass, field
from datetime import datetime, timezone
from concurrent.futures import Future, ThreadPoolExecutor
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock
from time import time
from unicodedata import normalize

from fastapi import HTTPException

MAX_CACHE_BYTES = 17 * 1024 * 1024  # 16 MiB directory plus its persisted envelope.


def search_text(value):
    return "".join(normalize("NFKC", value).casefold().split())


def searchable_row(item):
    if not isinstance(item, dict) or not all(isinstance(item.get(k), str) and item[k] for k in ("symbol", "name")):
        raise HTTPException(502, "Tushare 返回的证券条目缺少代码或名称。")
    symbol = search_text(item["symbol"])
    pinyin = item.get("pinyin", "")
    if not isinstance(pinyin, str):
        raise HTTPException(502, "Tushare 返回的证券拼音格式有误。")
    return item, symbol, symbol.partition(".")[0], search_text(item["name"]), search_text(pinyin)


@dataclass
class Snapshot:
    metadata: dict
    rows: list
    updated_at: str

    @classmethod
    def from_result(cls, kind, result, updated_at):
        if not isinstance(result, dict) or result.get("kind") != kind or not isinstance(result.get("items"), list):
            raise HTTPException(502, "Tushare 返回的证券目录格式有误。")
        if not result["items"]:
            raise HTTPException(502, "Tushare 返回了空的证券目录。")
        rows = [searchable_row(item) for item in result["items"]]
        # Browse listed stocks first and preserve this order for equally close matches.
        rows.sort(key=lambda row: (row[0].get("status", "L") != "L", row[1]))
        return cls({k: v for k, v in result.items() if k != "items"}, rows, updated_at)

    def page(self, query, limit, offset, stale):
        term = search_text(query)
        matches = self.rows
        if term:
            buckets = [[], [], []]
            for row in self.rows:
                fields = row[1:]
                if term in fields:
                    buckets[0].append(row)
                elif any(value.startswith(term) for value in fields):
                    buckets[1].append(row)
                elif any(term in value for value in fields):
                    buckets[2].append(row)
            matches = buckets[0] + buckets[1] + buckets[2]
        return {
            **self.metadata, "items": [row[0] for row in matches[offset:offset + limit]],
            "total": len(matches), "directoryTotal": len(self.rows), "offset": offset, "limit": limit,
            "updatedAt": self.updated_at, "stale": stale,
        }


def save_snapshot(cache_dir, snapshot):
    """Atomically replace this class's disk snapshot. An unavailable cache is optional."""
    if cache_dir is None:
        return False
    target = Path(cache_dir) / (snapshot.metadata["kind"] + ".json")
    temporary = None
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile("w", dir=target.parent, suffix=".tmp", encoding="utf-8", delete=False) as stream:
            temporary = Path(stream.name)
            raw = {**snapshot.metadata, "items": [row[0] for row in snapshot.rows]}
            json.dump({"version": 1, "updatedAt": snapshot.updated_at, "directory": raw}, stream,
                      ensure_ascii=False, separators=(",", ":"))
        os.replace(temporary, target)
        temporary = None
        return True
    except OSError:
        return False
    finally:
        if temporary is not None:
            try:
                temporary.unlink()
            except OSError:
                pass


def read_snapshot(cache_dir, kind, now):
    if cache_dir is None:
        return None
    try:
        with (Path(cache_dir) / (kind + ".json")).open("rb") as stream:
            if os.fstat(stream.fileno()).st_size > MAX_CACHE_BYTES:
                return None
            data = json.load(stream)
        if data["version"] != 1:
            return None
        updated = datetime.fromisoformat(data["updatedAt"])
        if updated.tzinfo is None or updated.timestamp() > now:
            return None
        return Snapshot.from_result(kind, data["directory"], data["updatedAt"])
    except (HTTPException, OSError, ValueError, KeyError, TypeError, OverflowError):
        return None


@dataclass
class DirectorySlot:
    lock: Lock = field(default_factory=Lock)
    snapshot: Snapshot | None = None
    restored: bool = False
    expires: float = 0
    retry_at: float = 0
    failure: tuple | None = None
    pending: Future | None = None


class InstrumentDirectory:
    def __init__(self, load, ttl=6 * 3600, retry=30, clock=time, cache_dir=None):
        self.load = load
        self.ttl = ttl
        self.retry = retry
        self.clock = clock
        self.cache_dir = cache_dir
        self.executor = ThreadPoolExecutor(max_workers=3, thread_name_prefix="instruments")
        self.slots = {kind: DirectorySlot() for kind in ("stock", "index", "industry")}

    def close(self):
        self.executor.shutdown(wait=True)

    def _refresh(self, kind, slot):
        try:
            raw = self.load(kind)
            at = self.clock()
            timestamp = datetime.fromtimestamp(at, timezone.utc).isoformat()
            snapshot = Snapshot.from_result(kind, raw, timestamp)
            save_snapshot(self.cache_dir, snapshot)
        except Exception as cause:
            error = cause if isinstance(cause, HTTPException) else HTTPException(502, "无法获取证券目录。")
            with slot.lock:
                slot.failure = (error.status_code, error.detail)
                slot.retry_at = self.clock() + self.retry
                slot.pending = None
            raise error
        with slot.lock:
            slot.snapshot = snapshot
            slot.expires = at + self.ttl
            slot.failure = slot.pending = None
        return snapshot

    def search(self, kind, query, limit, offset):
        slot = self.slots[kind]
        now = self.clock()
        with slot.lock:
            if not slot.restored:
                slot.snapshot = read_snapshot(self.cache_dir, kind, now)
                if slot.snapshot:
                    slot.expires = datetime.fromisoformat(slot.snapshot.updated_at).timestamp() + self.ttl
                slot.restored = True
            stale = now >= slot.expires
            if stale and now >= slot.retry_at and slot.pending is None:
                slot.pending = self.executor.submit(self._refresh, kind, slot)
            snapshot, pending = slot.snapshot, slot.pending
            if snapshot is None and pending is None:
                raise HTTPException(*slot.failure)
        if snapshot is None:
            snapshot, stale = pending.result(), False
        return snapshot.page(query, limit, offset, stale)
