"""Recompute two histories at a common cutoff from immutable daily price evidence."""
from dataclasses import dataclass, replace
from datetime import date, datetime
from decimal import Decimal, InvalidOperation

from ..store import request_hash
from .chart import chart_layers
from .comparison_diff import structure_diff
from .domain import Bar
from .engine import RULE_VERSION, analyze
from .snapshot import snapshot_inputs


@dataclass
class History:
    task_id: str
    series: dict
    context: dict
    bars: dict[str, Bar]
    rows: dict[str, dict]

    @classmethod
    def read(cls, task_id: str, series: dict, cutoff: date, captured_at: datetime | None):
        bars, context = snapshot_inputs(series, cutoff, captured_at)
        by_day = {}
        for bar in bars:
            day = bar.ts.date().isoformat()
            if day in by_day and bar != by_day[day]:
                raise ValueError(f"{day} 同份冻结行情中有冲突日线。")
            by_day[day] = bar
        rows = {}
        for row in series["bars"]:
            day = row["date"]
            if day not in by_day:
                continue
            if day in rows and any(row.get(k) != rows[day].get(k) for k in ("volume", "adjFactor")):
                raise ValueError(f"{day} 同份冻结行情中有冲突日线。")
            rows[day] = row
        if not rows:
            raise ValueError("截至所选日期没有已收盘的冻结行情。")
        return cls(task_id, series, context, by_day, rows)

    def info(self):
        return {"taskId": self.task_id, "evidence": self.series["evidence"], "source": self.series["source"],
                "start": min(self.bars), "end": max(self.bars), "count": len(self.bars),
                "dataVersion": self.context["data_version"]}


def check_extension(base: History, extra: History):
    for key in ("symbol", "source", "priceBasis", "currency"):
        if not base.series.get(key) or base.series.get(key) != extra.series.get(key):
            raise ValueError("扩展证据须与基准使用相同的标的、数据源、价格口径和币种。")
    first = min(base.bars)
    if min(extra.bars) >= first or first not in extra.bars:
        raise ValueError("扩展证据应有更早行情，并覆盖基准首个交易日。")
    last = min(max(base.bars), max(extra.bars))
    base_days = {day for day in base.bars if first <= day <= last}
    extra_days = {day for day in extra.bars if first <= day <= last}
    if base_days != extra_days:
        raise ValueError("两份证据在共同区间内的交易日不一致。")
    for day in sorted(base_days):
        a, b = base.bars[day], extra.bars[day]
        if (a.open, a.high, a.low, a.close) != (b.open, b.high, b.low, b.close):
            raise ValueError(f"{day} 两份行情的 OHLC 冲突，无法拼接。")
        for field in ("volume", "adjFactor"):
            left, right = base.rows[day].get(field), extra.rows[day].get(field)
            if left is not None and right is not None:
                try:
                    matches = Decimal(str(left)) == Decimal(str(right))
                except InvalidOperation:
                    matches = False
                if not matches:
                    raise ValueError(f"{day} 两份行情的成交量或复权因子冲突，无法拼接。")


def _panel(base: History, start: str, extra: History | None = None, *, rule_version):
    first = min(base.bars)
    sources = [base.info()]
    rows = {}
    bars = []
    if extra is not None:
        # Keep the original task's IDs in the overlap. Earliest bars from another
        # task carry a qualified ID since evidence numbers are local to each task.
        for day in sorted(extra.bars):
            if start <= day < first:
                row = extra.bars[day]
                bars.append(replace(row, id=f"{extra.task_id}/{row.id}"))
                rows[day] = extra.rows[day]
        if bars:
            sources.append(extra.info())
    for day in sorted(base.bars):
        if day >= start:
            bars.append(base.bars[day])
            rows[day] = base.rows[day]
    if not bars:
        raise ValueError("起始日到截止日之间没有可用行情。")
    actual_start = min(rows)
    if actual_start == first and len(sources) == 1:
        version = base.context["data_version"]
    else:
        version = request_hash({"sources": sources, "start": actual_start, "end": max(rows)}, None)
    result = analyze(bars, **{**base.context, "data_version": version}, rule_version=rule_version)
    return {"start": actual_start, "end": max(rows), "bars": list(rows.values()), "dataVersion": version,
            "sources": sources, "chart_layers": chart_layers(result), "coverage": result["coverage"]}


def compare(base: History, mode: str, start: date, baseline_start: date | None, extra: History | None,
            *, rule_version=RULE_VERSION):
    first = min(base.bars)
    anchor = baseline_start.isoformat() if baseline_start else first
    requested = start.isoformat()
    if anchor < first or anchor > max(base.bars):
        raise ValueError("基准起始日超出其冻结行情范围。")
    if extra is not None:
        if mode != "expand":
            raise ValueError("调整起始点只使用基准行情。")
        check_extension(base, extra)
    if requested < (min(extra.bars) if extra else first):
        raise ValueError("所选起始日早于可用行情，请选择覆盖更早交易日的同源冻结证据。")
    baseline = _panel(base, anchor, rule_version=rule_version)
    comparison = _panel(base, requested, extra, rule_version=rule_version)
    if mode == "expand" and comparison["start"] >= baseline["start"]:
        raise ValueError("扩大范围须比基准图多包含至少一个更早的交易日。")
    if mode == "start" and comparison["start"] <= baseline["start"]:
        raise ValueError("调整起始点须从基准之后的另一根日线开始。")
    common_start = max(baseline["start"], comparison["start"])
    return {"mode": mode, "asOf": base.context["as_of"].date().isoformat(), "symbol": base.series["symbol"],
            "priceBasis": base.series["priceBasis"], "ruleVersion": rule_version, "baseline": baseline,
            "comparison": comparison, "commonStart": common_start, "commonEnd": baseline["end"],
            "diff": structure_diff(baseline["chart_layers"], comparison["chart_layers"], common_start)}
