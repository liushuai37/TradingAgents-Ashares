"""Short, explicitly synthetic sessions for the daily input contract."""

import json
import tempfile
import unittest
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

from market_research.data import cutoff, load_snapshot, write_snapshot
from market_research.tushare import fetch_tables


class DailySnapshotTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "snapshot.json"
        self.start, self.end = date(2020, 1, 2), date(2020, 1, 3)
        self.symbol = "601398.SH"
        self.tables = {
            "daily": [{"ts_code": self.symbol, "trade_date": "20200102", "open": "4.12",
                       "high": "4.25", "low": "4", "close": "4.2", "vol": "100"}],
            "adj_factor": [{"ts_code": self.symbol, "trade_date": "20200102", "adj_factor": "1.012345"}],
            "trade_cal": [{"exchange": "SSE", "cal_date": day, "is_open": 1}
                          for day in ("20200102", "20200103")],
        }

    def save(self):
        return write_snapshot(self.path, self.symbol, self.start, self.end, "synthetic-unit-test", self.tables)

    def test_persisted_raw_prices_and_absolute_multiplier(self):
        original = self.save()
        restored = load_snapshot(self.path)
        self.assertEqual(original, restored)
        self.assertEqual(restored.bars[0].open, Decimal("4.12") * Decimal("1.012345"))
        self.assertEqual(restored.bars[0].raw_open, Decimal("4.12"))
        self.assertEqual(restored.metadata["t1"], "2020-01-03")
        self.assertEqual(restored.metadata["actual_end"], "2020-01-02")
        self.assertEqual(restored.metadata["missing_sessions"], ["2020-01-03"])
        self.assertEqual(restored.metadata["coverage"], "open_sessions_unresolved")
        self.assertRaises(FileExistsError, self.save)

    def test_input_tampering_is_detected(self):
        self.save()
        envelope = json.loads(self.path.read_text(encoding="utf-8"))
        envelope["payload"]["tables"]["daily"][0]["vol"] = "999"
        self.path.write_text(json.dumps(envelope), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "checksum"):
            load_snapshot(self.path)

    def test_calendar_requires_closures_and_open_dates(self):
        self.tables["trade_cal"].pop()
        self.assertRaisesRegex(ValueError, "calendar lacks", self.save)
        self.assertFalse(self.path.exists())

    def test_only_unambiguous_full_day_suspension_explains_missing_quotes(self):
        row = {"ts_code": self.symbol, "trade_date": "20200103", "suspend_type": "S", "suspend_timing": None}
        self.tables["suspend_d"] = [row, {**row, "trade_date": "20200102"}]
        snapshot = self.save()
        self.assertEqual(snapshot.metadata["suspended_sessions"], ["2020-01-03"])
        self.assertEqual(snapshot.metadata["suspension_quote_conflicts"], ["2020-01-02"])
        self.assertEqual(snapshot.metadata["missing_sessions"], [])
        self.path = self.path.with_name("intraday.json")
        row["suspend_timing"] = "09:30-10:00"
        self.assertEqual(self.save().metadata["missing_sessions"], ["2020-01-03"])

    def test_factors_cannot_be_filled_from_future(self):
        self.tables["adj_factor"][0]["trade_date"] = "20200103"
        self.assertRaisesRegex(ValueError, "missing adjustment", self.save)

    def test_foreign_symbol_duplicate_and_nonfinite_quote(self):
        daily = self.tables["daily"]
        daily[0]["ts_code"] = "000001.SZ"
        self.assertRaisesRegex(ValueError, "instrument", self.save)
        daily[0]["ts_code"] = self.symbol
        daily.append(daily[0])
        self.assertRaisesRegex(ValueError, "duplicate", self.save)
        daily.pop()
        daily[0]["low"] = "NaN"
        self.assertRaisesRegex(ValueError, "invalid low", self.save)

    def test_shanghai_intraday_cutoff(self):
        self.assertEqual(cutoff(datetime(2020, 1, 3, 6, 59, tzinfo=UTC)), self.start)
        self.assertEqual(cutoff(datetime(2020, 1, 3, 7, tzinfo=UTC)), self.end)

    def test_beijing_stock_fetch_and_frozen_replay_require_its_own_calendar(self):
        self.symbol = "920001.BJ"
        self.start, self.end = date(2026, 12, 1), date(2026, 12, 2)
        for table in ("daily", "adj_factor"):
            self.tables[table][0].update(ts_code=self.symbol, trade_date="20261201")
        for row, day in zip(self.tables["trade_cal"], ("20261201", "20261202"), strict=True):
            row.update(cal_date=day)
        with self.assertRaisesRegex(ValueError, "exchange"):
            self.save()
        for row in self.tables["trade_cal"]:
            row["exchange"] = "BSE"
        def upstream(api, params, fields, url, token):
            if api == "trade_cal":
                self.assertEqual(params["exchange"], "BSE")
            else:
                self.assertEqual(params["ts_code"], self.symbol)
            return self.tables[api]
        with patch.dict("os.environ", TUSHARE_TOKEN="test", TUSHARE_BASE_URL="https://example.invalid"), \
                patch("market_research.tushare.request_table", side_effect=upstream):
            self.tables = fetch_tables(self.symbol, self.start, self.end)
        self.save()
        restored = load_snapshot(self.path)
        self.assertEqual(restored.metadata["symbol"], self.symbol)
        self.assertEqual(restored.metadata["missing_sessions"], ["2026-12-02"])
        self.assertEqual(restored.bars[0].date, "2026-12-01")

    def test_fetch_queries_symbol_and_exchange_separately(self):
        with (
            patch.dict("os.environ", {"TUSHARE_TOKEN": "test", "TUSHARE_BASE_URL": "https://example.invalid"}),
            patch("market_research.tushare.request_table", return_value=[]) as request,
        ):
            fetch_tables(self.symbol, self.start, self.end)
        calls = {call.args[0]: call.args[1] for call in request.call_args_list}
        self.assertEqual(calls["adj_factor"]["ts_code"], self.symbol)
        self.assertEqual(calls["daily"]["start_date"], "20200102")
        self.assertEqual(calls["trade_cal"]["exchange"], "SSE")
        self.assertNotIn("ts_code", calls["trade_cal"])
