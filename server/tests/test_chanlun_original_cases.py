"""Synthetic comparator fixtures. These are not human-labelled historical cases."""
from hashlib import sha256
import json
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
import unittest

ROOT = Path(__file__).resolve().parents[2]
runner = runpy.run_path(str(ROOT / "scripts/validate-chanlun-cases.py"))
validate, compare, row_map = (runner[k] for k in ("validate", "compare", "row_map"))


class CaseReviewTests(unittest.TestCase):
    def test_original_index_stays_pending(self):
        result = validate(ROOT / "docs/chanlun-cases/original-054.json")
        self.assertEqual(result["status"], "awaiting_manual_annotation")
        self.assertIn("raw_data_hash", result["missing_fields"])

    def test_disputes_missing_extra_time_and_rules(self):
        a, b, c, d = [(group, str(i)) for i, group in enumerate(["segments", "strokes", "strokes", "segments"])]
        left = {a: {"direction": "up"}, b: {"confirmed_at": "day4"}, c: {"rule_ids": ["A03"]}}
        right = {**left, a: {"direction": "down"}}
        machine = {a: left[a], b: {"confirmed_at": "day3"}, d: {"direction": "up"}}
        result = compare(left, right, machine)
        self.assertEqual(result["agreed_structures"], 2)
        self.assertEqual([r["start_at"] for r in result["disputed"]], [a[1]])
        self.assertEqual({r["start_at"] for r in result["mismatches"]}, {b[1], c[1], d[1]})
        machine[c] = {"rule_ids": ["wrong"]}
        self.assertTrue(any(r["actual"] == machine[c] for r in compare(left, right, machine)["mismatches"]))

    def test_endpoints_visibility_case_and_price_are_compared_without_formatting_artifacts(self):
        start = "2020-01-02T15:00:00+08:00"
        end = "2020-01-03T15:00:00+08:00"
        until = runner["instant"]("2020-01-04T15:00:00+08:00")
        row = dict(group="segments", start_at=start, endpoint_at=end, start_price="10.00", end_price="12.0",
                   available_at=end, confirmed_at=until, revision_available_at=until, status="confirmed",
                   direction="up", boundary_case=1, rule_ids=["F10", "A04"])
        left = row_map([row], until)
        self.assertEqual(left, row_map([dict(row, start_price=10, start_at="2020-01-02T07:00:00Z",
                                             rule_ids=["A04", "F10"])], until))
        for changes in ({"boundary_case": 2}, {"rule_ids": ["F10"]}, {"confirmed_at": end}, {"end_price": 11}):
            self.assertEqual(len(compare(left, left, row_map([dict(row, **changes)], until))["mismatches"]), 1)

    def test_frozen_review_checks_sha_reviewer_and_full_scope(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            def write(file, data):
                (root / file).write_text(json.dumps(data), encoding="utf-8")
            t = "2020-01-02T15:00:00+08:00"
            write("bars.json", [dict(id="test1", ts=t, available_at=t, open=10, low=9, high=11, close=10)])
            digest = sha256((root / "bars.json").read_bytes()).hexdigest()
            spec = dict(case_id="synthetic-input-check", source_lesson=54, source_url="test-only", figure="test-only",
                        instrument="TEST", period="day", adjustment="raw", bars_file="bars.json",
                        rule_version="chanlun-library-v1", raw_data_hash=digest, checkpoints=[t],
                        annotations=["a.json", "b.json"])
            write("case.json", spec)
            a = {k: spec[k] for k in ("case_id", "raw_data_hash", "rule_version")}
            a.update(reviewer="test-a", checkpoints=[{"as_of": t, "structures": []}], complete_for=["strokes", "segments"])
            write("a.json", a)
            write("b.json", {**a, "reviewer": "test-b"})
            verdict = validate(root / "case.json")
            self.assertEqual((verdict["status"], verdict["rule_version"]), ("matched", spec["rule_version"]))
            write("b.json", {**a, "reviewer": "TEST-A"})
            with self.assertRaisesRegex(ValueError, "标注人相同"):
                validate(root / "case.json")
            write("b.json", {**a, "reviewer": "test-b", "complete_for": ["strokes"]})
            with self.assertRaisesRegex(ValueError, "完整核对"):
                validate(root / "case.json")
            write("bars.json", [])
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                validate(root / "case.json")
