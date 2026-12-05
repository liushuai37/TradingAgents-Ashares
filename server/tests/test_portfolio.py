import tempfile
import json
import sqlite3
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import date, datetime, timezone
from pathlib import Path

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import delete, insert, update

from server.store import Store, tasks, events, price_series, run_checkpoints, task_states
from server.portfolio import Fill, marks, record_fill, portfolio, stored_snapshot


class PortfolioTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store("sqlite:///" + (Path(tmp.name) / "p.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.stock, self.other = "600519.SH", "000001.SZ"
        self.study("a", self.stock, "2026-11-13", 100)
        self.study("b", self.other, "2026-11-13", None)

    def study(self, task, stock, day, close, mode="offline"):
        with self.store._write() as conn:
            conn.execute(insert(tasks).values(id=task, status="succeeded", input={"symbol":stock,"date":day,"mode":mode}))
            conn.execute(insert(events).values(task=task, seq=1, envelope={"event":{"type":"tool.completed","evidence":"e1"}}))
            if close:
                conn.execute(insert(price_series).values(task=task,seq=1,snapshot={"symbol":stock,"evidence":"e1","currency":"CNY",
                    "priceBasis":"unadjusted","source":"fixture","bars":[{"date":day,"close":close}]}))

    def test_historical_mark_waits_for_recorded_success_even_if_worker_timestamp_is_early(self):
        cutoff = datetime(2026, 11, 16, 8, 0, tzinfo=timezone.utc)
        earlier = "2026-11-16T07:59:59.000000Z"
        later = "2026-11-16T08:00:01.000000Z"
        def price(conn, known_at=cutoff):
            return marks(conn, "offline", "2026-11-16", [self.stock], known_at).get(self.stock)
        with self.store._write() as conn:
            sid = self.store._create_session(conn, {"symbol": self.stock, "mode": "offline"}, earlier)
            self.store._link_run(conn, sid, "a")
            conn.execute(update(tasks).where(tasks.c.id=="a").values(created_at=earlier))
            conn.execute(insert(events).values(task="a", seq=2, envelope={"ts":earlier, "event":{"type":"turn.completed"}}))
            conn.execute(insert(task_states).values(task="a",status="succeeded",recorded_at=later,origin="transition"))
            self.assertIsNone(price(conn))
            self.assertEqual(price(conn,datetime.fromisoformat(later))["price"],100)
            # An old worker's event, on its own, cannot date the service's receipt of the report.
            conn.execute(delete(task_states).where(task_states.c.task=="a"))
            self.assertIsNone(price(conn))
            self.assertEqual(price(conn,None)["price"],100)
            conn.execute(insert(run_checkpoints).values(task="a",created_at=earlier,format_version=1,status="ready"))
            self.assertEqual(price(conn)["price"],100)
            conn.execute(update(tasks).where(tasks.c.id=="a").values(created_at=later))
            self.assertIsNone(price(conn))

    def fill(self, key, **updates):
        data=dict(taskId="a",evidence="e1",mode="offline",symbol=self.stock,date="2026-11-16",time="10:00",
            side="buy",quantity=100,price=100,fees=5,judgment="交割单人工核对。")
        return record_fill(self.store, key, Fill.model_validate({**data,**updates}))

    def read(self, day, mode="offline"):
        return portfolio(self.store, mode, date.fromisoformat(day))

    def test_realized_fees_marks_cash_and_frozen_snapshot(self):
        a=self.fill("a")
        self.assertEqual(self.fill("a"),a)
        self.assertEqual(a["researchTiming"], "unknown")
        with self.assertRaises(HTTPException) as fail:self.fill("a",fees=2)
        self.assertEqual(fail.exception.status_code,409)
        self.fill("sale",date="2026-11-17",side="sell",quantity=40,price=110,fees=4)
        self.study("later",self.stock,"2026-11-18",106)
        report=self.read("2026-11-18")
        p,=report["positions"]
        self.assertEqual((p["quantity"],p["cost"],p["realized"],p["value"],p["unrealized"]),(60,6003,394,6360,357))
        self.assertEqual((p["mark"]["taskId"],p["mark"]["staleDays"],p["weightPct"]),("later",0,100))
        self.assertEqual((report["totals"]["netCashFlow"],report["totals"]["pnl"],report["totals"]["fees"]),(-5609,751,9))
        earlier=self.read("2026-11-16")
        self.assertEqual(earlier["positions"][0]["mark"]["taskId"],"a")
        self.assertEqual(earlier["positions"][0]["mark"]["staleDays"],3)
        self.fill("other",taskId="b",symbol=self.other,price=12,fees=2)
        missing=self.read("2026-11-18")
        self.assertIsNone(missing["totals"]["value"])
        self.assertIsNone(missing["totals"]["unrealized"])
        self.assertIsNone(missing["positions"][0]["weightPct"])
        self.assertEqual(stored_snapshot(self.store,report["snapshotId"]),report)
        self.assertEqual(self.read("2026-11-18","tushare")["trades"],[])

    def test_report_availability_distinguishes_retrospective_evidence(self):
        def completed(task, when):
            with self.store._write() as conn:
                conn.execute(insert(events).values(task=task, seq=2,
                    envelope={"event":{"type":"turn.completed"}, "ts":when}))
        completed("a", "2026-11-16T02:01:00Z")
        completed("b", "2026-11-15T23:59:00Z")
        self.assertEqual(self.fill("late")["researchTiming"], "retrospective")
        self.assertEqual(self.fill("prior",taskId="b",symbol=self.other)["researchTiming"], "prior")

    def test_two_positions_only_use_in_scope_raw_cny_marks(self):
        self.fill("a")
        self.fill("b",taskId="b",symbol=self.other)
        self.study("obs",self.other,"2026-11-16",20)
        self.study("newer",self.other,"2026-11-17",999)
        self.study("other-mode",self.other,"2026-11-16",900,mode="tushare")
        with self.store._write() as conn:
            for seq,basis,currency in ((3,"qfq","CNY"),(4,"unadjusted","USD")):
                conn.execute(insert(price_series).values(task="a",seq=seq,snapshot={"symbol":self.stock,"evidence":"e2",
                    "currency":currency,"priceBasis":basis,"source":"wrong basis","bars":[{"date":"2026-11-13","close":9999}]}))
            conn.execute(insert(price_series).values(task="b",seq=5,snapshot={"symbol":self.stock,"evidence":"e3",
                "currency":"CNY","priceBasis":"unadjusted","source":"invalid values","bars":[
                    {"date":"2026-11-13","close":None},{"date":"2026-11-15","close":888}]}))
        result=self.read("2026-11-16")
        self.assertEqual(result["totals"]["value"],12000)
        self.assertEqual([r["weightPct"] for r in result["positions"]],[16.6667,83.3333])
        self.assertEqual([r["mark"]["taskId"] for r in result["positions"]],["obs","a"])
        self.assertEqual(self.read("2026-11-12")["totals"]["value"],0)

    def test_selling_prior_inventory_same_day_as_new_purchase(self):
        self.fill("old")
        self.fill("new",date="2026-11-17",time="09:35",quantity=20,price=150)
        self.fill("sellold",date="2026-11-17",time="10:05",side="sell",quantity=100,price=120)
        with self.assertRaises(HTTPException):
            self.fill("sellnew",date="2026-11-17",time="10:06",side="sell",quantity=1)
        self.assertEqual(self.read("2026-11-17")["positions"][0]["quantity"],20)

    def test_one_account_keeps_icbc_strategy_costs_and_sellable_shares_separate(self):
        base = dict(mode="offline", symbol="601398.SH", date="2026-11-16", time="10:00",
                    side="buy", quantity=100, price=5, fees=1, judgment="测试交割单")
        def trade(key, strategy, **changes):
            return record_fill(self.store, key, Fill.model_validate({**base, "strategy": strategy, **changes}))
        trade("first", "缠论", fees=2)
        trade("second", "海龟", date="2026-11-17", quantity=200, price=8, fees=4)
        # The account owns 300 shares. The turtle lot was bought today; the Chan lot only has 100.
        for label, qty in [("海龟", 1), ("缠论", 101)]:
            with self.assertRaises(HTTPException) as blocked:
                trade("invalid", label, side="sell", date="2026-11-17", quantity=qty)
            self.assertEqual(blocked.exception.status_code, 409)
        trade("sell", "缠论", date="2026-11-17", side="sell", quantity=40, price=7, fees=1)
        with self.assertRaises(HTTPException):
            trade("first", "其他策略", fees=2)
        snap = self.read("2026-11-17")
        by_strategy = {p["strategy"]: p for p in snap["strategyPositions"]}
        self.assertEqual((by_strategy["缠论"]["quantity"], by_strategy["缠论"]["cost"],
                          by_strategy["缠论"]["realized"], by_strategy["缠论"]["sellableQuantity"]),
                         (60, 301.2, 78.2, 60))
        self.assertEqual((by_strategy["海龟"]["cost"], by_strategy["海龟"]["realized"],
                          by_strategy["海龟"]["sellableQuantity"]), (1604, 0, 0))
        self.assertEqual((snap["positions"][0]["quantity"], snap["totals"]["cost"],
                          snap["totals"]["netCashFlow"]), (260, 1905.2, -1827))
        next_day = {p["strategy"]: p["sellableQuantity"] for p in self.read("2026-11-18")["strategyPositions"]}
        self.assertEqual(next_day, {"缠论": 60, "海龟": 200})

    def test_manual_fill_without_study_can_be_replayed_and_mixed_with_linked_fills(self):
        data = dict(mode="offline", symbol=self.stock, date="2026-11-12", time="11:00",
                    side="buy", quantity=100, price=92, fees=1, judgment="历史交割单补录")
        fill = Fill.model_validate(data)
        saved = record_fill(self.store, "independent", fill)
        self.assertIsNone(saved["taskId"])
        self.assertIsNone(saved["evidence"])
        self.assertIsNone(saved["researchDate"])
        self.assertIsNone(saved["researchAvailableAt"])
        self.assertEqual(saved["researchTiming"], "unlinked")
        explicit = Fill.model_validate({**data, "taskId": None, "evidence": None})
        self.assertEqual(saved, record_fill(self.store, "independent", explicit))
        self.fill("linked-sale", side="sell", date="2026-11-16", quantity=100)
        replay = self.read("2026-11-16")
        self.assertEqual(replay["trades"][0], saved)
        self.assertEqual(replay["positions"][0]["quantity"], 0)
        for half in ({"taskId":"a"}, {"evidence":"e1"}):
            with self.assertRaises(ValidationError):
                Fill.model_validate({**data, **half})

    def test_upgrade_existing_required_foreign_key_preserves_rows_and_is_repeatable(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "legacy.db"
            template = self.fill("original")
            # The pre-session schema had no session binding or recording timestamp.
            data = {k:v for k,v in template.items() if k not in ("id", "researchDate", "recordedAt", "sessionId", "actualAt")}
            data.update(price="100", fees="5")
            with closing(sqlite3.connect(path)) as conn, conn:
                conn.executescript("""
                    CREATE TABLE research_portfolio_fills (
                        seq INTEGER PRIMARY KEY, id VARCHAR(36) NOT NULL UNIQUE,
                        request_key VARCHAR(160) NOT NULL UNIQUE, mode VARCHAR(8) NOT NULL,
                        symbol VARCHAR(12) NOT NULL, date VARCHAR(10) NOT NULL, time VARCHAR(8) NOT NULL,
                        task VARCHAR(36) NOT NULL REFERENCES research_tasks(id),
                        research_date VARCHAR(10) NOT NULL, payload JSON NOT NULL);
                    CREATE INDEX legacy_portfolio_symbol ON research_portfolio_fills(symbol);
                """)
                conn.execute("INSERT INTO research_portfolio_fills VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (47,template["id"],"original","offline",self.stock,template["date"],template["time"],
                     "a",template["researchDate"],json.dumps(data)))
            url = "sqlite:///" + path.as_posix()
            migrated_session = None
            for _ in range(2):
                upgraded = Store(url)
                try:
                    report = portfolio(upgraded, "offline", date(2026,11,17))
                    actual = report["trades"][0]
                    self.assertEqual({k:v for k,v in actual.items() if k not in ("recordedAt", "sessionId")},
                                     {k:v for k,v in template.items() if k not in ("recordedAt", "sessionId")})
                    self.assertIsNone(actual["recordedAt"])
                    self.assertTrue(actual["sessionId"])
                    if migrated_session:
                        self.assertEqual(actual["sessionId"], migrated_session)
                    migrated_session = actual["sessionId"]
                    entry = {k:v for k,v in data.items() if k in Fill.model_fields}
                    standalone = Fill.model_validate({**entry, "taskId":None,"evidence":None, "date":"2026-11-17",
                        "time":"11:00","price":100,"fees":5})
                    record_fill(upgraded,"new",standalone)
                    with closing(sqlite3.connect(path)) as con:
                        self.assertEqual(con.execute("SELECT seq FROM research_portfolio_fills ORDER BY seq").fetchall(),
                                         [(47,), (48,)])
                        self.assertIsNotNone(con.execute("SELECT name FROM sqlite_master WHERE name='legacy_portfolio_symbol'").fetchone())
                finally:
                    upgraded.db.dispose()

    def test_t1_concurrent_sales_backfill_and_invalid_observation(self):
        self.fill("buy")
        for data in [dict(side="sell"),dict(symbol=self.other),dict(mode="tushare"),dict(evidence="e99"),
                     dict(date="2026-11-13"),dict(date="2026-11-14"),dict(taskId="unknown")]:
            with self.subTest(data=data),self.assertRaises(HTTPException):self.fill("bad",**data)
        def sell(i):
            try:return self.fill(str(i),side="sell",date="2026-11-18",quantity=100)
            except HTTPException as err:return err.status_code
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes=list(pool.map(sell,range(2)))
        self.assertEqual(outcomes.count(409),1)
        with self.assertRaises(HTTPException):self.fill("dated",side="sell",date="2026-11-17",quantity=1)
        report=self.read("2026-11-18")
        self.assertEqual(report["positions"][0]["quantity"],0)
        self.assertEqual(report["positions"][0]["value"],0)
