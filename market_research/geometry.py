"""Daily, point-in-time Chan geometry. All dates refer to closed input bars."""

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal

from .price_intervals import fractal_kind, included_bounds, initial_direction, interval_direction

RULE_VERSION = "chan-l0-strict/1"


@dataclass(frozen=True)
class PriceBar:
    date: str
    high: Decimal
    low: Decimal


def _relation(a_high, a_low, b_high, b_low):
    return {1: "up", -1: "down", 0: None}[interval_direction(a_low, a_high, b_low, b_high)]


def _record(kind, identity, direction, start, end, seen, confirmed, children):
    return {
        "kind": kind,
        "id": f"{kind}:{identity}",
        "level": 0,
        "direction": direction,
        "start": start,
        "end": end,
        "first_seen_at": seen,
        "confirmed_at": confirmed,
        "status": "confirmed" if confirmed else "forming",
        "children": children,
        "raw_start": start,
        "raw_end": end,
    }


def _merged(bars, issues):
    # A leading nested chain has no previous direction. Use the first observable
    # strictly moving adjacent raw pair and release buffered data only then.
    initial = initial_direction(bars)
    if initial is None:
        if bars:
            issues.append(
                {"code": "awaiting_initial_direction", "start": bars[0].date, "end": bars[-1].date}
            )
        return []

    i, direction = initial
    return _merge_tail([], bars, "up" if direction == 1 else "down", bars[i].date)


def _merge_tail(groups, bars, direction, initialized):
    for bar in bars:
        if groups:
            prev = groups[-1]
            movement = _relation(prev["high"], prev["low"], bar.high, bar.low)
            if movement is None:
                bounds = included_bounds(prev["low"], prev["high"], bar.low, bar.high,
                                         1 if direction == "up" else -1)
                for field, selected in zip(("low", "high"), bounds, strict=True):
                    if selected != prev[field]:
                        prev[field] = selected
                        prev[field + "_at"] = bar.date
                prev["end"] = prev["raw_end"] = bar.date
                prev["children"].append(bar.date)
                continue
            direction = movement
            prev.update(status="confirmed", confirmed_at=max(initialized, bar.date))
        group = _record(
            "merged",
            bar.date,
            direction,
            bar.date,
            bar.date,
            max(initialized, bar.date),
            None,
            [bar.date],
        )
        group.update(high=bar.high, low=bar.low, high_at=bar.date, low_at=bar.date)
        groups.append(group)
    return groups


def _fractals(groups):
    found = []
    for index, (left, mid, right) in enumerate(
        zip(groups, groups[1:], groups[2:], strict=False), 1
    ):
        kind = fractal_kind(left["low"], left["high"], mid["low"], mid["high"],
                            right["low"], right["high"])
        if kind is None:
            continue
        side = "high" if kind == "top" else "low"
        pivot = mid[side + "_at"]
        f = _record(
            "fractal",
            mid["start"],
            kind,
            pivot,
            pivot,
            right["first_seen_at"],
            right["confirmed_at"],
            [left["id"], mid["id"], right["id"]],
        )
        f.update(
            price=mid[side],
            high=mid["high"],
            low=mid["low"],
            raw_start=left["start"],
            raw_end=right["end"],
            center_index=index,
        )
        found.append(f)
    return found


def _legal_stroke(a, b, groups):
    top, bottom = (a, b) if a["direction"] == "top" else (b, a)
    start, end = a["center_index"], b["center_index"]
    if end - start < 4 or top["high"] <= bottom["high"]:
        return False
    # A too-close opposing fractal still constrains the interval's extreme.
    # Test geometry prices after inclusion treatment, keeping raw extrema for audit.
    return all(
        g["high"] <= top["high"] and g["low"] >= bottom["low"] for g in groups[start : end + 1]
    )


def _more_extreme(a, b):
    return b["price"] > a["price"] if a["direction"] == "top" else b["price"] < a["price"]


def _strokes(fractals, bars, dates, groups, issues):
    points, seen = [], []
    locked = {}
    chains = []
    chain_start = fractals[0]["start"] if fractals else None
    for f in fractals:
        if not points:
            points.append(f)
            seen.append(f["first_seen_at"])
        elif points[-1]["direction"] == f["direction"]:
            if _more_extreme(points[-1], f) and (
                len(points) == 1 or _legal_stroke(points[-2], f, groups)
            ):
                points[-1] = f
        elif _legal_stroke(points[-1], f, groups):
            points.append(f)
            seen.append(f["first_seen_at"])
            # Allow the two newest legs to be redrawn. Store the seal when it
            # is earned, even if a newer, still-forming leg retracts later.
            if len(points) >= 4 and f["confirmed_at"]:
                locked.setdefault(points[-3]["id"], f["confirmed_at"])
        elif len(points) >= 2 and _more_extreme(points[-2], f):
            # A narrow swing failed to form the reverse leg and undercut the
            # preceding bottom (or exceeded the preceding top). Extend that
            # older leg instead of keeping the stale pair as permanent anchors.
            if points[-2]["id"] not in locked and (
                len(points) == 2 or _legal_stroke(points[-3], f, groups)
            ):
                points.pop()
                seen.pop()
                points[-1] = f
            else:
                # Preserve every sealed stroke; no valid link across this
                # interval has been established under this rule version.
                last_seal = next((p for p in reversed(points) if p["id"] in locked), None)
                issues.append(
                    {
                        "code": "stroke_chain_break",
                        "observed_at": f["first_seen_at"],
                        "raw_start": last_seal["end"] if last_seal else chain_start,
                        "raw_end": f["start"],
                        "previous_chain_start": chain_start,
                        "new_chain_start": f["start"],
                        "evidence": [points[-2]["id"], points[-1]["id"], f["id"]],
                    }
                )
                chains.append(
                    _stroke_records(points, seen, locked, bars, dates, chain_start, closed=True)
                )
                chain_start = f["start"]
                points, seen, locked = [f], [f["first_seen_at"]], {}
    chains.append(_stroke_records(points, seen, locked, bars, dates, chain_start, closed=False))
    return chains, chain_start


def _stroke_records(points, seen, locked, bars, dates, chain_start, *, closed):
    strokes = []
    for i, (a, b) in enumerate(zip(points, points[1:], strict=False)):
        confirmed = locked.get(b["id"])
        if closed and not confirmed:
            continue
        direction = "up" if a["direction"] == "bottom" else "down"
        start, end = a["start"], b["end"]
        interval = bars[dates[start] : dates[end] + 1]
        s = _record(
            "stroke", start, direction, start, end, seen[i + 1], confirmed, [a["id"], b["id"]]
        )
        s.update(
            chain_start=chain_start,
            start_price=a["price"],
            end_price=b["price"],
            low=min(x.low for x in interval),
            high=max(x.high for x in interval),
        )
        strokes.append(s)
    return strokes


def _bounds(stroke):
    return sorted((stroke["start_price"], stroke["end_price"]))


def _seed(strokes):
    intervals = [_bounds(s) for s in strokes]
    return len(intervals) == 3 and max(x[0] for x in intervals) < min(x[1] for x in intervals)


def _first_break(strokes, pivot, gate, features, issues):
    """Lesson 71. The first stroke from the proposed pivot breaks the old leg.

    Follow actual stroke order so crossing the pivot before crossing the
    first stroke's end cannot be mistaken for a confirmed opposite segment.
    """
    first = strokes[pivot]
    downward = first["direction"] == "down"
    for i in range(pivot + 1, len(strokes)):
        price = strokes[i]["end_price"]
        invalid = price > first["start_price"] if downward else price < first["start_price"]
        if invalid:
            issues.append(
                {
                    "code": "first_break_retracted_requires_review",
                    "at": max(gate, strokes[i]["confirmed_at"]),
                    "evidence": [s["id"] for s in strokes[pivot - 2 : i + 1]],
                }
            )
            return None
        breaks_end = price < first["end_price"] if downward else price > first["end_price"]
        if i >= pivot + 2 and breaks_end:
            # The hypothesized reverse side is now established. Standardize
            # its same-side counter-stroke evidence with every source retained.
            same_side = strokes[pivot : i + 1 : 2]
            when = max(gate, strokes[i]["confirmed_at"])
            direction = first["direction"]
            normalized = None
            for s in same_side:
                low, high = _bounds(s)
                if normalized:
                    movement = _relation(normalized["high"], normalized["low"], high, low)
                    if movement is None:
                        extreme = min if direction == "down" else max
                        normalized.update(
                            high=extreme(normalized["high"], high),
                            low=extreme(normalized["low"], low),
                            end=s["end"],
                            raw_end=s["end"],
                        )
                        normalized["children"].append(s["id"])
                        continue
                    direction = movement
                identity = first["start"] + "/" + s["start"]
                normalized = _record(
                    "standard_feature",
                    identity,
                    first["direction"],
                    s["start"],
                    s["end"],
                    when,
                    when,
                    [s["id"]],
                )
                normalized.update(high=high, low=low, boundary=first["start"])
                features.append(normalized)
            return pivot, i, False
    issues.append(
        {
            "code": "awaiting_first_break_resolution",
            "at": strokes[-1]["confirmed_at"],
            "evidence": [s["id"] for s in strokes[pivot - 2 :]],
        }
    )
    return None


def _nested_gap_turn(strokes, pivot, direction, gate, features, issues, limit_price):
    """Normalize only the elements on the right of an existing gap hypothesis."""
    b = strokes[pivot]
    low, high = _bounds(b)
    extreme = max if direction == "up" else min
    element = _record(
        "standard_feature",
        "gap/" + b["start"],
        b["direction"],
        b["start"],
        b["end"],
        max(gate, strokes[pivot + 2]["confirmed_at"]),
        None,
        [b["id"]],
    )
    element.update(low=low, high=high, boundary=b["start"])
    features.append(element)
    for i in range(pivot + 2, len(strokes), 2):
        s = strokes[i]
        sl, sh = _bounds(s)
        escaped = sh > b["start_price"] if direction == "up" else sl < b["start_price"]
        if limit_price is not None:
            escaped |= sl < limit_price if direction == "up" else sh > limit_price
        if escaped:
            issues.append(
                {
                    "code": "nested_gap_hypothesis_retracted",
                    "at": max(gate, s["confirmed_at"]),
                    "evidence": [*element["children"], s["id"]],
                }
            )
            return None
        movement = _relation(element["high"], element["low"], sh, sl)
        if movement is not None:
            if movement != direction:
                element.update(status="confirmed", confirmed_at=max(gate, s["confirmed_at"]))
                return pivot, i, True
            break
        element.update(
            low=extreme(element["low"], sl),
            high=extreme(element["high"], sh),
            end=s["end"],
            raw_end=s["end"],
        )
        element["children"].append(s["id"])
    issues.append(
        {
            "code": "awaiting_standard_gap_fractal",
            "at": max(gate, s["confirmed_at"]),
            "evidence": [*element["children"], strokes[pivot - 2]["id"]],
        }
    )
    return None


def _feature_turn(strokes, start, features, issues, gate, *, limit_price=None):
    """Return pivot and evidence indices for the first unambiguous feature turn.

    Containment across a hypothetical break needs the priority rules from
    lessons 71/78/81. Stop at the first such ambiguity, also in the gap case.
    """
    segment = strokes[start]
    direction = segment["direction"]
    previous = []
    for i in range(start + 1, len(strokes), 2):
        s = strokes[i]
        low, high = _bounds(s)
        if limit_price is not None:
            exceeds = high > limit_price if direction == "down" else low < limit_price
            if exceeds:
                issues.append(
                    {
                        "code": "gap_candidate_invalidated",
                        "at": max(gate, s["confirmed_at"]),
                        "start": segment["start"],
                        "evidence": [segment["id"], s["id"]],
                    }
                )
                return None
        observed = max(gate, s["confirmed_at"])
        f = _record(
            "feature",
            segment["start"] + "/" + s["start"],
            s["direction"],
            s["start"],
            s["end"],
            observed,
            observed,
            [s["id"]],
        )
        f.update(high=high, low=low, segment_start=segment["start"])
        features.append(f)
        if previous:
            prev_low, prev_high = previous[-1]
            movement = _relation(prev_high, prev_low, high, low)
            if movement is None:
                # A strictly engulfing first stroke from a new extreme is
                # the explicit first-stroke break in lesson 71. A nested
                # third stroke can likewise be resolved if its predecessor
                # was a qualifying no-gap first break. Equality is deferred.
                if limit_price is None and high > prev_high and low < prev_low:
                    return _first_break(strokes, i, gate, features, issues)
                if len(previous) >= 2 and high < prev_high and low > prev_low:
                    a_low, a_high = previous[-2]
                    entry = _relation(a_high, a_low, prev_high, prev_low)
                    if entry == direction:
                        if prev_low > a_high or prev_high < a_low:
                            return _nested_gap_turn(
                                strokes, i - 2, direction, gate, features, issues, limit_price
                            )
                        if limit_price is None and prev_low < a_high and prev_high > a_low:
                            return _first_break(strokes, i - 2, gate, features, issues)
                issues.append(
                    {
                        "code": "feature_inclusion_requires_review",
                        "at": observed,
                        "start": segment["start"],
                        "evidence": [strokes[i - 2]["id"], s["id"]],
                    }
                )
                return None
            if len(previous) >= 2:
                first_low, first_high = previous[-2]
                incoming = _relation(first_high, first_low, prev_high, prev_low)
                if incoming == direction and movement != direction:
                    gap = first_high < prev_low or first_low > prev_high
                    return i - 2, i, gap
        previous.append((low, high))
    return None


def _segments(strokes, issues):
    segments, features = [], []
    stable = [s for s in strokes if s["status"] == "confirmed"]
    start = 0
    previous_confirmation = ""
    while start + 3 <= len(stable):
        seed = stable[start : start + 3]
        if not _seed(seed):
            if segments:
                issues.append(
                    {
                        "code": "unresolved_adjacent_segment_start",
                        "start": seed[0]["start"],
                        "evidence": [s["id"] for s in seed],
                    }
                )
                break
            start += 1
            continue
        first = seed[0]
        first_seen = max(previous_confirmation, seed[-1]["confirmed_at"])
        confirmed, evidence = None, []
        pivot = None
        issue_count = len(issues)
        turn = _feature_turn(stable, start, features, issues, first_seen)
        if turn:
            pivot, proof, gap = turn
            evidence.extend(s["id"] for s in stable[pivot - 2 : proof + 1])
            if gap:
                if _seed(stable[pivot : pivot + 3]):
                    reverse = _feature_turn(
                        stable,
                        pivot,
                        [],
                        issues,
                        max(first_seen, stable[proof]["confirmed_at"]),
                        limit_price=stable[pivot]["start_price"],
                    )
                    if reverse:
                        _, final_proof, _ = reverse
                        proof = max(final_proof, proof)
                        evidence.extend(s["id"] for s in stable[pivot + 1 : final_proof + 1 : 2])
                        confirmed = stable[proof]["confirmed_at"]
                if not confirmed:
                    issues.append(
                        {
                            "code": "unconfirmed_gap_boundary",
                            "start": stable[pivot]["start"],
                            "evidence": list(evidence),
                        }
                    )
                    if any(q["code"] == "gap_candidate_invalidated" for q in issues[issue_count:]):
                        pivot = None
            else:
                confirmed = stable[proof]["confirmed_at"]
        # A forming segment ends at its latest same-direction stroke. If there
        # is already a provisional turn, show that boundary for inspection.
        last = pivot - 1 if pivot is not None else start + 2 * ((len(stable) - 1 - start) // 2)
        blocked_at = next(
            (
                q["at"]
                for q in issues[issue_count:]
                if q["code"]
                in {
                    "gap_candidate_invalidated",
                    "first_break_retracted_requires_review",
                    "nested_gap_hypothesis_retracted",
                    "feature_inclusion_requires_review",
                }
            ),
            None,
        )
        if blocked_at:
            last = max(
                j for j in range(start, last + 1, 2) if stable[j]["confirmed_at"] <= blocked_at
            )
        children = stable[start : last + 1]
        final = children[-1]
        if confirmed:
            confirmed = max(first_seen, confirmed)
        line = _record(
            "segment",
            first["start"],
            first["direction"],
            first["start"],
            final["end"],
            first_seen,
            confirmed,
            [s["id"] for s in children],
        )
        line.update(
            start_price=first["start_price"],
            end_price=final["end_price"],
            high=max(s["high"] for s in children),
            low=min(s["low"] for s in children),
            evidence=evidence,
        )
        if blocked_at:
            line.update(status="unresolved", blocked_at=blocked_at)
        segments.append(line)
        if not confirmed:
            break
        previous_confirmation = confirmed
        start = pivot
    return segments, features


def analyze_geometry(bars: Sequence[PriceBar]) -> dict:
    """Compute one immutable daily input prefix."""
    for bar in bars:
        if date.fromisoformat(bar.date).isoformat() != bar.date:
            raise ValueError("expected unique ascending ISO session dates")
    return _geometry(bars)


def analyze_minute_geometry(bars: Sequence[PriceBar], *, previous_bars=(), previous_groups=()) -> dict:
    """Reuse settled inclusion groups before a changed suffix of one contiguous minute run."""
    for bar in bars:
        end = datetime.fromisoformat(bar.date)
        if end.utcoffset() is None or end.utcoffset().total_seconds() != 0 or not bar.date.endswith("Z"):
            raise ValueError("expected a UTC minute endpoint")
        if end.second or end.microsecond:
            raise ValueError("expected a closed minute endpoint")
    common = 0
    for old, new in zip(previous_bars, bars):
        if old != new:
            break
        common += 1
    groups = []
    if common and previous_groups and previous_groups[0]["first_seen_at"] <= bars[common - 1].date:
        # A historical correction can change the first observable direction inside the seed.
        # Beyond it only fully unchanged groups and the direction they established can be reused.
        end = bars[common - 1].date
        for group in previous_groups:
            if group["end"] > end:
                break
            groups.append({**group, "children": list(group["children"]),
                           "high": Decimal(group["high"]), "low": Decimal(group["low"])})
    return _geometry(bars, groups)


def _geometry(bars, groups=None):
    dates = {}
    for i, bar in enumerate(bars):
        if i and bars[i - 1].date >= bar.date:
            raise ValueError("expected unique ascending closed bars")
        if not (bar.high.is_finite() and bar.low.is_finite() and bar.high >= bar.low > 0):
            raise ValueError(f"invalid price range on {bar.date}")
        dates[bar.date] = i
    issues = []
    if groups:
        last = groups[-1]
        last.update(status="forming", confirmed_at=None)
        groups = _merge_tail(groups, bars[dates[last["end"]] + 1:], last["direction"], groups[0]["first_seen_at"])
    else:
        groups = _merged(bars, issues)
    fractals = _fractals(groups)
    chains, active_chain = _strokes(fractals, bars, dates, groups, issues)
    segments, features, strokes = [], [], []
    for chain in chains:
        if not chain:
            continue
        strokes.extend(chain)
        lines, seq = _segments(chain, issues)
        for line in lines:
            line["chain_start"] = chain[0]["chain_start"]
            if line["chain_start"] != active_chain and line["status"] == "forming":
                line["status"] = "unresolved"
        segments.extend(lines)
        features.extend(seq)
    layers = {
        "merged": groups,
        "fractals": fractals,
        "strokes": strokes,
        "segments": segments,
        "features": features,
    }
    for items in layers.values():
        for item in items:
            for field in ("price", "low", "high", "start_price", "end_price"):
                if field in item:
                    item[field] = format(item[field], "f")
    return dict(**layers, issues=issues, active_chain_start=active_chain)
