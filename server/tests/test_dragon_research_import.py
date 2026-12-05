"""Keep original research evidence while promoting only formally verified disclosure windows."""
import tempfile
import unittest
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path

from sqlalchemy import select

from server import dragon_disclosures as dragon
from server import dragon_research_import as history
from server.store import Store, extension_evidence


class ResearchReceiptTest(unittest.TestCase):
    def test_research_workflow_and_backfill_share_scope_and_knowledge_checks(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        store = Store("sqlite:///" + (Path(tmp) / "research.db").as_posix())
        self.addCleanup(store.db.dispose)
        day = date.today() - timedelta(days=15)
        while day.weekday() > 4:
            day -= timedelta(days=1)
        days = sorted((day - timedelta(days=n)).isoformat() for n in range(20)
                      if (day - timedelta(days=n)).weekday() < 5)[-10:]
        symbol = "601398.SH"
        args = {"mode": "tushare", "symbol": symbol, "date": day.isoformat(), "question": "核对榜单"}
        job = store.enqueue(args, {})
        lease = store.claim()["lease"]
        at = datetime.combine(day, time(11), timezone.utc)
        payload = {"source": "Tushare", "symbol": symbol, "exchange": "SSE", "asOf": days[-1],
                   "tradingDays": days, "disclosures": [], "seats": [], "missingSeatDays": []}
        for seq, extra in enumerate(({}, {"unverifiedDays": [days[-1]]}, {"unverifiedDays": []},
                                     {"exchange": "SZSE", "unverifiedDays": []},
                                     {"unverifiedDays": [], "tradingDays": days[-1:]}), start=1):
            envelope = {"seq": seq, "ts": at.isoformat(), "event": {"type": "tool.completed"}}
            evidence = {"tool": "dragon_disclosures", "source": "Tushare", "subject": symbol, "asOf": days[-1],
                        "evidence": f"E{seq}", "payload": {**payload, **extra}}
            self.assertTrue(store.event(job["id"], lease, envelope, extension=evidence))
        with store._write() as conn:
            statuses = conn.scalars(select(history.imports.c.status).order_by(history.imports.c.seq)).all()
            self.assertEqual(statuses, ["unverified_scope", "unverified_scope", "archived",
                                        "unverified_calendar", "incomplete_window"])
            self.assertEqual(len(conn.scalars(select(extension_evidence.c.seq)).all()), 5)
            item, = dragon.states(conn, symbol)["states"]
            self.assertEqual(dragon.states(conn, symbol, known_at=at)["states"], [])
            snap = dragon.get_snapshot(conn, item["stateId"])
            self.assertEqual(snap["summary"]["sourceRef"]["evidence"], "E3")
            self.assertEqual(snap["summary"]["coverage"], "not_listed")
            conn.execute(history.imports.delete())
        self.assertEqual(history.import_history(store), 5)
        self.assertEqual(history.import_history(store), 0)
        with store.db.connect() as conn:
            self.assertEqual(dragon.states(conn, symbol)["states"], [item])
