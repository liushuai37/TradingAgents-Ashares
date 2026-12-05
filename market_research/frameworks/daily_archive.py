"""Verified raw daily publications shared by the deterministic daily frameworks."""
from dataclasses import dataclass
from datetime import date, datetime, timezone
from decimal import Decimal
from functools import lru_cache
import json
import logging

from .. import data

log = logging.getLogger(__name__)


@dataclass(eq=False, frozen=True)
class DailyInputs:
    meta: dict
    days: tuple[str, ...]
    bars: dict[str, data.Bar]
    closes: dict[str, Decimal]
    suspended: frozenset[str]
    conflicts: frozenset[str]
    acquired: datetime


@lru_cache(maxsize=2048)
def _header(path, identity):
    envelope = json.loads(path.read_bytes())
    payload = envelope["payload"]
    return payload["symbol"], payload["start"], envelope["data_version"]


@lru_cache(maxsize=8)
def _load(path, identity):
    frozen = data.load_snapshot(path)
    m = frozen.metadata
    bars = {b.date:b for b in frozen.bars}
    days = tuple(sorted(set(bars) | set(m["missing_sessions"]) | set(m["suspended_sessions"])))
    acquired = datetime.fromisoformat(m["snapshot_created_at"])
    if acquired.utcoffset() is None or days[-1] > data.cutoff(acquired).isoformat():
        raise ValueError("归档取得时间不能早于其末日行情。")
    return DailyInputs(m, days, bars, {d:b.raw_close for d,b in bars.items()},
                       frozenset(m["suspended_sessions"]), frozenset(m["suspension_quote_conflicts"]), acquired)


def publications(raw_inputs, symbol=None, accept=None):
    for path in raw_inputs():
        try:
            stat = path.stat()
            identity = stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns
            stock, start, version = _header(path,identity)
            if (symbol and stock != symbol) or (accept and not accept(stock,start,version)):
                continue
            inputs = _load(path,identity)
            m = inputs.meta
            if ((m["symbol"], m["requested_start"], m["data_version"]) == (stock,start,version)
                    and inputs.acquired <= datetime.now(timezone.utc)):
                yield inputs
        except (KeyError, ValueError, TypeError, OSError) as exc:
            log.warning("无法核查日线快照 %s (%s)",path.parent.name,type(exc).__name__)


def market_day(value):
    if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
        raise ValueError("日期需使用 YYYY-MM-DD。")
    if value > data.cutoff().isoformat():
        raise ValueError("该日尚未收盘。")
    return value
