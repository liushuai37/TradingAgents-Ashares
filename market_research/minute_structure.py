"""Published one-minute Chan structures, derived from the restartable minute evidence journal."""
import argparse
import json
import os
import sqlite3
import time
from contextlib import closing
from datetime import UTC, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from itertools import groupby
from pathlib import Path

from . import geometry, minute_feed, morphology
from .frameworks.contract import state_identity, structure_evidence


RULE_VERSION = f"minute-chan/1+{geometry.RULE_VERSION}+{morphology.RULE_VERSION}+{morphology.STROKE_STRUCTURE_VERSION}"
PARAMETERS = {"basis": "unadjusted", "missingMinutes": "split"}
SHANGHAI = timezone(timedelta(hours=8))
LAYERS = ("merged", "fractals", "strokes", "segments", "centers", "moves", "strokeCenters", "strokeMoves")
SCHEMA = """
CREATE TABLE IF NOT EXISTS minute_structure_snapshot (
    stream INTEGER NOT NULL REFERENCES minute_stream, generation INTEGER NOT NULL,
    rule TEXT NOT NULL, water INTEGER NOT NULL, page_seq INTEGER NOT NULL,
    available_at TEXT NOT NULL, consumed_at TEXT NOT NULL, state TEXT NOT NULL,
    PRIMARY KEY (stream,generation,rule,water)
);
CREATE TABLE IF NOT EXISTS minute_structure_event (
    id INTEGER PRIMARY KEY, stream INTEGER NOT NULL, generation INTEGER NOT NULL,
    rule TEXT NOT NULL, water INTEGER NOT NULL, event TEXT NOT NULL,
    FOREIGN KEY(stream,generation,rule,water) REFERENCES minute_structure_snapshot
);
CREATE INDEX IF NOT EXISTS minute_structure_events_read
ON minute_structure_event(stream,generation,rule,id);
CREATE INDEX IF NOT EXISTS minute_structure_events_release
ON minute_structure_event(stream,generation,rule,water);
CREATE TABLE IF NOT EXISTS minute_structure_publication (
    stream INTEGER NOT NULL, generation INTEGER NOT NULL, rule TEXT NOT NULL, water INTEGER NOT NULL,
    projected_at TEXT NOT NULL, PRIMARY KEY(stream,generation,rule,water),
    FOREIGN KEY(stream,generation,rule,water) REFERENCES minute_structure_snapshot
);
CREATE INDEX IF NOT EXISTS minute_structure_publication_time ON minute_structure_publication(stream,rule,projected_at);
CREATE INDEX IF NOT EXISTS minute_structure_unpublished ON minute_structure_publication(projected_at)
WHERE projected_at='';
CREATE TABLE IF NOT EXISTS minute_structure_scan_clock (
    id INTEGER PRIMARY KEY CHECK(id=1), through TEXT NOT NULL
);
"""


class NoMinuteStream(KeyError):
    """The journal has not retained this symbol and trading day."""


def _slot(stamp):
    end = datetime.fromisoformat(stamp).astimezone(SHANGHAI)
    minute = end.hour * 60 + end.minute
    if not end.second and not end.microsecond:
        if 571 <= minute <= 690:
            return minute - 571
        if 781 <= minute <= 900:
            return minute - 781 + 120
    raise ValueError("unexpected A-share minute endpoint")


def _instant(stamp):
    return minute_feed._instant(stamp).astimezone(UTC).isoformat().replace("+00:00", "Z")


def _clock(stamp):
    return minute_feed._instant(stamp).astimezone(UTC).isoformat(timespec="microseconds")


def _projected_now():
    return datetime.now(UTC)


def _publish_ready(db):
    # Called immediately after acquiring BEGIN IMMEDIATE, before projecting any new states.
    # Every pending row was therefore fully materialized and committed in an earlier transaction.
    if not db.execute("SELECT 1 FROM minute_structure_publication WHERE projected_at='' LIMIT 1").fetchone():
        return
    projected = _projected_now()
    fence = db.execute("SELECT through FROM minute_structure_scan_clock WHERE id=1").fetchone()
    if fence:
        projected = max(projected, datetime.fromisoformat(fence[0]) + timedelta(microseconds=1))
    db.execute("UPDATE minute_structure_publication SET projected_at=? WHERE projected_at=''",
               (projected.isoformat(timespec="microseconds"),))


def _apply(book, row):
    end = _instant(row["minuteEndAt"])
    _slot(end)
    if row.get("operation") == "retract":
        book.pop(end, None)
        return
    bar = row["bar"]
    try:
        high, low = Decimal(str(bar["high"])), Decimal(str(bar["low"]))
        if not high.is_finite() or not low.is_finite() or not high >= low > 0:
            raise ValueError("invalid published minute high/low")
    except (InvalidOperation, KeyError, TypeError) as exc:
        raise ValueError("missing or invalid published minute high/low") from exc
    book[end] = {"minuteEndAt": end, "releaseId": row["releaseId"], "availableAt": row["availableAt"],
                 "source": row["source"], "batchId": row.get("batchId"), "sourceEndpoint": row.get("sourceEndpoint"),
                 "high": str(high), "low": str(low), "bar": bar}


def _blocks(minutes):
    # Only actual holes split a chain. 11:30 and 13:01 are adjacent scheduled endpoints.
    for _, block in groupby(enumerate(minutes), lambda item: _slot(item[1]["minuteEndAt"]) - item[0]):
        yield [geometry.PriceBar(row["minuteEndAt"], Decimal(row["high"]), Decimal(row["low"])) for _, row in block]


def _calculate(minutes, previous):
    layers = {name: [] for name in LAYERS}
    issues, spans = [], []
    old = {bars[0].date: bars for bars in _blocks(previous["sourceMinutes"])} if previous else {}
    prior_groups = previous["layers"]["merged"] if previous else []
    for bars in _blocks(minutes):
        prior = old.get(bars[0].date, [])
        groups = [g for g in prior_groups if bars[0].date <= g["start"] <= prior[-1].date] if prior else []
        result = geometry.analyze_minute_geometry(bars, previous_bars=prior, previous_groups=groups)
        for name in ("merged", "fractals", "strokes", "segments"):
            layers[name].extend(result[name])
        active = result["active_chain_start"]
        segment = morphology.analyze_morphology(result["segments"], active_chain_start=active)
        stroke = morphology.analyze_stroke_structure(result["strokes"], active_chain_start=active)
        for key in ("centers", "moves"):
            layers[key].extend(segment[key])
            layers["stroke" + key.title()].extend(stroke[key])
        issues.extend(result["issues"])
        spans.append({"from": bars[0].date, "to": bars[-1].date, "bars": len(bars)})
    return layers, issues, spans


def _headers(state):
    minutes = state["sourceMinutes"]
    missing = None
    if minutes:
        missing = _slot(minutes[-1]["minuteEndAt"]) - _slot(minutes[0]["minuteEndAt"]) + 1 - len(minutes)
    return {**state, "t0": state["tradeDate"], "parameters": dict(PARAMETERS),
            "lastMinuteEndAt": minutes[-1]["minuteEndAt"] if minutes else None,
            "continuityCount": len(state["continuity"]), "internalMissingSlotCount": missing,
            "hasInternalGaps": missing > 0 if missing is not None else None}


def _snapshot(stream, generation, version, coverage, available, consumed, book, previous, same_inputs=False):
    if same_inputs:
        minutes, layers = previous["sourceMinutes"], previous["layers"]
        issues, spans = previous["issues"], previous["continuity"]
    else:
        minutes = [book[k] for k in sorted(book)]
        layers, issues, spans = _calculate(minutes, previous)
    identity = state_identity(framework="chanlun", symbol=stream["symbol"], sampling="1m",
                              t0=stream["day"], parameters=PARAMETERS,
                              rule_version=RULE_VERSION, data_version=version)
    status = "observed" if minutes else ("unpublished" if coverage.get("status") == "unpublished" else "empty")
    return _headers({"stateId": identity, "symbol": stream["symbol"], "tradeDate": stream["day"], "samplingPeriod": "1m",
            "dataVersion": version, "generation": generation, "ruleVersion": RULE_VERSION, "coverage": coverage,
            "status": status, "barCount": len(minutes), "sourceMinutes": minutes, "continuity": spans,
            "issues": issues, "layers": layers, "counts": {k: len(v) for k, v in layers.items()},
            "availableAt": available, "consumedAt": consumed})


def _diff(previous, current):
    for layer in ("sourceMinutes", *LAYERS):
        field = "minuteEndAt" if layer == "sourceMinutes" else "id"
        def indexed(state):
            if not state:
                return {}
            rows = state["sourceMinutes"] if layer == "sourceMinutes" else state["layers"][layer]
            return {r[field]: r for r in rows}
        old, new = indexed(previous), indexed(current)
        for key in sorted(old.keys() | new.keys()):
            before, after = old.get(key), new.get(key)
            if before == after:
                continue
            yield {"layer": layer, "objectId": key,
                   "operation": "added" if before is None else "removed" if after is None else "revised",
                   "beforeStatus": (before or {}).get("status"), "afterStatus": (after or {}).get("status"),
                   "children": (after or before).get("children", []),
                   "releaseId": int(current["dataVersion"].split(":")[1]),
                   "dataVersion": current["dataVersion"], "stateId": current["stateId"],
                   "availableAt": current["availableAt"],
                   "causeKind": "snapshot" if previous is None else "change"}


def _restore(db, stream, generation, stored):
    """An unchanged global watermark references the last full input in this exact stream and generation."""
    if "_inputWater" in stored:
        prior = db.execute("SELECT state FROM minute_structure_snapshot WHERE stream=? "
                           "AND generation=? AND rule=? AND water=?", (stream, generation, RULE_VERSION,
                           stored.pop("_inputWater"))).fetchone()
        stored = {**json.loads(prior[0]), **stored}
    stored.pop("_causeMinutes", None)
    return _headers(stored)


def _publish_round(db, stream, gen, last_seq, page, stored, cancelled):
    """A snapshot is atomic even across pages. A changes round preserves each publication's atomic batch."""
    sid = stream["id"]
    full_water = stored.get("_inputWater", int(stored["dataVersion"].split(":")[1])) if stored else None
    previous = _restore(db, sid, gen, stored) if stored else None
    rows = db.execute("SELECT payload FROM minute_evidence WHERE stream=? AND generation=? AND seq>? AND seq<=? "
                      "ORDER BY seq,row_no", (sid, gen, last_seq, page["seq"]))
    metadata = json.loads(page["metadata"])
    batches = {}
    for record in rows:
        row = json.loads(record[0])
        water = page["water"] if page["mode"] == "snapshot" else row["releaseId"]
        batches.setdefault(water, []).append(row)
    batches.setdefault(page["water"], [])
    book = {r["minuteEndAt"]: r for r in previous["sourceMinutes"]} if previous else {}
    for water, changes in sorted(batches.items()):
        if cancelled and cancelled():
            raise InterruptedError("minute projection stopped")
        if previous and previous["dataVersion"] == f"{page['epoch']}:{water}":
            db.execute("UPDATE minute_structure_snapshot SET page_seq=? WHERE stream=? AND generation=? "
                       "AND rule=? AND water=?", (page["seq"], sid, gen, RULE_VERSION, water))
            continue
        for row in changes:
            _apply(book, row)
        final = water == page["water"]
        coverage = metadata["coverage"] if final else {"status": "observed_only" if book else "empty"}
        available = metadata["availableAt"] if final else max((r["availableAt"] for r in changes), key=_clock)
        same = previous is not None and not changes
        current = _snapshot(stream, gen, f"{page['epoch']}:{water}", coverage, available, page["consumed_at"],
                            book, previous, same)
        prefix = sid, gen, RULE_VERSION, water
        changed = sorted({_instant(r["minuteEndAt"]) for r in changes})
        if same:
            saved = {k: v for k, v in current.items() if k not in {"sourceMinutes","layers","issues","continuity"}}
            saved["_inputWater"] = full_water
        else:
            full_water = water
            saved = {**current, "_causeMinutes": changed}
        db.execute("INSERT INTO minute_structure_snapshot VALUES(?,?,?,?,?,?,?,?)",
                   (*prefix, page["seq"], _clock(available), _clock(page["consumed_at"]), minute_feed._dump(saved)))
        db.execute("INSERT INTO minute_structure_publication VALUES(?,?,?,?,'')", prefix)
        if not same:
            db.executemany("INSERT INTO minute_structure_event(stream,generation,rule,water,event) VALUES(?,?,?,?,?)",
                           ((*prefix, minute_feed._dump(event)) for event in _diff(previous, current)))
        previous = current


def _stream(db, service, consumer, symbol, day):
    row = db.execute("SELECT * FROM minute_stream WHERE service=? AND consumer=? AND symbol=? AND day=?",
                     (service.rstrip("/"), consumer, symbol, day)).fetchone()
    if row is None:
        raise NoMinuteStream("未记录该股票与交易日的分钟发布流")
    return row


def project(db_path, service, symbol, day, *, consumer="research", cancelled=None):
    """Catch up from committed feed pages. Reopening after a crash resumes at the last completed round."""
    with closing(sqlite3.connect(db_path, timeout=5)) as db:
        db.row_factory = sqlite3.Row
        db.executescript("PRAGMA foreign_keys=ON;" + SCHEMA)
        stream = _stream(db, service, consumer, symbol, day)
        sid = stream["id"]
        # Commit one completed round at a time, including earlier unprojected generations.
        for generation in range(1, stream["generation"] + 1):
            while True:
                if cancelled and cancelled():
                    raise InterruptedError("minute projection stopped")
                with db:
                    db.execute("BEGIN IMMEDIATE")
                    _publish_ready(db)
                    last = db.execute("SELECT page_seq,state FROM minute_structure_snapshot WHERE stream=? "
                                      "AND generation=? AND rule=? ORDER BY water DESC LIMIT 1",
                                      (sid, generation, RULE_VERSION)).fetchone()
                    last_seq = last["page_seq"] if last else 0
                    page = db.execute("SELECT * FROM minute_page WHERE stream=? AND generation=? AND seq>? "
                                      "AND resume_cursor IS NOT NULL ORDER BY seq LIMIT 1",
                                      (sid, generation, last_seq)).fetchone()
                    if page is None:
                        break
                    previous = json.loads(last["state"]) if last else None
                    _publish_round(db, stream, generation, last_seq, page, previous, cancelled)


def sync(db_path, service, symbol, day, *, consumer="research", resnapshot=False, page_size=500, cancelled=None):
    try:
        minute_feed.consume(db_path, service, symbol, day, consumer=consumer, resnapshot=resnapshot,
                            page_size=page_size, cancelled=cancelled)
    except minute_feed.FeedGap:
        project(db_path, service, symbol, day, consumer=consumer, cancelled=cancelled)
        raise
    project(db_path, service, symbol, day, consumer=consumer, cancelled=cancelled)
    return read_state(db_path, service, symbol, day, consumer=consumer)


def _reader(db_path):
    path = Path(db_path)
    if not path.is_file():
        raise NoMinuteStream("尚未建立分钟研究状态")
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=30)
    db.row_factory = sqlite3.Row
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='minute_structure_snapshot'").fetchone():
        db.close()
        raise NoMinuteStream("尚未建立分钟研究状态")
    db.execute("BEGIN")
    return db


def _select(db, service, consumer, symbol, day, generation, data_version, known_at, projected_only=False):
    stream = _stream(db, service, consumer, symbol, day)
    source = "minute_structure_snapshot"
    extra = ""
    if projected_only:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='minute_structure_publication'").fetchone():
            raise KeyError("旧档案未记录分钟研究结构的实际发布时间")
        source += " JOIN minute_structure_publication USING(stream,generation,rule,water)"
        extra = ",projected_at"
    query = f"SELECT state,water{extra} FROM {source} WHERE stream=? AND rule=?"
    args = [stream["id"], RULE_VERSION]
    if projected_only:
        query += " AND projected_at<>''"
    if generation is not None or (known_at is None and data_version is not None):
        query += " AND generation=?"
        args.append(stream["generation"] if generation is None else generation)
    if data_version is not None:
        _, water = minute_feed._version(data_version)
        query += " AND water=? AND json_extract(state,'$.dataVersion')=?"
        args.extend((water, data_version))
    if known_at is not None:
        query += " AND available_at<=? AND consumed_at<=?"
        args.extend([_clock(known_at)] * 2)
        if projected_only:
            query += " AND projected_at<=?"
            args.append(_clock(known_at))
    result = db.execute(query + " ORDER BY generation DESC,water DESC LIMIT 1", args).fetchone()
    if result is None:
        raise KeyError("未记录指定发布版本的完整分钟研究状态")
    stored = json.loads(result["state"])
    state = _restore(db, stream["id"], stored["generation"], stored)
    if projected_only:
        state["projectedAt"] = result["projected_at"]
    if data_version is None:
        gap = db.execute("SELECT recorded_at,response FROM minute_gap WHERE stream=? AND generation=?",
                         (stream["id"], state["generation"])).fetchone()
        if gap and (known_at is None or _clock(gap["recorded_at"]) <= _clock(known_at)):
            state.update(status="gap", gap=json.loads(gap["response"]))
    return stream["id"], state, result["water"]


def read_state(db_path, service, symbol, day, *, consumer="research", data_version=None, generation=None,
               known_at=None, projected_only=False):
    with closing(_reader(db_path)) as db:
        return _select(db, service, consumer, symbol, day, generation, data_version, known_at, projected_only)[1]


def _scan_fence(db_path, through):
    path = Path(db_path)
    if not path.is_file():
        raise NoMinuteStream("尚未建立分钟研究状态")
    # Serialize cursor advancement with projection commit, including equal wall-clock ticks.
    # Only the existing local journal is opened. Historical journals with no publication clock remain readable.
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=rw", uri=True, timeout=30)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='minute_structure_scan_clock'").fetchone():
            return False
        _publish_ready(db)
        bound = min(_clock(through), _projected_now().isoformat(timespec="microseconds"))
        db.execute("INSERT INTO minute_structure_scan_clock VALUES(1,?) ON CONFLICT(id) DO UPDATE "
                   "SET through=excluded.through WHERE excluded.through>through", (bound,))
        return True


def confirmed_changes(db_path, service, symbol, day, *, after, through, consumer="research"):
    """Read observed transitions across generations, excluding initial and re-seeded baselines."""
    if not _scan_fence(db_path, through):
        return []
    with closing(_reader(db_path)) as db:
        stream = _stream(db, service, consumer, symbol, day)["id"]
        start, end = _clock(after), _clock(through)
        releases = db.execute(
            "SELECT generation,water,state,MAX(available_at,consumed_at,projected_at) AS known_at "
            "FROM minute_structure_snapshot JOIN minute_structure_publication USING(stream,generation,rule,water) "
            "WHERE stream=? AND rule=? AND MAX(available_at,consumed_at,projected_at)>? "
            "AND available_at<=? AND consumed_at<=? AND projected_at<>'' AND projected_at<=? ORDER BY known_at,generation,water",
            (stream, RULE_VERSION, start, end, end, end))
        changes = []
        for release in releases:
            gen, water = release["generation"], release["water"]
            rows = db.execute(
                "SELECT id,event FROM minute_structure_event WHERE stream=? AND generation=? AND rule=? AND water=? "
                "AND json_extract(event,'$.causeKind')='change' AND json_extract(event,'$.layer') IN "
                "('fractals','strokes','segments','centers','moves','strokeCenters','strokeMoves') "
                "AND (json_extract(event,'$.beforeStatus')='confirmed' OR json_extract(event,'$.afterStatus')='confirmed') "
                "ORDER BY id", (stream, gen, RULE_VERSION, water)).fetchall()
            if not rows:
                continue
            current = json.loads(release["state"])
            stored = db.execute(
                "SELECT state FROM minute_structure_snapshot WHERE stream=? AND generation=? AND rule=? "
                "AND water<? ORDER BY water DESC LIMIT 1", (stream, gen, RULE_VERSION, water)).fetchone()
            prior = _restore(db, stream, gen, json.loads(stored[0]))
            indices = {}
            for row in rows:
                event = json.loads(row["event"])
                layer, obj = event["layer"], event["objectId"]
                withdrawn = event["afterStatus"] != "confirmed"
                if layer not in indices:
                    indices[layer] = [{r["id"]: r for r in state["layers"][layer]} for state in (prior, current)]
                old, new = indices[layer]
                item = old[obj] if withdrawn else new[obj]
                changes.append({"layer": layer, "objectId": obj, "confirmedAt": item["confirmed_at"],
                                "before": structure_evidence(old.get(obj)), "after": structure_evidence(new.get(obj)),
                                "operation": "withdrawn" if withdrawn else
                                             "revised" if event["beforeStatus"] == "confirmed" else "confirmed",
                                "knownAt": release["known_at"], "eventSeq": row["id"],
                                "stateId": event["stateId"], "dataVersion": event["dataVersion"], "generation": gen})
        return changes


def read_events(db_path, service, symbol, day, *, consumer="research", data_version=None, generation=None,
                after=0, limit=50, known_at=None):
    if not 1 <= limit <= 100 or after < 0:
        raise ValueError("无效事件页码")
    with closing(_reader(db_path)) as db:
        sid, state, water = _select(db, service, consumer, symbol, day, generation, data_version, known_at)
        rows = db.execute("SELECT id,event,json_extract(s.state,'$._causeMinutes') AS causes "
                          "FROM minute_structure_event e JOIN minute_structure_snapshot s USING(stream,generation,rule,water) "
                          "WHERE stream=? AND generation=? AND rule=? AND water<=? AND id>? ORDER BY id LIMIT ?",
                          (sid, state["generation"], RULE_VERSION, water, after, limit + 1)).fetchall()
        events = []
        for row in rows[:limit]:
            event = json.loads(row["event"])
            if "causeMinutes" not in event:
                event["causeMinutes"] = ([event["objectId"]] if event["layer"] == "sourceMinutes"
                                         else json.loads(row["causes"]))
            events.append({"seq": row["id"], **event})
        return {"stateId": state["stateId"], "dataVersion": state["dataVersion"], "generation": state["generation"],
                "events": events,
                "nextAfter": rows[limit-1][0] if len(rows) > limit else None}


def replay(db_path, service, symbol, day, *, consumer="research", data_version=None, generation=None, known_at=None):
    """Rebuild the selected immutable state from journal evidence alone without incremental checkpoints."""
    with closing(_reader(db_path)) as db:
        sid, expected, water = _select(db, service, consumer, symbol, day, generation, data_version, known_at)
        stream = _stream(db, service, consumer, symbol, day)
        gen = expected["generation"]
        rows = db.execute("SELECT payload FROM minute_evidence WHERE stream=? AND generation=? AND release_id<=? "
                          "ORDER BY release_id,row_no", (sid, gen, water))
        book = {}
        for row in rows:
            _apply(book, json.loads(row[0]))
        state = _snapshot(stream, gen, expected["dataVersion"], expected["coverage"], expected["availableAt"],
                          expected["consumedAt"], book, None)
        if "gap" in expected:
            state.update(status="gap", gap=expected["gap"])
        return state


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True)
    parser.add_argument("--symbol", required=True)
    parser.add_argument("--day", required=True)
    parser.add_argument("--consumer", default="research")
    parser.add_argument("--url", default=os.getenv("MARKET_DATA_URL", "http://127.0.0.1:8091"))
    parser.add_argument("--follow", action="store_true")
    parser.add_argument("--poll-seconds", default=5, type=float)
    parser.add_argument("--resnapshot", action="store_true")
    args = parser.parse_args(argv)
    if not 0 < args.poll_seconds <= 86400:
        parser.error("invalid poll interval")
    while True:
        try:
            state = sync(args.db, args.url, args.symbol, args.day, consumer=args.consumer, resnapshot=args.resnapshot)
        except minute_feed.FeedGap as gap:
            print(minute_feed._dump({"status": "gap", "details": gap.details}), flush=True)
            return 3
        print(minute_feed._dump({k: state[k] for k in ("symbol","tradeDate","dataVersion","generation","status","counts")}), flush=True)
        if not args.follow:
            return 0
        args.resnapshot = False
        time.sleep(args.poll_seconds)


if __name__ == "__main__":
    raise SystemExit(main())
