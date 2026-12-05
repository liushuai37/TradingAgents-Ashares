"""Object-level audit of two rule implementations on one archived daily prefix."""

import hashlib
import json
from collections import Counter
from datetime import datetime
from decimal import Decimal

from server.chanlun.centers import RULE as CENTER_RULE
from server.chanlun.comparison_diff import match_unique
from server.chanlun.domain import Bar
from server.chanlun.engine import analyze
from server.chanlun.segments import RULE as SEGMENT_RULE
from server.chanlun.strokes import RULE as STROKE_RULE

from .. import geometry, morphology
from ..experiment import LAYERS, calculate

AUDIT_VERSION = "chanlun-object-audit/1"
PRICE_BASIS = "hfq:raw*adj_factor"
LAYOUT = (
    ("merged", "包含处理 K 线", "核对首末交易日、方向、高低价及其来源日与确认时点。"),
    ("fractals", "分型", "按顶底方向和极值日匹配，核对价格及首次可见和确认日期。"),
    ("strokes", "笔", "严格规则约束全区间极值并保留两条可变尾笔。程序库用已确认分型和反向合格笔封存。"),
    ("segments", "线段", "严格规则保留待裁决边界。程序库输出实验性特征序列裁决。"),
    ("centers", "递归中枢", "按层级匹配。严格规则要求合格下级结构非零宽重叠，程序库允许单点交集。"),
    ("moves", "递归走势", "严格规则记录尾部分类，程序库也记录实验性已完成走势。等级相同才匹配。"),
    ("strokeCenters", "笔级中枢", "严格引擎的 L0 连续已确认笔重叠观察。程序库没有同口径的独立输出。"),
    ("strokeMoves", "笔级走势", "严格引擎的 L0 笔级走势观察。程序库没有同口径的独立输出。"),
)
PRICE_FIELDS = {
    "merged": ("low", "high"), "fractals": ("price",),
    "strokes": ("start_price", "end_price"), "segments": ("start_price", "end_price"),
    "centers": ("zd", "zg", "dd", "gg"), "strokeCenters": ("zd", "zg", "dd", "gg"),
}


def _price(value):
    # Keep every decimal place of the input (including values exceeding the
    # Decimal context precision), removing only representational trailing zeros.
    value = format(Decimal(value), "f")
    return value.rstrip("0").rstrip(".") if "." in value else value


def _day(value):
    return value.date().isoformat() if isinstance(value, datetime) else value


def _close(day):
    return datetime.fromisoformat(day + "T15:00:00+08:00")


def _inputs(raw, start, until):
    bars = []
    digest = hashlib.sha256()
    previous = None
    for row in raw:
        day = row["date"]
        if not start <= day <= until or previous is not None and day <= previous:
            raise ValueError("校勘输入超出已发布观察区间，或交易日顺序无效")
        ts = _close(day)
        o, h, l, c = (Decimal(str(row[key])) for key in ("open", "high", "low", "close"))
        bars.append(Bar(day, ts, ts, l, h, o, c))
        digest.update((json.dumps([day, *map(_price, (o, h, l, c))], separators=(",", ":")) + "\n").encode())
        previous = day
    if not bars:
        raise ValueError("缺少该观察日已冻结的后复权行情")
    return bars, digest.hexdigest()


def _object(layer, row, library):
    if library:
        start = row.get("start_at", row["endpoint_at"])
        end = row.get("end_at", row["endpoint_at"])
        direction = row["kind"] if layer == "fractals" else row.get("direction")
        seen = row.get("first_seen_at", row["available_at"])
    else:
        start, end, direction, seen = row["start"], row["end"], row.get("direction"), row["first_seen_at"]
    out = {
        "id": row["id"], "level": row.get("structural_level", row.get("level", 0)),
        "start": _day(start), "end": _day(end), "direction": direction, "status": row["status"],
        "firstSeenAt": _day(seen), "confirmedAt": _day(row["confirmed_at"]),
    }
    for key in PRICE_FIELDS.get(layer, ()):
        out[{"start_price": "startPrice", "end_price": "endPrice"}.get(key, key)] = _price(row[key])
    if layer == "merged":
        out.update(lowAt=_day(row["low_at"]), highAt=_day(row["high_at"]))
    if layer in ("moves", "strokeMoves"):
        classification = row.get("classification", row.get("type"))
        out["classification"] = {"trend_up": "up", "trend_down": "down"}.get(classification, classification)
        if row.get("observed_at"):
            out["observedAt"] = _day(row["observed_at"])
    return out


def _differences(layer, a, b):
    # IDs belong to the respective rule systems. The public samples keep native
    # statuses. "forming" and "candidate" are comparable unsealed observations.
    fields = (a.keys() & b.keys()) - {"id", "observedAt"}
    if layer == "centers":
        fields = fields - {"direction"}  # the library does not assign center direction
    def value(obj, key):
        v = obj[key]
        return "candidate" if key == "status" and v == "forming" else v
    return sorted(field for field in fields if value(a, field) != value(b, field))


def _layer(layer, label, note, strict, library, limit):
    left = {i: _object(layer, row, False) for i, row in enumerate(strict)}
    right = {i: _object(layer, row, True) for i, row in enumerate(library or ())}
    counts = Counter()
    examples = {}
    first_difference = first_order = None

    def confirmation_range(objects):
        dates = [r["confirmedAt"] for r in objects.values() if r["confirmedAt"]]
        return {"first": min(dates), "last": max(dates)} if dates else None

    ranges = {"strict": confirmation_range(left), "library": confirmation_range(right)}

    def record(kind, a, b, fields=()):
        nonlocal first_difference, first_order
        counts[kind] += 1
        bucket = examples.setdefault(kind, [])
        sample = {"kind": kind, "strict": a, "library": b, "differences": list(fields)}
        if len(bucket) < limit:
            bucket.append(sample)
        if kind != "equal" and library is not None:
            # Earliest visible object among differences still represented at this
            # T1. A snapshot alone cannot prove the first historical divergence.
            dates = [r["firstSeenAt"] or r.get("observedAt") or r["confirmedAt"] for r in (a, b) if r]
            seen = min((d for d in dates if d), default=None)
            order = (seen or "9999-12-31", (a or b)["start"], (a or b)["id"])
            if seen and (first_order is None or order < first_order):
                first_difference, first_order = sample, order

    # Same level, and for oriented primitives same direction. Match both
    # endpoints first. A single common endpoint identifies a redraw only when
    # it is unique on each side. Ambiguous groups stay unpaired.
    for anchors in (("start", "end"), ("start",), ("end",)):
        def identity(row, anchors=anchors):
            direction = row["direction"] if layer in ("fractals", "strokes", "segments") else None
            return row["level"], direction, tuple(row[k] for k in anchors)
        for a, b in match_unique(left, right, identity):
            fields = _differences(layer, a, b)
            record("changed" if fields else "equal", a, b, fields)
    for a in left.values():
        record("strictOnly", a, None)
    for b in right.values():
        record("libraryOnly", None, b)
    # Include distinct outcomes first. Keep the HTTP/MCP response bounded.
    samples = []
    for index in range(limit):
        for kind in ("changed", "strictOnly", "libraryOnly", "equal"):
            if index < len(examples.get(kind, ())):
                samples.append(examples[kind][index])
    return {
        "layer": layer, "label": label, "comparison": "strict-only" if library is None else "paired",
        "strictCount": len(strict), "libraryCount": None if library is None else len(library),
        "matched": counts["equal"] + counts["changed"],
        **{k: counts[k] for k in ("equal", "changed", "strictOnly", "libraryOnly")},
        "strictStatuses": dict(Counter(r["status"] for r in strict)),
        "libraryStatuses": None if library is None else dict(Counter(r["status"] for r in library)),
        "firstDifference": first_difference, "firstDifferenceDate": first_order[0] if first_order else None,
        "confirmationRange": ranges,
        "note": note, "samples": samples[:limit],
    }


def audit_snapshot(state, *, sample_limit=3):
    if type(sample_limit) is not int or not 1 <= sample_limit <= 10:
        raise ValueError("每层样例数量需为 1 至 10")
    if ((state["ruleVersion"], state["morphologyVersion"]) != (geometry.RULE_VERSION, morphology.RULE_VERSION)
            or state["samplingPeriod"] != "1d" or state["parameters"].get("adjustment") != PRICE_BASIS):
        raise ValueError("当前双引擎校勘支持已发布的严格日线规则及原价乘复权因子的冻结行情")
    archived = state["snapshot"]
    bars, digest = _inputs(archived["bars"], max(state["actualStart"], state["t0"]), state["asOf"])
    strict = calculate([geometry.PriceBar(bar.id, bar.high, bar.low) for bar in bars])
    library = analyze(bars, symbol=state["symbol"], period=state["samplingPeriod"], price_basis=PRICE_BASIS,
                      as_of=_close(state["asOf"]), data_version=state["dataVersion"])
    stroke_structure = morphology.analyze_stroke_structure(strict["strokes"], active_chain_start=strict["active_chain_start"])
    strict.update(strokeCenters=stroke_structure["centers"], strokeMoves=stroke_structure["moves"])
    def by_id(rows):
        return {r["id"]: r for r in rows}
    published = {layer: by_id(strict[layer]) == by_id(archived[layer]) for layer in LAYERS}
    return {
        **{k: v for k, v in state.items() if k not in ("snapshot", "summary")},
        "auditVersion": AUDIT_VERSION, "rules": {"strict": geometry.RULE_VERSION, "library": library["rule_version"]},
        "ruleDetails": {"strict": {"geometry": geometry.RULE_VERSION, "recursive": morphology.RULE_VERSION,
                                   "strokeStructure": morphology.STROKE_STRUCTURE_VERSION},
                        "library": {"geometry": "A01/A02", "strokes": STROKE_RULE, "segments": SEGMENT_RULE,
                                    "recursive": CENTER_RULE}},
        "input": {"bars": len(bars), "firstBar": bars[0].id, "lastBar": bars[-1].id,
                  "priceBasis": PRICE_BASIS, "digest": digest,
                  "availability": "两引擎均按上海时间交易日 15:00 收盘可见，归档未记录供应商的实际到达时间。"},
        "publishedCheck": {"matches": all(published.values()), "layers": published},
        "layers": [_layer(key, label, note, strict[key], library.get("merged_bars" if key == "merged" else key),
                          sample_limit) for key, label, note in LAYOUT],
    }
