from datetime import date, datetime
from pathlib import Path
import tempfile
import unittest

from sqlalchemy import insert, update

from server.signal_dimensions import dimensions_at
from server.store import dataset_tables, events, extension_evidence, Store, tasks, task_states


class SignalDimensionsTest(unittest.TestCase):
    day = date(2026, 12, 2)
    at = datetime.fromisoformat("2026-12-02T06:00:00+00:00")
    symbol = "601398.SH"
    early = "2026-12-02T05:00:00.000000Z"
    late = "2026-12-02T07:00:00.000000Z"

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store("sqlite:///" + (Path(directory.name) / "research.db").as_posix())
        self.addCleanup(self.store.db.dispose)

    def run_row(self, conn, run="r", *, mode="tushare", symbol=None, succeeded_at=None):
        conn.execute(insert(tasks).values(id=run, created_at=self.early, status="succeeded",
                     input={"date": self.day.isoformat(), "mode": mode, "symbol": symbol or self.symbol}))
        conn.execute(insert(task_states).values(task=run, status="succeeded",
                     recorded_at=succeeded_at or self.early, origin="transition"))

    def evidence(self, conn, seq, data, *, run="r", stamp=None, event_id=None):
        key = f"e{seq}"
        conn.execute(insert(events).values(task=run, seq=seq, envelope={
            "ts": stamp or self.early, "event": {"type": "tool.completed", "evidence": event_id or key}}))
        table = extension_evidence if "tool" in data else dataset_tables
        conn.execute(insert(table).values(task=run, seq=seq, snapshot={"evidence": key,
                     "asOf": self.day.isoformat(), "source": "测试来源", **data}))

    def table(self, dataset, date_col, val_col, value):
        return {"dataset": dataset, "symbol": self.symbol, "fields": ["ts_code", date_col, val_col],
                "rows": [[self.symbol, "20261202", value]]}

    def view(self, conn):
        return {item["dimension"]: item for item in dimensions_at(conn, "tushare", self.symbol, self.day, self.at)}

    def test_dimensions_use_only_observed_inputs_and_separate_policy_and_turnover(self):
        with self.store._write() as conn:
            self.run_row(conn)
            self.evidence(conn, 1, self.table("anns_d", "ann_date", "title", "现金分红公告"))
            self.evidence(conn, 2, self.table("fina_indicator", "ann_date", "roe", 10.2))
            self.evidence(conn, 3, self.table("daily", "trade_date", "amount", 123456789))
            self.evidence(conn, 4, {"tool": "news", "payload": {"symbol": self.symbol,
                "articles": [{"published_at": self.early, "title": "记者关注银行业政策", "publisher": "报道",
                              "sentiment": "neutral"}]}})
            view = self.view(conn)
            self.assertEqual(len(view), 6)
            self.assertEqual(view["policy"]["status"], "missing")
            self.assertEqual(view["funds"]["sources"], [])
            for key, evidence in (("news", "e4"), ("announcements", "e1"), ("sentiment", "e4"),
                                  ("fundamentals", "e2")):
                self.assertEqual(view[key]["status"], "captured")
                item, = view[key]["sources"]
                self.assertEqual((item["runId"], item["evidence"], item["source"], item["asOf"]),
                                 ("r", evidence, "测试来源", "2026-12-02"))
            self.evidence(conn, 5, self.table("moneyflow", "trade_date", "net_mf_amount", 0))
            self.assertIn("0", self.view(conn)["funds"]["sources"][0]["summary"])

    def test_no_cross_stock_mode_future_or_uncommitted_report(self):
        with self.store._write() as conn:
            self.run_row(conn)
            p = self.table("moneyflow", "trade_date", "net_mf_amount", 5)
            for run, opts in (("late", {"succeeded_at": self.late}), ("wrongSymbol", {"symbol": "600000.SH"}),
                              ("offline", {"mode": "offline"})):
                self.run_row(conn, run, **opts)
                self.evidence(conn, 1, p, run=run)
            self.evidence(conn, 1, p, stamp=self.late)
            self.evidence(conn, 2, p, event_id="mismatched-evidence")
            self.evidence(conn, 3, {**p, "rows": [["600000.SH", "20261202", 15]]})
            self.evidence(conn, 4, {**p, "asOf": "2026-12-03"})
            self.evidence(conn, 5, {**p, "rows": [[self.symbol, "20261203", 25]]})
            self.evidence(conn, 6, self.table("anns_d", "ann_date", "rec_time", "2026-12-02 15:00:00") |
                          {"fields": ["ts_code","ann_date","rec_time","title"],
                           "rows": [[self.symbol,"20261202","2026-12-02 15:00:00","会后公告"]]})
            self.evidence(conn, 7, {"tool": "article", "payload": {"instruments":[self.symbol],
                          "published_at":self.early,"available_at":self.late,"title":"晚到报道"}})
            self.assertTrue(all(d["status"] == "missing" for d in self.view(conn).values()))
            for run in ("late", "wrongSymbol", "offline"):
                conn.execute(update(tasks).where(tasks.c.id == run).values(status="failed"))
            self.assertTrue(all(d["status"] == "missing" for d in self.view(conn).values()))

    def test_public_announcement_freeze_has_no_strategy_context_and_respects_revisions(self):
        from server.position_announcements import ANNOUNCEMENTS
        from server.position_risk import _hash

        table = ANNOUNCEMENTS.tables.polls
        raw = {"ts_code": self.symbol, "ann_date": "20261202", "name": None, "title": "测试会议公告",
               "url": "https://example.test/meeting.pdf", "rec_time": None}
        later = {**raw, "url": "https://example.test/other.pdf", "rec_time": "2026-12-02 23:59:00"}
        with self.store._write() as conn:
            def packet(key, stamp, rows):
                conn.execute(insert(table).values(id=key, recorded=stamp, symbol=self.symbol, rows=rows,
                    coverage={"sourceName": "受控来源", "state": "observed" if rows else "empty",
                              "from": "2026-11-03", "to": "2026-12-02", "availableAt": stamp, "dataVersion": _hash(rows)}))
            packet("first", self.early, [raw, later])
            packet("later", self.late, [])
            ref, = self.view(conn)["announcements"]["sources"]
            self.assertEqual(ref["notice"]["raw"], raw)
            self.assertEqual((ref["evidence"], ref["sourceKind"]), (_hash(raw), "announcement"))
            self.assertFalse({"cycleId", "sessionId", "strategy", "runId"}.intersection(ref))
            for mode, known in (("offline", self.at), ("tushare", datetime.fromisoformat(self.late))):
                dim = next(d for d in dimensions_at(conn, mode, self.symbol, self.day, known) if d["dimension"] == "announcements")
                self.assertEqual(dim["sources"], [])

    def test_stock_disclosures_and_three_source_limit(self):
        with self.store._write() as conn:
            self.run_row(conn)
            self.evidence(conn, 1, {"tool": "dragon_disclosures", "payload": {"symbol": self.symbol,
                "disclosures": [{"ts_code": self.symbol, "trade_date": "20261201", "net_amount": 100}]}})
            self.assertIn("龙虎榜净买入（元） 100", self.view(conn)["funds"]["sources"][0]["summary"])
            for seq in range(2, 6):
                self.evidence(conn, seq, self.table("moneyflow", "trade_date", "net_mf_amount", seq))
            funds = self.view(conn)["funds"]["sources"]
            self.assertEqual([x["evidence"] for x in funds], ["e5", "e4", "e3"])
