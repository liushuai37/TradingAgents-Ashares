"""The shared selector searches one cached Tushare directory per instrument class."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
import json
import unittest
from unittest.mock import Mock, patch

from fastapi import HTTPException
from server.instruments import InstrumentDirectory, Snapshot, read_snapshot, save_snapshot


def listed(symbol, name, **details):
    return {"symbol": symbol, "name": name, **details}


class DirectoryTest(unittest.TestCase):
    def settle(self, directory, kind):
        # The next assertion needs the result of the background request already in flight.
        slot = directory.slots[kind]
        with slot.lock:
            pending = slot.pending
        if pending is not None:
            try:
                pending.result(timeout=3)
            except HTTPException:
                pass

    def test_local_search_reuses_the_same_snapshot_and_pages_each_matching_code_once(self):
        rows = [
            listed("000002.SZ", "平安银行参考"),
            listed("000001.SZ", "平安银行", pinyin="PAYH"),
            listed("600000.SH", "浦发银行"),
        ]
        load = Mock(side_effect=lambda kind: {"kind": kind, "items": rows, "source": "Tushare"})
        directory = InstrumentDirectory(load)
        first = directory.search("stock", "银行", 1, 0)
        self.assertEqual(first["total"], 3)
        self.assertEqual(first["directoryTotal"], 3)
        self.assertEqual(first["source"], "Tushare")
        self.assertFalse(first["stale"])
        self.assertEqual(directory.search("stock", "000001.sz", 3, 0)["items"], rows[1:2])
        self.assertEqual(directory.search("stock", "平安银行", 1, 0)["items"], rows[1:2])
        self.assertEqual(directory.search("stock", "payh", 1, 0)["items"], rows[1:2])
        self.assertEqual(directory.search("stock", "０００００１", 1, 0)["items"], rows[1:2])
        pages = [directory.search("stock", "", 1, i)["items"][0]["symbol"] for i in range(3)]
        self.assertEqual(len(set(pages)), 3)
        self.assertEqual(directory.search("stock", "不存在", 10, 0)["items"], [])
        self.assertEqual(load.call_count, 1)
        directory.search("industry", "", 10, 0)
        self.assertEqual(load.call_count, 2)

    def test_expired_snapshot_survives_gateway_failure_and_recovers_after_backoff(self):
        now = [10]
        fixture = {"kind": "index", "items": [listed("000300.SH", "沪深300")]}
        load = Mock(side_effect=[fixture, HTTPException(429, "限流"), fixture])
        directory = InstrumentDirectory(load, ttl=10, retry=5, clock=lambda: now[0])
        first = directory.search("index", "", 20, 0)
        now[0] += 10
        stale = directory.search("index", "", 20, 0)
        self.assertEqual(stale["items"], first["items"])
        self.assertEqual(stale["updatedAt"], first["updatedAt"])
        self.assertTrue(stale["stale"])
        self.settle(directory, "index")
        directory.search("index", "300", 5, 0)
        self.assertEqual(load.call_count, 2)
        now[0] += 5
        self.assertTrue(directory.search("index", "", 20, 0)["stale"])
        self.settle(directory, "index")
        self.assertFalse(directory.search("index", "", 20, 0)["stale"])
        self.assertEqual(load.call_count, 3)

    def test_invalid_or_empty_gateway_directory_is_not_published(self):
        for result in [None, {"kind": "stock", "items": [listed("000001.SZ", "平安银行")]},
                       {"kind": "index", "items": {}}, {"kind": "index", "items": []},
                       {"kind": "index", "items": [None]},
                       {"kind": "index", "items": [listed("000300.SH", "沪深300", pinyin=123)]},
                       {"kind": "index", "items": [{"symbol": "000300.SH", "name": ""}]}]:
            with self.subTest(result=result):
                with self.assertRaises(HTTPException) as failure:
                    InstrumentDirectory(lambda kind: result).search("index", "", 20, 0)
                self.assertEqual(failure.exception.status_code, 502)

    def test_search_ranks_exact_matches_and_prefixes_ahead_of_substrings(self):
        rows = [listed("600001.SH", "银行", status="D"), listed("000001.SZ", "平安银行"),
                listed("600002.SH", "银行指数")]
        directory = InstrumentDirectory(lambda kind: {"kind": kind, "items": rows})
        self.assertEqual(directory.search("stock", "银行", 3, 0)["items"], [rows[0], rows[2], rows[1]])
        self.assertEqual(directory.search("stock", "", 3, 0)["items"], [rows[1], rows[2], rows[0]])

    def test_bare_code_wins_over_a_name_prefix(self):
        rows = [listed("000001.SZ", "600001参考"), listed("600001.SH", "历史股票", status="D")]
        directory = InstrumentDirectory(lambda kind: {"kind": kind, "items": rows})
        self.assertEqual(directory.search("stock", "600001", 2, 0)["items"], rows[::-1])

    def test_repeated_search_after_one_hour_still_uses_the_cached_snapshot(self):
        now = [0]
        load = Mock(return_value={"kind": "index", "items": [listed("000300.SH", "沪深300")]})
        directory = InstrumentDirectory(load, clock=lambda: now[0])
        self.assertFalse(directory.search("index", "", 5, 0)["stale"])
        now[0] += 3600
        self.assertFalse(directory.search("index", "", 5, 0)["stale"])
        load.assert_called_once()

    def test_failed_cold_load_does_not_publish_an_empty_directory(self):
        load = Mock(side_effect=HTTPException(403, "未授权"))
        directory = InstrumentDirectory(load)
        for query in ("", "银行"):
            with self.assertRaises(HTTPException) as caught:
                directory.search("stock", query, 5, 0)
            self.assertEqual(caught.exception.status_code, 403)
        load.assert_called_once_with("stock")

    def test_restart_serves_fresh_disk_then_returns_stale_without_waiting_for_single_refresh(self):
        now = [100]
        old = {"kind": "stock", "source": "Tushare", "items": [listed("000001.SZ", "旧名称")],
               "coverage": {"L": 1}, "warnings": ["测试覆盖"]}
        new = {**old, "items": [listed("000001.SZ", "新名称")]}
        started, release = Event(), Event()

        def blocked_source(kind):
            started.set()
            if not release.wait(2):
                raise HTTPException(504, "限时未完成")
            return new

        with TemporaryDirectory() as folder:
            params = dict(cache_dir=Path(folder), ttl=10, clock=lambda: now[0])
            first = InstrumentDirectory(lambda kind: old, **params)
            original = first.search("stock", "", 2, 0)
            first.close()
            load = Mock(side_effect=blocked_source)
            second = InstrumentDirectory(load, **params)
            try:
                self.assertEqual(second.search("stock", "", 2, 0), original)
                load.assert_not_called()
                second.close()
                now[0] += 10
                second = InstrumentDirectory(load, **params)
                for _ in range(3):
                    stale = second.search("stock", "", 2, 0)
                    self.assertTrue(stale["stale"])
                    self.assertEqual(stale["updatedAt"], original["updatedAt"])
                    self.assertEqual(stale["items"], old["items"])
                self.assertTrue(started.wait(1))
                load.assert_called_once()
            finally:
                release.set()
                second.close()
            third = InstrumentDirectory(Mock(side_effect=AssertionError), **params)
            upgraded = third.search("stock", "", 2, 0)
            self.assertEqual(upgraded["items"], new["items"])
            self.assertNotEqual(upgraded["updatedAt"], original["updatedAt"])
            self.assertFalse(upgraded["stale"])
            third.close()

    def test_interrupted_disk_replace_keeps_the_last_completed_snapshot(self):
        old = {"kind": "stock", "items": [listed("000001.SZ", "旧名称")]}
        new = {"kind": "stock", "items": [listed("000001.SZ", "新名称")]}
        with TemporaryDirectory() as folder:
            root = Path(folder)
            load = Mock(side_effect=[old, new])
            now = [100]
            params = dict(cache_dir=root, ttl=5, clock=lambda: now[0])
            directory = InstrumentDirectory(load, **params)
            first = directory.search("stock", "", 2, 0)
            now[0] += 5
            with patch("server.instruments.os.replace", side_effect=PermissionError):
                self.assertTrue(directory.search("stock", "", 2, 0)["stale"])
                self.settle(directory, "stock")
            self.assertEqual(directory.search("stock", "", 2, 0)["items"], new["items"])
            directory.close()
            self.assertEqual(list(root.iterdir()), [root / "stock.json"])
            stored = json.loads((root / "stock.json").read_text(encoding="utf-8"))
            self.assertEqual(stored["directory"], old)
            self.assertEqual(stored["updatedAt"], first["updatedAt"])

    def test_preloading_a_snapshot_returns_whether_it_was_saved_and_enforces_disk_size_bound(self):
        raw = {"kind": "stock", "items": [listed("000001.SZ", "平安银行")]}
        snapshot = Snapshot.from_result("stock", raw, "2020-01-01T00:00:00+00:00")
        with TemporaryDirectory() as folder:
            nested = Path(folder) / "research" / "instruments"
            self.assertTrue(save_snapshot(nested, snapshot))
            path = nested / "stock.json"
            self.assertIn("平安银行", path.read_text(encoding="utf-8"))
            self.assertFalse(save_snapshot(None, snapshot))
            self.assertFalse(save_snapshot(path, snapshot))
            size = path.stat().st_size
            with patch("server.instruments.MAX_CACHE_BYTES", size):
                self.assertEqual(read_snapshot(nested, "stock", 2_000_000_000).updated_at, snapshot.updated_at)
            with patch("server.instruments.MAX_CACHE_BYTES", size - 1):
                self.assertIsNone(read_snapshot(nested, "stock", 2_000_000_000))

    def test_invalid_file_format_or_timestamp_falls_back_to_the_gateway(self):
        raw = {"kind": "stock", "items": [listed("000001.SZ", "平安银行")]}
        fresh = {"kind": "stock", "items": [listed("600000.SH", "浦发银行")]}
        templates = [(9, "2020-01-01T00:00:00+00:00"), (1, "2020-01-01"), (1, "2100-01-01T00:00:00+00:00")]
        with TemporaryDirectory() as folder:
            root = Path(folder)
            for version, date in templates:
                with self.subTest(version=version, date=date):
                    (root / "stock.json").write_text(json.dumps({"version": version, "updatedAt": date, "directory": raw}))
                    directory = InstrumentDirectory(lambda kind: fresh, cache_dir=root)
                    self.assertEqual(directory.search("stock", "", 2, 0)["items"], fresh["items"])
                    directory.close()

    def test_unreadable_or_unwritable_disk_still_serves_live_results(self):
        result = {"kind": "index", "items": [listed("000300.SH", "沪深300")]}
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "index.json").write_text("not JSON")
            for cache_dir in (root, root / "index.json"):
                load = Mock(return_value=result)
                directory = InstrumentDirectory(load, cache_dir=cache_dir)
                self.assertFalse(directory.search("index", "", 2, 0)["stale"])
                load.assert_called_once_with("index")
                directory.close()

    def test_concurrent_users_share_a_single_cold_request(self):
        started, release = Event(), Event()

        def gateway(kind):
            started.set()
            self.assertTrue(release.wait(2))
            return {"kind": kind, "items": [listed("000001.SZ", "平安银行")]}

        load = Mock(side_effect=gateway)
        directory = InstrumentDirectory(load)
        with ThreadPoolExecutor(max_workers=3) as pool:
            futures = [pool.submit(directory.search, "stock", "", 1, 0) for _ in range(3)]
            self.assertTrue(started.wait(2))
            release.set()
            results = [f.result(timeout=3)["items"] for f in futures]
        self.assertEqual(results[0], results[1])
        load.assert_called_once_with("stock")
