from datetime import date, datetime, timezone
from decimal import Decimal
import json
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from fastapi import HTTPException

from market_research.archive_backtest import _confirmations, _outcomes
from market_research.frameworks.archives import archived_runs
from server.archive_backtests import StudyInput, read_study, run_study, summary
from server.store import Store


class ArchiveBacktestTests(unittest.TestCase):
    def test_signal_appears_on_first_observed_confirmation_and_later_revisions_do_not_leak(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.execute("CREATE TABLE replay(day TEXT, delta TEXT)")
        first = "2026-11-18"
        row = {"id":"stroke-a","start":first,"end":first,"direction":"up","status":"forming"}
        def write(day, *rows, remove=()):
            db.execute("INSERT INTO replay VALUES (?,?)", (day,json.dumps({"strokes":{"put":rows,"remove":remove}})))
        write(first, row, {**row,"id":"baseline","status":"confirmed","confirmed_at":first})
        confirm = "2026-11-19"
        write(confirm, {**row,"status":"confirmed","confirmed_at":confirm})
        write("2026-11-20", {**row,"end":"2026-11-20","status":"confirmed","confirmed_at":confirm})
        write("2026-11-23",remove=("stroke-a",))
        signals, audits = _confirmations(db, first, confirm, [confirm])
        self.assertEqual(len(signals),1)
        self.assertEqual((signals[0]["observationDate"],signals[0]["end"]),(confirm,first))
        self.assertEqual(audits[confirm]["stroke-a"]["end"],first)
        self.assertEqual(_confirmations(db,first,"2026-11-23",[])[0], signals)
        def bar(n):
            return SimpleNamespace(raw_close=Decimal(n),close=Decimal(n)*2)
        days = [first,confirm,"2026-11-20","2026-11-23"]
        quotes = {confirm:bar(10),"2026-11-23":bar(20)}
        self.assertEqual(_outcomes(signals,days,quotes,confirm,1)[0]["status"],"pending")
        self.assertEqual(_outcomes(signals,days,quotes,days[-1],1)[0]["status"],"missing")
        quotes[days[2]]=bar(11)
        self.assertEqual(_outcomes(signals,days,quotes,days[2],1)[0]["adjustedReturnPct"],10)

    def test_real_icbc_archive_recomputes_two_prefixes_and_reopens_immutable_result(self):
        archive = next((a for a in archived_runs("601398.SH") if a.entry["snapshotId"]==
                        "63a51c05a5efc8672d99f6bfa219b545934cfaa6ae85dc94c38b5e8c22685a27" and
                        (a.path.parent/"snapshot.json").is_file()),None)
        if not archive:
            self.skipTest("Install the licensed ICBC source archive to run its integration check")
        with tempfile.TemporaryDirectory() as tmp:
            store = Store("sqlite:///"+(Path(tmp)/"desk.db").as_posix())
            try:
                req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=store)))
                params = StudyInput(runId=archive.entry["runId"],fromDate=date(2025,12,31),toDate=date(2026,12,2),
                                    observedThrough=date(2026,12,2),horizon=5)
                report = run_study(params,req)
                self.assertEqual(report["counts"],{"observed":10,"pending":0,"missing":0})
                self.assertEqual([s["confirmedStrokes"] for s in report["audit"]],[208,217])
                self.assertEqual(report,read_study(report["resultId"],req))
                self.assertEqual(report,run_study(params,req))
                for day, known in ((params.toDate,datetime(2020,1,1,tzinfo=timezone.utc)),
                                   (params.fromDate,datetime.now(timezone.utc))):
                    with self.assertRaises(HTTPException):
                        summary(report["resultId"],day,known,req)
                self.assertEqual(summary(report["resultId"],params.toDate,datetime.now(timezone.utc),req)["audit"],report["audit"])
            finally:
                store.db.dispose()
