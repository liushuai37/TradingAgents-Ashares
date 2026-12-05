"""Exact closed-interval operations shared by the daily and Library Chan engines."""

from dataclasses import dataclass


def three_way_overlap(first, second, third, *, allow_point):
    """Return the common price interval according to the rule's point-contact policy."""
    low = max(first[0], second[0], third[0])
    high = min(first[1], second[1], third[1])
    if low < high or (allow_point and low == high):
        return low, high
    return None


def interval_direction(low, high, next_low, next_high):
    if next_high > high and next_low > low:
        return 1
    if next_high < high and next_low < low:
        return -1
    return 0


def initial_direction(bars):
    """First raw pair that establishes a direction after any leading inclusions."""
    for i in range(1, len(bars)):
        left, right = bars[i - 1], bars[i]
        direction = interval_direction(left.low, left.high, right.low, right.high)
        if direction:
            return i, direction
    return None


def included_bounds(low, high, next_low, next_high, direction):
    """New extremes for a pair already known to contain one another."""
    extreme = max if direction == 1 else min
    return extreme(low, next_low), extreme(high, next_high)


def fractal_kind(left_low, left_high, low, high, right_low, right_high):
    incoming = interval_direction(left_low, left_high, low, high)
    outgoing = interval_direction(low, high, right_low, right_high)
    if incoming == 1 and outgoing == -1:
        return "top"
    if incoming == -1 and outgoing == 1:
        return "bottom"
    return None


@dataclass(frozen=True, slots=True)
class MergedSpan:
    """Inclusive raw-bar indices. Equal extremes keep the earliest source."""

    first: int
    last: int
    low_source: int
    high_source: int
    direction: int

    def sealed_by(self, count):
        return self.last + 1 if self.last + 1 < count else None


def merged_spans(bars, *, prefix=()):
    """Replay A01 or resume from previously merged spans of an unchanged prefix."""
    initial = initial_direction(bars)
    if initial is None:
        return None, []
    initialized, direction = initial
    spans = list(prefix)
    start = 0
    if spans:
        direction = spans[-1].direction
        start = spans[-1].last + 1
    for i in range(start, len(bars)):
        bar = bars[i]
        if spans:
            tail = spans[-1]
            low, high = bars[tail.low_source].low, bars[tail.high_source].high
            step = interval_direction(low, high, bar.low, bar.high)
            if not step:
                new_low, new_high = included_bounds(low, high, bar.low, bar.high, direction)
                low_source = i if new_low != low else tail.low_source
                high_source = i if new_high != high else tail.high_source
                spans[-1] = MergedSpan(tail.first, i, low_source, high_source, direction)
                continue
            direction = step
        spans.append(MergedSpan(i, i, i, i, direction))
    return initialized, spans


def fractal_points(bars, spans):
    """Yield center index, kind and the raw bar supplying its extreme (A02)."""
    for i in range(1, len(spans) - 1):
        left, center, right = spans[i - 1], spans[i], spans[i + 1]
        kind = fractal_kind(bars[left.low_source].low, bars[left.high_source].high,
                            bars[center.low_source].low, bars[center.high_source].high,
                            bars[right.low_source].low, bars[right.high_source].high)
        if kind is not None:
            yield i, kind, center.high_source if kind == "top" else center.low_source
