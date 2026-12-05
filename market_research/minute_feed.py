"""Consume one stock's versioned minute evidence into a local SQLite journal."""

import argparse
import json
import os
import re
import sqlite3
import sys
import time
from contextlib import closing
from datetime import UTC, date, datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, build_opener
from uuid import UUID

from .tushare import _NoRedirect


_SCHEMA = """
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS minute_stream (
    id INTEGER PRIMARY KEY, service TEXT NOT NULL, consumer TEXT NOT NULL, symbol TEXT NOT NULL, day TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT 1, seq INTEGER NOT NULL DEFAULT 0, mode TEXT NOT NULL DEFAULT 'snapshot',
    cursor TEXT, epoch TEXT, water INTEGER, paging INTEGER NOT NULL DEFAULT 0, gap TEXT,
    UNIQUE(service,consumer,symbol,day)
);
CREATE TABLE IF NOT EXISTS minute_page (
    stream INTEGER NOT NULL REFERENCES minute_stream, generation INTEGER NOT NULL, seq INTEGER NOT NULL,
    mode TEXT NOT NULL, epoch TEXT NOT NULL, water INTEGER NOT NULL, consumed_at TEXT NOT NULL,
    request_cursor TEXT, next_cursor TEXT, resume_cursor TEXT, metadata TEXT NOT NULL,
    PRIMARY KEY(stream,generation,seq)
);
CREATE TABLE IF NOT EXISTS minute_evidence (
    stream INTEGER NOT NULL, generation INTEGER NOT NULL, seq INTEGER NOT NULL, row_no INTEGER NOT NULL,
    epoch TEXT NOT NULL, release_id INTEGER NOT NULL, item_no INTEGER, minute_end_at TEXT NOT NULL,
    operation TEXT NOT NULL, source TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(stream,generation,seq,row_no), UNIQUE(stream,generation,epoch,release_id,minute_end_at),
    UNIQUE(stream,generation,epoch,release_id,item_no),
    FOREIGN KEY(stream,generation,seq) REFERENCES minute_page
);
CREATE TABLE IF NOT EXISTS minute_gap (
    stream INTEGER NOT NULL REFERENCES minute_stream, generation INTEGER NOT NULL, seq INTEGER NOT NULL,
    recorded_at TEXT NOT NULL, prior_epoch TEXT, prior_water INTEGER, prior_cursor TEXT, response TEXT NOT NULL,
    PRIMARY KEY(stream,generation)
);
CREATE VIEW IF NOT EXISTS minute_latest AS
SELECT stream,generation,minute_end_at,epoch,release_id,source,payload,has_gap FROM (
    SELECT e.*,s.gap IS NOT NULL AS has_gap,row_number() OVER (
        PARTITION BY e.stream,e.generation,e.minute_end_at ORDER BY e.release_id DESC
    ) AS position FROM minute_evidence e JOIN minute_stream s
    ON s.id=e.stream AND s.generation=e.generation
    WHERE s.mode='changes'
) WHERE position=1 AND operation<>'retract';
"""


def _dump(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _body(response):
    limit = 8 * 1024 * 1024
    deadline = time.monotonic() + 10
    raw = bytearray()
    while len(raw) <= limit:
        if time.monotonic() > deadline:
            raise TimeoutError("minute feed page exceeded its read deadline")
        block = response.read1(min(64 * 1024, limit + 1 - len(raw)))
        if not block:
            break
        raw.extend(block)
    if len(raw) > limit:
        raise ValueError("minute feed page exceeded 8 MiB")
    result = json.loads(raw)
    if not isinstance(result, dict):
        raise ValueError("expected a minute feed object")
    return result


class FeedGap(Exception):
    def __init__(self, details, *, had_cursor=False):
        super().__init__("minute feed has a recorded gap")
        self.details = details
        self.had_cursor = had_cursor


def _fetch(service, params):
    headers = {"Accept": "application/json"}
    if token := os.getenv("MARKET_READ_TOKEN", "").strip():
        headers["Authorization"] = "Bearer " + token
    request = Request(service + "/v1/market/intraday-minutes?" + urlencode(params), headers=headers)
    try:
        with build_opener(_NoRedirect()).open(request, timeout=10) as response:
            return _body(response)
    except HTTPError as error:
        with error:
            if error.code == 410:
                raise FeedGap(_body(error)) from None
            raise


def _version(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f-]{36}:(?:0|[1-9][0-9]{0,18})", value):
        raise ValueError("invalid dataVersion")
    epoch, number = value.split(":")
    if str(UUID(epoch)) != epoch or int(number) > 2**63 - 1:
        raise ValueError("invalid dataVersion")
    return epoch, int(number)


def _instant(value):
    timestamp = datetime.fromisoformat(value)
    if timestamp.tzinfo is None:
        raise ValueError("minute evidence has a timestamp without a timezone")
    return timestamp


def _page(state, data, size):
    epoch, water = _version(data["dataVersion"])
    requested = data.get("request")
    if requested is not None and (requested.get("symbols") != [state["symbol"]]
                                  or requested.get("tradeDate") != state["day"] or requested.get("mode") != state["mode"]):
        raise ValueError("minute page outside requested scope")
    if state["epoch"] is not None and (epoch != state["epoch"] or water < state["water"]
                                       or state["paging"] and water != state["water"]):
        raise ValueError("minute feed changed its fixed version or rolled back without a gap")
    rows = data["rows"]
    if not isinstance(rows, list) or len(rows) > size:
        raise ValueError("invalid minute page length")
    next_cursor, resume = data["nextCursor"], data["resumeCursor"]
    if (next_cursor is None) == (resume is None):
        raise ValueError("expected one pagination or resume cursor")
    cursor = next_cursor if next_cursor is not None else resume
    if not isinstance(cursor, str) or not cursor or len(cursor) > 4096:
        raise ValueError("invalid minute cursor")
    if next_cursor and (not rows or next_cursor == state["cursor"]):
        raise ValueError("minute page did not advance")
    visible = _instant(data["availableAt"])
    records = []
    previous = None
    for row in rows:
        end = _instant(row["minuteEndAt"])
        if row["symbol"] != state["symbol"] or row["tradeDate"] != state["day"] or (
                end.astimezone(timezone(timedelta(hours=8))).date().isoformat() != state["day"]):
            raise ValueError("minute evidence outside requested scope")
        release = row["releaseId"]
        if type(release) is not int or not 0 < release <= water or not isinstance(row["source"], str) or not row["source"]:
            raise ValueError("invalid minute evidence version or source")
        if not end <= _instant(row["availableAt"]) <= visible:
            raise ValueError("minute publication times outside closed-bar/watermark interval")
        item = None
        operation = "snapshot"
        order = end
        if state["mode"] == "changes":
            operation, item = row["operation"], row["itemNo"]
            if operation not in {"insert", "correct", "retract"} or type(item) is not int or item <= 0:
                raise ValueError("invalid minute change")
            if not state["paging"] and release <= state["water"]:
                raise ValueError("change precedes confirmed position")
            order = (release, item)
        if (row["bar"] is None) != (operation == "retract") or (row["bar"] is not None and not isinstance(row["bar"], dict)):
            raise ValueError("invalid minute bar or retraction")
        if previous is not None and order <= previous:
            raise ValueError("minute evidence is out of order")
        previous = order
        records.append((epoch, release, item, row["minuteEndAt"], operation, row["source"], _dump(row)))
    return epoch, water, next_cursor, resume, records


def consume(db_path, service, symbol, day, *, consumer="research", page_size=500, resnapshot=False, cancelled=None):
    """Commit one whole snapshot or changes round, resuming any partially consumed round."""
    address = urlsplit(service)
    if (address.scheme not in {"http", "https"} or not address.hostname or address.username is not None
            or address.password is not None or address.query or address.fragment):
        raise ValueError("expected an HTTP(S) market service URL without credentials, query or fragment")
    if not re.fullmatch(r"(?:[0-9]{6}\.(?:SH|SZ|BJ)|T[0-9]{6}\.SH)", symbol):
        raise ValueError("invalid stock symbol")
    if date.fromisoformat(day).isoformat() != day or not consumer.strip() or not 1 <= page_size <= 1000:
        raise ValueError("invalid trade date, consumer or page size")
    service = service.rstrip("/")
    deadline = time.monotonic() + 60
    with closing(sqlite3.connect(db_path, timeout=5)) as db:
        db.row_factory = sqlite3.Row
        db.executescript(_SCHEMA)
        with db:
            key = (service, consumer, symbol, day)
            db.execute("INSERT INTO minute_stream(service,consumer,symbol,day) VALUES(?,?,?,?) "
                       "ON CONFLICT(service,consumer,symbol,day) DO NOTHING", key)
            stream = db.execute("SELECT id FROM minute_stream WHERE service=? AND consumer=? AND symbol=? AND day=?", key).fetchone()[0]
            if resnapshot:
                db.execute("UPDATE minute_stream SET generation=generation+1,seq=0,mode='snapshot',cursor=NULL,"
                           "epoch=NULL,water=NULL,paging=0,gap=NULL WHERE id=? AND gap IS NOT NULL", (stream,))
        while True:
            if (cancelled and cancelled()) or time.monotonic() > deadline:
                raise TimeoutError("minute fetch round interrupted; resume from the last committed page")
            state = db.execute("SELECT * FROM minute_stream WHERE id=?", (stream,)).fetchone()
            if state["gap"] is not None:
                raise FeedGap(json.loads(state["gap"]), had_cursor=state["cursor"] is not None)
            params = {"symbols": symbol, "tradeDate": day, "mode": state["mode"], "pageSize": page_size}
            if state["cursor"]:
                params["cursor"] = state["cursor"]
            expired = None
            try:
                data = _fetch(service, params)
                epoch, water, next_cursor, resume, records = _page(state, data, page_size)
            except FeedGap as error:
                expired = FeedGap(error.details, had_cursor=state["cursor"] is not None)
            if cancelled and cancelled():
                raise InterruptedError("minute fetch stopped")
            with db:
                # Network I/O precedes the write lock. Competing readers can only advance the
                # checkpoint they actually fetched, including an expiry response for an old cursor.
                db.execute("BEGIN IMMEDIATE")
                current = db.execute("SELECT generation,seq,gap FROM minute_stream WHERE id=?", (stream,)).fetchone()
                if tuple(current) != (state["generation"], state["seq"], None):
                    continue
                key = (stream, state["generation"], state["seq"] + 1)
                now = datetime.now(UTC).isoformat()
                if expired is not None:
                    details = _dump(expired.details)
                    db.execute("INSERT INTO minute_gap VALUES(?,?,?,?,?,?,?,?)",
                               (*key, now, state["epoch"], state["water"], state["cursor"], details))
                    db.execute("UPDATE minute_stream SET seq=?,gap=? WHERE id=?", (key[2], details, stream))
                else:
                    outcome = {"consumer": consumer, "symbol": symbol, "tradeDate": day, "mode": state["mode"],
                               "dataVersion": data["dataVersion"], "coverage": data["coverage"], "status": "caught_up"}
                    if state["paging"] and records:
                        prior = db.execute("SELECT minute_end_at, release_id, item_no FROM minute_evidence "
                                           "WHERE stream=? AND generation=? AND seq=? ORDER BY row_no DESC LIMIT 1",
                                           (stream, state["generation"], state["seq"])).fetchone()
                        if state["mode"] == "snapshot":
                            increasing = _instant(prior[0]) < _instant(records[0][3])
                        else:
                            increasing = (prior[1], prior[2]) < (records[0][1], records[0][2])
                        if not increasing:
                            raise ValueError("minute pages are out of order")
                    if not records and resume == state["cursor"] and water == state["water"]:
                        return outcome
                    metadata = _dump({k: v for k, v in data.items() if k not in {"rows", "nextCursor", "resumeCursor"}})
                    db.execute("INSERT INTO minute_page VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                               (*key, state["mode"], epoch, water, now, state["cursor"], next_cursor, resume, metadata))
                    db.executemany("INSERT INTO minute_evidence VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                                   ((*key, i, *record) for i, record in enumerate(records)))
                    db.execute("UPDATE minute_stream SET seq=?,mode=?,epoch=?,water=?,cursor=?,paging=? WHERE id=?",
                               (key[2], state["mode"] if next_cursor else "changes", epoch, water,
                                next_cursor or resume, bool(next_cursor), stream))
            if expired is not None:
                raise expired
            if not next_cursor:
                return outcome


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True, help="local SQLite evidence journal")
    parser.add_argument("--url", default=os.getenv("MARKET_DATA_URL", "http://127.0.0.1:8091"))
    parser.add_argument("--symbol", required=True)
    parser.add_argument("--day", required=True, help="Asia/Shanghai trade date, YYYY-MM-DD")
    parser.add_argument("--consumer", default="research", help="independent durable consumer identity")
    parser.add_argument("--page-size", type=int, default=500)
    parser.add_argument("--resnapshot", action="store_true", help="start a new baseline after a recorded gap")
    parser.add_argument("--follow", action="store_true", help="poll changes after completing each round")
    parser.add_argument("--poll-seconds", type=float, default=5)
    args = parser.parse_args(argv)
    if not 0 < args.poll_seconds <= 86400:
        parser.error("--poll-seconds must be in (0, 86400]")
    try:
        while True:
            result = consume(args.db, args.url, args.symbol, args.day, consumer=args.consumer,
                             page_size=args.page_size, resnapshot=args.resnapshot)
            print(_dump(result), flush=True)
            if not args.follow:
                return 0
            args.resnapshot = False
            time.sleep(args.poll_seconds)
    except FeedGap as error:
        print(_dump({"status": "gap", "details": error.details}), file=sys.stderr)
        return 3
    except (OSError, URLError, ValueError, KeyError, TypeError, sqlite3.Error) as error:
        print(f"minute feed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
