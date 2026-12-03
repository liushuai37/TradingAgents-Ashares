"""Synthetic teaching examples and invariants. No rows are market observations."""

import json
from datetime import date, timedelta
from decimal import Decimal

import pytest

from market_research.geometry import PriceBar, _segments, analyze_geometry


def day(i):
    return (date(2000, 1, 1) + timedelta(days=i)).isoformat()


def bars(intervals):
    return [
        PriceBar(day(i), Decimal(str(high)), Decimal(str(low)))
        for i, (low, high) in enumerate(intervals)
    ]


def test_v3_16_1_raw_to_candidate_stroke():
    raw = bars([(8, 10), (7, 9), (8, 10), (9, 11), (9, 10.5), (10, 12), (11, 13), (10, 12)])
    result = analyze_geometry(raw)
    json.dumps(result)
    assert len(result["merged"]) == 7
    merged = result["merged"][3]
    assert (merged["low"], merged["high"]) == ("9", "11")
    assert merged["children"] == [day(3), day(4)]
    assert merged["high_at"] == merged["low_at"] == day(3)
    assert [f["price"] for f in result["fractals"]] == ["7", "13"]
    (stroke,) = result["strokes"]
    assert (stroke["start"], stroke["end"]) == (day(1), day(6))
    assert stroke["status"] == "forming" and stroke["confirmed_at"] is None
    assert stroke["first_seen_at"] == day(7)
    assert analyze_geometry(raw[:-1])["strokes"] == []


def test_wait_for_direction_and_downward_merge_provenance():
    nested = bars([(8, 12), (9, 11), (9, 11)])
    assert analyze_geometry(nested)["issues"][0]["code"] == "awaiting_initial_direction"
    raw = nested + [PriceBar(day(3), Decimal(10), Decimal(6))]
    result = analyze_geometry(raw)
    m = result["merged"][0]
    assert (m["low"], m["high"]) == ("8", "11")
    assert m["high_at"] == day(1) and m["low_at"] == day(0)
    assert m["confirmed_at"] == m["first_seen_at"] == day(3)
    assert [d for g in result["merged"] for d in g["children"]] == [b.date for b in raw]


def test_close_fractals_cannot_connect():
    result = analyze_geometry(bars([(p, p + 1) for p in [3, 2, 3, 4, 5, 4]]))
    assert len(result["fractals"]) == 2 and not result["strokes"]


def test_an_earlier_too_close_top_cannot_be_hidden_inside_a_lower_stroke():
    prices = [10, 8, 11, 25, 12, 14, 16, 13]
    result = analyze_geometry(bars([(p, p + 1) for p in prices]))
    assert len(result["fractals"]) == 4
    assert not result["strokes"]


@pytest.mark.parametrize("top,breaks_chain", [(16, False), (25, True)])
def test_too_close_swing_extends_the_older_leg_or_starts_an_isolated_chain(top, breaks_chain):
    # At day 19 a new low arrives only two bars after the day 17 top.
    # When that top is 25 it also exceeded the old high of 20; reconnecting
    # 20 -> 9 would silently swallow this incompatible extreme.
    pivots = [
        (0, 11),
        (1, 10),
        (6, 20),
        (12, 13),
        (17, top),
        (19, 9),
        (24, 22),
        (29, 14),
        (34, 21),
        (36, 18),
    ]
    prices = []
    for (a, p), (b, q) in zip(pivots, pivots[1:], strict=False):
        prices.extend(Decimal(p) + Decimal(q - p) * j / (b - a) for j in range(b - a))
    prices.append(Decimal(18))
    raw = bars([(p, p) for p in prices])
    result = analyze_geometry(raw)
    breaks = [r for r in result["issues"] if r["code"] == "stroke_chain_break"]
    assert bool(breaks) == breaks_chain
    strokes = result["strokes"]
    assert strokes[-1]["end"] == day(34)
    assert day(17) not in [s["end"] for s in strokes]
    if breaks_chain:
        assert breaks[0]["raw_start"] == day(6)
        assert breaks[0]["raw_end"] == result["active_chain_start"] == day(19)
        assert breaks[0]["observed_at"] > day(19)
        assert all(s["end"] <= day(6) or s["start"] >= day(19) for s in strokes)
        assert strokes[0] == analyze_geometry(raw[:20])["strokes"][0]
    else:
        assert any(s["start"] == day(6) and s["end"] == day(19) for s in strokes)


def test_closed_structures_are_stable_across_prefixes():
    prices = [
        17,
        16,
        15,
        16,
        17,
        18,
        19,
        20,
        19,
        18,
        17,
        16,
        15,
        14,
        15,
        16,
        17,
        18,
        19,
        20,
        19,
        18,
        17,
        16,
        15,
        14,
        15,
        16,
    ]
    raw = bars([(p, p + 1) for p in prices])
    locked = {}
    for stop in range(1, len(raw) + 1):
        snapshot = analyze_geometry(raw[:stop])
        for key in ("merged", "fractals", "strokes", "segments"):
            current = {r["id"]: r for r in snapshot[key]}
            for identity, old in locked.get(key, {}).items():
                assert old == current[identity]
            locked[key] = {identity: r for identity, r in current.items() if r["confirmed_at"]}
            for r in current.values():
                assert r["first_seen_at"] <= raw[stop - 1].date
                if r["confirmed_at"]:
                    assert r["first_seen_at"] <= r["confirmed_at"] <= raw[stop - 1].date
    assert locked["strokes"]


def strokes(points):
    # Legality of input strokes is assumed for chapter 16.2, independently of 16.1.
    return [
        {
            "id": f"stroke:{day(i)}",
            "start": day(i),
            "end": day(i + 1),
            "direction": "up" if b > a else "down",
            "status": "confirmed",
            "confirmed_at": day(i + 4),
            "start_price": Decimal(a),
            "end_price": Decimal(b),
            "low": Decimal(min(a, b)),
            "high": Decimal(max(a, b)),
        }
        for i, (a, b) in enumerate(zip(points, points[1:], strict=False))
    ]


@pytest.mark.parametrize(
    "points,expected",
    [
        ([8, 14, 10, 17, 12, 15, 11], "up"),
        ([22, 16, 20, 13, 18, 15, 19], "down"),
    ],
)
def test_no_gap_boundary_and_mirror(points, expected):
    chain = strokes(points)
    first = _segments(chain, [])[0][0]
    assert (first["direction"], first["status"], first["end"]) == (expected, "confirmed", day(3))
    assert first["children"] == [s["id"] for s in chain[:3]]
    assert first["confirmed_at"] == chain[-1]["confirmed_at"]
    assert _segments(chain[:-1], [])[0][0]["status"] == "forming"


def test_gap_needs_reverse_feature_turn_at_later_date():
    chain = strokes([8, 13, 10, 18, 15, 17, 14, 16, 15, 17])
    issues = []
    before = _segments(chain[:-1], issues)[0][0]
    assert before["end_price"] == 18 and before["confirmed_at"] is None
    assert issues[-1]["code"] == "unconfirmed_gap_boundary"
    after = _segments(chain, [])[0][0]
    assert after["end_price"] == 18 and after["confirmed_at"] == chain[-1]["confirmed_at"]


@pytest.mark.parametrize("mirror", [False, True])
def test_gap_with_nested_elements_on_one_side_only(mirror):
    values = [6, 10, 8, 20, 12, 17, 14, 18, 13, 16, 14, 18]
    if mirror:
        values = [30 - p for p in values]
    chain = strokes(values)
    early, features = _segments(chain[:6], [])
    assert early[0]["confirmed_at"] is None
    (combined,) = [f for f in features if f["kind"] == "standard_feature"]
    assert combined["children"] == [chain[i]["id"] for i in (3, 5)]
    assert combined["status"] == "forming"
    assert _segments(chain[:-1], [])[0][0]["confirmed_at"] is None
    first = _segments(chain, [])[0][0]
    assert first["end_price"] == values[3] and first["confirmed_at"] == chain[10]["confirmed_at"]


def test_unresolved_containment_or_invalidated_boundary_stops_chain():
    for prices, reason in [
        ([8, 13, 10, 18, 15, 17, 14, 19], "gap_candidate_invalidated"),
        ([8, 14, 10, 15, 10, 13, 8], "feature_inclusion_requires_review"),
        ([8, 14, 10, 15, 9, 13, 10, 16], "first_break_retracted_requires_review"),
    ]:
        issues = []
        segments, _ = _segments(strokes(prices), issues)
        assert all(s["status"] == "unresolved" for s in segments)
        assert reason in [issue["code"] for issue in issues]


def test_lesson71_nested_right_side_waits_until_break_then_maps_sources():
    chain = strokes([8, 14, 10, 17, 12, 16, 13, 15, 11])
    unresolved, _ = _segments(chain[:-1], [])
    assert unresolved[0]["status"] == "forming"
    segments, features = _segments(chain, [])
    assert segments[0]["end_price"] == 17
    assert segments[0]["confirmed_at"] == chain[7]["confirmed_at"]
    standardized = [f for f in features if f["kind"] == "standard_feature"]
    assert standardized[0]["children"] == [chain[3]["id"], chain[5]["id"]]
    assert (standardized[0]["low"], standardized[0]["high"]) == (12, 16)
    assert standardized[0]["first_seen_at"] == segments[0]["confirmed_at"]
    ids = [f["id"] for f in features]
    assert len(ids) == len(set(ids))


@pytest.mark.parametrize(
    "data",
    [
        [PriceBar(day(1), Decimal(0), Decimal(0))],
        [PriceBar(day(1), Decimal("NaN"), Decimal(1))],
        bars([(1, 2)]) * 2,
        list(reversed(bars([(1, 2), (2, 3)]))),
    ],
)
def test_reject_invalid_input(data):
    with pytest.raises(ValueError):
        analyze_geometry(data)
