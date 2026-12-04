"""P1 geometry, A01–A02. Input is one time-ordered run of visible, closed bars."""

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal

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
        if self.contains(other) or other.contains(self):
            return 0
        return 1 if other.high > self.high else -1

    def merge_contained(self, other: "PriceInterval", direction: int) -> "PriceInterval":
        if self.direction_to(other) or direction not in (1, -1):
            raise ValueError("包含合并需要相互包含的区间和已知方向。")
        extreme = max if direction > 0 else min
        return PriceInterval(extreme(self.low, other.low), extreme(self.high, other.high))


@dataclass
class _Merged:
    first: Bar
    last: Bar
    high_source: Bar
    low_source: Bar
    raw_ids: list[str]
    first_visible: datetime
    updated_at: datetime
    direction: int
    seal: Bar | None = None
    confirmed_at: datetime | None = None

    @property
    def id(self) -> str:
        return f"m:{self.first.id}"

    @property
    def interval(self) -> PriceInterval:
        return PriceInterval(self.low_source.low, self.high_source.high)

    def include(self, bar: Bar, merged: PriceInterval, visible: datetime) -> None:
        # Ties preserve the earliest raw observation of the selected bound.
        if merged.high != self.high_source.high:
            self.high_source = bar
        if merged.low != self.low_source.low:
            self.low_source = bar
        self.last = bar
        self.raw_ids.append(bar.id)
        self.updated_at = visible

    def record(self, initialization_ids: list[str], previous_id: str | None) -> dict:
        evidence = [*initialization_ids, *self.raw_ids]
        rules = ["A01", "F03"]
        if len(self.raw_ids) > 1:
            rules.append("F04" if self.direction > 0 else "F05")
        if self.seal is not None:
            evidence.append(self.seal.id)
        return {
            "id": self.id,
            "start_at": self.first.ts,
            "end_at": self.last.ts,
            "endpoint_at": self.last.ts,
            "low": self.low_source.low,
            "high": self.high_source.high,
            "low_at": self.low_source.ts,
            "high_at": self.high_source.ts,
            "low_source_id": self.low_source.id,
            "high_source_id": self.high_source.id,
            "raw_ids": self.raw_ids,
            "parent_ids": self.raw_ids,
            "previous_id": previous_id,
            "direction": "up" if self.direction > 0 else "down",
            "evidence_ids": list(dict.fromkeys(evidence)),
            "rule_ids": rules,
            "revision": len(self.raw_ids) + int(self.seal is not None),
            "available_at": self.updated_at,
            "confirmed_at": self.confirmed_at,
            "revision_available_at": self.confirmed_at or self.updated_at,
            "status": "confirmed" if self.seal is not None else "candidate",
        }


def _fractals(merged: list[_Merged], initialization_ids: list[str]) -> list[dict]:
    points = []
    for i in range(1, len(merged) - 1):
        left, mid, right = merged[i - 1], merged[i], merged[i + 1]
        high, low = mid.high_source.high, mid.low_source.low
        highs = (left.high_source.high, right.high_source.high)
        lows = (left.low_source.low, right.low_source.low)
        if high > max(highs) and low > max(lows):
            kind, price, origin, rule = "top", high, mid.high_source, "F07"
        elif high < min(highs) and low < min(lows):
            kind, price, origin, rule = "bottom", low, mid.low_source, "F08"
        else:
            continue
        evidence = [*initialization_ids, *left.raw_ids, *mid.raw_ids, *right.raw_ids]
        if right.seal is not None:
            evidence.append(right.seal.id)
        points.append({
            "id": f"fx:{kind}:{mid.first.id}",
            "kind": kind,
            "price": price,
            "source_id": origin.id,
            "left_id": left.id,
            "center_id": mid.id,
            "right_id": right.id,
            "center_index": i,
            "endpoint_at": origin.ts,
            "available_at": right.first_visible,
            "confirmed_at": right.confirmed_at,
            "revision_available_at": right.confirmed_at or right.updated_at,
            "status": "confirmed" if right.seal is not None else "candidate",
            "parent_ids": [left.id, mid.id, right.id],
            "evidence_ids": list(dict.fromkeys(evidence)),
            "rule_ids": ["A02", rule],
            "revision": len(right.raw_ids) + int(right.seal is not None),
        })
    return points


def geometry(bars: list[Bar]) -> dict:
    """Replay the initial buffer in the first adjacent, non-contained direction."""
    for i in range(1, len(bars)):
        previous = PriceInterval(bars[i - 1].low, bars[i - 1].high)
        direction = previous.direction_to(PriceInterval(bars[i].low, bars[i].high))
        if direction:
            break
    else:
        return {"merged_bars": [], "pending_ids": [bar.id for bar in bars], "fractals": []}

    initialization_ids = [bars[i - 1].id, bars[i].id]
    # Replaying the prefix cannot make its geometry visible before the
    # direction-setting pair or an earlier, late-arriving input was observed.
    visible = max(bars[n].available_at for n in range(i + 1))
    merged: list[_Merged] = []
    for bar in bars:
        visible = max(visible, bar.available_at)
        if merged:
            tail = merged[-1]
            prior = tail.interval
            incoming = PriceInterval(bar.low, bar.high)
            step = prior.direction_to(incoming)
            if not step:
                tail.include(bar, prior.merge_contained(incoming, direction), visible)
                continue
            direction = step
            tail.seal, tail.confirmed_at = bar, visible
        merged.append(_Merged(bar, bar, bar, bar, [bar.id], visible, visible, direction))
    return {
        "merged_bars": [
            item.record(initialization_ids, merged[i - 1].id if i else None)
            for i, item in enumerate(merged)
        ],
        "pending_ids": [],
        "fractals": _fractals(merged, initialization_ids),
    }
