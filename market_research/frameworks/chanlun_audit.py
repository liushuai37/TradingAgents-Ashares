"""Object-level audit of two rule implementations on one archived daily prefix."""

import hashlib
import json
from collections import Counter
from datetime import date, datetime
from decimal import Decimal

from server.chanlun import centers
from server.chanlun.comparison_diff import match_unique
from server.chanlun.domain import Bar
from server.chanlun.engine import LEGACY_RULE_VERSION, LIBRARY_RULE, LIBRARY_VERSIONS, analyze
from server.chanlun.segments import RULE as SEGMENT_RULE
from server.chanlun.strokes import RULE as STROKE_RULE

from .. import geometry, morphology
from ..experiment import LAYERS, calculate

AUDIT_VERSION = "chanlun-object-audit/2"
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


def _pairs(layer, strict, library):
    left = {i: _object(layer, row, False) for i, row in enumerate(strict)}
    right = {i: _object(layer, row, True) for i, row in enumerate(library or ())}
    # Same level, and for oriented primitives same direction. Match both
    # endpoints first. A single common endpoint identifies a redraw only when
    # it is unique on each side. Ambiguous groups stay unpaired.
    for anchors in (("start", "end"), ("start",), ("end",)):
        def identity(row, anchors=anchors):
            direction = row["direction"] if layer in ("fractals", "strokes", "segments") else None
            return row["level"], direction, tuple(row[k] for k in anchors)
        for a, b in match_unique(left, right, identity):
            fields = _differences(layer, a, b)
            yield {"kind": "changed" if fields else "equal", "strict": a, "library": b,
                   "differences": fields, "matchedBy": list(anchors)}
    for a in left.values():
        yield {"kind": "strictOnly", "strict": a, "library": None, "differences": [], "matchedBy": []}
    for b in right.values():
        yield {"kind": "libraryOnly", "strict": None, "library": b, "differences": [], "matchedBy": []}


def _layer(layer, label, note, strict, library, limit):
    counts = Counter()
    examples = {}
    first_difference = first_order = None

    def confirmation_range(rows):
        dates = [_day(r["confirmed_at"]) for r in rows if r["confirmed_at"]]
        return {"first": min(dates), "last": max(dates)} if dates else None

    ranges = {"strict": confirmation_range(strict), "library": confirmation_range(library or ())}

    for sample in _pairs(layer, strict, library):
        kind, a, b = sample["kind"], sample["strict"], sample["library"]
        counts[kind] += 1
        bucket = examples.setdefault(kind, [])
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


def _compute(state, library_version):
    if library_version not in LIBRARY_VERSIONS:
        raise ValueError("请选择已归档的资料库规则版本。")
    if ((state["ruleVersion"], state["morphologyVersion"]) != (geometry.RULE_VERSION, morphology.RULE_VERSION)
            or state["samplingPeriod"] != "1d" or state["parameters"].get("adjustment") != PRICE_BASIS):
        raise ValueError("当前双引擎校勘支持已发布的严格日线规则及原价乘复权因子的冻结行情")
    archived = state["snapshot"]
    bars, digest = _inputs(archived["bars"], max(state["actualStart"], state["t0"]), state["asOf"])
    strict = calculate([geometry.PriceBar(bar.id, bar.high, bar.low) for bar in bars])
    library = analyze(bars, symbol=state["symbol"], period=state["samplingPeriod"], price_basis=PRICE_BASIS,
                      as_of=_close(state["asOf"]), data_version=state["dataVersion"], rule_version=library_version)
    stroke_structure = morphology.analyze_stroke_structure(strict["strokes"], active_chain_start=strict["active_chain_start"])
    strict.update(strokeCenters=stroke_structure["centers"], strokeMoves=stroke_structure["moves"])
    identity = {
        **{k: v for k, v in state.items() if k not in ("snapshot", "summary")},
        "auditVersion": AUDIT_VERSION, "libraryVersions": list(LIBRARY_VERSIONS),
        "rules": {"strict": geometry.RULE_VERSION, "library": library["rule_version"]},
        "ruleDetails": {"strict": {"geometry": geometry.RULE_VERSION, "recursive": morphology.RULE_VERSION,
                                   "strokeStructure": morphology.STROKE_STRUCTURE_VERSION},
                        "library": {"geometry": "A01/A02", "strokes": STROKE_RULE, "segments": SEGMENT_RULE,
                                    "recursive": centers.LEGACY_RULE if library_version == LEGACY_RULE_VERSION else centers.RULE}},
        "input": {"bars": len(bars), "firstBar": bars[0].id, "lastBar": bars[-1].id,
                  "priceBasis": PRICE_BASIS, "digest": digest,
                  "availability": "两引擎均按上海时间交易日 15:00 收盘可见，归档未记录供应商的实际到达时间。"},
    }
    return identity, strict, library


def _library_layer(library, layer):
    return library.get("merged_bars" if layer == "merged" else layer)


def audit_snapshot(state, *, sample_limit=3, library_version=LIBRARY_RULE):
    if type(sample_limit) is not int or not 1 <= sample_limit <= 10:
        raise ValueError("每层样例数量需为 1 至 10")
    identity, strict, library = _compute(state, library_version)
    def by_id(rows):
        return {r["id"]: r for r in rows}
    published = {layer: by_id(strict[layer]) == by_id(state["snapshot"][layer]) for layer in LAYERS}
    return {
        **identity,
        "publishedCheck": {"matches": all(published.values()), "layers": published},
        "layers": [_layer(key, label, note, strict[key], _library_layer(library, key), sample_limit)
                   for key, label, note in LAYOUT],
    }


def audit_objects(state, layer, *, kind=None, start=None, end=None, offset=0, limit=20,
                 library_version=LIBRARY_RULE):
    """Page structures in the requested display window after comparing the full frozen prefix."""
    if layer not in {item[0] for item in LAYOUT}:
        raise ValueError("未知结构层")
    if kind not in (None, "equal", "changed", "strictOnly", "libraryOnly"):
        raise ValueError("未知校勘类别")
    if type(limit) is not int or not 1 <= limit <= 100 or type(offset) is not int or offset < 0:
        raise ValueError("校勘页码或每页数量无效")
    for value in (start, end):
        if value is not None and (not isinstance(value, str) or date.fromisoformat(value).isoformat() != value):
            raise ValueError("日期需使用 YYYY-MM-DD")
    if (start and end and start > end) or any(value and value > state["asOf"] for value in (start, end)):
        raise ValueError("展示区间起止顺序无效或超过观察日")
    identity, strict, library = _compute(state, library_version)
    other = _library_layer(library, layer)
    matches = []
    for pair in _pairs(layer, strict[layer], other):
        if kind and pair["kind"] != kind:
            continue
        spans = [side for side in (pair["strict"], pair["library"]) if side]
        if any((not end or side["start"] <= end) and (not start or side["end"] >= start) for side in spans):
            matches.append(pair)

    def display_order(pair):
        sides = [side for side in (pair["strict"], pair["library"]) if side]
        return (min(s["start"] for s in sides), max(s["end"] for s in sides),
                *(pair[key]["id"] if pair[key] else "" for key in ("strict", "library")))

    matches.sort(key=display_order)
    return {**identity, "layer": layer, "kind": kind, "from": start, "to": end,
            "comparison": "strict-only" if other is None else "paired",
            "total": len(matches), "offset": offset,
            "nextOffset": offset + limit if offset + limit < len(matches) else None,
            "items": matches[offset:offset + limit]}
