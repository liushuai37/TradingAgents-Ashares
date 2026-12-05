"""Compare what the two runs draw on their common dates, independently of input evidence IDs."""
from collections import defaultdict
from decimal import Decimal

_GROUPS = {"fractals", "strokes", "segments", "centers", "moves", "divergences", "signals"}
_NUMERIC_BASIS = {"zd", "zg", "dd", "gg", "area_ratio", "reference_area", "terminal_area"}
_FIELDS = ("start", "end", "points", "status", "availableAt", "confirmedAt", "revisionAvailableAt", "basis")


def _summary(layer):
    points = layer["points"]
    basis = dict(layer.get("basis", {}))
    for key in _NUMERIC_BASIS.intersection(basis):
        basis[key] = format(Decimal(basis[key]).normalize(), "f")
    return {"start": points[0]["date"], "end": layer["endpointAt"], "price": points[-1]["price"],
            "points": points, "status": layer["status"], "level": layer["level"],
            "availableAt": layer["availableAt"], "confirmedAt": layer["confirmedAt"],
            "revisionAvailableAt": layer["revisionAvailableAt"], "basis": basis}


def match_unique(left, right, key):
    """Take only one-to-one correspondences. Ambiguous structures stay unpaired."""
    def index(rows):
        keys = defaultdict(list)
        for i, layer in rows.items():
            keys[key(layer)].append(i)
        return keys

    a, b = index(left), index(right)
    for identity, entries in a.items():
        matches = b.get(identity, [])
        if len(entries) == len(matches) == 1:
            yield left.pop(entries[0]), right.pop(matches[0])


def structure_diff(baseline_layers, comparison_layers, overlap_start):
    def visible(layers):
        return {i: row for i, row in enumerate(layers) if row["group"] in _GROUPS and row["points"]
                and row["endpointAt"] >= overlap_start}

    left, right = visible(baseline_layers), visible(comparison_layers)
    counts = dict(added=0, removed=0, changed=0, unchanged=0)
    items = []

    def record(before, after, change, fields):
        layer = before or after
        counts[change] += 1
        items.append({"group": layer["group"], "label": layer["label"], "change": change,
                      "before": _summary(before) if before else None,
                      "after": _summary(after) if after else None, "fields": fields})

    # With different snapshots identical structures may have different source IDs.
    # A common start or end still identifies a re-drawn stroke/segment when unique.
    for key in (lambda r: (r["points"][0]["date"], r["endpointAt"]), lambda r: r["id"],
                lambda r: r["points"][0]["date"], lambda r: r["endpointAt"]):
        for before, after in match_unique(left, right, lambda r, key=key: (r["group"], r["level"], r["label"], key(r))):
            old, new = _summary(before), _summary(after)
            fields = [field for field in _FIELDS if old[field] != new[field]]
            if fields:
                record(before, after, "changed", fields)
            else:
                counts["unchanged"] += 1
    for before in left.values():
        record(before, None, "removed", [])
    for after in right.values():
        record(None, after, "added", [])
    items.sort(key=lambda change: ((change["after"] or change["before"])["end"], change["group"]))
    return {"counts": counts, "items": items}
