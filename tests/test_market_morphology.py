"""Synthetic, hand-worked structure fixtures, independent of any quote vendor."""

from datetime import date, timedelta
from decimal import Decimal
from itertools import pairwise

import pytest

from market_research.morphology import analyze_level, analyze_morphology, analyze_stroke_structure


def segments(prices):
    values = []
    for i, (start, end) in enumerate(pairwise(prices)):
        left = date(2020, 1, 1) + timedelta(days=i)
        right = left + timedelta(days=1)
        values.append({
            "id": f"s{i}", "kind": "segment", "level": 0, "direction": "up" if end > start else "down",
            "start": left.isoformat(), "end": right.isoformat(),
            "raw_start": left.isoformat(), "raw_end": right.isoformat(),
            "start_price": str(start), "end_price": str(end),
            "low": str(min(start, end)), "high": str(max(start, end)),
            "status": "confirmed", "confirmed_at": (right + timedelta(days=3)).isoformat(),
        })
    return values


def test_core_and_extension_are_different_from_outer_and_closure():
    legs = segments([15, 10, 12, 8, 13, 11, 16, 11])
    initial = analyze_morphology(legs[:3])["centers"][0]
    result = analyze_morphology(legs)
    c, = result["centers"]
    assert (c["zd"], c["zg"], c["dd"], c["gg"]) == ("10", "12", "8", "16")
    assert c["id"] == initial["id"] and initial["gg"] == "15"
    assert c["z_children"] == ["s0", "s2", "s4", "s6"]
    assert c["first_seen_at"] == c["confirmed_at"] == legs[2]["confirmed_at"]
    assert c["updated_at"] == legs[6]["confirmed_at"]
    assert (c["lifecycle"], c["closed_at"]) == ("open", None)
    candidate, = result["moves"]
    assert (candidate["classification"], candidate["status"], candidate["confirmed_at"]) == (
        "range", "forming", None)


@pytest.mark.parametrize(
    "tail,kind,direction,classification",
    [
        ([20, 17, 19, 16], "newborn", "up", "up"),
        ([18, 14, 16, 13], "expansion", "up", "undetermined"),
        ([19, 16, 18, 15], "expansion", "up", "undetermined"),  # outer boundary touched
    ],
)
def test_evolution_and_mirrored_downward_cases(tail, kind, direction, classification):
    for mirror in (False, True):
        prices = [15, 10, 12, 8, *tail]
        if mirror:
            prices = [40 - p for p in prices]
        legs = segments(prices)
        assert len(analyze_morphology(legs[:6])["centers"]) == 1
        result = analyze_morphology(legs)
        a, b = result["centers"]
        assert a["closed_at"] == legs[4]["confirmed_at"] and a["end"] == legs[2]["end"]
        assert a["closure_evidence"] == ["s3", "s4"]
        assert b["children"] == ["s4", "s5", "s6"]
        relation, = result["relations"]
        assert relation["relation"] == kind and relation["children"] == [a["id"], b["id"]]
        assert relation["direction"] == ("down" if mirror else direction)
        assert result["moves"][0]["classification"] == (
            "down" if mirror and classification == "up" else classification)
        assert result["max_level"] == 1
        assert result["stop_reason"] == "move_completion_unverified"


def test_real_segment_envelope_may_differ_from_endpoint_interval():
    legs = segments([15, 10, 12, 8])
    legs[0].update(low="9", high="16")
    legs[1].update(low="9", high="14")
    legs[2].update(low="7", high="13")
    c, = analyze_morphology(legs)["centers"]
    assert (c["zd"], c["zg"], c["dd"], c["gg"]) == ("9", "13", "7", "16")


def test_never_bridge_an_unconfirmed_segment_or_promote_point_contact():
    legs = segments([15, 10, 12, 8, 20, 17, 19, 16])
    legs[2].update(status="forming", confirmed_at=None)
    res = analyze_morphology(legs)
    assert res["centers"] == [] and res["moves"] == [] and res["max_level"] == 0
    assert res["stop_reason"] == "no_eligible_center"
    # The first and third legs only touch at 8.
    assert not analyze_morphology(segments([8, 12, 7, 8]))["centers"]


def test_a_new_relation_can_change_after_extension():
    # Original second center [17,19], envelope [16,20]; extension reaches 14.
    legs = segments([15, 10, 12, 8, 20, 17, 19, 16, 21, 14])
    old = analyze_morphology(legs[:7])
    new = analyze_morphology(legs)
    assert old["relations"][0]["relation"] == "newborn"
    assert new["relations"][0]["relation"] == "expansion"
    assert new["relations"][0]["observed_at"] == legs[-1]["confirmed_at"]
    assert new["centers"][1]["confirmed_at"] == old["centers"][1]["confirmed_at"]


def test_higher_level_requires_complete_moves_with_boundary_evidence():
    legs = segments([15, 10, 12, 8])
    with pytest.raises(ValueError, match="immediate lower level"):
        analyze_level(legs, level=2)
    for i, item in enumerate(legs):
        item.update(level=1, kind="move", classification="range", center_ids=[f"c{i}"],
                    boundary_evidence=[f"reviewed-boundary-{i}"], decomposition_id="review-1")
    assert analyze_level(legs, level=2)["max_level"] == 2
    legs[1]["decomposition_id"] = "other-partition"
    with pytest.raises(ValueError, match="incompatible"):
        analyze_level(legs, level=2)
    legs[1]["boundary_evidence"] = []
    with pytest.raises(ValueError, match="evidence"):
        analyze_level(legs, level=2)


def test_discontinuous_or_inconsistent_component_rejected():
    legs = segments([15, 10, 12, 8])
    legs[1]["start"] = legs[0]["start"]
    with pytest.raises(ValueError, match="discontinuous"):
        analyze_morphology(legs)
    legs = segments([15, 10, 12, 8])
    legs[0]["direction"] = "up"
    with pytest.raises(ValueError, match="range or direction"):
        analyze_morphology(legs)


def test_centers_and_relations_never_span_two_chains():
    legs = segments([15, 10, 12, 8, 20, 17, 19])
    for i, leg in enumerate(legs):
        leg["chain_start"] = legs[0 if i < 3 else 3]["start"]
    # Two closed input legs in the old chain and one in the new chain cannot seed a center.
    assert not analyze_morphology([*legs[:2], legs[3]])["centers"]
    result = analyze_morphology(legs)
    assert len(result["centers"]) == 2 and result["relations"] == []
    old, current = result["centers"]
    assert old["status"] == "confirmed" and old["lifecycle"] == "interrupted"
    assert current["lifecycle"] == "open"
    assert [m["status"] for m in result["moves"]] == ["interrupted", "forming"]
    assert [c["active"] for c in result["chains"]] == [False, True]
    assert result["chains"][0]["confirmed_end"] == legs[2]["end"]


def test_new_chain_without_segments_cannot_inherit_old_open_move():
    legs = segments([15, 10, 12, 8])
    for leg in legs:
        leg["chain_start"] = legs[0]["start"]
    result = analyze_morphology(legs, active_chain_start="2020-03-02")
    assert result["max_level"] == 1 and result["active_max_level"] == 0
    assert result["chains"][-1]["coverage_end"] is None
    assert result["stop_reason"] == "no_eligible_center"
    assert result["moves"][0]["status"] == "interrupted"


def test_unresolved_segment_halts_active_chain_and_closes_live_hypothesis():
    legs = segments([15, 10, 12, 8, 13])
    legs[-1].update(status="unresolved", confirmed_at=None)
    result = analyze_morphology(legs)
    assert result["centers"][0]["lifecycle"] == "interrupted"
    assert result["moves"][0]["status"] == "interrupted"
    assert result["stop_reason"] == "unresolved_segment_boundary"


def strokes(prices):
    return [{**leg, "kind": "stroke", "id": f"stroke:{leg['start']}"}
            for leg in segments(prices)]


def test_stroke_overlaps_have_separate_level_and_traceable_candidate_evidence():
    # Positive-width overlap can be narrower than binary floating-point precision.
    offset = Decimal("0.000000000000000001")
    prices = [Decimal(p) for p in (15, 10, 12, 8, 18, 14, 16, 13)]
    prices[1] = prices[2] - offset
    legs = strokes(prices)
    result = analyze_stroke_structure(legs)
    assert result["basis"] == "stroke"
    first, second = result["centers"]
    ids = [leg["id"] for leg in legs]
    assert (first["zd"], first["zg"]) == (str(prices[1]), "12")
    assert first["children"] == ids[:3] and second["children"] == ids[4:]
    assert first["id"] == analyze_stroke_structure(legs[:3])["centers"][0]["id"]
    assert first["id"] != analyze_morphology(segments(prices))["centers"][0]["id"]
    relation, = result["relations"]
    move, = result["moves"]
    assert relation["relation"] == "expansion"
    assert relation["children"] == move["children"] == [first["id"], second["id"]]
    assert move["classification"] == "undetermined" and move["confirmed_at"] is None
    assert move["status"] == "forming" and move["observed_at"] == legs[-1]["confirmed_at"]
    for record in (first, second, relation, move):
        assert (record["basis"], record["level"]) == ("stroke", 0)
    with pytest.raises(ValueError, match="immediate lower level"):
        analyze_level(legs, level=1)


def test_stroke_observation_respects_confirmation_and_does_not_join_separate_chains():
    legs = strokes([15, 10, 12, 8, 20, 17, 19, 16, 21, 18, 25])
    for i, leg in enumerate(legs):
        leg["chain_start"] = legs[0 if i < 3 else 3]["start"]
    legs[6].update(status="forming", confirmed_at=None)
    result = analyze_stroke_structure(legs)
    old, current = result["centers"]
    assert old["lifecycle"] == "interrupted" and current["lifecycle"] == "open"
    assert current["children"] == [leg["id"] for leg in legs[3:6]]
    assert result["chains"][-1]["confirmed_end"] == legs[5]["end"]
    assert result["relations"] == []
    assert [m["status"] for m in result["moves"]] == ["interrupted", "forming"]
    legs[6].update(status="unresolved")
    result = analyze_stroke_structure(legs)
    assert result["centers"][-1]["lifecycle"] == result["moves"][-1]["status"] == "interrupted"
    assert result["stop_reason"] == "unresolved_stroke_boundary"
    future = analyze_stroke_structure(legs[:6], active_chain_start=legs[7]["start"])
    assert all(m["status"] == "interrupted" for m in future["moves"])
    assert future["chains"][-1]["coverage_end"] is None
