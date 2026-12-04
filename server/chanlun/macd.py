"""Chanlun P1 indicators, following document 03 §5.

The EMA seeds match src/compute/indicators.ts. The histogram uses the
document's factor of two. Compare float results with 1e-12 relative and
absolute tolerances.
"""

from collections.abc import Iterable, Iterator
from decimal import Decimal
from itertools import islice
from math import isfinite
from statistics import fmean
from typing import Literal


def _ema(values: Iterable[float], period: int) -> Iterator[float]:
    samples = iter(values)
    seed = list(islice(samples, period))
    if len(seed) < period:
        return
    level = fmean(seed)
    yield level
    alpha = 2 / (period + 1)
    for sample in samples:
        level += alpha * (sample - level)
        yield level


def macd(closes: Iterable[Decimal]) -> list[dict[str, float | None]]:
    """Return DIF, DEA and 2*(DIF-DEA) per chronological raw close.

    Seed both price EMAs on close 26 with the means of the preceding 12
    and 26 closes (inclusive). Seed DEA on close 34 with the first nine
    DIF values. Each field is None until its own seed is observable.
    """
    prices = [float(close) for close in closes]
    if not all(isfinite(price) for price in prices):
        raise ValueError("MACD requires finite closes")
    rows: list[dict[str, float | None]] = [
        {"dif": None, "dea": None, "hist": None} for _ in prices
    ]
    fast_period, slow_period, signal_period = 12, 26, 9
    fast = _ema(islice(prices, slow_period - fast_period, None), fast_period)
    slow = _ema(prices, slow_period)
    differences = [fast_ema - slow_ema for fast_ema, slow_ema in zip(fast, slow)]
    for i, dif in enumerate(differences, slow_period - 1):
        rows[i]["dif"] = dif
    for j, dea in enumerate(_ema(differences, signal_period), signal_period - 1):
        row = rows[j + slow_period - 1]
        row["dea"] = dea
        row["hist"] = 2 * (differences[j] - dea)
    return rows


def histogram_area(histogram: Iterable[float | None], direction: Literal["up", "down"]) -> float | None:
    """Sum the matching signed bars as magnitudes. Supply [start, end) slices."""
    if direction not in ("up", "down"):
        raise ValueError("MACD area direction must be up or down")
    area = 0.0
    count = 0
    for value in histogram:
        if value is None:
            return None
        if not isfinite(value):
            raise ValueError("MACD histogram must be finite")
        area += max(value if direction == "up" else -value, 0.0)
        count += 1
    return area if count else None


def area_ratio(reference: float | None, current: float | None) -> float | None:
    """Current/reference for comparable directional areas (E36)."""
    if reference is None or current is None or reference == 0:
        return None
    ratio = current / reference
    return ratio if isfinite(ratio) else None
