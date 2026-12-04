import unittest
from dataclasses import replace
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal

from server.chanlun import Bar, analyze
from server.chanlun.api import daily_snapshot


class ChanEngineTest(unittest.TestCase):
    def setUp(self):
        self.start = datetime(2026, 1, 5, 15, tzinfo=timezone(timedelta(hours=8)))
        self.bars = []
        for i, (low, high) in enumerate([(8, 11), (10, 15), (11, 13), (9, 12), (7, 10), (8, 11)]):
            ts = self.start + timedelta(days=i)
            self.bars.append(Bar(str(i), ts, ts, Decimal(low), Decimal(high), Decimal(low), Decimal(high)))

    def compute(self, bars, until):
        return analyze(bars, symbol="SYNTHETIC", period="1d", as_of=until,
                       price_basis="unadjusted", data_version="fixture-S01")

    def test_as_of_matches_visible_inputs_including_delayed_rows_and_redelivery(self):
        late = replace(self.bars[1], available_at=self.bars[-1].ts)
        rows = [self.bars[0], late, *self.bars[2:]]
        for until in (bar.ts for bar in rows):
            visible = [b for b in rows if b.available_at <= until]
            expected = self.compute(visible, until)
            actual = self.compute([*reversed(rows), rows[-1]], until)
            self.assertEqual(actual, expected)
            self.assertTrue(all(row["available_at"] <= until for row in actual["macd"]))
        self.assertEqual(actual["fractals"][0]["confirmed_at"], late.available_at)

    def test_invalid_or_conflicting_inputs(self):
        b = self.bars[0]
        for changed in (replace(b, close=b.low), replace(b, id="different-id"),
                        replace(self.bars[1], id=b.id)):
            with self.assertRaisesRegex(ValueError, "冲突"):
                self.compute([b, changed], self.bars[-1].ts)
        for fields in ({"close": b.high + 1}, {"low": Decimal("NaN")}, {"ts": b.ts.replace(tzinfo=None)},
                       {"available_at": b.ts - timedelta(minutes=1)}):
            with self.assertRaises(ValueError):
                replace(b, **fields)

    def test_daily_evidence_preserves_decimal_prices_versions_and_capture_time(self):
        day = date(2026, 1, 5)
        rows = [{"date": (day + timedelta(days=i)).isoformat(), "low": str(b.low + Decimal(".001")),
                 "high": str(b.high), "open": str(b.high), "close": str(b.high)}
                for i, b in enumerate(self.bars)]
        series = {"symbol": "SYNTHETIC", "bars": rows, "priceBasis": "unadjusted", "evidence": "e1"}
        full = daily_snapshot(series, self.bars[-1].ts.date())
        self.assertEqual(full["merged_bars"][0]["low"], "8.001")
        self.assertEqual(full["fractals"][0]["price"], "15")
        self.assertEqual(full["coverage"]["stroke"], "await_qualified_fractals")
        self.assertEqual(full["strokes"], [])
        before_close = datetime.combine(self.bars[-1].ts.date(), time(14), self.start.tzinfo)
        earlier = daily_snapshot(series, before_close.date(), before_close)
        self.assertEqual(earlier["bar_count"], 5)
        self.assertEqual(len(earlier["fractals"]), 1)
        self.assertEqual(full["data_version"], earlier["data_version"])
        rows[0]["low"] = "8.002"
        self.assertNotEqual(daily_snapshot(series, day)["data_version"], full["data_version"])
        rows[-1]["open"] = None
        self.assertEqual(daily_snapshot(series, day)["bar_count"], 1)
        with self.assertRaisesRegex(ValueError, "OHLC"):
            daily_snapshot(series, self.bars[-1].ts.date())
