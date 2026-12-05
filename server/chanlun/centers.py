"""A05 operational decomposition. Levels count completed structures, not bar periods.

The oldest eligible triple seeds a single center. The first completed departure
and successful first retest close it. A retest can start the next seed; the
departure is its connector. Adjacent centers are grouped while their outer
ranges separate in one direction. A change of relation partitions this
engineering decomposition; touching outer ranges additionally retain an
expansion hypothesis. Neither the partition nor segment seeds are strict gold.
"""

from market_research.price_intervals import three_way_overlap

LEGACY_RULE = "A05-segment-seed-decomposition-v1"
RULE = "A05-segment-seed-decomposition-v2"


def known(row):
    """Earliest time all evidence for this revision is available."""
    return max(t for t in (row["available_at"], row.get("confirmed_at"),
                           row.get("revision_available_at")) if t is not None)


def sources(rows):
    return list(dict.fromkeys(source for row in rows for source in row["evidence_ids"]))


def connected(left, right):
    return left["endpoint_at"] == right["start_at"] and left["end_price"] == right["start_price"]


def _record(kind, level, rows, rules):
    first, last = rows[0], rows[-1]
    available = max(known(row) for row in rows)
    return {
        "id": f"{kind}:{level}:{first['id']}", "kind": kind, "structural_level": level,
        "quality": "experimental", "status": "confirmed",
        "start_at": first["start_at"], "endpoint_at": last["endpoint_at"],
        "available_at": available, "confirmed_at": available, "revision_available_at": available,
        "evidence_ids": sources(rows), "parent_ids": [r["id"] for r in rows],
        "revision": 1, "rule_ids": rules,
    }


def _leaves(row, zd, zg):
    if row["direction"] == "up" and row["end_price"] > zg:
        return "up"
    if row["direction"] == "down" and row["end_price"] < zd:
        return "down"
    return None


def holds_boundary(row, direction, center):
    return row["low"] >= center["zg"] if direction == "up" else row["high"] <= center["zd"]


def _centers(run, level):
    centers = []
    pos = 0
    while pos + 2 < len(run):
        seed = run[pos:pos + 3]
        if not all(r["status"] == "confirmed" for r in seed):
            break
        core = three_way_overlap(*((r["low"], r["high"]) for r in seed), allow_point=True)
        if core is None:
            pos += 1
            continue
        zd, zg = core
        center = _record("center", level, seed, ["A05", "E28", "E29", "E30", "E32"])
        center.update(zd=zd, zg=zg, zero_width=zd == zg, seed_ids=center["parent_ids"][:],
                      seed_type="segment_seed" if level == 1 else "completed_move_seed",
                      phase="active", departure_id=None, retest_id=None, closed_at=None)
        start = pos
        pos += 3
        next_seed = len(run)
        while pos < len(run):
            child = run[pos]
            direction = _leaves(child, zd, zg)
            if direction:
                retest = run[pos + 1] if pos + 1 < len(run) else None
                if retest is None or child["status"] != "confirmed":
                    center.update(phase="await_retest", departure_id=child["id"])
                    break
                if retest["direction"] != direction and holds_boundary(retest, direction, center):
                    closed = retest["status"] == "confirmed"
                    center.update(phase="closed" if closed else "await_retest",
                                  departure_id=child["id"], retest_id=retest["id"],
                                  closed_at=known(retest) if closed else None)
                    next_seed = pos + 1 if closed else len(run)
                    break
                if retest["status"] != "confirmed":
                    center.update(phase="await_retest", departure_id=child["id"], retest_id=retest["id"])
                    break
            if child["status"] != "confirmed":
                break
            if child["low"] > zg or child["high"] < zd:
                # A separated child without a qualified retest cannot extend the core.
                center.update(phase="unresolved_departure", unresolved_child_id=child["id"])
                next_seed = pos
                break
            pos += 1
        members = run[start:pos]
        center.update(member_ids=[r["id"] for r in members],
                      dd=min(r["low"] for r in members), gg=max(r["high"] for r in members),
                      endpoint_at=members[-1]["endpoint_at"])
        proof = list(members)
        if center["departure_id"]:
            proof.append(run[pos])
        if center["retest_id"]:
            proof.append(run[pos + 1])
        if center["phase"] == "unresolved_departure":
            proof.append(run[pos])
        center.update(parent_ids=[r["id"] for r in proof], evidence_ids=sources(proof),
                      revision=sum(r.get("revision", 1) for r in proof) + int(center["phase"] == "closed"),
                      revision_available_at=max(map(known, proof)))
        if center["closed_at"] is not None:
            center["closed_at"] = center["revision_available_at"]
        centers.append(center)
        pos = next_seed
    return centers


def _relation(left, right, level):
    if right["dd"] > left["gg"]:
        kind = "separated_up"
    elif right["gg"] < left["dd"]:
        kind = "separated_down"
    else:
        kind = "expansion_candidate"
    relation = _record(kind, level, [left, right], ["A05", "E31", "T05"])
    relation["id"] = f"relation:{left['id']}:{right['id']}"
    if kind == "expansion_candidate":
        relation.update(status="candidate", confirmed_at=None)
    return relation


def _move(run, group, level, witness):
    move = _record("move", level, run, ["A05", "T02", "T03", "E39", "E40"])
    direction = "up" if run[-1]["end_price"] > run[0]["start_price"] else "down"
    if len(group) > 1:
        direction = "up" if group[-1]["dd"] > group[0]["gg"] else "down"
    proof = [*run, *group]
    # A later independent seed establishes this partition. Its subsequent
    # extensions are not evidence required to close the preceding move.
    if witness:
        proof.extend(witness)
    stamp = max(map(known, proof))
    move.update(type=f"trend_{direction}" if len(group) > 1 else "range", direction=direction,
                center_ids=[r["id"] for r in group], member_ids=[r["id"] for r in run],
                completion_ids=[r["id"] for r in witness] if witness else [],
                start_price=run[0]["start_price"], end_price=run[-1]["end_price"],
                high=max(r["high"] for r in run), low=min(r["low"] for r in run),
                status="confirmed" if witness else "candidate", confirmed_at=stamp if witness else None,
                available_at=stamp, revision_available_at=stamp, evidence_ids=sources(proof),
                parent_ids=list(dict.fromkeys(r["id"] for r in proof)), revision=len(proof))
    move["phase"] = ("completed" if witness else
                     "transition" if group[-1]["phase"] == "unresolved_departure" else "developing")
    return move


def _moves(run, centers, relations, level):
    if not centers:
        return []
    index = {r["id"]: i for i, r in enumerate(run)}
    moves = []
    first_child = first_center = 0
    trend = None
    for i, relation in enumerate(relations):
        direction = relation["kind"]
        if direction != "expansion_candidate" and (trend is None or trend == direction):
            trend = direction
            continue
        old, new = centers[i], centers[i + 1]
        # End at the confirmed departure endpoint. Preserve the shared pivot
        # and assign every intervening child to just one move.
        cut = index[old["departure_id"]] + 1
        seed = [run[index[ident]] for ident in new["seed_ids"]]
        # If seed perimeters already touch, that contact cannot be undone
        # by a later extension. Separation can disappear, and a later touch
        # must not be dated back to the seed. Wait for the closed membership
        # proof for such partitions.
        seed_touches = min(r["low"] for r in seed) <= old["gg"] and max(r["high"] for r in seed) >= old["dd"]
        if direction == "expansion_candidate" and seed_touches:
            witness = seed
        elif new["phase"] == "closed":
            witness = [run[index[ident]] for ident in new["parent_ids"]]
        else:
            witness = None
        moves.append(_move(run[first_child:cut], centers[first_center:i + 1], level, witness))
        first_child, first_center, trend = cut, i + 1, None
    moves.append(_move(run[first_child:], centers[first_center:], level, None))
    return moves


def _directed_move(move):
    return (move["direction"] == "up" and move["start_price"] < move["end_price"]
            or move["direction"] == "down" and move["start_price"] > move["end_price"])


def hierarchy(segments, *, max_level=8, rule_version=RULE):
    """Propagate completed moves along alternating, endpoint-connected runs."""
    if max_level < 1:
        raise ValueError("max_level must be positive")
    if rule_version not in (RULE, LEGACY_RULE):
        raise ValueError("unsupported center decomposition rule")
    alternating = rule_version == RULE
    result = {"centers": [], "moves": [], "relations": []}
    children = segments
    for level in range(1, max_level + 1):
        runs = []
        run = []
        for row in children:
            if (row.get("structural_level", 0) != level - 1 or row["status"] not in ("confirmed", "candidate")
                    or level > 1 and (row["status"] != "confirmed" or alternating and not _directed_move(row))):
                run = []
                continue
            if (not run or run[-1]["status"] != "confirmed" or not connected(run[-1], row)
                    or alternating and run[-1]["direction"] == row["direction"]):
                run = []
                runs.append(run)
            run.append(row)
        next_level = []
        for run in runs:
            centers = _centers(run, level)
            result["centers"].extend(centers)
            index = {r["id"]: i for i, r in enumerate(run)}
            first = first_child = 0
            for i, center in enumerate(centers):
                unresolved = center["phase"] == "unresolved_departure"
                if not unresolved and i < len(centers) - 1:
                    continue
                # Restart after an unresolved departure. Do not connect centers
                # across the missing completion or silently call them a trend.
                end = index[center["unresolved_child_id"]] if unresolved else len(run)
                group = centers[first:i + 1]
                relations = [_relation(a, b, level) for a, b in zip(group, group[1:])]
                moves = _moves(run[first_child:end], group, relations, level)
                for move in moves:
                    attached = set(move["center_ids"])
                    move["alternative_relation_ids"] = [
                        r["id"] for r in relations if r["kind"] == "expansion_candidate"
                        and attached.intersection(r["parent_ids"])]
                result["relations"].extend(relations)
                result["moves"].extend(moves)
                next_level.extend(moves)
                first, first_child = i + 1, end
        if sum(row["status"] == "confirmed" for row in next_level) < 3:
            break
        children = next_level
    for rows in result.values():
        for row in rows:
            row["rule_version"] = rule_version
    return result
