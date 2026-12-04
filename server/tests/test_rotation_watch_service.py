import asyncio
import unittest
from datetime import datetime
from unittest.mock import Mock, patch

from server.rotation_watch_service import (
    SHANGHAI, RotationWatchService, prepare_reminder, reconcile_alerts, session_time, WatchWait,
)


def shanghai(text):
    return datetime.fromisoformat(text).replace(tzinfo=SHANGHAI)


class ReminderServiceTest(unittest.TestCase):
    def setUp(self):
        self.calendar = ["2026-09-30", "2026-10-09", "2026-10-12"]
        self.sectors = [{"code": str(i), "name": str(i)} for i in range(31)]
        self.history = {"sectors": self.sectors,
                        "days": [{"date": d, "pct": list(range(31))} for d in self.calendar]}
        self.calls = []
        self.when = shanghai("2026-10-04T08:00")
        self.saved = []
        for name, effect in (("load_watch_history", lambda *_, **__: self.history),
                             ("get_watch_report", lambda *_: None),
                             ("save_watch_report", self.save)):
            patcher = patch(f"server.rotation_watch_service.{name}", side_effect=effect)
            patcher.start()
            self.addCleanup(patcher.stop)

    def save(self, _, report):
        self.saved.append(report)
        return report

    def cli(self, args, **kwargs):
        self.calls.append(args)
        if args[0] == "--watch-calendar":
            return {"sessions": self.calendar}
        self.fail(f"Unexpected call {args}")

    def prepare(self):
        return prepare_reminder(None, self.cli, lambda: self.when)

    def test_holiday_reuses_snapshots_only_and_never_uses_target_day_prices(self):
        report = self.prepare()
        self.assertEqual((report["asOf"], report["nextSession"]), tuple(self.calendar[:2]))
        self.assertEqual(report["totalSessions"], 1)
        self.assertEqual([call[0] for call in self.calls], ["--watch-calendar"])
        self.assertEqual(self.saved, [report])

    def test_intraday_does_not_backdate_a_missed_reminder(self):
        self.when = shanghai("2026-10-09T09:30")
        with self.assertRaises(WatchWait) as caught:
            self.prepare()
        self.assertEqual(caught.exception.retry_at, session_time("2026-10-09", 18, 45))
        self.assertEqual(self.saved, [])

    def test_after_close_compares_previously_saved_alert_with_the_actual_ranking(self):
        self.when = shanghai("2026-10-09T18:45")
        prior = {"nextSession": "2026-10-09", "industries": [
            {"code": "30", "name": "甲", "status": "due"}, {"code": "1", "name": "乙", "status": "overdue"},
            {"code": "2", "name": "丙", "status": "upcoming"}]}
        with patch("server.rotation_watch_service.get_watch_report",
                   side_effect=lambda _, d: prior if d == "2026-10-09" else None):
            result = self.prepare()
        self.assertEqual(result["nextSession"], "2026-10-12")
        self.assertEqual([entry["returned"] for entry in result["previousReview"]["entries"]], [True, False])

    def test_does_not_publish_if_the_target_opens_during_data_collection(self):
        before = shanghai("2026-10-09T09:29")
        after = shanghai("2026-10-09T09:30")
        with self.assertRaises(WatchWait):
            prepare_reminder(None, self.cli, iter([before, after]).__next__)
        self.assertEqual(self.saved, [])

    def test_refills_only_missing_market_dates_and_withholds_incomplete_data(self):
        self.history["days"][0]["pct"][0] = None
        store = Mock()
        def cli(args, **limits):
            if args[0] == "--watch-calendar":
                return self.cli(args)
            self.assertEqual(args, ["--market", "rotation", "tushare", "2026-09-30", "2026-09-30"])
            return {"kind": "rotation", "data": {}}
        with self.assertRaisesRegex(WatchWait, "缺少完整排名"):
            prepare_reminder(store, cli, lambda: self.when)
        store.save_market.assert_called_once()
        self.assertEqual(self.saved, [])

    def test_unpublished_next_session_is_never_guessed(self):
        self.calendar = ["2026-09-30"]
        with self.assertRaisesRegex(WatchWait, "交易日历"):
            self.prepare()
        self.assertEqual(self.saved, [])


class WatchSchedulerTest(unittest.IsolatedAsyncioTestCase):
    async def test_startup_and_manual_refresh_share_one_report_and_expire_it_at_open(self):
        when = shanghai("2026-10-08T07:00")
        report = {"nextSession": "2026-10-09"}
        service = RotationWatchService(None, None, clock=lambda: when)
        with patch("server.rotation_watch_service.get_watch_report", return_value=None), \
             patch("server.rotation_watch_service.prepare_reminder", return_value=report) as prepare:
            loop = asyncio.create_task(service.run())
            try:
                for _ in range(100):
                    if service.status()["state"] == "ready":
                        break
                    await asyncio.sleep(.01)
                self.assertEqual(service.status()["report"], report)
                self.assertTrue(service.refresh()["refreshing"])
                for _ in range(100):
                    if not service.status()["refreshing"]:
                        break
                    await asyncio.sleep(.01)
                prepare.assert_called_once()
                when = shanghai("2026-10-09T09:30")
                self.assertEqual(service.status()["state"], "stale")
            finally:
                service.stop()
                await asyncio.wait_for(loop, 2)


class RollingThresholdTest(unittest.TestCase):
    def test_crossing_a_moving_average_and_one_first_alert_per_spell(self):
        def row(code, status, entry="2026-11-12"):
            return {"code": code, "status": status, "lastEntry": entry}
        prior = [row("A", "upcoming"), row("B", "due"), row("C", "overdue"),
                 row("D", "due", "2026-11-03"), row("E", "in_rank")]
        current = [row("A", "overdue"), row("B", "due"), row("C", "upcoming"),
                   row("D", "due"), row("E", "overdue"), row("F", "overdue")]
        reconcile_alerts(current, prior)
        self.assertEqual([r["status"] for r in current], ["due", "overdue", "overdue", "due", "due", "overdue"])
        after_gap = [row("A", "overdue"), row("B", "due")]
        reconcile_alerts(after_gap, prior, consecutive=False)
        self.assertEqual([r["status"] for r in after_gap], ["overdue", "overdue"])
