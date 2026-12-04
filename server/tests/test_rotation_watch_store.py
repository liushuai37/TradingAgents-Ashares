from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import unittest

from server.rotation_watch_store import get_watch_report, load_watch_history, save_watch_report
from server.snapshots import retain_snapshot
from server.store import Store, market_snapshots


SECTORS = [{"code": f"{801000 + i:06}.SI", "name": f"行业{i}"} for i in range(31)]
VALUES = list(range(31))


def snapshot(rows, sectors=SECTORS, mode="tushare", end="2026-11-27"):
    return {"kind": "rotation", "data": {
        "source": "Tushare", "query": {"mode": mode, "from": "2026-11-01", "asOf": end},
        "sectors": sectors, "days": [{"date": d, "pct": p, "forward5Pct": 999} for d, p in rows],
    }}


class RotationWatchStoreTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.url = f"sqlite:///{Path(directory.name) / 'watch.db'}"
        self.store = Store(self.url)
        self.addCleanup(self.store.db.dispose)

    def load(self):
        return load_watch_history(self.store, "2026-11-23", "2026-11-27")

    def test_window_provenance_alignment_and_absent_days(self):
        self.store.save_market(snapshot([("2026-11-20", VALUES), ("2026-11-24", VALUES)]))
        self.store.save_market(snapshot([("2026-11-27", VALUES[::-1])], sectors=SECTORS[::-1]))
        self.store.save_market(snapshot([("2026-11-25", VALUES)], mode="offline"))
        self.store.save_market(snapshot([("2026-11-25", VALUES)], end="2026-11-30"))
        self.store.save_market(snapshot([("2026-11-25", VALUES[:7])], sectors=SECTORS[:7]))
        self.assertEqual(self.load(), {"sectors": SECTORS, "days": [
            {"date": "2026-11-24", "pct": VALUES}, {"date": "2026-11-27", "pct": VALUES},
        ]})

    def test_weekend_capture_before_generation_never_supplies_prices_after_last_close(self):
        self.store.save_market(snapshot([("2026-11-27", VALUES), ("2026-11-28", VALUES)], end="2026-11-28"))
        self.store.save_market(snapshot([("2026-11-27", VALUES[::-1])], end="2026-11-30"))
        self.assertEqual(self.load()["days"], [])
        history = load_watch_history(self.store, "2026-11-23", "2026-11-27", known_by="2026-11-28")
        self.assertEqual(history["days"], [{"date": "2026-11-27", "pct": VALUES}])

    def test_legacy_conflict_needs_refetch_and_later_capture_wins_even_when_hash_repeats(self):
        original = snapshot([("2026-11-26", VALUES)])
        revised = snapshot([("2026-11-26", VALUES[::-1])])
        with self.store._write() as conn:
            for payload in (original, revised):
                retain_snapshot(conn, market_snapshots, payload)
        self.assertEqual(self.load()["days"][0]["pct"], [None] * 31)
        for payload, expected in ((original, VALUES), (revised, VALUES[::-1]), (original, VALUES)):
            self.store.save_market(payload)
            self.assertEqual(self.load()["days"][0]["pct"], expected)

    def test_partial_cross_sections_never_spliced_and_do_not_displace_a_full_day(self):
        first = [None] + VALUES[1:]
        second = VALUES[:-1] + [None]
        for scores, expected in ((first, first), (second, second), (VALUES, VALUES), (second, VALUES)):
            self.store.save_market(snapshot([("2026-11-26", scores)]))
            self.assertEqual(self.load()["days"][0]["pct"], expected)

    def test_persisted_report_is_immutable_by_target_date_and_latest_survives_restart(self):
        first = {"asOf": "2026-11-26", "nextSession": "2026-11-27", "industries": [{"historicalAverage": 6}]}
        second = {"asOf": "2026-11-27", "nextSession": "2026-11-30", "industries": []}
        self.assertIsNone(get_watch_report(self.store))
        self.assertEqual(save_watch_report(self.store, first), first)
        self.assertEqual(save_watch_report(self.store, {**first, "industries": []}), first)
        self.assertEqual(save_watch_report(self.store, second), second)
        reopened = Store(self.url)
        self.addCleanup(reopened.db.dispose)
        self.assertEqual(get_watch_report(reopened, first["nextSession"]), first)
        self.assertEqual(get_watch_report(reopened), second)

    def test_two_simultaneous_refreshes_return_the_same_persisted_reminder(self):
        candidates = [{"asOf": "2026-11-27", "nextSession": "2026-11-30", "industries": [name]}
                      for name in ("甲", "乙")]
        with ThreadPoolExecutor(max_workers=2) as threads:
            results = list(threads.map(lambda report: save_watch_report(self.store, report), candidates))
        original = get_watch_report(self.store)
        self.assertIn(original, candidates)
        self.assertEqual(results, [original, original])
