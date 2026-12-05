"""Compare frozen daily snapshots and walk-forward replay. See docs/chanlun-validation.md."""
import argparse
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from hashlib import sha256
import json
from pathlib import Path
import sys
from time import perf_counter

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server.chanlun.domain import Bar
from server.chanlun.engine import RULE_VERSION, SUPPORTED_RULE_VERSIONS, analyze
from server.chanlun.replay import ENTITY_GROUPS, replay_frames
from server.review_calculations import _scenario


def iso_day(raw):
    return datetime.strptime(raw, "%Y%m%d").date().isoformat()


def read_queries(path):
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    queries = data if isinstance(data, list) else [data]
    rows = {}
    for query in queries:
        if query["truncated"] or query["matched"] != len(query["rows"]):
            raise ValueError("需要完整的冻结查询，无法使用截断响应。")
        records = rows.setdefault(query["dataset"], [])
        records.extend(dict(zip(query["fields"], row, strict=True)) for row in query["rows"])
    symbols = {r["ts_code"] for rows_ in rows.values() for r in rows_ if "ts_code" in r}
    if len(symbols) != 1 or not rows.get("daily"):
        raise ValueError("输入须包含单一证券的未复权日线。")
    return queries, rows, symbols.pop()


def verify_constraints(queries, raw, daily, days, symbol, signals):
    required = ("trade_cal", "stk_limit", "suspend_d", "adj_factor")
    if not all(dataset in raw for dataset in required):
        return {"status": "missing_execution_inputs", "simulated": 0}
    expected_exchange = {"SZ": "SZSE", "SH": "SSE"}.get(symbol.rsplit(".", 1)[-1])
    if not expected_exchange or any(r["exchange"] != expected_exchange for r in raw["trade_cal"]):
        return {"status": "exchange_calendar_unverified", "simulated": 0}
    # A complete empty query is distinct from missing suspension data. Require
    # explicit coverage for each calendar day including holidays and suspension gaps.
    d = date.fromisoformat(days[0])
    last = date.fromisoformat(days[-1])
    calendar = {iso_day(r["cal_date"]): r for r in raw["trade_cal"]}
    while d <= last:
        iso = d.isoformat()
        coverage = [q for q in queries if q["dataset"] == "suspend_d" and q["symbol"] == symbol
                    and q["from"] <= iso <= q["asOf"]]
        if iso not in calendar or not coverage:
            return {"status": "incomplete_calendar_or_suspensions", "simulated": 0}
        d += timedelta(days=1)
    open_days = sorted(d for d, row in calendar.items() if days[0] <= d <= days[-1] and str(row["is_open"]) == "1")
    if not set(days) <= set(open_days):
        raise ValueError("冻结报价包含日历标示休市的日期。")
    factors = {iso_day(r["trade_date"]): r["adj_factor"] for r in raw["adj_factor"]}
    limits = {iso_day(r["trade_date"]): r for r in raw["stk_limit"]}
    suspended = {iso_day(r["trade_date"]) for r in raw["suspend_d"] if r["suspend_type"] == "S" or r.get("suspend_timing")}
    sessions = {d: {"lower": r["down_limit"], "upper": r["up_limit"], "suspended": d in suspended}
                for d, r in limits.items()}
    quotes = {iso_day(r["trade_date"]): {**r, "volume": None if r.get("vol") is None else r["vol"] * 100,
                                         "adjFactor": factors.get(iso_day(r["trade_date"]))}
              for r in daily}

    def scenario(confirmed, kind, conditions, fee=0.0005, slip=0.0005):
        row = {"confirmedAt": confirmed, "direction": "bullish" if kind.startswith("B") else "bearish", "scenarioPct": None}
        row["reason"] = _scenario(row, open_days, conditions, quotes, "unadjusted", 1, fee, slip)
        if row["scenarioPct"] is not None and not confirmed < row["scenarioEntryDate"] < row["scenarioExitDate"]:
            raise AssertionError("情景成交时间早于确认或违反 T+1。")
        return row

    observed = [dict(id=s["id"], kind=s["kind"], **scenario(s["confirmedAt"], s["kind"], sessions)) for s in signals]
    control = scenario(days[0], "B-control", sessions)
    blocked = []
    if control["scenarioPct"] is not None:
        costless = scenario(days[0], "B-control", sessions, fee=0, slip=0)
        if costless["scenarioPct"] is None or control["scenarioPct"] >= costless["scenarioPct"]:
            raise AssertionError("费用与滑点核验失败。")
        enter = control["scenarioEntryDate"]
        for name, override in [("suspension", {"suspended": True}), ("limit_up", {"upper": quotes[enter]["open"]}),
                               ("missing_limit", {"upper": None})]:
            case = scenario(days[0], "B-control", {**sessions, enter: {**sessions[enter], **override}})
            if case["scenarioPct"] is not None:
                raise AssertionError(name)
            blocked.append(name)
        if scenario(days[0], "S-control", sessions)["scenarioPct"] is not None:
            raise AssertionError("卖点被用作开空成交。")
        blocked.append("sell_only")
    return {"status": "checked", "signals": observed, "simulated": sum(r["scenarioPct"] is not None for r in observed),
            "feeBpsPerSide": 5, "slippageBpsPerSide": 5, "firstDayControlOnly": control, "blockedControls": blocked}


def validate(path, split, rule_version=RULE_VERSION):
    queries, raw, symbol = read_queries(path)
    daily = sorted(raw["daily"], key=lambda row: row["trade_date"])
    fingerprint = sha256(json.dumps(daily, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    bars, days = [], []
    for row in daily:
        day = iso_day(row["trade_date"])
        if days and days[-1] == day:
            raise ValueError("冻结日线查询日期重叠。")
        days.append(day)
        close = datetime.fromisoformat(day + "T15:00:00").replace(tzinfo=timezone(timedelta(hours=8)))
        bars.append(Bar(symbol + ":" + day, close, close + timedelta(hours=1),
                        *(Decimal(str(row[k])) for k in ("low", "high", "open", "close"))))
    holdout = [d for d in days if d >= split.isoformat()]
    if not holdout or len(holdout) == len(days):
        raise ValueError("切割日须同时保留预热日和样本外交易日。")
    args = dict(symbol=symbol, period="day", price_basis="unadjusted", data_version=fingerprint, rule_version=rule_version)
    observed, locked, signals = Counter(), {}, {}
    compared_days = []
    started = perf_counter()
    for i, (state, delta) in enumerate(replay_frames(bars, as_of=bars[-1].available_at, **args)):
        at = bars[i].available_at
        if days[i] < holdout[0]:
            continue
        if state["as_of"] != at or state != analyze(bars, as_of=at, **args):
            raise AssertionError(f"{days[i]} 截止日全量与逐日回放不同")
        compared_days.append(days[i])
        current_locked = set()
        for group in ENTITY_GROUPS:
            for obj in state[group]:
                if any(obj.get(k) and obj[k] > at for k in ("available_at", "revision_available_at", "confirmed_at", "endpoint_at")):
                    raise AssertionError(f"{days[i]} 出现未来结构 {obj['id']}")
                if group in ("strokes", "segments") and obj["status"] == "confirmed":
                    key = (group, obj["id"])
                    current_locked.add(key)
                    if obj != locked.setdefault(key, obj):
                        raise AssertionError(f"已确认笔段发生无声改写 {obj['id']}")
        if current_locked != set(locked):
            raise AssertionError(f"{days[i]} 已确认笔段消失")
        observed.update(f"{e['group']}:{e['action']}" for e in delta)
        for signal in state["signals"]:
            if signal["status"] == "confirmed" and signal["id"] not in signals:
                known = signal["confirmed_at"].date().isoformat()
                if known >= holdout[0]:
                    if known != days[i]:
                        raise AssertionError(f"信号首次发布回填至更早日期 {signal['id']}")
                    signals[signal["id"]] = dict(id=signal["id"], kind=signal["kind"], confirmedAt=known)
    if compared_days != holdout:
        raise AssertionError("回放遗漏了样本外日期。")
    duration = perf_counter() - started
    started = perf_counter()
    final = analyze(bars, as_of=bars[-1].available_at, **args)
    batch_time = perf_counter() - started
    return {"symbol": symbol, "dateFrom": days[0], "dateThrough": days[-1], "bars": len(bars), "sha256": fingerprint,
            "warmup": len(bars)-len(holdout), "holdoutFrom": holdout[0], "holdoutThrough": holdout[-1],
            "equalHoldoutFrames": len(holdout), "ruleVersion": final["rule_version"],
            "atFinalDate": {g: dict(Counter(r["status"] for r in final[g])) for g in ENTITY_GROUPS},
            "holdoutEvents": dict(observed), "confirmedHoldoutSignals": list(signals.values()),
            "execution": verify_constraints(queries, raw, daily, holdout, symbol, signals.values()),
            "timingSeconds": {"walkForwardChecks": round(duration, 3), "fullBatch": round(batch_time, 3)},
            "originalChartReview": "awaiting_double_annotation"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path, help="One complete local daily query response or an array of frozen queries")
    parser.add_argument("--split", required=True, type=date.fromisoformat, help="First holdout date (YYYY-MM-DD)")
    parser.add_argument("--rule-version", choices=SUPPORTED_RULE_VERSIONS, default=RULE_VERSION)
    args = parser.parse_args()
    print(json.dumps(validate(args.snapshot, args.split, args.rule_version), ensure_ascii=False, indent=2))
