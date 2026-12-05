"""P1 geometry, A01–A02. Input is one time-ordered run of visible, closed bars."""

from dataclasses import dataclass
from decimal import Decimal

from market_research.price_intervals import fractal_points, included_bounds, interval_direction, merged_spans

from .domain import Bar


@dataclass(frozen=True, slots=True)
class PriceInterval:
    """F01–F06 closed price intervals; touching intervals intersect."""

    low: Decimal
    high: Decimal

    def __post_init__(self) -> None:
        if not self.low.is_finite() or not self.high.is_finite() or self.low > self.high:
            raise ValueError("区间上下界必须是有效且有序的价格。")

    def contains(self, other: "PriceInterval") -> bool:
        return self.low <= other.low and self.high >= other.high

    def intersects(self, other: "PriceInterval") -> bool:
        return self.low <= other.high and other.low <= self.high

    def has_gap(self, other: "PriceInterval") -> bool:
        return not self.intersects(other)

    def direction_to(self, other: "PriceInterval") -> int:
        return interval_direction(self.low, self.high, other.low, other.high)

    def merge_contained(self, other: "PriceInterval", direction: int) -> "PriceInterval":
        if self.direction_to(other) or direction not in (1, -1):
            raise ValueError("包含合并需要相互包含的区间和已知方向。")
        return PriceInterval(*included_bounds(self.low, self.high, other.low, other.high, direction))


def _merged_record(bars, known_at, span, initialization_ids, previous_id):
    first, last = bars[span.first], bars[span.last]
    low, high = bars[span.low_source], bars[span.high_source]
    raw_ids = [bars[i].id for i in range(span.first, span.last + 1)]
    evidence = [*initialization_ids, *raw_ids]
    rules = ["A01", "F03"]
    if len(raw_ids) > 1:
        rules.append("F04" if span.direction > 0 else "F05")
    seal = span.sealed_by(len(bars))
    if seal is not None:
        evidence.append(bars[seal].id)
    return {
        "id": f"m:{first.id}",
        "start_at": first.ts, "end_at": last.ts, "endpoint_at": last.ts,
        "low": low.low, "high": high.high, "low_at": low.ts, "high_at": high.ts,
        "low_source_id": low.id, "high_source_id": high.id,
        "raw_ids": raw_ids, "parent_ids": raw_ids, "previous_id": previous_id,
        "direction": "up" if span.direction > 0 else "down",
        "evidence_ids": list(dict.fromkeys(evidence)), "rule_ids": rules,
        "revision": len(raw_ids) + int(seal is not None),
        "first_seen_at": known_at[span.first], "available_at": known_at[span.last],
        "confirmed_at": known_at[seal] if seal is not None else None,
        "revision_available_at": known_at[seal if seal is not None else span.last],
        "status": "confirmed" if seal is not None else "candidate",
    }


def _fractals(bars, spans, merged, initialization_ids):
    points = []
    for i, kind, source in fractal_points(bars, spans):
        left, mid, right = merged[i - 1:i + 2]
        origin = bars[source]
        evidence = [*initialization_ids, *left["raw_ids"], *mid["raw_ids"], *right["raw_ids"]]
        seal = spans[i + 1].sealed_by(len(bars))
        if seal is not None:
            evidence.append(bars[seal].id)
        points.append({
            "id": f"fx:{kind}:{bars[spans[i].first].id}",
            "kind": kind, "price": origin.high if kind == "top" else origin.low,
            "source_id": origin.id,
            "left_id": left["id"], "center_id": mid["id"], "right_id": right["id"],
            "center_index": i, "endpoint_at": origin.ts,
            "available_at": right["first_seen_at"], "confirmed_at": right["confirmed_at"],
            "revision_available_at": right["revision_available_at"], "status": right["status"],
            "parent_ids": [left["id"], mid["id"], right["id"]],
            "evidence_ids": list(dict.fromkeys(evidence)),
            "rule_ids": ["A02", "F07" if kind == "top" else "F08"],
            "revision": right["revision"],
        })
    return points


def geometry(bars: list[Bar]) -> dict:
    initialized, spans = merged_spans(bars)
    if initialized is None:
        return {"merged_bars": [], "pending_ids": [bar.id for bar in bars], "fractals": []}

    initialization_ids = [bars[initialized - 1].id, bars[initialized].id]
    # Delayed observations can postpone availability past the nominal end of a bar.
    visible = max(bars[i].available_at for i in range(initialized + 1))
    known_at = []
    for bar in bars:
        visible = max(visible, bar.available_at)
        known_at.append(visible)
    merged = []
    for span in spans:
        previous_id = merged[-1]["id"] if merged else None
        merged.append(_merged_record(bars, known_at, span, initialization_ids, previous_id))
    return {
        "merged_bars": merged,
        "pending_ids": [],
        "fractals": _fractals(bars, spans, merged, initialization_ids),
    }
