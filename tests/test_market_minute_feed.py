"""Minute evidence replay, tested through the HTTP entry point with synthetic quotes."""

import json
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stderr
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import StringIO
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
from unittest.mock import patch

from market_research import minute_feed

# The repository's pytest runner reserves sockets (including loopback) for integration tests.
# Keep the standard-library unittest entry point available in the research-only environment.
try:
    import pytest
except ImportError:
    pass
else:
    pytestmark = pytest.mark.integration

EPOCH = "755b5916-a600-4d0e-b00f-ba91e1079892"
SYM = "601398.SH"
DAY = "2025-01-09"
NOW = "2025-01-09T02:00:00Z"


def row(minute, release, price, operation=None, item=None):
    raw = {"symbol": SYM, "tradeDate": DAY, "minuteEndAt": f"{DAY}T01:{minute}:00Z",
           "releaseId": release, "batchId": release, "source": "synthetic", "sourceEndpoint": "stk_mins",
           "receivedAt": NOW, "validatedAt": NOW, "availableAt": NOW,
           "bar": {"close": price} if price is not None else None}
    if operation:
        raw.update(operation=operation, itemNo=item)
    return raw


def page(water, rows=(), *, next_cursor=None, resume=None):
    return {"dataVersion": f"{EPOCH}:{water}", "availableAt": NOW, "coverage": {"status": "observed_only"},
            "rows": list(rows), "nextCursor": next_cursor, "resumeCursor": resume}


class MinuteFeedTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.db = Path(self.directory.name) / "research.sqlite"
        self.answers = {
            ("snapshot", None): (200, page(2, [row("31", 1, "3.00")], next_cursor="s2")),
            ("snapshot", "s2"): (200, page(2, [row("32", 2, "1.20")], resume="w2")),
            ("changes", "w2"): (200, page(6, [row("31", 3, "4.25", "correct", 1),
                                                row("31", 4, "3.00", "correct", 1)], next_cursor="c2")),
            ("changes", "c2"): (200, page(6, [row("32", 5, None, "retract", 1),
                                                row("33", 6, "5.10", "insert", 1)], resume="w6")),
            ("changes", "w6"): (200, page(7, resume="w7")),
            ("changes", "w7"): (200, page(7, resume="w7")),
        }
        self.requests = []
        case = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                url = urlsplit(self.path)
                params = dict((k, values[0]) for k, values in parse_qs(url.query).items())
                case.requests.append((url.path, params, self.headers.get("Authorization")))
                status, value = case.answers[(params["mode"], params.get("cursor"))]
                data = json.dumps(value).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.service = f"http://127.0.0.1:{server.server_port}"

    def consume(self, consumer="research", **kwargs):
        return minute_feed.consume(self.db, self.service, SYM, DAY, consumer=consumer, page_size=2, **kwargs)

    def query(self, sql):
        with closing(sqlite3.connect(self.db)) as db:
            return db.execute(sql).fetchall()

    def test_network_restart_revisions_and_empty_poll(self):
        success = self.answers[("snapshot", "s2")]
        self.answers[("snapshot", "s2")] = (503, {"code": "READ_QUEUE_FULL"})
        with self.assertRaises(HTTPError):
            self.consume()
        self.assertEqual(self.query("SELECT mode,cursor,water FROM minute_stream"), [("snapshot", "s2", 2)])
        self.assertEqual(self.query("SELECT count(*) FROM minute_latest"), [(0,)])
        self.answers[("snapshot", "s2")] = success
        with patch.dict("os.environ", {"MARKET_READ_TOKEN": "local-test-value"}):
            self.assertEqual(self.consume()["mode"], "snapshot")
        path, params, auth = self.requests[-1]
        self.assertEqual(path, "/v1/market/intraday-minutes")
        self.assertEqual((params["symbols"], params["tradeDate"], params["cursor"], auth),
                         (SYM, DAY, "s2", "Bearer local-test-value"))
        self.assertEqual(self.consume()["dataVersion"], f"{EPOCH}:6")
        self.assertEqual(self.query("SELECT release_id,operation FROM minute_evidence ORDER BY seq,row_no"), [
            (1, "snapshot"), (2, "snapshot"), (3, "correct"), (4, "correct"), (5, "retract"), (6, "insert")])
        self.assertEqual(self.query("SELECT release_id,json_extract(payload,'$.bar.close') FROM minute_latest ORDER BY minute_end_at"),
                         [(4, "3.00"), (6, "5.10")])
        self.consume()
        self.consume()
        self.assertEqual(self.query("SELECT cursor,water,seq FROM minute_stream"), [("w7", 7, 5)])
        self.assertEqual(self.query("SELECT count(*) FROM minute_page WHERE consumed_at IS NOT NULL AND epoch IS NOT NULL"), [(5,)])

    def test_failed_transaction_does_not_write_partial_rows_or_position(self):
        self.consume()
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("""CREATE TRIGGER reject_evidence BEFORE INSERT ON minute_evidence
                          WHEN new.release_id=4 BEGIN SELECT raise(ABORT,'injected failure'); END;""")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "injected failure"):
            self.consume()
        self.assertEqual(self.query("SELECT count(*) FROM minute_evidence"), [(2,)])
        self.assertEqual(self.query("SELECT count(*) FROM minute_page"), [(2,)])
        self.assertEqual(self.query("SELECT cursor,seq FROM minute_stream"), [("w2", 2)])
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("DROP TRIGGER reject_evidence")
        self.consume()
        self.assertEqual(self.query("SELECT count(*) FROM minute_evidence"), [(6,)])

    def test_two_consumers_and_competing_workers_have_independent_idempotent_positions(self):
        with ThreadPoolExecutor(max_workers=2) as workers:
            results = list(workers.map(self.consume, ("screen", "strategy")))
        self.assertEqual([p["mode"] for p in results], ["snapshot", "snapshot"])
        self.consume("screen")
        self.assertEqual(self.query("SELECT consumer,water FROM minute_stream ORDER BY consumer"),
                         [("screen", 6), ("strategy", 2)])
        barrier = threading.Barrier(2)
        fetch = minute_feed._fetch

        def simultaneous(url, params):
            if params.get("cursor") == "w2":
                barrier.wait(timeout=5)
            return fetch(url, params)

        with patch.object(minute_feed, "_fetch", side_effect=simultaneous), ThreadPoolExecutor(max_workers=2) as workers:
            list(workers.map(self.consume, ("strategy", "strategy")))
        self.assertEqual(self.query("SELECT s.consumer,count(*) FROM minute_stream s JOIN minute_evidence e "
                                    "ON e.stream=s.id GROUP BY s.consumer ORDER BY s.consumer"),
                         [("screen", 6), ("strategy", 6)])

    def test_gap_is_durable_and_resnapshot_starts_a_separate_evidence_generation(self):
        self.consume()
        detail = {"code": "CURSOR_EXPIRED", "details": {"backfillTradeDate": DAY, "recoveryUrl": "/recovery"}}
        self.answers[("changes", "w2")] = (410, detail)
        with self.assertRaises(minute_feed.FeedGap):
            self.consume()
        before = len(self.requests)
        with redirect_stderr(StringIO()) as err:
            code = minute_feed.main(["--db", str(self.db), "--url", self.service, "--symbol", SYM, "--day", DAY])
        self.assertEqual(code, 3)
        self.assertEqual(json.loads(err.getvalue())["details"], detail)
        self.assertEqual(len(self.requests), before)
        self.assertEqual(self.query("SELECT prior_epoch,prior_water,prior_cursor FROM minute_gap"), [(EPOCH, 2, "w2")])
        self.assertEqual(self.query("SELECT count(*) FROM minute_evidence"), [(2,)])
        self.assertEqual(self.query("SELECT count(*) FROM minute_latest WHERE has_gap"), [(2,)])
        self.consume(resnapshot=True)
        self.assertEqual(self.query("SELECT generation,count(*) FROM minute_evidence GROUP BY generation"), [(1, 2), (2, 2)])
        self.assertEqual(self.query("SELECT DISTINCT generation FROM minute_latest"), [(2,)])

    def test_invalid_page_does_not_advance(self):
        self.answers[("snapshot", "s2")] = (200, page(3, [row("32", 2, "1")], resume="w3"))
        with self.assertRaisesRegex(ValueError, "fixed version"):
            self.consume()
        self.assertEqual(self.query("SELECT cursor FROM minute_stream"), [("s2",)])
        self.answers[("snapshot", "s2")] = (200, page(2, [{**row("32", 2, "1"), "symbol": "000001.SZ"}], resume="w2"))
        with self.assertRaisesRegex(ValueError, "scope"):
            self.consume()


if __name__ == "__main__":
    unittest.main()
