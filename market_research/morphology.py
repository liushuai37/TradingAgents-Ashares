"""Price structure on a single instrument, sampling period and data vintage."""

from decimal import Decimal
from itertools import groupby, pairwise, takewhile

from .price_intervals import three_way_overlap

RULE_VERSION = "chan-centers-v2"
STROKE_STRUCTURE_VERSION = "chan-stroke-centers/1"
BROKEN_STATUSES = {"invalidated", "revised", "interrupted", "unresolved"}


def _bounds(component):
    return Decimal(component["low"]), Decimal(component["high"])


def _eligible(components, expected_kind, child_level):
    """Accept a contiguous confirmed prefix. Never bridge an unresolved child."""
    used = set()
    ready = []
    for child in components:
        if child["level"] != child_level or child["kind"] != expected_kind:
            raise ValueError("center components must belong to the immediate lower level")
        if child["status"] == "forming" or child["status"] in BROKEN_STATUSES:
            break
        if child["status"] != "confirmed" or not child["confirmed_at"]:
            raise ValueError("confirmed components require confirmation evidence")
        if (child["id"] in used or child["start"] >= child["end"]
                or child["confirmed_at"] < child["end"]):
            raise ValueError("invalid component identity or chronology")
        low, high = _bounds(child)
        start, end = Decimal(child["start_price"]), Decimal(child["end_price"])
        if (not all(x.is_finite() for x in (low, high, start, end))
                or not low <= min(start, end) <= max(start, end) <= high
                or start == end or child["direction"] != ("up" if end > start else "down")):
            raise ValueError("invalid component range or direction")
        if expected_kind == "move" and (child.get("classification") not in {"range", "up", "down"}
                          or not child.get("center_ids") or not child.get("boundary_evidence")
                          or not child.get("decomposition_id")):
            raise ValueError("higher levels require a classified move and its decomposition evidence")
        if ready:
            last = ready[-1]
            if (last["end"] != child["start"] or Decimal(last["end_price"]) != start
                    or last["direction"] == child["direction"]
                    or last.get("decomposition_id") != child.get("decomposition_id")):
                raise ValueError("discontinuous or incompatible lower-level decomposition")
        ready.append(child)
        used.add(child["id"])
    return ready


def _seed(triple, level):
    first, _, last = triple
    first_bounds, middle_bounds, last_bounds = map(_bounds, triple)
    core = three_way_overlap(first_bounds, middle_bounds, last_bounds, allow_point=False)
    if core is None:
        return None
    zd, zg = core
    known_at = max(item["confirmed_at"] for item in triple)
    return {
        "id": f"center:L{level}:{first['id']}", "kind": "center", "level": level,
        "status": "confirmed", "lifecycle": "open", "direction": first["direction"],
        "start": first["start"], "end": last["end"], "raw_start": first["raw_start"],
        "raw_end": last["raw_end"], "confirmed_at": known_at, "first_seen_at": known_at,
        "updated_at": known_at, "closed_at": None, "closure_evidence": [],
        "zd": str(zd), "zg": str(zg), "dd": str(min(first_bounds[0], last_bounds[0])),
        "gg": str(max(first_bounds[1], last_bounds[1])), "children": [item["id"] for item in triple],
        "z_children": [first["id"], last["id"]],
    }


def _centers(ready, level):
    centers = []
    start = 0
    while start + 2 < len(ready):
        center = _seed(ready[start:start + 3], level)
        if center is None:
            start += 1
            continue
        centers.append(center)
        # The next Z leg has the same direction as the seed's first and third legs.
        next_z = start + 4
        while next_z < len(ready):
            connector, z_leg = ready[next_z - 1:next_z + 1]
            low, high = _bounds(z_leg)
            available = max(center["updated_at"], connector["confirmed_at"], z_leg["confirmed_at"])
            if low > Decimal(center["zg"]) or high < Decimal(center["zd"]):
                center.update(lifecycle="closed", closed_at=available,
                              closure_evidence=[connector["id"], z_leg["id"]])
                break
            center["children"].extend([connector["id"], z_leg["id"]])
            center["z_children"].append(z_leg["id"])
            center.update(dd=str(min(Decimal(center["dd"]), low)),
                          gg=str(max(Decimal(center["gg"]), high)),
                          end=z_leg["end"], raw_end=z_leg["raw_end"], updated_at=available)
            next_z += 2
        # A separation is evidence to search for a new core. The outgoing
        # connector spans the old and new area and cannot be its founding Z.
        start = next_z
    return centers


def _relation(left, right):
    if Decimal(right["dd"]) > Decimal(left["gg"]):
        relation, direction = "newborn", "up"
    elif Decimal(right["gg"]) < Decimal(left["dd"]):
        relation, direction = "newborn", "down"
    elif Decimal(right["zd"]) > Decimal(left["zg"]):
        relation, direction = "expansion", "up"
    elif Decimal(right["zg"]) < Decimal(left["zd"]):
        relation, direction = "expansion", "down"
    else:
        relation, direction = "review_core_overlap", None
    return {
        "id": f"relation:{left['id']}:{right['id']}", "kind": "relation",
        "level": right["level"], "relation": relation, "direction": direction,
        "children": [left["id"], right["id"]],
        "observed_at": max(left["closed_at"], right["updated_at"]),
    }


def _current_move(centers, relations):
    """Describe only the observed tail; do not assert completed move boundaries."""
    if not centers:
        return []
    classification, direction = "range", None
    evidence = centers[-1:]
    if relations:
        last = relations[-1]
        if last["relation"] == "newborn":
            direction = classification = last["direction"]
            first = len(centers) - 2
            while first and (relations[first - 1]["relation"], relations[first - 1]["direction"]) == (
                    "newborn", direction):
                first -= 1
            evidence = centers[first:]
        else:
            evidence = centers[-2:]
            classification = "undetermined"
    first, last = evidence[0], evidence[-1]
    return [{
        "id": f"move-candidate:{first['id']}", "level": first["level"], "kind": "move",
        "classification": classification, "direction": direction, "status": "forming",
        "start": first["start"], "end": last["end"], "raw_start": first["raw_start"],
        "raw_end": last["raw_end"], "first_seen_at": None,
        "observed_at": max(c["updated_at"] for c in evidence), "confirmed_at": None,
        "children": [c["id"] for c in evidence],
    }]


def _analyze_components(components, level, component_kind):
    ready = _eligible(components, component_kind, max(0, level - 1))
    centers = _centers(ready, level)
    relations = [_relation(a, b) for a, b in pairwise(centers)]
    return {
        "centers": centers, "moves": _current_move(centers, relations),
        "relations": relations, "max_level": level if centers else max(0, level - 1),
        "stop_reason": ("move_completion_unverified" if centers else "no_eligible_center"),
    }


def analyze_level(components, *, level):
    """Compute one level from an ordered, point-in-time lower-level decomposition."""
    if level < 1:
        raise ValueError("center level must be positive")
    result = _analyze_components(components, level, "segment" if level == 1 else "move")
    return {**result, "rule_version": RULE_VERSION}


def _analyze_chains(components, active_chain_start, *, component_kind, level):
    groups = [(key, list(rows)) for key, rows in groupby(components, key=lambda item: item.get("chain_start"))]
    if active_chain_start is None and groups:
        active_chain_start = groups[-1][0]
    # A recent break may have no confirmed components yet. It is still the active chain.
    if not groups or groups[-1][0] != active_chain_start:
        groups.append((active_chain_start, []))
    if len(groups) > 1 and any(a is None or b is None or a >= b for (a, _), (b, _) in pairwise(groups)):
        raise ValueError("expected strictly ordered, distinct chain starts")
    result = {
        "centers": [], "moves": [], "relations": [], "chains": [], "max_level": 0,
        "rule_version": STROKE_STRUCTURE_VERSION if component_kind == "stroke" else RULE_VERSION,
        "active_chain_start": active_chain_start,
    }
    for chain, rows in groups:
        local = _analyze_components(rows, level, component_kind)
        active = chain == active_chain_start
        unresolved = any(row["status"] in BROKEN_STATUSES for row in rows)
        interrupted = not active or unresolved
        stop_reason = f"unresolved_{component_kind}_boundary" if unresolved else local["stop_reason"]
        for center in local["centers"]:
            if interrupted and center["lifecycle"] == "open":
                center["lifecycle"] = "interrupted"
        for move in local["moves"]:
            if interrupted:
                move["status"] = "interrupted"
        for layer in ("centers", "moves", "relations"):
            for record in local[layer]:
                record["chain_start"] = chain
            result[layer].extend(local[layer])
        confirmed = list(takewhile(lambda row: row["status"] == "confirmed", rows))
        result["chains"].append({
            "start": chain, "active": active, "max_level": local["max_level"],
            "coverage_end": rows[-1]["end"] if rows else None,
            "confirmed_end": confirmed[-1]["end"] if confirmed else None,
            "stop_reason": stop_reason if active else "chain_interrupted",
        })
        result["max_level"] = max(result["max_level"], local["max_level"])
        if active:
            result.update(active_max_level=local["max_level"], stop_reason=stop_reason)
    return result


def analyze_morphology(segments, *, active_chain_start=None):
    """Compute independently for each contiguous L0 chain, preserving historical evidence."""
    return _analyze_chains(segments, active_chain_start, component_kind="segment", level=1)


def analyze_stroke_structure(strokes, *, active_chain_start=None):
    """Observe L0 stroke overlaps without inserting them in the recursive segment hierarchy."""
    result = _analyze_chains(strokes, active_chain_start, component_kind="stroke", level=0)
    result["basis"] = "stroke"
    for layer in ("centers", "moves", "relations"):
        for record in result[layer]:
            record["basis"] = "stroke"
    return result
