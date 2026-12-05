import unittest
from datetime import date

from server.chanlun.chart import chart_layers
from server.chanlun.projection import method_result
from server.chanlun.replay import replay_frames
from server.chanlun.snapshot import daily_snapshot, snapshot_inputs
from server.review_calculations import replay


class LibraryReplayTest(unittest.TestCase):
    def setUp(self):
        self.series = {"symbol": "SYNTH", "source": "S01", "currency": "CNY", "evidence": "e1",
                       "priceBasis": "unadjusted", "bars": [
            {"date": f"2026-01-{i:02d}", "open": lo, "close": hi, "low": lo, "high": hi}
            for i, (lo, hi) in enumerate([(8, 11), (10, 15), (11, 13), (9, 12), (7, 10), (8, 11)], 1)]}

    def test_chart_agent_and_replay_agree_at_each_visible_date(self):
        final_day = date(2026, 1, 6)
        frozen = method_result(daily_snapshot(self.series, final_day))
        task = {"id": "t", "status": "succeeded", "input": {"symbol": "SYNTH", "mode": "offline",
                "date": str(final_day)}, "config": {"workflow": {"id": "chan-theory", "version": "2.0.0"}}}
        evidence = {"series": [self.series], "extensions": [{"payload": frozen}]}
        bars, context = snapshot_inputs(self.series, final_day)
        frames = list(replay_frames(bars, **context))
        for (snapshot, events), bar in zip(frames, bars, strict=True):
            day = bar.ts.date()
            chart = chart_layers(snapshot)
            report = method_result(daily_snapshot(self.series, day))
            confirmed = [l for l in chart if l["group"] == "fractals" and l["status"] == "confirmed"]
            view = replay(task, evidence, str(day))
            self.assertEqual(report["overlays"], view["overlays"])
            self.assertEqual([l["id"] for l in confirmed], [l["id"] for l in view["overlays"]])
            self.assertTrue(all(e["observed_at"] == bar.available_at for e in events))
        top = [events for _, events in frames]
        self.assertTrue(any(e["group"] == "fractals" and e["status"] == "candidate" for e in top[3]))
        self.assertTrue(any(e["group"] == "fractals" and e["action"] == "confirmed" for e in top[4]))
        self.assertEqual(frozen["details"]["snapshot"]["validation"]["upper_levels"], "experimental")

    def test_earlier_review_replays_a_saved_v1_method(self):
        from server.chanlun.engine import LEGACY_RULE_VERSION
        from server.review_calculations import _replay_methods
        frozen = method_result(daily_snapshot(self.series, date(2026, 1, 6), rule_version=LEGACY_RULE_VERSION))
        task = {"input": {"symbol": "SYNTH"}, "config": {"workflow": {"id": "chan-theory", "version": "2.0.0"}}}
        evidence = {"series": [self.series], "extensions": [{"payload": frozen}]}
        earlier, = _replay_methods(task, evidence, "2026-01-05")
        self.assertEqual(earlier, method_result(daily_snapshot(self.series, date(2026, 1, 5), rule_version=LEGACY_RULE_VERSION)))
