import hashlib
import json
import sqlite3
from contextlib import closing
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path

import pytest

from market_research import data, experiment, geometry, morphology, price_intervals
from market_research.experiment import calculate
from market_research.frameworks.chanlun import FrozenChanlun
from market_research.frameworks.chanlun_audit import PRICE_BASIS, audit_objects, audit_snapshot
from server.chanlun.engine import LEGACY_RULE_VERSION


def fixture():
    # Leading containment, ties on both bounds, and a final unsealed reversal.
    intervals = [(8, 12), (9, 11), (9, 11), (6, 10), (8, 12), (9, 13),
                 (10, 14), (11, 15), (12, 16), (9, 13), (8, 12)]
    bars = [
        {"date": (date(2000, 1, 1) + timedelta(days=i)).isoformat(),
         "low": str(lo), "high": str(hi), "open": str(lo), "close": str(hi)}
        for i, (lo, hi) in enumerate(intervals)
    ]
    published = calculate([geometry.PriceBar(b["date"], Decimal(b["high"]), Decimal(b["low"])) for b in bars])
    return {"stateId": "frozen", "symbol": "601398.SH", "actualStart": bars[0]["date"],
            "t0": bars[0]["date"], "asOf": bars[-1]["date"], "dataVersion": "synthetic",
            "samplingPeriod": "1d", "ruleVersion": geometry.RULE_VERSION,
            "morphologyVersion": morphology.RULE_VERSION, "parameters": {"adjustment": PRICE_BASIS},
            "snapshot": {**published, "bars": bars}}


def test_geometry_and_fractals_compare_sources_and_candidate_dates():
    state = fixture()
    audit = audit_snapshot(state, sample_limit=1)
    assert audit["publishedCheck"]["matches"]
    assert audit["input"]["bars"] == 11
    merged, fractals = audit["layers"][:2]
    assert merged["equal"] == merged["strictCount"] == merged["libraryCount"] == 9
    assert fractals["equal"] == fractals["strictCount"] == fractals["libraryCount"] == 2
    assert merged["firstDifference"] is None
    assert merged["confirmationRange"]["strict"] == merged["confirmationRange"]["library"]
    first = merged["samples"][0]
    for side in ("strict", "library"):
        assert first[side]["lowAt"] == "2000-01-01"
        assert first[side]["highAt"] == "2000-01-02"
        assert first[side]["firstSeenAt"] == first[side]["confirmedAt"] == "2000-01-04"
    assert all(len(layer["samples"]) <= 1 for layer in audit["layers"])
    assert audit["layers"][-1]["libraryCount"] is None
    assert audit["layers"][-1]["comparison"] == "strict-only"


def test_published_drift_input_guard_and_reproducible_digest():
    state = fixture()
    digest = audit_snapshot(state)["input"]["digest"]
    state["snapshot"]["bars"][0]["low"] += ".000"
    state["snapshot"]["strokes"] = []
    new = audit_snapshot(state)
    assert not new["publishedCheck"]["matches"]
    assert not new["publishedCheck"]["layers"]["strokes"]
    assert new["input"]["digest"] == digest
    state["asOf"] = state["snapshot"]["bars"][-2]["date"]
    with pytest.raises(ValueError, match="区间"):
        audit_snapshot(state)
    state["ruleVersion"] = "unknown/1"
    with pytest.raises(ValueError, match="规则"):
        audit_snapshot(state)


@pytest.mark.parametrize("limit", [0, True, 11])
def test_reject_invalid_sample_limits(limit):
    with pytest.raises(ValueError, match="数量"):
        audit_snapshot(fixture(), sample_limit=limit)


def test_object_pages_preserve_full_input_and_include_structures_spanning_window():
    state = fixture()
    summary = audit_snapshot(state, sample_limit=1, library_version=LEGACY_RULE_VERSION)
    records = []
    offset = 0
    while offset is not None:
        page = audit_objects(state, "merged", kind="equal", offset=offset, limit=2, library_version=LEGACY_RULE_VERSION)
        assert page["input"] == summary["input"]
        assert page["rules"] == summary["rules"] and page["auditVersion"] == summary["auditVersion"]
        assert page["total"] == summary["layers"][0]["equal"]
        records.extend(page["items"])
        offset = page["nextOffset"]
    assert len({pair["strict"]["id"] for pair in records}) == len(records) == 9
    assert all(pair["matchedBy"] == ["start", "end"] for pair in records)
    inside = audit_objects(state, "merged", start="2000-01-02", end="2000-01-02", library_version=LEGACY_RULE_VERSION)
    assert inside["items"] == [records[0]]
    assert inside["items"][0]["strict"]["start"] < inside["from"]
    assert inside["items"][0]["strict"]["end"] > inside["to"]
    assert inside["input"] == summary["input"]
    assert audit_objects(state, "merged", offset=99)["items"] == []
    assert audit_objects(state, "merged", kind="changed")["total"] == 0


@pytest.mark.parametrize("layer,query", [
    ("unknown", {}), ("strokes", {"kind": "removed"}), ("strokes", {"start": "1999-01-01", "end": "1998-01-01"}),
    ("centers", {"end": "2025-01-01"}), ("moves", {"limit": 101}), ("merged", {"offset": -1}),
    ("merged", {"library_version": "unrecognized"}),
])
def test_reject_invalid_page_scope(layer, query):
    with pytest.raises(ValueError):
        audit_objects(fixture(), layer, **query)


def test_new_publication_hashes_shared_core(tmp_path, monkeypatch):
    bars = tuple(data.Bar("2007-01-0" + str(i), *(Decimal(i) for _ in range(8)), Decimal(1), Decimal(1))
                 for i in range(1, 5))
    snapshot = data.Snapshot(bars, {"symbol": "601398.SH"})
    monkeypatch.setattr(experiment, "load_snapshot", lambda path: snapshot)
    output = tmp_path / "experiment.sqlite"
    report = experiment.run("synthetic", output)
    with closing(sqlite3.connect(output)) as db:
        saved = json.loads(db.execute("SELECT json FROM manifest").fetchone()[0])
    expected = hashlib.sha256(Path(price_intervals.__file__).read_bytes()).hexdigest()
    assert saved["source_sha256"]["price_intervals.py"] == report["source_sha256"]["price_intervals.py"] == expected


def test_published_icbc_prefixes_when_installed():
    adapter = FrozenChanlun()
    snapshot_id = "63a51c05a5efc8672d99f6bfa219b545934cfaa6ae85dc94c38b5e8c22685a27"
    states = {s["variant"]: s for s in adapter.states("601398.SH")["states"]
              if s["dataVersion"] == snapshot_id and "price_intervals.py" not in s["parameters"]["implementationHashes"]}
    if "A" not in states:
        pytest.skip("工行冻结数据未安装")
    for variant, bars, merged, fractals, strokes in [
        ("A", 4863, 3115, 1493, (219, 315)), ("B", 4094, 2553, 1219, (175, 255)),
        ("C", 2895, 1885, 892, (132, 188)), ("D", 1676, 1095, 514, (78, 104)),
        ("E", 464, 333, 149, (19, 29)),
    ]:
        state = states[variant]
        result = adapter.audit(state["stateId"])
        assert result["publishedCheck"]["matches"]
        assert result["input"]["bars"] == bars
        layers = {r["layer"]: r for r in result["layers"]}
        assert layers["merged"]["equal"] == merged
        assert layers["fractals"]["equal"] == fractals
        assert (layers["strokes"]["strictCount"], layers["strokes"]["libraryCount"]) == strokes
        if variant == "A":
            assert result["input"]["digest"] == "59b50a1d7c6d6b2c4fb44ef268464bdc602fa0501f1eacbf024351e7e4aa31f6"
            assert (layers["centers"]["strictCount"], layers["centers"]["libraryCount"]) == (0, 4)
            assert layers["strokeCenters"]["strictCount"] == 23
            assert (layers["moves"]["strictCount"], layers["moves"]["libraryCount"]) == (0, 4)
            legacy = adapter.audit(state["stateId"], library_version=LEGACY_RULE_VERSION)
            assert legacy["input"] == result["input"] and legacy["rules"]["library"] == LEGACY_RULE_VERSION
            assert legacy["ruleDetails"]["library"]["recursive"] != result["ruleDetails"]["library"]["recursive"]
            for audit, total in [(result, 4), (legacy, 5)]:
                for layer in ("centers", "moves"):
                    assert next(r for r in audit["layers"] if r["layer"] == layer)["libraryCount"] == total
                    page = adapter.audit_objects(state["stateId"], audit["asOf"], layer, kind="libraryOnly", offset=2,
                                                 limit=1, library_version=audit["rules"]["library"])
                    assert page["total"] == total and page["nextOffset"] == 3
                    assert page["items"][0]["library"]["id"]
                    assert page["input"] == audit["input"] and page["rules"] == audit["rules"]
            date_filter = {"start": "2025-12-31", "end": result["asOf"]}
            center = adapter.audit_objects(state["stateId"], result["asOf"], "strokeCenters", **date_filter)
            move = adapter.audit_objects(state["stateId"], result["asOf"], "strokeMoves", **date_filter)
            assert center["total"] == move["total"] == 1
            overlap = center["items"][0]["strict"]
            assert (overlap["id"], overlap["zd"], overlap["zg"]) == ("center:L0:stroke:2025-07-30", "18.14924", "19.37554")
            assert overlap["start"] < date_filter["start"] and overlap["confirmedAt"] == "2025-12-23"
            assert overlap["end"] == "2026-09-02" and move["items"][0]["strict"]["status"] == "forming"
            assert adapter.audit_objects(state["stateId"], result["asOf"], "centers", **date_filter)["total"] == 0
            example = layers["strokes"]["samples"][0]
            first = layers["strokes"]["firstDifference"]
            assert layers["strokes"]["firstDifferenceDate"] == first["strict"]["firstSeenAt"]
            assert first["strict"]["start"] < example["strict"]["start"]
            assert example["differences"] == ["confirmedAt", "firstSeenAt"]
            assert (example["strict"]["confirmedAt"], example["library"]["confirmedAt"]) == ("2007-01-16", "2006-12-15")
    early = adapter.audit(states["A"]["stateId"], "2025-12-31")
    assert early["input"]["lastBar"] == early["asOf"] == "2025-12-31"
    assert early["input"]["bars"] == 4642
    assert early["publishedCheck"]["matches"]
