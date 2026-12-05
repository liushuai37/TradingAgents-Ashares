import asyncio
import json
import tempfile
import threading
import unittest
from datetime import date, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import URLError
from urllib.parse import urlencode

from fastapi import FastAPI, HTTPException

from market_research import minute_feed
from server import minute_frameworks as minutes
from server.market_collection import SHANGHAI


DAY = "2026-01-08"
SYMBOL = "601398.SH"
VERSION = "11111111-1111-1111-1111-111111111111:2"
PATH = f"/api/research/minutes/{SYMBOL}/{DAY}"
PUBLISHED = DAY + "T01:32:10Z"


def snapshot():
    return {"rows": [{"symbol": SYMBOL, "tradeDate": DAY, "minuteEndAt": DAY + "T01:31:00Z", "releaseId": 2,
                      "availableAt": PUBLISHED, "source": "test", "bar": {"high": "8.48", "low": "8.46"}}],
            "coverage": {"status": "observed_only"}, "availableAt": PUBLISHED,
            "dataVersion": VERSION, "nextCursor": None, "resumeCursor": "after2"}


class MinuteHttpTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.app = FastAPI()
        self.app.include_router(minutes.router)
        self.app.state.store = SimpleNamespace()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        env = patch.dict("os.environ", {"RESEARCH_MINUTE_RESEARCH_DB": str(Path(folder.name) / "minute.db"),
                                        "MARKET_DATA_URL": "http://minute.test"})
        env.start()
        self.addCleanup(env.stop)

    async def http(self, path, method="GET", **params):
        messages = []
        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}
        async def send(message):
            messages.append(message)
        await self.app({"type": "http", "asgi": {"version": "3.0"}, "method": method, "headers": [],
                        "http_version": "1.1", "scheme": "http", "path": path,
                        "query_string": urlencode(params).encode()}, receive, send)
        return messages[0]["status"], json.loads(messages[1]["body"])

    async def test_local_only_reads_single_stock_sync_pinned_events_and_gap_recovery(self):
        with patch.object(minute_feed, "_fetch", side_effect=AssertionError("GET contacted upstream")):
            self.assertEqual((await self.http(PATH))[0], 404)
        with patch.object(minute_feed, "_fetch", return_value=snapshot()):
            status, data = await self.http(PATH + "/sync", "POST")
        self.assertEqual((status, data["barCount"]), (200, 1))
        self.assertEqual((await self.http(PATH, dataVersion=VERSION, generation=1))[1], data)
        self.assertEqual((await self.http(PATH, knownAt=PUBLISHED))[0], 404)
        self.assertEqual((await self.http(PATH, knownAt=data["consumedAt"]))[1], data)
        self.assertEqual((await self.http(PATH, generation=0))[0], 422)
        self.assertEqual((await self.http(PATH, dataVersion="bad"))[0], 422)
        events = (await self.http(PATH + "/events", generation=1, dataVersion=VERSION))[1]
        self.assertEqual([(e["layer"], e["operation"]) for e in events["events"]], [("sourceMinutes","added")])
        with self.assertRaises(HTTPException) as err:
            minutes.retained_minute(self.app.state.store, SYMBOL, date.fromisoformat(DAY))
        self.assertEqual(err.exception.status_code, 409)
        with patch.object(minute_feed, "_fetch", side_effect=URLError("busy")):
            self.assertEqual((await self.http(PATH + "/sync", "POST"))[0], 503)
        with patch.object(minute_feed, "_fetch", side_effect=minute_feed.FeedGap({"code": "CURSOR_EXPIRED"})):
            self.assertEqual((await self.http(PATH + "/sync", "POST"))[0], 409)
        self.assertEqual((await self.http(PATH))[1]["status"], "gap")
        with patch.object(minute_feed, "_fetch", return_value=snapshot()):
            self.assertEqual((await self.http(PATH + "/sync", "POST", resnapshot="true"))[1]["generation"], 2)
        self.assertEqual((await self.http(PATH, generation=1, dataVersion=VERSION))[1], data)

    async def test_only_open_exchanges_process_closing_revisions_and_recover_old_cursor(self):
        symbols = ["601398.SH", "600000.SH", "000001.SZ", "820001.BJ"]
        stop = asyncio.Event()
        def local(hour, minute):
            return datetime(2026, 1, 8, hour, minute, tzinfo=SHANGHAI)
        def phase(symbol, _):
            return {"SH": "post_close", "SZ": "closed", "BJ": "calendar_unknown"}[symbol[-2:]]
        calls = []
        def read(store, symbol, day, operation, **kw):
            calls.append((symbol, kw.get("resnapshot", False)))
            if not kw.get("resnapshot"):
                raise HTTPException(409, "gap") from minute_feed.FeedGap({}, had_cursor=(symbol == SYMBOL))
        with (patch.object(minutes, "enabled_symbols", return_value=symbols),
              patch.object(minutes, "_market_phase", side_effect=phase) as market,
              patch.object(minutes, "access", side_effect=read)):
            await minutes.poll_minutes(None, stop, local(12, 0))
            market.assert_not_called()
            await minutes.poll_minutes(None, stop, local(15, 7))
            self.assertEqual(market.call_count, 3)
            self.assertCountEqual(calls, [(SYMBOL, False), (SYMBOL, True), ("600000.SH", False)])
            calls.clear()
            await minutes.poll_minutes(None, stop, local(19, 15))
            self.assertEqual(len(calls), 3)
        stop.set()
        await minutes.poll_minutes(None, stop, local(9, 0))

    async def test_stop_interrupts_busy_background_worker_without_starting_another(self):
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        finished = threading.Event()
        def block(store, symbol, day, op, *, cancelled):
            loop.call_soon_threadsafe(started.set)
            while not cancelled():
                finished.wait(.005)
            finished.set()
        with (patch.object(minutes, "datetime", wraps=datetime) as clock,
              patch.object(minutes, "enabled_symbols", return_value=[SYMBOL]),
              patch.object(minutes, "_market_phase", return_value="trading"),
              patch.object(minutes, "access", side_effect=block) as read):
            clock.now.return_value = datetime(2026, 1, 8, 10, 0, tzinfo=SHANGHAI)
            task = asyncio.create_task(minutes.monitor_minutes(None, stop))
            await asyncio.wait_for(started.wait(), timeout=2)
            stop.set()
            await asyncio.wait_for(task, timeout=1)
            self.assertTrue(await asyncio.to_thread(finished.wait, 1))
            self.assertEqual(read.call_count, 1)
