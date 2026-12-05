"""A04 feature sequences. Library 05 requires adjudicated examples before strict certification."""
from dataclasses import dataclass

from market_research.price_intervals import three_way_overlap

from .geometry import PriceInterval

RULE = "A04-feature-v1-experimental"


@dataclass
class _Element:
    interval: PriceInterval
    high_index: int
    low_index: int
    members: list[int]


class _Features:
    """Opposing strokes, normalized in one segment hypothesis with explicit ownership."""

    def __init__(self, up):
        self.up = up
        self.direction = 1 if up else -1
        self.items = []

    def push(self, index, stroke):
        if (stroke["direction"] == "up") == self.up:
            return None
        incoming = PriceInterval(stroke["low"], stroke["high"])
        if self.items:
            last = self.items[-1]
            step = last.interval.direction_to(incoming)
            if not step:
                bounds = last.interval.merge_contained(incoming, self.direction)
                if bounds.high != last.interval.high:
                    last.high_index = index
                if bounds.low != last.interval.low:
                    last.low_index = index
                last.interval = bounds
                last.members.append(index)
            else:
                self.direction = step
                self.items.append(_Element(incoming, index, index, [index]))
        else:
            self.items.append(_Element(incoming, index, index, [index]))
        if len(self.items) < 3:
            return None
        left, middle, right = self.items[-3:]
        a, b, c = left.interval, middle.interval, right.interval
        if self.up:
            if not (b.high > max(a.high, c.high) and b.low > max(a.low, c.low)):
                return None
            cut = middle.high_index
        else:
            if not (b.high < min(a.high, c.high) and b.low < min(a.low, c.low)):
                return None
            cut = middle.low_index
        return {
            "cut": cut, "case": 2 if a.has_gap(b) else 1,
            "features": [element.members.copy() for element in (left, middle, right)],
        }


def _seed(strokes, start):
    triple = strokes[start:start + 3]
    return len(triple) == 3 and three_way_overlap(
        *((s["low"], s["high"]) for s in triple), allow_point=True
    ) is not None


def _record(strokes, start, last_owned, seen, available, boundary, status, reason, reverse=None):
    members = strokes[start:last_owned + 1]
    head, tail = members[0], members[-1]
    when = max(available, strokes[seen]["confirmed_at"])
    case = boundary["case"] if boundary else None
    member_ids = [s["id"] for s in members]
    primary_ids = [[strokes[j]["id"] for j in group] for group in boundary["features"]] if boundary else []
    reverse_ids = [[strokes[j]["id"] for j in group] for group in reverse["features"]] if reverse else []
    reverse_seed = [s["id"] for s in strokes[boundary["cut"]:boundary["cut"] + 3]] if boundary else []
    witnesses = [*reverse_seed, *(i for group in (*primary_ids, *reverse_ids) for i in group)]
    if status == "revoked":
        witnesses.append(strokes[seen]["id"])
    return {
        "id": f"seg:{head['id']}", "direction": head["direction"],
        "start_at": head["start_at"], "start_price": head["start_price"],
        "end_at": tail["end_at"], "endpoint_at": tail["end_at"], "end_price": tail["end_price"],
        "low": min(s["low"] for s in members), "high": max(s["high"] for s in members),
        "stroke_ids": member_ids, "parent_ids": list(dict.fromkeys([*member_ids, *witnesses])),
        "feature_ids": primary_ids, "reverse_feature_ids": reverse_ids, "reverse_seed_ids": reverse_seed,
        "boundary_case": case, "status": status, "reason": reason, "quality": "experimental",
        "rule_ids": ["A04", "F10", *(["F06"] if boundary else [])], "rule_version": RULE,
        "available_at": available, "confirmed_at": when if status == "confirmed" else None,
        "revision_available_at": when, "revision": seen - start + 1,
        "evidence_ids": list(dict.fromkeys(e for s in strokes[start:seen + 1] for e in s["evidence_ids"])),
    }


def _event(record):
    return {**record, "object_id": record["id"],
            "id": f"{record['id']}:r{record['revision']}:{record['reason']}"}


def _trace(strokes, start, earliest, events):
    up = strokes[start]["direction"] == "up"
    features = _Features(up)
    available = strokes[start + 2]["confirmed_at"]
    if earliest is not None:
        available = max(earliest, available)
    pending = reverse = None
    rejected = set()
    for i in range(start + 1, len(strokes)):
        boundary = features.push(i, strokes[i])
        if i == start + 2:
            events.append(_event(_record(strokes, start, i, i, available, None, "candidate", "three_overlap")))
        if pending:
            cut = pending["cut"]
            price = strokes[cut]["start_price"]
            broken = strokes[i]["high"] > price if up else strokes[i]["low"] < price
            if broken:
                events.append(_event(_record(strokes, start, cut - 1, i, available, pending,
                                             "revoked", "boundary_breached")))
                rejected.add(cut)
                pending = reverse = None
            else:
                opposite = reverse.push(i, strokes[i])
                if opposite:
                    row = _record(strokes, start, cut - 1, i, available, pending,
                                  "confirmed", "reverse_fractal", opposite)
                    events.append(_event(row))
                    return row, cut
        if pending or not boundary:
            continue
        cut = boundary["cut"]
        # The boundary stroke starts the opposite segment. Both segments must
        # have a legal beginning; evidence beyond the cut belongs to the witness only.
        if cut in rejected or cut - start < 3 or i - cut < 2 or not _seed(strokes, cut):
            continue
        if boundary["case"] == 1:
            row = _record(strokes, start, cut - 1, i, available, boundary, "confirmed", "overlap_fractal")
            events.append(_event(row))
            return row, cut
        # With a gap the first feature fractal alone never confirms the end.
        # Replay the alternate hypothesis up to the current observation only.
        reverse = _Features(not up)
        opposite = None
        price = strokes[cut]["start_price"]
        for j in range(cut, i + 1):
            breached = strokes[j]["high"] > price if up else strokes[j]["low"] < price
            if breached:
                rejected.add(cut)
                break
            opposite = reverse.push(j, strokes[j]) or opposite
        if cut in rejected:
            continue
        if opposite:
            row = _record(strokes, start, cut - 1, i, available, boundary,
                          "confirmed", "reverse_fractal", opposite)
            events.append(_event(row))
            return row, cut
        pending = boundary
        events.append(_event(_record(strokes, start, cut - 1, i, available, pending,
                                     "candidate", "await_reverse_fractal")))
    last = len(strokes) - 1
    last_owned = pending["cut"] - 1 if pending else last - (last - start) % 2
    return _record(strokes, start, last_owned, last, available, pending, "candidate",
                   "await_reverse_fractal" if pending else "extending"), None


def build_segments(strokes):
    """Partition the connected, confirmed strokes; the unclosed final segment remains provisional."""
    closed = []
    for stroke in strokes:
        if stroke["status"] != "confirmed":
            break
        if closed:
            previous = closed[-1]
            if (previous["direction"] == stroke["direction"] or previous["end_at"] != stroke["start_at"]
                    or previous["end_price"] != stroke["start_price"]):
                raise ValueError("构造线段需要方向交替、时间和价格首尾相接的已确认笔。")
        closed.append(stroke)
    rows, events = [], []
    start, earliest = 0, None
    while start + 2 < len(closed):
        if not _seed(closed, start):
            start += 1
            continue
        first_event = len(events)
        row, cut = _trace(closed, start, earliest, events)
        if rows:
            predecessor = rows[-1]
            for record in [row, *events[first_event:]]:
                record["previous_segment_id"] = predecessor["id"]
                record["parent_ids"] = [*record["parent_ids"], predecessor["id"]]
                # A gap case can recognize the new segment after several of its
                # strokes already exist. Keep the evidence that made it observable.
                if record["revision_available_at"] == earliest:
                    record["evidence_ids"] = list(dict.fromkeys([
                        *predecessor["evidence_ids"], *record["evidence_ids"],
                    ]))
        rows.append(row)
        if cut is None:
            break
        start, earliest = cut, row["confirmed_at"]
    return rows, events
