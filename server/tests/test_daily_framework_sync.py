"""Exercise the publication journal, original-table HTTP reads and the console's daily-sync status route."""
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import tempfile
import threading
import time
import unittest
from urllib.parse import parse_qs, urlsplit
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch

from fastapi import FastAPI
from sqlalchemy import select
import uvicorn

from market_research import data
from market_research.frameworks import registry
from market_research.shared_market import read_source_tables
from server import daily_framework_sync as sync
from server.store import Store


SYMBOL = "601398.SH"
START = "2025-09-01"
FRIDAY = date(2025, 9, 5)
SATURDAY = datetime(2025, 9, 6, 8, tzinfo=timezone.utc)
SOURCE = "price-sync-test"
EPOCH = "7afa9336-abc4-4280-b666-123456789abc"


class Market:
    def __init__(self):
        self.versions = {}
        self.requests = []
        self.reject = None

    def append(self, number, *, price=10, day=FRIDAY, missing_factor=False, gap=False, origin=SOURCE):
        version = f"{EPOCH}:{number}"
        self.versions[version] = dict(price=price, day=day, missing_factor=missing_factor, gap=gap, origin=origin,
                                      publishedAt=f"{day}T07:{number:02}:00+00:00")
        return version

    def response(self, path, params):
        self.requests.append((path, dict(params)))
        if path != "/v1/market/daily-bars" or params.get("symbols") != SYMBOL:
            return 404, {}
        projection = params["projection"]
        if self.reject in (projection, params.get("part","-")):
            return 401, {}
        latest = next(reversed(self.versions))
        if projection == "source-revisions-v1":
            after = params.get("afterVersion")
            if after is not None and after not in self.versions:
                return 409, {}
            keys = list(self.versions)
            selected = keys[keys.index(after)+1:] if after else [latest]
            selected = selected[:int(params["pageSize"])]
            return 200, {"dataVersion":latest,"rows":[{"dataVersion":v,"publishedAt":self.versions[v]["publishedAt"]}
                                                      for v in selected],"nextCursor":None}
        version = params.get("dataVersion", latest)
        if projection != "source-tables-v1" or version not in self.versions:
            return 409, {}
        part = params["part"]
        rev = self.versions[version]
        rows = []
        day, end = date.fromisoformat(params["from"]), date.fromisoformat(params["to"])
        while day <= end:
            key = day.strftime("%Y%m%d")
            if part == "trade_cal":
                rows.append({"exchange":"SSE","cal_date":key,"is_open":int(day.weekday()<5)})
            elif day.weekday()<5 and day <= rev["day"]:
                row = {"ts_code":SYMBOL,"trade_date":key}
                if part == "daily" and not (rev["gap"] and day == rev["day"]):
                    close = rev["price"] if day == rev["day"] else 10
                    rows.append({**row, "open":close,"high":close+1,"low":close-1,"close":close,"vol":10})
                if part == "adj_factor" and not (rev["missing_factor"] and day == rev["day"]):
                    rows.append({**row, "adj_factor":1})
            day += timedelta(days=1)
        return 200, {"dataVersion":version,"source":rev["origin"],"rows":rows,"nextCursor":None}


class DailyFrameworkSyncTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "market"
        self.url = "sqlite:///" + (Path(tmp.name)/"desk.db").as_posix()
        self.store = self.open_store()
        self.market = Market()
        fixture = self.market
        class MarketHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                parts = urlsplit(self.path)
                code, value = fixture.response(parts.path,{k:v[0] for k,v in parse_qs(parts.query).items()})
                body = json.dumps(value).encode()
                self.send_response(code)
                self.send_header("Content-Type","application/json")
                self.send_header("Content-Length",str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            def log_message(self,*args):
                pass
        market_server = ThreadingHTTPServer(("127.0.0.1",0),MarketHandler)
        t = threading.Thread(target=lambda:market_server.serve_forever(poll_interval=0.02),daemon=True)
        t.start()
        self.addCleanup(market_server.server_close)
        self.addCleanup(t.join,2)
        self.addCleanup(market_server.shutdown)
        self.market_url = f"http://127.0.0.1:{market_server.server_port}"
        env = patch.dict(os.environ, MARKET_DATA_URL=self.market_url, RESEARCH_MARKET_EXPERIMENT_DIR=str(self.root),
                         MARKET_READ_TOKEN="")
        env.start()
        self.addCleanup(env.stop)

    def open_store(self):
        store = Store(self.url)
        self.addCleanup(store.db.dispose)
        return store

    def collect(self, now=SATURDAY, store=None, **opts):
        sync.sync_scope(store or self.store,SYMBOL,START,SOURCE,now=now,**opts)
        return self.state()

    def state(self):
        with self.store.db.connect() as conn:
            return conn.execute(select(sync.progress.c.state)).scalar_one()

    def archives(self):
        return [data.load_snapshot(path) for path in self.root.glob("*/snapshot.json")]

    def api(self, action="daily-sync", body=None):
        app = FastAPI()
        app.state.store = self.store
        app.include_router(sync.router)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1",0))
            api = uvicorn.Server(uvicorn.Config(app, log_config=None, lifespan="off"))
            thread = threading.Thread(target=lambda:api.run(sockets=[sock]),daemon=True)
            thread.start()
            try:
                deadline = time.monotonic()+5
                while not api.started and time.monotonic()<deadline:
                    time.sleep(0.01)
                url = f"http://127.0.0.1:{sock.getsockname()[1]}/api/research/framework-instances/{SYMBOL}/{action}"
                req = Request(url, data=json.dumps(body).encode() if body else None,
                              headers={"Content-Type": "application/json"})
                with urlopen(req,timeout=10) as response:
                    return json.load(response)
            finally:
                api.should_exit = True
                thread.join(5)

    def test_revisions_between_polls_real_http_and_restart(self):
        a = self.market.append(1)
        first = self.collect()
        self.assertEqual((first["status"],first["tradeDate"],first["revision"]),("ready",FRIDAY.isoformat(),a))
        b, restored = self.market.append(2,price=12), self.market.append(3)
        final = self.collect(store=self.open_store())
        by_version = {f.metadata["market_data_version"]:f for f in self.archives()}
        self.assertEqual(set(by_version),{a,b,restored})
        self.assertEqual([int(by_version[v].bars[-1].raw_close) for v in (a,b,restored)],[10,12,10])
        self.assertEqual(by_version[a].metadata["data_version"],by_version[restored].metadata["data_version"])
        self.assertNotEqual(by_version[b].metadata["data_version"],by_version[restored].metadata["data_version"])
        self.assertEqual(final["archivedRevision"],restored)
        self.assertEqual(self.api()["items"][0]["revision"],restored)
        for _ in range(2):
            self.collect(store=self.open_store())
        self.assertEqual(len(self.archives()),3)
        pins = {q["dataVersion"] for _,q in self.market.requests if q.get("part")=="daily"}
        self.assertEqual(pins,{a,b,restored})

    def test_intraday_cutoff_then_calendar_reuses_pinned_revision(self):
        revision = self.market.append(1)
        early = self.collect(datetime(2025,9,5,6,59,tzinfo=timezone.utc))
        self.assertEqual(early["tradeDate"],"2025-09-04")
        self.assertEqual(self.collect()["tradeDate"],"2025-09-05")
        self.assertEqual([p.metadata["market_data_version"] for p in self.archives()],[revision,revision])

    def test_stock_without_a_seed_can_create_an_archive_from_published_prices_only(self):
        self.market.append(1)
        with self.assertRaises(HTTPError) as empty:
            self.api("daily-archive", {"start": "2025-09-08"})
        self.assertEqual(empty.exception.code, 404)
        empty.exception.close()
        self.assertEqual(self.archives(), [])
        result = self.api("daily-archive", {"start": START})
        self.assertEqual(result["source"], SOURCE)
        self.assertEqual(self.api("daily-archive", {"start": START}), result)
        self.assertEqual(len(self.archives()), 1)
        choices = registry.get("turtle").states(SYMBOL)["states"]
        self.assertEqual({c["variant"] for c in choices if c["dataVersion"] == result["dataVersion"]},
                         {"20-10", "55-20"})

    def test_calendar_correction_withdraws_last_day_breakout_from_existing_watch(self):
        from server.framework_signals import observation_at, scan

        start = "2025-08-01"
        self.market.append(1, price=12)
        sync.sync_scope(self.store, SYMBOL, start, SOURCE, now=SATURDAY)
        framework = registry.get("turtle")
        state = next(s for s in framework.states(SYMBOL)["states"] if s["variant"] == "20-10")
        instance = {**state, "instanceId": "test-watch"}
        first = datetime.fromisoformat(state["sourceRetrievedAt"])
        before = framework.known_observation(state["stateId"], FRIDAY.isoformat(), first)
        entry, = before["summary"]["events"]
        self.assertEqual((before["asOf"], entry["kind"]), (FRIDAY.isoformat(), "turtleEntry"))

        revision = self.market.append(2)
        original_response = self.market.response
        def corrected_calendar(path, params):
            code, result = original_response(path, params)
            if params.get("dataVersion") == revision:
                compact = FRIDAY.strftime("%Y%m%d")
                if params.get("part") == "trade_cal":
                    for row in result["rows"]:
                        if row["cal_date"] == compact:
                            row["is_open"] = 0
                elif params.get("part") in {"daily", "adj_factor"}:
                    result["rows"] = [row for row in result["rows"] if row["trade_date"] != compact]
            return code, result
        with patch.object(self.market, "response", corrected_calendar):
            sync.sync_scope(self.store, SYMBOL, start, SOURCE, now=SATURDAY)

        current = self.state()
        self.assertEqual((current["status"], current["coverageThrough"], current["tradeDate"]),
                         ("ready", FRIDAY.isoformat(), "2025-09-04"))
        through = datetime.now(timezone.utc)
        latest = framework.known_observation(state["stateId"], FRIDAY.isoformat(), through)
        self.assertEqual((latest["asOf"], latest["dataVersion"]), ("2025-09-04", current["dataVersion"]))
        for day in (FRIDAY, through.astimezone(data.SHANGHAI).date()):
            with self.subTest(scan_day=day):
                event, = scan(self.store, instance, day, first, through)
                self.assertEqual((event["operation"], event["tradeDate"], event["sourceRef"]["objectId"]),
                                 ("withdrawn", FRIDAY.isoformat(), entry["id"]))
                corrected = observation_at(self.store, instance, FRIDAY, event["knownAt"], source_ref=event["sourceRef"])
                self.assertEqual((corrected["asOf"], corrected["dataVersion"]), (latest["asOf"], latest["dataVersion"]))

    def test_missing_factor_source_mismatch_auth_retry_and_explicit_gap(self):
        base = self.market.append(1)
        self.collect()
        bad = self.market.append(2,missing_factor=True)
        state = self.collect()
        self.assertEqual(state["status"],"failed")
        self.assertEqual(state["archivedRevision"],base)
        self.assertNotIn(bad,{a.metadata["market_data_version"] for a in self.archives()})
        self.market.append(3,origin="different-provider")
        self.assertEqual(self.collect()["status"],"failed")
        gap = self.market.append(4,gap=True)
        self.market.reject = "daily"
        self.assertEqual(self.collect()["status"],"failed")
        self.assertEqual(len(self.archives()),1)
        self.market.reject = None
        self.assertEqual(self.collect(store=self.open_store())["archivedRevision"],gap)
        snapshot = next(a for a in self.archives() if a.metadata["market_data_version"]==gap)
        self.assertEqual(snapshot.metadata["missing_sessions"],[FRIDAY.isoformat()])
        f=registry.get("turtle")
        s=next(s for s in f.states(SYMBOL)["states"] if s["dataVersion"]==snapshot.metadata["data_version"])
        self.assertEqual(f.replay(s["stateId"],FRIDAY.isoformat())["summary"]["status"],"gap")
        self.market.reject = "source-revisions-v1"
        self.assertEqual(self.collect()["archivedRevision"],gap)
        self.market.reject = None
        next_version = self.market.append(5)
        self.assertEqual(self.collect()["archivedRevision"],next_version)

    def test_stale_parallel_export_cannot_rewind_a_newer_watermark(self):
        self.market.append(1)
        self.collect()
        second = self.market.append(2,price=12)
        started, resume = threading.Event(), threading.Event()
        def slow_export(*args, **kwargs):
            if kwargs["data_version"] == second:
                started.set()
                if not resume.wait(8):
                    raise TimeoutError("并发测试未释放")
            return read_source_tables(*args,**kwargs)
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(self.collect,export=slow_export)
            try:
                self.assertTrue(started.wait(5))
                last = self.market.append(3)
                self.assertEqual(self.collect()["archivedRevision"],last)
            finally:
                resume.set()
            pending.result(timeout=8)
        self.assertEqual(self.state()["archivedRevision"],last)
        self.assertEqual(len(self.archives()),3)
