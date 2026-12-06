"""Versioned Library rules over a single series of observable, closed bars."""
from collections.abc import Iterable
from datetime import datetime

from .domain import Bar
from .geometry import geometry
from .macd import macd
from .strokes import build_strokes
from .segments import build_segments
from . import centers
from .signals import evaluate_signals
from . import monitor_projection

LEGACY_RULE_VERSION = "chanlun-library-v1"
LIBRARY_RULE = "chanlun-library-v2"
LIBRARY_VERSIONS = (LEGACY_RULE_VERSION, LIBRARY_RULE)
RULE_VERSION = monitor_projection.RULE_VERSION
SUPPORTED_RULE_VERSIONS = (*LIBRARY_VERSIONS, RULE_VERSION)


def analyze(bars: Iterable[Bar], *, symbol: str, period: str, price_basis: str,
            as_of: datetime, data_version: str, rule_version: str = RULE_VERSION) -> dict:
    """Recompute one frozen, single-basis series at the requested evidence cutoff."""
    if as_of.utcoffset() is None or not all((symbol, period, price_basis, data_version)):
        raise ValueError("请提供标的、周期、价格口径、数据版本及带时区的截止时间。")
    if rule_version not in SUPPORTED_RULE_VERSIONS:
        raise ValueError(f"不支持的缠论资料库规则版本 {rule_version}")
    by_time = {}
    ids = set()
    for bar in bars:
        if bar.available_at > as_of:
            continue
        if by_time.get(bar.ts) == bar:
            continue
        if bar.ts in by_time or bar.id in ids:
            raise ValueError(f"{bar.id} 的来源 ID 或交易时间与同版本记录冲突。")
        ids.add(bar.id)
        by_time[bar.ts] = bar
    visible = sorted(by_time.values(), key=lambda b: b.ts)
    indicators = []
    available_at = None
    for bar, values in zip(visible, macd(b.close for b in visible), strict=True):
        available_at = max(available_at, bar.available_at) if available_at else bar.available_at
        indicators.append({"ts": bar.ts, "available_at": available_at, "raw_id": bar.id, **values})
    if rule_version == RULE_VERSION:
        layers = monitor_projection.project(visible, period, indicators)
        return {"schema_version": "2", "rule_version": rule_version, "data_version": data_version,
                "symbol": symbol, "period": period, "price_basis": price_basis, "structural_level": 0,
                "as_of": as_of, "bar_count": len(visible), **layers, "macd": indicators,
                "coverage": {"geometry": "available" if layers["merged_bars"] else "await_direction" if visible else "no_data",
                             "macd": "available" if indicators and indicators[-1]["hist"] is not None else "insufficient_history",
                             "stroke": "available" if layers["strokes"] else "await_qualified_fractals",
                             "segment": "available" if layers["segments"] else "await_qualified_strokes",
                             "center": "available" if layers["centers"] else "await_completed_children",
                             "move": "available" if layers["moves"] else "await_completed_children",
                             "divergence": "experimental" if layers["divergences"] else "await_comparable_moves",
                             "buy_sell": "experimental" if layers["signals"] else "await_signal_structure"},
                "validation": {"design": "全市场监控", "upper_levels": "strict"}}
    structure = geometry(visible)
    strokes, stroke_events = build_strokes(structure["fractals"])
    segments, segment_events = build_segments(strokes)
    levels = centers.hierarchy(segments, rule_version=centers.LEGACY_RULE if rule_version == LEGACY_RULE_VERSION else centers.RULE)
    observations = evaluate_signals(segments, levels, indicators)
    return {
        "schema_version": "2", "rule_version": rule_version, "data_version": data_version,
        "symbol": symbol, "period": period, "price_basis": price_basis, "structural_level": 0,
        "as_of": as_of, "bar_count": len(visible), **structure, "macd": indicators,
        "strokes": strokes, "segments": segments, **levels, **observations,
        "stroke_events": stroke_events, "segment_events": segment_events,
        "coverage": {
            "geometry": "available" if structure["merged_bars"] else "await_direction" if visible else "no_data",
            "macd": "available" if indicators and indicators[-1]["hist"] is not None else "insufficient_history",
            "stroke": "engineering" if strokes else "await_qualified_fractals",
            "segment": "experimental" if segments else "await_qualified_strokes",
            "center": "experimental" if levels["centers"] else "await_completed_children",
            "move": "experimental" if levels["moves"] else "await_completed_children",
            "divergence": "experimental" if observations["divergences"] else "await_comparable_moves",
            "buy_sell": "experimental" if observations["signals"] else "await_signal_structure",
        },
        "validation": {"design": "Library 02–07 v1.0", "stroke": "engineering",
                       "upper_levels": "experimental", "original_chart_review": "awaiting_double_annotation"},
    }
