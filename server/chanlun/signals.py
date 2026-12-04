"""A06 engineering observations. Never substitute price slope for directional MACD area."""

from bisect import bisect_left

from .centers import connected, holds_boundary, known, sources
from .macd import area_ratio, histogram_area


def _event(kind, level, child, parents, confirmed, rules, invalidation):
    stamp = max(known(row) for row in parents)
    return {
        "id": f"{kind}:{level}:{parents[0]['id']}:{child['id']}",
        "kind": kind, "structural_level": level, "quality": "experimental",
        "rule_version": "A06-directional-area-first-retest-v1",
        "anchor_id": child["id"], "start_at": child["start_at"],
        "endpoint_at": child["endpoint_at"], "price": child["end_price"],
        "available_at": stamp, "confirmed_at": stamp if confirmed else None, "revision_available_at": stamp,
        "status": "confirmed" if confirmed else "candidate",
        "parent_ids": [row["id"] for row in parents], "evidence_ids": sources(parents),
        "rule_ids": rules, "revision": max(row.get("revision", 1) for row in parents),
        "invalidation": invalidation,
    }


def _third(center, by_id):
    depart = by_id.get(center["departure_id"])
    retest = by_id.get(center["retest_id"])
    if not depart or not retest or not connected(depart, retest) or depart["direction"] == retest["direction"]:
        return None
    if not holds_boundary(retest, depart["direction"], center):
        return None
    up = depart["direction"] == "up"
    boundary = center["zg"] if up else center["zd"]
    reason = f"回试低点跌破 ZG {boundary}" if up else f"回抽高点升破 ZD {boundary}"
    event = _event("B3" if up else "S3", center["structural_level"], retest, [center, depart, retest],
                   center["phase"] == "closed", ["A06", "F14" if up else "F15", "E33", "E34"], reason)
    tested = retest["low"] if up else retest["high"]
    event.update(center_id=center["id"], boundary=boundary, tested_price=tested,
                 anchor_role="retest_endpoint", touches_boundary=tested == boundary)
    return event


def _comparison(move, center, children, positions):
    """Trend legs bracket the last center. Range legs oscillate around one core."""
    entry = positions[center["seed_ids"][0]]
    exit_id = center["departure_id"]
    ranging = move["type"] == "range"
    if ranging and not exit_id:
        exit_id = center["member_ids"][-1]
    if exit_id is None:
        return None
    exit_pos = positions.get(exit_id)
    if exit_pos is None or exit_pos <= entry:
        return None
    tail = children[exit_pos]
    direction = tail["direction"]
    if not ranging and move["direction"] != direction:
        return None
    candidates = children[entry:exit_pos - 1] if ranging else children[:entry]
    head = next((r for r in reversed(candidates) if r["direction"] == direction), None)
    if head is None or head["status"] != "confirmed":
        return None
    if head["high"] < center["zd"] or head["low"] > center["zg"]:
        return None
    first = positions[head["id"]]
    span = children[first:exit_pos]
    if direction == "up" and tail["high"] <= max(r["high"] for r in span):
        return None
    if direction == "down" and tail["low"] >= min(r["low"] for r in span):
        return None
    later = children[exit_pos + 1:]
    if any((r["high"] > tail["high"] if direction == "up" else r["low"] < tail["low"]) for r in later):
        return None
    return head, tail


def _divergence(move, center, head, tail, macd_times, macd, completion):
    # [start,end) partitions shared endpoints; warm-up stays unknown (E36).
    def window(child):
        return macd[bisect_left(macd_times, child["start_at"]):bisect_left(macd_times, child["endpoint_at"])]

    first, last = window(head), window(tail)
    direction = tail["direction"]
    ref = histogram_area((r["hist"] for r in first), direction)
    current = histogram_area((r["hist"] for r in last), direction)
    ratio = area_ratio(ref, current)
    if ratio is not None and ratio >= 1:
        return None
    trend = move["type"] != "range"
    # A new center can also mark an unresolved expansion. It is right-side
    # completion evidence for a reversal only if the extreme held throughout
    # the witness and the structural endpoint actually supplied that extreme.
    if any((r["high"] > tail["high"] if direction == "up" else r["low"] < tail["low"]) for r in completion):
        return None
    extreme_held = bool(completion) and tail["end_price"] == tail["high" if direction == "up" else "low"]
    completed = (move["status"] == "confirmed" and tail["status"] == "confirmed"
                 and tail["endpoint_at"] == move["endpoint_at"] and extreme_held)
    event = _event("trend_divergence" if trend else "consolidation_divergence", move["structural_level"],
                   tail, [move, center, head, tail], completed and ratio is not None,
                   ["A06", "E35", "E36", "E37", "E38"],
                   "同级分解修订、末段失去新极值或同向 MACD 面积不再减弱")
    event.update(direction=direction, reference_id=head["id"], terminal_id=tail["id"], move_id=move["id"],
                 reference_area=ref, terminal_area=current, area_ratio=ratio,
                 measure="MACD_HIST_directional_area_[start,end)", center_ids=move["center_ids"])
    if ratio is None:
        event.update(status="unknown", reason="MACD 预热或区间覆盖不足，或参照段同向面积为零")
    indicator_rows = first + last
    event["evidence_ids"] = list(dict.fromkeys([*event["evidence_ids"], *(r["raw_id"] for r in indicator_rows)]))
    if indicator_rows:
        stamp = max(event["available_at"], max(r["available_at"] for r in indicator_rows))
        event.update(available_at=stamp, revision_available_at=stamp)
        if event["status"] == "confirmed":
            event["confirmed_at"] = stamp
    return event


def _second(first, tail, children, positions):
    # Only the first counter-leg following the first right-side reversal qualifies.
    i = positions[tail["id"]]
    if i + 2 >= len(children):
        return None
    reversal, pullback = children[i + 1:i + 3]
    if (not connected(tail, reversal) or not connected(reversal, pullback)
            or reversal["status"] != "confirmed" or pullback["status"] not in ("candidate", "confirmed")
            or reversal["direction"] == tail["direction"] or pullback["direction"] != tail["direction"]):
        return None
    buy = first["kind"] == "B1"
    # A03/A06 v1 applies the optional strict F13 filter, mirrored for S2.
    if (buy and pullback["low"] <= first["price"]) or (not buy and pullback["high"] >= first["price"]):
        return None
    return _event("B2" if buy else "S2", first["structural_level"], pullback, [first, reversal, pullback],
                  pullback["status"] == "confirmed", ["A06", "F13", "E39"],
                  "首次回调低点触及或跌破一买价" if buy else "首次回抽高点触及或升破一卖价")


def _nested_evidence(observations, by_id):
    """02 §4 interval nesting uses actual membership, never crosses unrelated branches."""
    by_anchor = {}
    for row in observations:
        row["nested_evidence"] = []
        if row["status"] in ("candidate", "confirmed"):
            by_anchor.setdefault(row["anchor_id"], []).append(row)

    def side(row):
        if row["kind"][0] in ("B", "S"):
            return row["kind"][0]
        return "B" if row["direction"] == "down" else "S"

    for higher in observations:
        if higher["structural_level"] < 2 or higher["status"] not in ("candidate", "confirmed"):
            continue
        terminal = by_id[higher["anchor_id"]]
        pending = [(terminal, [terminal["id"]])]
        while pending:
            owning_move, path = pending.pop()
            for child_id in owning_move.get("member_ids", []):
                child = by_id[child_id]
                lineage = [*path, child_id]
                pending.append((child, lineage))
                for lower in by_anchor.get(child_id, []):
                    if (lower["structural_level"] >= higher["structural_level"] or side(higher) != side(lower)
                            or known(lower) > known(higher)
                            or not terminal["start_at"] <= lower["endpoint_at"] <= terminal["endpoint_at"]
                            or not terminal["low"] <= lower["price"] <= terminal["high"]):
                        continue
                    higher["nested_evidence"].append({
                        key: lower[key] for key in ("id", "kind", "structural_level", "status", "endpoint_at",
                                                   "price", "confirmed_at", "revision_available_at")
                    } | {"ancestor_ids": lineage})
        higher["nested_evidence"].sort(key=lambda item: (item["structural_level"], item["endpoint_at"], item["id"]))


def evaluate_signals(segments, hierarchy_result, macd_rows):
    """Return structure-first candidates and confirmed observations as of the supplied snapshot."""
    divergences, signals = [], []
    centers = {r["id"]: r for r in hierarchy_result["centers"]}
    levels = {0: list(segments)}
    for move in hierarchy_result["moves"]:
        levels.setdefault(move["structural_level"], []).append(move)
    indices = {level: {r["id"]: i for i, r in enumerate(rows)} for level, rows in levels.items()}
    by_id = {r["id"]: r for rows in levels.values() for r in rows}
    macd_times = [r["ts"] for r in macd_rows]
    for center in centers.values():
        third = _third(center, by_id)
        if third:
            signals.append(third)
    for move in hierarchy_result["moves"]:
        level = move["structural_level"]
        members = [by_id[id_] for id_ in move["member_ids"]]
        positions = {r["id"]: i for i, r in enumerate(members)}
        # Use the current terminal center; an earlier departure in the middle
        # of a continuing trend is no longer a first-point candidate.
        center = centers[move["center_ids"][-1]]
        pair = _comparison(move, center, members, positions)
        if pair is None:
            continue
        head, tail = pair
        proof = [by_id[key] for key in move["completion_ids"]]
        event = _divergence(move, center, head, tail, macd_times, macd_rows, proof)
        if not event:
            continue
        divergences.append(event)
        if event["kind"] != "trend_divergence" or event["status"] == "unknown":
            continue
        buy = tail["direction"] == "down"
        first = _event("B1" if buy else "S1", level, tail, [event], event["status"] == "confirmed",
                       ["A06", "F12", "E38"], "同级趋势结束条件被撤销或背驰证据失效")
        signals.append(first)
        if first["status"] == "confirmed":
            second = _second(first, tail, levels[level - 1], indices[level - 1])
            if second:
                signals.append(second)
    _nested_evidence([*divergences, *signals], by_id)
    return {"divergences": divergences, "signals": signals}
