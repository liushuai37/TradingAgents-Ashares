"""Replay the price-evidence-review 5d audit on the raw CNY closes of a verified daily archive."""
from bisect import bisect_right, bisect_left
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from functools import lru_cache
import json
import logging

from .. import data
from .archives import snapshot_files
from .contract import Capabilities, state_identity

ID = "price-evidence"
RULE = "price-evidence-review/1.0.0/raw-daily-v1"
PARAMETERS = {"window": "5d", "calendarDays": 7, "priceBasis": "unadjusted", "currency": "CNY"}
OPERATIONS = ("getSnapshot", "replay")
log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Inputs:
    meta: dict
    days: tuple[str, ...]
    closes: dict[str, Decimal]
    suspended: frozenset[str]
    conflicts: frozenset[str]


@lru_cache(maxsize=2048)
def _identity(path, file_identity):
    # Cache the lightweight directory separately so resolving one instrument does not load all OHLC histories.
    envelope = json.loads(path.read_bytes())
    payload = envelope["payload"]
    state = state_identity(framework=ID, symbol=payload["symbol"], sampling="1d", t0=payload["start"],
                           parameters=PARAMETERS, rule_version=RULE, data_version=envelope["data_version"])
    return payload["symbol"], state, envelope["data_version"]


@lru_cache(maxsize=8)
def _load(path, file_identity):
    # Published files are immutable. A replacement invalidates this cache and must pass its own content hash.
    frozen = data.load_snapshot(path)
    meta = frozen.metadata
    closes = {b.date: b.raw_close for b in frozen.bars}
    days = sorted(set(closes) | set(meta["missing_sessions"]) | set(meta["suspended_sessions"]))
    return Inputs(meta, tuple(days), closes, frozenset(meta["suspended_sessions"]),
                  frozenset(meta["suspension_quote_conflicts"]))


def _iso(value):
    if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
        raise ValueError("日期需使用 YYYY-MM-DD。")
    if value > data.cutoff().isoformat():
        raise ValueError("该日尚未收盘。")
    return value


class PriceEvidence:
    def __init__(self, raw_inputs=snapshot_files):
        self._raw_inputs = raw_inputs

    def get_capabilities(self):
        return Capabilities(ID, "日线行情证据复核", "使用冻结的个股未复权收盘价核对近五日窗口、涨跌幅与缺口。",
                            ID, ("1d",), OPERATIONS, ("price-evidence-review",), ("query_framework_state",))

    def _versions(self, symbol=None, wanted=None):
        versions = {}
        for path in self._raw_inputs():
            try:
                stat = path.stat()
                identity = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
                stock, state_id, version = _identity(path, identity)
                if (symbol and symbol != stock) or (wanted and wanted != state_id):
                    continue
                inputs = _load(path, identity)
                m = inputs.meta
                acquired = datetime.fromisoformat(m["snapshot_created_at"])
                if (m["symbol"] != stock or m["data_version"] != version or acquired.utcoffset() is None
                        or acquired > datetime.now(timezone.utc) or inputs.days[-1] > data.cutoff(acquired).isoformat()):
                    continue
                # Identical snapshots fetched more than once can be used from the earliest provable acquisition.
                if state_id not in versions or acquired < datetime.fromisoformat(
                        versions[state_id].meta["snapshot_created_at"]):
                    versions[state_id] = inputs
            except (KeyError, ValueError, TypeError, OSError) as exc:
                log.warning("无法核查行情复核快照 %s (%s)", path.parent.name, type(exc).__name__)
        return versions

    def _resolve(self, state_id):
        try:
            return self._versions(wanted=state_id)[state_id]
        except KeyError:
            raise KeyError("找不到此版本的原始日线快照。") from None

    def _fields(self, state_id, inputs, day):
        m = inputs.meta
        return {"frameworkId": ID, "stateId": state_id, "runId": state_id, "symbol": m["symbol"],
                "variant": "5d", "t0": m["requested_start"], "actualStart": inputs.days[0], "asOf": day,
                "samplingPeriod": "1d", "parameters": dict(PARAMETERS), "ruleVersion": RULE,
                "dataVersion": m["data_version"], "sourceRetrievedAt": m["snapshot_created_at"],
                "viewerUrl": f"/api/research/frameworks/{ID}/states/{state_id}?asOf={day}&projection=full"}

    def states(self, symbol=None):
        return {"states": [{**self._fields(key, inputs, inputs.days[-1]), "operations": list(OPERATIONS),
                            "firstObservation": inputs.days[0], "lastObservation": inputs.days[-1]}
                           for key, inputs in sorted(self._versions(symbol).items())]}

    def _snapshot(self, state_id, inputs, day):
        start = (date.fromisoformat(day) - timedelta(days=PARAMETERS["calendarDays"] - 1)).isoformat()
        window = inputs.days[bisect_left(inputs.days, start):bisect_right(inputs.days, day)]
        rows, missing, suspended, valid = [], [], [], []
        for observed in window:
            raw = inputs.closes.get(observed)
            if raw is not None and observed not in inputs.conflicts:
                item = {"date": observed, "close": float(raw), "status": "observed"}
                valid.append((observed, raw))
            elif observed in inputs.suspended:
                item = {"date": observed, "close": None, "status": "suspended"}
                suspended.append(observed)
            else:
                item = {"date": observed, "close": None, "status": "missing"}
                if observed in inputs.conflicts:
                    item["reason"] = "suspension_quote_conflict"
                missing.append(observed)
            rows.append(item)
        def endpoint(index):
            return {"date": valid[index][0], "close": float(valid[index][1])} if valid else None
        change = float((valid[-1][1] / valid[0][1] - 1) * 100) if len(valid) > 1 else None
        summary = {"counts": {"bars": len(valid)}, "observations": len(rows), "missingCloses": len(rows) - len(valid),
                   "first": endpoint(0), "last": endpoint(-1), "changePct": change,
                   "priceBasis": "unadjusted", "currency": "CNY", "priceSource": inputs.meta["source"],
                   "complete": not missing and start >= inputs.meta["requested_start"],
                   "missingSessions": missing, "suspendedSessions": suspended,
                   "windowStart": start, "windowEnd": day, "methodId": "price-evidence-review", "methodVersion": "1.0.0"}
        return {**self._fields(state_id, inputs, day), "summary": summary, "snapshot": {"rows": rows}}

    def get_snapshot(self, state_id, as_of=None):
        inputs = self._resolve(state_id)
        day = inputs.days[-1] if as_of is None else _iso(as_of)
        index = bisect_left(inputs.days, day)
        if index == len(inputs.days) or inputs.days[index] != day:
            raise KeyError("该日期没有归档的开市日观察。")
        return self._snapshot(state_id, inputs, day)

    def replay(self, state_id, as_of):
        return self.get_snapshot(state_id, as_of)

    def observe_at_or_before(self, state_id, cutoff):
        inputs = self._resolve(state_id)
        index = bisect_right(inputs.days, _iso(cutoff)) - 1
        if index < 0:
            raise KeyError("研究截止日前没有可用的归档日线。")
        return self._snapshot(state_id, inputs, inputs.days[index])

    def get_events(self, state_id, as_of=None, *, after=None, limit=50):
        raise NotImplementedError("此框架提供行情观察，未定义交易触发事件。")
