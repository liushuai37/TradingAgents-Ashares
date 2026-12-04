"""Point-in-time projections and deterministic observations from frozen research evidence."""

from bisect import bisect_left
from datetime import date
from math import isfinite
from statistics import fmean


def _day(value):
    if not isinstance(value, str):
        return False
    try:
        return date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def _pick(obj, names):
    return {key: obj[key] for key in names if key in obj}


def _positive(value):
    return type(value) in (int, float) and isfinite(value) and value > 0


def _pct(start, end):
    return (end / start - 1) * 100 if _positive(start) and _positive(end) else None


def _workflow(task):
    return (task.get("config") or {}).get("workflow") or {
        "id": task["input"].get("workflowId", "general")
    }


def _methods(task, evidence):
    workflow = _workflow(task)
    symbol = task["input"]["symbol"]
    for ext in evidence.get("extensions", []):
        result = ext.get("payload")
        if not isinstance(result, dict) or result.get("method") != workflow["id"]:
            continue
        if result.get("symbol") != symbol or result.get("version") != workflow.get(
            "version"
        ):
            continue
        yield result


def _seen(value, cursor):
    return _day(value) and value <= cursor


def _price_view(series, cursor):
    result = _pick(series, ("evidence", "symbol", "currency", "source", "priceBasis"))
    bars = [
        _pick(bar, ("date", "open", "high", "low", "close", "volume", "adjFactor"))
        for bar in series.get("bars", [])
        if _seen(bar.get("date"), cursor)
    ]
    result.update(bars=bars, asOf=bars[-1]["date"] if bars else None)
    return result


def _market_rows(evidence, kind):
    for snap in evidence.get("markets", []):
        market = snap["market"]
        if market["kind"] == kind:
            yield snap["evidence"], market["data"]


def _market_view(evidence, cursor):
    rows, ids = [], set()
    for eid, data in _market_rows(evidence, "breadth"):
        for p in data["points"]:
            if _seen(p["date"], cursor):
                stats = p.get("stats") or {}
                rows.append(
                    {
                        "date": p["date"],
                        "label": "市场上涨占比",
                        "detail": "当日有效涨跌样本",
                        "value": stats.get("advancePct"),
                        "unit": "%",
                        "evidenceIds": [eid],
                    }
                )
                ids.add(eid)
    for eid, data in _market_rows(evidence, "rotation"):
        for p in data["days"]:
            if _seen(p["date"], cursor):
                names = [
                    data["sectors"][i]["name"]
                    for i in p.get("top", [])
                    if 0 <= i < len(data["sectors"])
                ]
                rows.append(
                    {
                        "date": p["date"],
                        "label": "当日前五行业",
                        "detail": "、".join(names),
                        "value": p.get("replacementPct"),
                        "unit": "%",
                        "evidenceIds": [eid],
                    }
                )
                ids.add(eid)
    return rows, ids


def _known_events(method, key, cursor, ids):
    fields = {
        "signals": ("id", "label", "date", "confirmedAt", "direction", "invalidation"),
        "overlays": ("id", "label", "kind", "confirmedAt"),
        "observations": ("date", "label", "detail", "value", "unit"),
    }
    for item in method.get(key, []):
        stamp = (
            item.get("confirmedAt")
            if key != "observations"
            else item.get("confirmedAt", item.get("date"))
        )
        if not _seen(stamp, cursor):
            continue
        row = _pick(item, fields[key])
        if key == "overlays":
            points = item.get("points", [])
            if not points or any(not _seen(p.get("date"), stamp) for p in points):
                continue
            row["points"] = [_pick(p, ("date", "price")) for p in points]
        elif not _seen(row.get("date"), stamp):
            continue
        row["evidenceIds"] = [
            ref
            for ref in item.get("evidenceIds", method.get("evidenceIds", []))
            if ref in ids
        ]
        yield row


def _available_refs(evidence, as_of):
    for snap in evidence.get("extensions", []):
        if _seen(snap.get("asOf"), as_of):
            yield snap["evidence"]
    for snapshot in evidence.get("comparisons", []):
        if _seen(snapshot["comparison"]["query"]["asOf"], as_of):
            yield snapshot["evidence"]


def _replay_methods(task, evidence, as_of):
    for frozen in _methods(task, evidence):
        if frozen["method"] != "chan-theory" or frozen["version"] == "1.0.0":
            yield frozen
            continue
        if frozen["asOf"] == as_of:
            yield frozen
            continue
        # A later revision can move or revoke an earlier candidate. Reconstruct
        # the selected day from its input bars instead of filtering the final drawing.
        from .chanlun.snapshot import daily_snapshot
        from .chanlun.projection import method_result
        for series in evidence.get("series", []):
            if (series["evidence"] in frozen["evidenceIds"] and series["symbol"] == frozen["symbol"]
                    and series.get("priceBasis") == frozen["priceBasis"]):
                snapshot = daily_snapshot(series, date.fromisoformat(as_of))
                if snapshot["rule_version"] != frozen["details"]["rule_version"]:
                    raise ValueError("此项研究的缠论规则版本与当前引擎不一致。")
                if snapshot["data_version"] != frozen["details"]["data_version"]:
                    raise ValueError("缠论回放的行情版本与原研究不一致。")
                yield method_result(snapshot)


def replay(task, evidence, cursor):
    """Show only facts visible by the cursor. Whole-run reports are released on their cutoff."""
    args = task["input"]
    end = args["date"]
    if not _day(cursor):
        raise ValueError("回放日期无效。")
    as_of = min(cursor, end)
    workflow = _workflow(task)
    all_series = [
        s for s in evidence.get("series", []) if s.get("symbol") == args["symbol"]
    ]
    series = [s for s in (_price_view(s, as_of) for s in all_series) if s["bars"]]
    observations, available = _market_view(evidence, as_of)
    available.update(s["evidence"] for s in series)
    available.update(_available_refs(evidence, as_of))
    signals, overlays = [], []
    dates = [b["date"] for s in all_series for b in s.get("bars", [])]
    for method in _replay_methods(task, evidence, as_of):
        signals.extend(_known_events(method, "signals", as_of, available))
        overlays.extend(_known_events(method, "overlays", as_of, available))
        observations.extend(_known_events(method, "observations", as_of, available))
        dates.extend(o.get("date") for o in method.get("observations", []))
        dates.extend(s.get("confirmedAt") for s in method.get("signals", []))
    for kind, field in (("breadth", "points"), ("rotation", "days")):
        dates.extend(
            p["date"] for _, data in _market_rows(evidence, kind) for p in data[field]
        )
    start = min((d for d in dates if _seen(d, end)), default=end)
    return {
        "taskId": task["id"],
        "workflowId": workflow["id"],
        "version": workflow.get("version"),
        "symbol": args["symbol"],
        "mode": args["mode"],
        "asOf": as_of,
        "startDate": start,
        "endDate": end,
        "priceSeries": series,
        "signals": signals,
        "overlays": overlays,
        "observations": sorted(observations, key=lambda o: o["date"]),
        "reportAvailable": task["status"] == "succeeded" and cursor >= end,
    }


def _adjacent(first, cutoff):
    """Overlapping or touching dated samples can extend a quote-count window."""
    return (
        _day(first)
        and (date.fromisoformat(first) - date.fromisoformat(cutoff)).days <= 1
    )


def _extend(original, candidates, cutoff, cursor):
    # Keep one adjacent series if possible. Combining distant snapshots could turn
    # months without observations into a single apparent trading day.
    best, connected = {}, False
    for first_day, timeline in candidates:
        later = {d: v for d, v in timeline if cutoff < d <= cursor}
        adjacent = _adjacent(first_day, cutoff)
        if later and (adjacent, len(later)) > (connected, len(best)):
            best, connected = later, adjacent
    best.update((d, v) for d, v in original if _seen(d, min(cursor, cutoff)))
    return best, connected


def _basis(series):
    return tuple(series.get(k) for k in ("symbol", "source", "priceBasis", "currency"))


def _quotes(symbol, original, verified, refs, cursor, cutoff):
    primary = next(
        (
            s
            for s in original.get("series", [])
            if s.get("symbol") == symbol and s["evidence"] in refs
        ),
        None,
    )
    if primary is None:
        return {}, None, False

    def dated(s):
        return ((b["date"], b) for b in s["bars"])

    candidates = (
        (s["bars"][0]["date"], dated(s))
        for s in verified.get("series", [])
        if s["bars"] and _basis(s) == _basis(primary)
    )
    bars, connected = _extend(dated(primary), candidates, cutoff, cursor)
    return bars, primary.get("priceBasis"), connected


def _schedule(constraints, symbol, fallback, cursor):
    if (
        constraints
        and constraints.get("complete") is True
        and constraints.get("symbol") == symbol
    ):
        sessions = {
            s["date"]: s
            for s in constraints.get("sessions", [])
            if _seen(s.get("date"), cursor)
        }
        return sorted(sessions), sessions
    return sorted(fallback), {}


def _after(days, origin, n):
    i = bisect_left(days, origin)
    if i >= len(days) or days[i] != origin or i + n >= len(days):
        return None
    return days[i + n]


def _empty(signal):
    return {
        "signalId": signal["id"],
        "label": signal["label"],
        "direction": signal["direction"],
        "date": signal["date"],
        "confirmedAt": signal["confirmedAt"],
        "entryDate": signal["confirmedAt"],
        "exitDate": None,
        "observedPct": None,
        "status": "pending",
        "reason": "",
        "scenarioEntryDate": None,
        "scenarioExitDate": None,
        "scenarioPct": None,
        "directionCorrect": None,
        "adjustedObservedPct": None,
        "factorChanged": None,
    }


def _fill(bar, session, buying, slippage):
    if not session or session.get("suspended") is not False:
        return None, "停复牌条件未知或当日停牌"
    if not bar or not _positive(bar.get("volume")):
        return None, "无成交量或缺少行情"
    return _quoted_fill(bar, session, buying, slippage)


def _quoted_fill(bar, session, buying, slippage):
    lower, upper = session.get("lower"), session.get("upper")
    if not all(map(_positive, (lower, upper))) or lower >= upper:
        return None, "缺少可靠的当日涨跌停价格"
    price = bar.get("open" if buying else "close")
    if not _positive(price) or not lower <= price <= upper:
        return None, "缺少有效的进出场价格"
    return _slipped_price(bar, buying, slippage, lower, upper, price)


def _slipped_price(bar, buying, slippage, lower, upper, price):
    if price == (upper if buying else lower):
        return None, "买入开盘触涨停或卖出收盘触跌停"
    price *= 1 + slippage if buying else 1 - slippage
    low, high = bar.get("low"), bar.get("high")
    if not all(map(_positive, (low, high))) or not max(lower, low) <= price <= min(
        upper, high
    ):
        return None, "滑点后的价格超出当日可观察范围"
    return price, None


def _scenario(row, days, sessions, bars, basis, horizon, fees, slip):
    if row["direction"] != "bullish":
        return "仅评估上涨方向的多头持有情景"
    if not sessions or basis != "unadjusted":
        return "缺少完整交易约束或未复权成交价格"
    enter = _after(days, row["confirmedAt"], 1)
    leave = _after(days, enter, horizon) if enter else None
    row.update(scenarioEntryDate=enter, scenarioExitDate=leave)
    if not leave:
        return "T+1 持有情景尚未到期"
    buy, blocked = _fill(bars.get(enter), sessions.get(enter), True, slip)
    if blocked:
        return blocked
    sell, blocked = _fill(bars.get(leave), sessions.get(leave), False, slip)
    if blocked:
        return blocked
    factor_gap = _factor_issue(bars, days, enter, leave)
    if factor_gap:
        return factor_gap
    row["scenarioPct"] = _pct(buy * (1 + fees), sell * (1 - fees))
    return "按双边费用和滑点进行日线情景估算"


def _factor_issue(bars, days, enter, leave):
    factors = [bars.get(d, {}).get("adjFactor") for d in days if enter <= d <= leave]
    if not all(_positive(f) for f in factors):
        return "持仓期间复权因子覆盖不足"
    if len(set(factors)) > 1:
        return "期间复权因子改变，分红送转现金流未经确认"
    return None


def _stock_row(
    signal, task, evidence, verified, cursor, horizon, fees, slip, constraints
):
    row = _empty(signal)
    cutoff = task["input"]["date"]
    bars, basis, connected = _quotes(
        task["input"]["symbol"],
        evidence,
        verified,
        signal["evidenceIds"],
        cursor,
        cutoff,
    )
    days, sessions = _schedule(constraints, task["input"]["symbol"], bars, cursor)
    start = signal["confirmedAt"]
    end = _after(days, start, horizon)
    row.update(
        exitDate=end, calendarBasis="交易日历" if sessions else "个股有日线记录的日期"
    )
    if start not in days:
        row.update(status="unavailable", reason="缺少确认日的日历或行情依据")
        return row
    if end is None:
        return _incomplete_window(row, cursor, sessions, days)
    if end > cutoff and not sessions and not connected:
        row.update(
            status="unavailable",
            exitDate=None,
            reason="两份行情快照之间存在未经日历核实的空窗",
        )
        return row
    if _closing_observation(row, bars.get(start, {}), bars.get(end, {}), basis):
        row["reason"] = _scenario(row, days, sessions, bars, basis, horizon, fees, slip)
    return row


def _incomplete_window(row, cursor, sessions, days):
    if not sessions and days[-1] < cursor:
        row.update(status="unavailable", reason="后续报价覆盖不足，不能确定观察期末")
    else:
        row["reason"] = "观察窗口尚未到期"
    return row


def _closing_observation(row, a, b, basis):
    observed = _pct(a.get("close"), b.get("close"))
    if observed is None:
        row.update(status="unavailable", reason="观察端点缺少同口径收盘价")
        return False
    f1, f2 = a.get("adjFactor"), b.get("adjFactor")
    row.update(
        status="matured",
        observedPct=observed,
        startFactor=f1,
        endFactor=f2,
        directionCorrect=(observed > 0) == (row["direction"] == "bullish")
        if observed
        else None,
    )
    if _positive(f1) and _positive(f2):
        row.update(
            adjustedObservedPct=_pct(a["close"] * f1, b["close"] * f2)
            if basis == "unadjusted"
            else None,
            factorChanged=f1 != f2,
        )
    return True


def _rotation_prices(block):
    codes = [s["code"] for s in block["sectors"]]
    for d in block["days"]:
        closes = dict(zip(codes, d["close"]))
        basket = [codes[i] for i in d["top"] if 0 <= i < len(codes)]
        yield d["date"], (closes, basket)


def _rotation_book(evidence, verified, cutoff, cursor, refs):
    snapshots = [
        data for eid, data in _market_rows(evidence, "rotation") if eid in refs
    ]
    if not snapshots:
        return {}, False
    primary = snapshots[0]
    candidates = (
        (
            (block.get("query") or {}).get("from") or block["days"][0]["date"],
            _rotation_prices(block),
        )
        for _, block in _market_rows(verified, "rotation")
        if block["days"] and block.get("source") == primary.get("source")
    )
    return _extend(_rotation_prices(primary), candidates, cutoff, cursor)


def _rotation_row(signal, evidence, verified, cutoff, cursor, horizon):
    row = _empty(signal)
    book, connected = _rotation_book(
        evidence, verified, cutoff, cursor, signal["evidenceIds"]
    )
    origin = row["entryDate"]
    base, top = book.get(origin, ({}, []))
    end = _after(sorted(book), origin, horizon)
    row.update(
        exitDate=end, excessPp=None, benchmarkPct=None, memberCount=0, benchmarkCount=0
    )
    if len(set(top)) != 5:
        row.update(status="unavailable", reason="信号日缺少完整前五行业篮子")
        return row
    if end is None:
        if max(book) < cursor:
            row.update(
                status="unavailable", reason="行业截面覆盖不足，不能确定观察期末"
            )
        else:
            row["reason"] = "行业观察期尚未到期"
        return row
    if end > cutoff and not connected:
        row.update(
            status="unavailable",
            exitDate=None,
            reason="行业快照区间不连续，观察期无法确定",
        )
        return row
    following = book[end][0]
    return _basket_performance(row, base, top, following)


def _basket_performance(row, base, top, following):
    changes = {code: _pct(price, following.get(code)) for code, price in base.items()}
    selected = [changes.get(code) for code in top]
    row.update(
        memberCount=sum(v is not None for v in selected),
        benchmarkCount=sum(v is not None for v in changes.values()),
    )
    if row["memberCount"] != 5:
        row.update(status="unavailable", reason="到期截面缺少原篮子行业收盘")
        return row
    observed = fmean(selected)
    row.update(
        status="matured", observedPct=observed, reason="固定信号日前五等权行业观察"
    )
    if row["benchmarkCount"] == len(base):
        benchmark = fmean(changes.values())
        row.update(excessPp=observed - benchmark, benchmarkPct=benchmark)
    else:
        row["reason"] += "，原行业全样本基准缺失"
    return row


def _check_evaluation_args(cursor, horizon, fee_bps, slippage_bps):
    if not _day(cursor) or type(horizon) is not int or not 1 <= horizon <= 250:
        raise ValueError("评估日期或观察窗口无效。")
    if not all(
        type(x) in (int, float) and isfinite(x) and 0 <= x < 10000
        for x in (fee_bps, slippage_bps)
    ):
        raise ValueError("费用或滑点无效。")


def evaluate(
    task,
    evidence,
    verification_evidence,
    cursor,
    horizon,
    fee_bps,
    slippage_bps,
    constraints,
):
    """Compare mature close observations; only executable long scenarios get a modeled return."""
    _check_evaluation_args(cursor, horizon, fee_bps, slippage_bps)
    signals = replay(task, evidence, cursor)["signals"]
    is_rotation = _workflow(task)["id"] == "sector-rotation"
    rows = []
    for signal in signals:
        if is_rotation:
            row = _rotation_row(
                signal,
                evidence,
                verification_evidence,
                task["input"]["date"],
                cursor,
                horizon,
            )
        elif signal["direction"] in ("bullish", "bearish"):
            row = _stock_row(
                signal,
                task,
                evidence,
                verification_evidence,
                cursor,
                horizon,
                fee_bps / 10000,
                slippage_bps / 10000,
                constraints,
            )
        else:
            row = _empty(signal)
            row.update(status="unavailable", reason="该观察无可评估的方向")
        rows.append(row)
    return {"summary": _summarize(rows), "rows": rows, "notes": _notes(is_rotation)}


def _summarize(rows):
    mature = [r["observedPct"] for r in rows if r["observedPct"] is not None]
    modeled = [r["scenarioPct"] for r in rows if r["scenarioPct"] is not None]
    return {
        "total": len(rows),
        "matured": len(mature),
        "pending": sum(r["status"] == "pending" for r in rows),
        "unavailable": sum(r["status"] == "unavailable" for r in rows),
        "simulated": len(modeled),
        "meanObservedPct": fmean(mature) if mature else None,
        "meanScenarioPct": fmean(modeled) if modeled else None,
    }


def _notes(is_rotation):
    notes = [
        "观察期从确认日收盘起算，以第 N 个后续交易日收盘为终点；缺少交易日历时按本股有报价日计数。",
        "多头情景按确认后的下一交易日开盘买入，再过 N 个交易日收盘卖出。N=1 表示隔日退出。双边均应用所选费用与滑点。",
        "观察涨跌保留标的原始方向。因子改变时应同时核对复权观察；停牌、涨跌停、零成交量或缺少约束证据的情景保留为空。",
    ]
    if is_rotation:
        notes.append(
            "信号日前五行业等权持有，参照同日整个行业截面的等权变化；保留各自有效成分数。行业指数仅作观察。"
        )
    return notes
