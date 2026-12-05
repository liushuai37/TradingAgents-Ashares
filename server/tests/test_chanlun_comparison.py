import tempfile
import unittest
from datetime import date
from pathlib import Path
from types import SimpleNamespace

from fastapi import HTTPException

from server.chanlun.api import compare_chanlun, comparison_sources, get_chanlun
from server.chanlun.chart import chart_layers
from server.chanlun.engine import LEGACY_RULE_VERSION, RULE_VERSION
from server.chanlun.snapshot import daily_snapshot
from server.store import Store, events, extension_evidence, price_series, tasks


def day(n):
    return date(2026, 1, n)


def series(first, last, **changes):
    lows = [8, 10, 11, 9, 7, 8, 10, 12, 11, 8, 7, 10]
    highs = [11, 15, 13, 12, 10, 11, 12, 15, 14, 11, 10, 15]
    return {"source": "Sample", "symbol": "SYNTH", "currency": "CNY", "priceBasis": "unadjusted",
            "evidence": "e1", "bars": [
                {"date": str(day(i)), "low": lows[i-1], "high": highs[i-1], "open": lows[i-1],
                 "close": highs[i-1], "volume": 10*i} for i in range(first, last+1)], **changes}


class ChanComparisonTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store("sqlite:///" + (Path(directory.name) / "test.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=self.store)))
        self.base = series(5, 12)
        self.extra = series(1, 10)
        self.save("base", self.base)
        self.save("early", self.extra)

    def save(self, task, snap, stamp="2026-01-12T19:01:00+08:00", mode="offline"):
        with self.store.db.begin() as conn:
            conn.execute(tasks.insert().values(id=task, input={"date": str(day(12)), "mode": mode},
                                               status="succeeded"))
            conn.execute(events.insert().values(task=task, seq=1, envelope={"ts": stamp}))
            conn.execute(price_series.insert().values(task=task, seq=1, snapshot=snap))

    def compare(self, mode, start, **params):
        return compare_chanlun("base", "e1", mode, day(start), self.request, **params)

    def invalid(self, text, mode, start, **params):
        with self.assertRaises(HTTPException) as exc:
            self.compare(mode, start, **params)
        self.assertEqual(exc.exception.status_code, 422)
        self.assertIn(text, exc.exception.detail)

    def test_frozen_rule_is_used_by_history_earlier_day_and_both_comparison_panels(self):
        frozen = daily_snapshot(self.base, day(12), rule_version=LEGACY_RULE_VERSION)
        record = {"tool": "analyze_chan", "inputs": ["e1"], "payload": {"details": {"snapshot": frozen}}}
        with self.store.db.begin() as conn:
            conn.execute(extension_evidence.insert().values(task="base", seq=2, snapshot=record))
        current = get_chanlun("base", "e1", self.request)
        self.assertEqual((current["snapshot_source"], current["rule_version"]), ("frozen_report", LEGACY_RULE_VERSION))
        earlier = get_chanlun("base", "e1", self.request, asOf=day(11))
        self.assertEqual(earlier["rule_version"], LEGACY_RULE_VERSION)
        self.assertEqual(get_chanlun("base", "e1", self.request, history=True)["rule_version"], LEGACY_RULE_VERSION)
        self.assertEqual(self.compare("start", 8)["ruleVersion"], LEGACY_RULE_VERSION)
        self.assertEqual(get_chanlun("early", "e1", self.request)["rule_version"], RULE_VERSION)

    def test_start_runs_engine_twice_and_freezes_common_cutoff(self):
        response = self.compare("start", 8, asOf=day(11))
        self.assertEqual((response["commonStart"], response["commonEnd"]), (str(day(8)), str(day(11))))
        self.assertEqual(response["baseline"]["chart_layers"], chart_layers(daily_snapshot(self.base, day(11))))
        sliced = {**self.base, "bars": [r for r in self.base["bars"] if r["date"] >= str(day(8))]}
        self.assertEqual(response["comparison"]["chart_layers"], chart_layers(daily_snapshot(sliced, day(11))))
        self.assertEqual(response["ruleVersion"], RULE_VERSION)
        self.assertNotEqual(response["comparison"]["dataVersion"], response["baseline"]["dataVersion"])
        self.assertEqual(response, self.compare("start", 8, asOf=day(11)))
        self.assertEqual(self.base, self.store.evidence("base")[0])

    def test_expand_joins_earlier_bars_and_preserves_the_original_overlap(self):
        response = self.compare("expand", 2, asOf=day(11), rangeTask="early", rangeEvidence="e1")
        panel = response["comparison"]
        self.assertEqual(panel["bars"], series(2, 11)["bars"])
        self.assertEqual([s["taskId"] for s in panel["sources"]], ["base", "early"])
        first = next(layer for layer in panel["chart_layers"] if layer["group"] == "merged_bars")
        self.assertIn("early/e1/2026-01-02", first["evidenceIds"])
        response = self.compare("expand", 5, baselineStart=day(8))
        self.assertEqual(response["baseline"]["start"], str(day(8)))
        self.assertEqual(response["comparison"]["start"], str(day(5)))
        self.assertEqual(len(response["comparison"]["sources"]), 1)

    def test_same_task_source_is_preferred_and_selectable_by_evidence_only(self):
        extra = {**self.extra, "evidence": "e2"}
        with self.store.db.begin() as conn:
            conn.execute(events.insert().values(task="base", seq=2, envelope={"ts": "2026-01-12T16:00:00+08:00"}))
            conn.execute(price_series.insert().values(task="base", seq=2, snapshot=extra))
        choices = comparison_sources("base", "e1", self.request)["sources"]
        self.assertEqual([(s["taskId"], s["evidence"]) for s in choices],
                         [("base", "e1"), ("base", "e2"), ("early", "e1")])
        response = self.compare("expand", 2, rangeEvidence="e2")
        self.assertEqual(response["comparison"]["sources"][1]["evidence"], "e2")

    def test_rejects_mismatched_or_disconnected_snapshots_and_hides_them_in_picker(self):
        changes = {"symbol": "OTHER", "source": "different", "priceBasis": "qfq", "currency": "USD"}
        for key, value in changes.items():
            self.save(key, series(1, 12, **{key: value}))
            self.invalid("相同", "expand", 1, rangeTask=key, rangeEvidence="e1")
        self.save("remote", series(1, 10), mode="tushare")
        self.invalid("模式", "expand", 1, rangeTask="remote", rangeEvidence="e1")
        self.save("gap", series(1, 4))
        self.invalid("首个交易日", "expand", 1, rangeTask="gap", rangeEvidence="e1")
        missing = series(1, 12)
        missing["bars"].pop(7)
        self.save("missing", missing)
        self.invalid("交易日不一致", "expand", 1, rangeTask="missing", rangeEvidence="e1")
        for key in ["low", "volume", "adjFactor"]:
            conflict = series(1, 12)
            if key == "adjFactor":
                self.base["bars"][0][key] = 2
                with self.store.db.begin() as conn:
                    conn.execute(price_series.update().where(price_series.c.task == "base").values(snapshot=self.base))
            conflict["bars"][4][key] = 1
            self.save(key, conflict)
            self.invalid("冲突", "expand", 1, rangeTask=key, rangeEvidence="e1")
        choices = comparison_sources("base", "e1", self.request)
        self.assertEqual([s["taskId"] for s in choices["sources"]], ["base", "early"])

    def test_rejects_identical_or_out_of_range_windows_and_excludes_unclosed_day(self):
        self.invalid("另一根日线", "start", 5)
        self.invalid("更早", "expand", 6)
        self.invalid("可用行情", "expand", 3)
        self.invalid("截止日", "start", 6, asOf=day(13))
        self.invalid("基准起始日", "start", 7, baselineStart=day(1))
        self.invalid("证据编号", "expand", 1, rangeTask="early")
        self.save("midday", series(5, 12), stamp="2026-01-09T14:50:00+08:00")
        panel = compare_chanlun("midday", "e1", "start", day(6), self.request, asOf=day(12))
        self.assertEqual(panel["baseline"]["end"], str(day(8)))
        self.assertEqual(panel["comparison"]["end"], str(day(8)))
