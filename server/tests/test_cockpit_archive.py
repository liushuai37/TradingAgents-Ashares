from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import func, select, update

from server.cockpit_archive import Capture, capture, evidence, read_captured, run_reference, scoped_evidence, snapshots
from server.store import Store


class CockpitArchiveTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.url = "sqlite:///" + (Path(directory.name) / "console.sqlite").as_posix()
        self.store = Store(self.url)
        self.addCleanup(self.store.db.dispose)
        self.input = {"symbol": "601398.SH", "mode": "offline", "date": "2026-12-02", "question": "量能"}
        self.known = datetime(2026, 12, 2, 5, 1, tzinfo=timezone.utc)
        self.body = Capture(mode="offline", asOf=date(2026,12,2), knownAt=self.known)
        self.market = {"tradeDate": "2026-12-02", "source": "fixture", "dataVersion": "r1", "basis":"minute",
                       "indices": [{"name":"上证指数","symbol":"000001.SH","close":None, "points":[]}],
                       "venues": [{"venue":"ALL","quoted":1,"up":1,"down":0,"amountYuan":850,"points":[]}]}

    def test_authoritative_cutoff_atomic_binding_and_retry(self):
        self.market["venues"][0].update(closeCoverage="partial",closeAvailableAt=None,previousComparable=False)
        with patch("server.cockpit_market.market_view", return_value=self.market) as source:
            with ThreadPoolExecutor(max_workers=2) as pool:
                captures=list(pool.map(lambda _:capture(self.store,self.body,"capture"),range(2)))
            self.assertEqual(captures[0],captures[1])
            for call in source.call_args_list:
                self.assertEqual(call.args, (self.body.asOf, self.known))
            with self.assertRaises(HTTPException) as caught:
                capture(self.store, self.body.model_copy(update={"mode":"tushare"}),"capture")
            self.assertEqual(caught.exception.status_code,409)
        frozen=captures[0]
        ident=frozen["id"]
        saved = evidence(self.store,ident)["market"]["venues"][0]
        self.assertEqual((saved["amountYuan"],saved["closeCoverage"],saved["previousComparable"]),(850,"partial",False))
        data={**self.input,"cockpitSnapshotId":ident}
        for invalid in [{"mode":"tushare"},{"date":"2026-12-01"},{"cockpitSnapshotId":"a"*64}]:
            with self.assertRaises(HTTPException):
                self.store.enqueue({**data,**invalid},{})
        self.assertEqual(self.store.sessions(),[])
        run=self.store.enqueue(data,{})
        sid=run["sessionId"]
        self.store.cancel(run["id"])
        retry=self.store.enqueue(data,{},retry_of=run["id"])
        reopened=Store(self.url)
        self.addCleanup(reopened.db.dispose)
        self.assertEqual(read_captured(reopened,ident),frozen)
        self.assertEqual(run_reference(reopened,sid,retry["id"])["snapshotId"],ident)
        request=SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=reopened)))
        self.assertEqual(scoped_evidence(sid,retry["id"],self.body.asOf,request)["observation"]["id"],ident)
        with self.assertRaises(HTTPException):
            scoped_evidence(sid,retry["id"],date(2026,12,1),request)
        with self.assertRaises(HTTPException):
            scoped_evidence("unrelated",retry["id"],self.body.asOf,request)
        independent=self.store.enqueue(self.input,{})
        self.assertIsNone(run_reference(self.store,independent["sessionId"],independent["id"])["snapshotId"])
        with self.store._write() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(snapshots)),1)
            conn.execute(update(snapshots).where(snapshots.c.id==ident).values(payload=b"bad"))
        with self.assertRaises(HTTPException) as invalid:
            read_captured(reopened,ident)
        self.assertEqual(invalid.exception.status_code,409)

    def test_failed_capture_cannot_enter_archive(self):
        with patch("server.cockpit_market.market_view", side_effect=HTTPException(503,"unavailable")) as source:
            with self.assertRaises(HTTPException):
                capture(self.store,self.body,"retryable")
            with self.assertRaises(HTTPException):
                capture(self.store,self.body.model_copy(update={"knownAt":datetime(2026,12,3,tzinfo=timezone.utc)}))
            self.assertEqual(source.call_count,1)
        with self.store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(snapshots)),0)

    def test_identical_observations_share_content_and_keep_each_request_key(self):
        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return datetime(2026, 12, 5, tzinfo=timezone.utc).astimezone(tz)

        keys = ["first", "second", None, None]
        with patch("server.cockpit_archive.datetime", Clock), patch("server.cockpit_market.market_view", return_value=self.market):
            with ThreadPoolExecutor(max_workers=4) as pool:
                results = list(pool.map(lambda key: capture(self.store, self.body, key), keys))
        self.assertTrue(all(item == results[0] for item in results))
        with self.store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(snapshots)), 1)
        with patch("server.cockpit_market.market_view", side_effect=AssertionError("unexpected market read")):
            for key in ("first", "second"):
                self.assertEqual(capture(self.store, self.body, key), results[0])
                with self.assertRaises(HTTPException) as error:
                    capture(self.store, self.body.model_copy(update={"mode": "tushare"}), key)
                self.assertEqual(error.exception.status_code, 409)
