import json
import sqlite3
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import insert

from market_research import data
from market_research.frameworks.archives import ROOT
from server.cycle_prices import collect_cycle_prices
from server.store import Store, price_series, task_states, tasks


STOCK = "601398.SH"
D1, D2, D3, D4 = [f"2026-11-{i}" for i in (16, 17, 18, 19)]
T1, T2 = "2026-11-20T00:00:00.000000Z", "2026-11-22T00:00:00.000000Z"


class CyclePricesTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.experiments = self.root / "experiments"
        scope = patch.dict("os.environ", {"RESEARCH_MARKET_EXPERIMENT_DIR": str(self.experiments)})
        scope.start()
        self.addCleanup(scope.stop)
        self.store = Store("sqlite:///" + (self.root / "desk.db").as_posix())
        self.addCleanup(self.store.db.dispose)

    def archive(self, *, stub="first", start=D1, end=D4, price=6, stamp=T1, source="tushare-pro"):
        path = self.experiments / stub / "snapshot.json"
        first, last = date.fromisoformat(start), date.fromisoformat(end)
        calendar = [{"exchange": "SSE", "cal_date": str(first + timedelta(days=i)), "is_open": 1}
                    for i in range((last - first).days + 1)]
        quoted = [d for d in (D1, D4) if start <= d <= end]
        tables = {"trade_cal": calendar,
                  "daily": [dict(ts_code=STOCK, trade_date=d, open=price, high=price, low=price, close=price, vol=5)
                            for d in quoted],
                  "adj_factor": [dict(ts_code=STOCK, trade_date=d, adj_factor="2") for d in quoted],
                  "suspend_d": [dict(ts_code=STOCK, trade_date=D2, suspend_type="S", suspend_timing="")]
                               if start <= D2 <= end else []}
        snap = data.write_snapshot(path, STOCK, first, last, source, tables)
        envelope = json.loads(path.read_text("utf-8"))
        envelope["retrieved_at"] = stamp
        path.write_text(json.dumps(envelope), "utf-8")
        manifest = {"data": {**snap.metadata, "snapshot_created_at": stamp}, "symbol": STOCK, "format": 1,
                    "t1_bar": quoted[-1], "geometry_version": "test", "morphology_version": "test"}
        with sqlite3.connect(path.with_suffix(".sqlite")) as conn:
            conn.execute("create table manifest (json text)")
            conn.execute("insert into manifest values (?)", (json.dumps(manifest),))
        return path, snap.metadata["data_version"]

    def series(self, task, *, mode="tushare", stock=STOCK, cutoff=D4, stamp=T1, **edits):
        series = {"evidence": "e1", "symbol": STOCK, "priceBasis": "unadjusted", "source": "saved price_history",
                  "currency": "CNY", "bars": [{"date": d, "close": 11} for d in (D1, D2, D3, D4)], **edits}
        with self.store._write() as conn:
            conn.execute(insert(tasks).values(id=task, status="succeeded", created_at=stamp,
                         input={"mode": mode, "symbol": stock, "date": cutoff}))
            conn.execute(insert(task_states).values(task=task, status="succeeded", recorded_at=stamp, origin="transition"))
            conn.execute(insert(price_series).values(task=task, seq=1, snapshot=series))

    def read(self, *, start=D1, end=D4, mode="tushare", known=T2):
        with self.store.db.connect() as conn:
            return collect_cycle_prices(conn, {"id": "s1", "mode": mode, "symbol": STOCK}, start, end,
                                        datetime.fromisoformat(known))

    def test_certified_exchange_dates_include_missing_and_suspended_use_only_unadjusted_close(self):
        _, digest = self.archive()
        self.series("learned")
        prices, days, cal = self.read()
        self.assertEqual(days, [D1, D2, D3, D4])
        self.assertEqual(set(prices), {D1, D4})
        self.assertEqual(prices[D4]["price"], 6)  # adjusted close is 12
        self.assertEqual(prices[D4]["snapshotId"], digest)
        self.assertEqual((cal["table"], cal["snapshotId"], cal["retrievedAt"]), ("trade_cal", digest, T1))
        outside, days, cal = self.read(end="2026-11-23")
        self.assertEqual(outside[D4]["snapshotId"], digest)
        self.assertIsNone(days)
        self.assertIsNone(cal)

    def test_revision_is_bounded_by_knowledge_time_and_is_stable_within_one_archive(self):
        _, early = self.archive()
        _, late = self.archive(stub="revision", stamp=T2, price=7)
        self.archive(stub="subset", stamp="2026-11-23T00:00:00Z", start=D4, end=D4, price=8)
        self.assertEqual(self.read(known=T1)[0][D1]["snapshotId"], early)
        self.assertEqual(self.read()[0][D1]["snapshotId"], late)
        prices, _, cal = self.read(known="2026-11-24T00:00:00Z")
        self.assertEqual((prices[D4]["price"], cal["snapshotId"]), (7, late))
        self.assertEqual(self.read(known="2026-11-19T00:00:00Z"), ({}, None, None))

    def test_offline_or_unverified_experiment_isolated_research_scope_cutoffs_and_daily_validation(self):
        self.archive()
        self.series("wrong-stock", mode="offline", stock="600519.SH")
        self.series("foreign", mode="tushare")
        self.series("intraday", mode="offline", resolution="1m")
        self.series("other-interval", mode="offline", interval="weekly")
        self.series("adjusted", mode="offline", priceBasis="qfq")
        self.series("not-known", mode="offline", capturedAt="2026-11-22T01:00:00Z")
        self.series("not-finished", mode="offline", stamp="2026-11-23T00:00:00Z")
        self.series("past-cutoff", mode="offline", cutoff=D2, interval="1d")
        self.series("duplicate-bars", mode="offline", bars=[{"date": D4, "close": 2}, {"date": D4, "close": 3}])
        prices, days, cal = self.read(mode="offline")
        self.assertEqual(set(prices), {D1, D2})
        self.assertEqual((prices[D2]["taskId"], prices[D2]["evidence"]), ("past-cutoff", "e1"))
        self.assertIsNone(days)
        self.assertIsNone(cal)

    def test_corrupt_snapshot_unknown_mode_and_local_source_do_not_establish_live_calendar(self):
        path, _ = self.archive()
        raw = json.loads(path.read_text("utf-8"))
        raw["payload"]["tables"]["daily"][0]["vol"] = "7"
        path.write_text(json.dumps(raw), "utf-8")
        self.archive(stub="synthetic", source="offline sample")
        self.series("real", asOf=D2)
        prices, days, cal = self.read()
        self.assertEqual(set(prices), {D1, D2})
        self.assertEqual(prices[D1]["taskId"], "real")
        self.assertIsNone(days)
        self.assertIsNone(cal)
        with self.assertRaises(ValueError):
            self.read(known="2026-11-22T00:00:00")

    def test_same_day_quotes_only_after_shanghai_close_and_recorded_success(self):
        self.series("snapshot", cutoff=D4, stamp="2026-11-19T04:00:00.000000Z")
        before, *_ = self.read(known="2026-11-19T06:59:59Z")
        after, *_ = self.read(known="2026-11-19T07:00:00Z")
        self.assertNotIn(D4, before)
        self.assertIn(D4, after)

    def test_installed_real_icbc_snapshot_when_available(self):
        real_root = ROOT / ".research/market-research/icbc-20261202"
        if not (real_root / "snapshot.json").is_file():
            self.skipTest("本机未安装工商银行正式行情归档")
        with patch.dict("os.environ", {"RESEARCH_MARKET_EXPERIMENT_DIR": str(real_root)}):
            prices, days, cal = self.read(start="2006-10-27", end="2026-12-02", known="2026-12-04T00:00:00Z")
            self.assertEqual((len(prices), len(days)), (4863, 4885))
            self.assertEqual(prices["2006-10-27"]["price"], 3.28)
            self.assertEqual(prices["2026-12-02"]["price"], 9.1)
            self.assertEqual(cal["snapshotId"], "63a51c05a5efc8672d99f6bfa219b545934cfaa6ae85dc94c38b5e8c22685a27")
            self.assertEqual(self.read(start="2006-10-27", end="2026-12-02", known="2026-12-02T15:59:59Z"),
                             ({}, None, None))
