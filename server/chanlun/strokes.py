"""A03/F09. Build connected strokes from closed fractals (Library 04, 05 E16–E20)."""

RULE = "A03-F09-v1"


def _ids(*groups):
    return list(dict.fromkeys(item for group in groups for item in group))


def _stroke(start, end):
    up = start["kind"] == "bottom"
    when = max(start["confirmed_at"], end["confirmed_at"])
    return {
        "id": f"bi:{start['id']}", "direction": "up" if up else "down",
        "start_fx": start["id"], "end_fx": end["id"],
        "start_at": start["endpoint_at"], "end_at": end["endpoint_at"], "endpoint_at": end["endpoint_at"],
        "start_price": start["price"], "end_price": end["price"],
        "low": min(start["price"], end["price"]), "high": max(start["price"], end["price"]),
        "status": "candidate", "available_at": when, "confirmed_at": None,
        "revision_available_at": when, "revision": 1, "quality": "engineering",
        "parent_ids": [start["id"], end["id"]], "rule_ids": ["A03", "F09"],
        "evidence_ids": _ids(start["evidence_ids"], end["evidence_ids"]), "rule_version": RULE,
    }


def _event(stroke, reason):
    # Keep the observed endpoint of every version; revisions never mutate earlier events.
    return {**stroke, "object_id": stroke["id"], "reason": reason,
            "id": f"{stroke['id']}:r{stroke['revision']}"}


def build_strokes(fractals):
    """Only a qualifying counter-stroke fixes the tail. Equal extrema prefer the later fractal (E19)."""
    out, events = [], []
    anchor = start = None
    for point in fractals:
        if point["status"] != "confirmed":
            continue
        if anchor is None:
            anchor = point
            continue
        if point["kind"] == anchor["kind"]:
            more_extreme = (point["price"] >= anchor["price"] if point["kind"] == "top"
                            else point["price"] <= anchor["price"])
            if more_extreme:
                if out:
                    old = out[-1]
                    new = _stroke(start, point)
                    new.update(available_at=old["available_at"], revision=old["revision"] + 1)
                    out[-1] = new
                    events.append(_event(new, "replace_tail_endpoint"))
                anchor = point
            continue
        # An intervening opposite fractal rejected here cannot become more distant
        # when the anchor advances. A later qualifying opposite fractal is considered independently.
        if point["center_index"] - anchor["center_index"] < 4 or point["endpoint_at"] <= anchor["endpoint_at"]:
            continue
        if ((anchor["kind"] == "bottom" and point["price"] <= anchor["price"])
                or (anchor["kind"] == "top" and point["price"] >= anchor["price"])):
            continue
        if out:
            old = out[-1]
            fixed = {**old, "status": "confirmed", "confirmed_at": point["confirmed_at"],
                     "revision_available_at": point["confirmed_at"], "revision": old["revision"] + 1,
                     "confirmation_fx": point["id"],
                     "parent_ids": _ids(old["parent_ids"], [point["id"]]),
                     "evidence_ids": _ids(old["evidence_ids"], point["evidence_ids"])}
            out[-1] = fixed
            events.append(_event(fixed, "qualifying_counter_stroke"))
        start, anchor = anchor, point
        out.append(_stroke(start, anchor))
        events.append(_event(out[-1], "qualifying_fractals"))
    return out, events
