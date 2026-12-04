"""Closed input bars from one instrument, period and price basis."""
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal


@dataclass(frozen=True)
class Bar:
    id: str
    ts: datetime  # End of the trading interval
    available_at: datetime
    low: Decimal
    high: Decimal
    open: Decimal
    close: Decimal

    def __post_init__(self):
        if not self.id or self.ts.utcoffset() is None or self.available_at.utcoffset() is None:
            raise ValueError("K 线需要来源 ID 和带时区的时间。")
        if self.available_at < self.ts:
            raise ValueError("已收盘 K 线的可用时间不能早于收盘。")
        prices = (self.low, self.high, self.open, self.close)
        if not all(isinstance(p, Decimal) and p.is_finite() and p > 0 for p in prices):
            raise ValueError(f"{self.id} 的 OHLC 价格缺失或无效。")
        if not (self.low <= self.open <= self.high and self.low <= self.close <= self.high):
            raise ValueError(f"{self.id} 的 OHLC 高低关系无效。")
