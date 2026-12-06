"""A07 reference replay: advance by publication time, then diff point-in-time snapshots."""
from itertools import groupby

from .engine import analyze

ENTITY_GROUPS = ("merged_bars", "fractals", "strokes", "segments", "centers", "relations", "moves", "divergences", "signals")


def changes(previous, current):
    for group in (*ENTITY_GROUPS, "stroke_centers", "stroke_moves"):
        before = {row["id"]: row for row in (previous or {}).get(group, [])}
        after = {row["id"]: row for row in current.get(group, [])}
        for key in dict.fromkeys((*before, *after)):
            old, new = before.get(key), after.get(key)
            if old == new:
                continue
            if new is None:
                action = "revoked"
            elif old is None:
                action = "added"
            elif new["status"] == "confirmed" and old["status"] != "confirmed":
                action = "confirmed"
            else:
                action = "revised"
            row = new or old
            yield {"group": group, "id": key, "action": action, "observed_at": current["as_of"],
                   "previous_status": old["status"] if old else None,
                   "status": new["status"] if new else "revoked", "endpoint_at": row["endpoint_at"],
                   "confirmed_at": row.get("confirmed_at"), "rule_ids": row.get("rule_ids", []),
                   "evidence_ids": row.get("evidence_ids", [])}


def replay_frames(bars, *, as_of, **context):
    """Each frame consists solely of records available at that instant, including late arrivals."""
    arrivals = sorted((bar for bar in bars if bar.available_at <= as_of), key=lambda b: b.available_at)
    visible = []
    previous = None
    for observed_at, group in groupby(arrivals, key=lambda b: b.available_at):
        visible.extend(group)
        current = analyze(visible, as_of=observed_at, **context)
        yield current, list(changes(previous, current))
        previous = current
