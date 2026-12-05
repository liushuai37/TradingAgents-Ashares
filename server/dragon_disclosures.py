"""Immutable per-stock disclosure receipts. The market date and the desk's knowledge time are independent."""

from datetime import UTC, date, datetime, time, timedelta, timezone

from sqlalchemy import JSON, Column, ForeignKey, Index, String, Table, and_, func, select
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from market_research.frameworks.contract import state_identity
from market_research.frameworks.dragon import (
    ID,
    KINDS,
    RULE,
    SAMPLING,
    day,
    definition,
    digest,
    listed_fact,
    normalize,
    rows_for,
)

from .store import schema

SHANGHAI = timezone(timedelta(hours=8))
receipts = Table(
    "research_dragon_disclosure_receipts",
    schema,
    Column("id", String(64), primary_key=True),
    Column("state", String(64), nullable=False, unique=True),
    Column("symbol", String(16), nullable=False),
    Column("source", String(128), nullable=False),
    Column("version", String(64), nullable=False),
    Column("retrieved", String(32), nullable=False),
    Column("recorded", String(32), nullable=False),
    Column("known", String(32), nullable=False),
    Column("ref", JSON, nullable=False),
    Column("raw", JSON, nullable=False),
)
observations = Table(
    "research_dragon_disclosure_days",
    schema,
    Column("receipt", String(64), ForeignKey(receipts.c.id), primary_key=True),
    Column("day", String(10), primary_key=True),
    Column("symbol", String(16), nullable=False),
    Column("fact", JSON),
    Column("fingerprint", String(64), nullable=False),
)
updates = Table(
    "research_dragon_disclosure_changes",
    schema,
    Column("receipt", String(64), ForeignKey(receipts.c.id), primary_key=True),
    Column("day", String(10), primary_key=True),
    Column("change", JSON, nullable=False),
)
Index("ix_dragon_disclosure_days_stock_day", observations.c.symbol, observations.c.day)
dispatches = Table(
    "research_dragon_signal_publications",
    schema,
    Column("receipt", String(64), ForeignKey(receipts.c.id), primary_key=True),
    Column("day", String(10), primary_key=True),
)
Index("ix_dragon_disclosure_receipts_stock_known", receipts.c.symbol, receipts.c.known)


def _instant(value):
    result = datetime.fromisoformat(value) if isinstance(value, str) else value
    if not isinstance(result, datetime) or result.utcoffset() is None:
        raise ValueError("龙虎榜回执时间需要带时区。")
    return result.astimezone(UTC)


def _stamp(value):
    return _instant(value).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _day(value):
    return value.isoformat() if type(value) is date else day(value)


def _day_version(source_ref, trade_day, retrieved):
    # A ten-day Java window can finish later even though its original list receipt
    # for this particular day is older than a revision already in the ledger.
    if "receipts" not in source_ref:
        return retrieved, retrieved
    refs = {r["dataset"]: r for r in source_ref["receipts"] if r["date"] == trade_day}
    listing = refs.get("top_list", {}).get("availableAt")
    if not listing:
        raise ValueError("逐日回执缺少完整日榜的实际取得时间。")
    times = (_stamp(listing), _stamp(refs.get("top_inst", {}).get("availableAt") or listing))
    if max(times) > retrieved:
        raise ValueError("逐日来源取得时间超过整体回执。")
    return times


def ingest(conn, payload, *, retrieved_at, recorded_at, source_ref, mode):
    # Archiving is also invoked while saving a research run: callers can keep a raw
    # tool result after rejecting its projection without leaving a partly written receipt.
    with conn.begin_nested():
        return _ingest(conn, payload, retrieved_at, recorded_at, source_ref, mode)


def _ingest(conn, payload, retrieved_at, recorded_at, source_ref, mode):
    if mode != "tushare":
        raise ValueError("只接受正式来源的龙虎榜回执。")
    packet = normalize(payload)
    if packet["source"] == "离线合成龙虎榜样本":
        raise ValueError("合成龙虎榜不得进入正式披露归档。")
    if not isinstance(source_ref, dict):
        raise ValueError("缺少龙虎榜来源定位。")
    kind = source_ref.get("kind")
    fields = {"research": ("runId", "evidence"), "market": ("receiptId",)}.get(kind)
    if not fields or not all(
        isinstance(source_ref.get(k), str) and source_ref[k].strip() for k in fields
    ):
        raise ValueError("缺少龙虎榜来源回执或研究证据编号。")
    symbol, source = packet["symbol"], packet["source"]
    retrieved, recorded = _stamp(retrieved_at), _stamp(recorded_at)
    close = datetime.combine(date.fromisoformat(packet["tradingDays"][-1]), time(15), SHANGHAI)
    if (
        _instant(retrieved) < close
        or packet["asOf"] > _instant(retrieved).astimezone(SHANGHAI).date().isoformat()
    ):
        raise ValueError("龙虎榜回执早于盘后查询的行情或请求日期。")
    ref_id = digest([symbol, source, kind, *[source_ref[k] for k in fields]])
    version = digest(packet)
    state = state_identity(
        framework=ID,
        symbol=symbol,
        sampling=SAMPLING,
        t0=packet["tradingDays"][0],
        parameters={"receipt": ref_id},
        rule_version=RULE,
        data_version=version,
    )
    values = {
        "id": ref_id,
        "state": state,
        "symbol": symbol,
        "source": source,
        "version": version,
        "retrieved": retrieved,
        "recorded": recorded,
        "known": max(retrieved, recorded),
        "ref": source_ref,
        "raw": packet,
    }
    # Receipt and all of its covered market days commit together, including successful empty lists.
    insert = postgres_insert if conn.dialect.name == "postgresql" else sqlite_insert
    new = conn.execute(
        insert(receipts)
        .values(**values)
        .on_conflict_do_nothing(index_elements=["id"])
        .returning(receipts.c.id)
    ).scalar_one_or_none()
    if new is None:
        old = conn.execute(
            select(receipts.c.state, receipts.c.retrieved, receipts.c.ref).where(
                receipts.c.id == ref_id
            )
        ).one()
        if old.state != state or old.retrieved != retrieved or old.ref != source_ref:
            raise ValueError("同一龙虎榜来源回执含有冲突的内容或取得时间。")
    else:
        days, changes, eligible = [], [], []
        prior = conn.execute(
            _days(symbol).where(
                observations.c.day.in_(packet["tradingDays"]),
                receipts.c.known <= values["known"],
            )
        ).all()
        by_day = {}
        for r in prior:
            by_day.setdefault(r.day, []).append(r)
        prior_events = _published(symbol).where(
            updates.c.day.in_(packet["tradingDays"]), receipts.c.known <= values["known"]
        )
        active = {r.day: r.change["operation"] != "withdrawn" for r in conn.execute(prior_events)}
        for row in rows_for(packet):
            fact = listed_fact(row)
            # Sliding windows can change a streak's lower bound without changing the disclosed event.
            fp = digest([row["reasons"], row["seatCoverage"]])
            if fact:
                fact["proofDigest"] = fp
            days.append(
                {
                    "receipt": new,
                    "symbol": symbol,
                    "day": row["date"],
                    "fact": fact,
                    "fingerprint": fp,
                }
            )
            earlier = by_day.get(row["date"], [])
            previous = _newest([r for r in earlier if (r.ref["kind"], r.source) == (kind, source)])
            order = _day_version(source_ref, row["date"], retrieved)
            prior_order = (
                _day_version(previous.ref, previous.day, previous.retrieved) if previous else None
            )
            if previous and prior_order == order and previous.fingerprint != fp:
                raise ValueError("同一来源及取得时刻含相互冲突的披露，无法排序。")
            if previous and prior_order >= order:
                continue
            change = _transition(row["date"], fact, previous)
            if change:
                changes.append({"receipt": new, "day": row["date"], "change": change})
                lead = _preferred_source(earlier)
                same_stream = lead is None or lead == (kind, source)
                takes_over = lead and lead[0] == "research" and kind == "market"
                # A second source reporting the same listing does not authorize another study.
                # A source handover cannot revoke or revise a different provider's evidence.
                was_listed = active.get(row["date"], False)
                opens = change["operation"] == "confirmed" and not was_listed
                amends = change["operation"] in {"withdrawn", "revised"} and was_listed
                if (same_stream or takes_over) and opens or same_stream and amends:
                    eligible.append({"receipt": new, "day": row["date"]})
        conn.execute(observations.insert(), days)
        if changes:
            conn.execute(updates.insert(), changes)
        if eligible:
            conn.execute(dispatches.insert(), eligible)
    return get_snapshot(conn, state)


def _fields(r, as_of, start):
    return dict(
        **definition(r.symbol),
        stateId=r.state,
        runId=r.id,
        t0=start,
        actualStart=start,
        variant="disclosure",
        asOf=as_of,
        dataVersion=r.version,
        source=r.source,
        sourceRetrievedAt=r.retrieved,
        availableAt=r.known,
    )


def _receipt(conn, state_id, known_at):
    query = select(receipts).where(receipts.c.state == state_id)
    if known_at is not None:
        query = query.where(receipts.c.known <= _stamp(known_at))
    r = conn.execute(query).first()
    if r is None:
        raise KeyError("指定知识时点尚无此版本的龙虎榜回执。")
    return r


def states(conn, symbol=None, *, known_at=None):
    query = (
        select(
            receipts.c.id,
            receipts.c.state,
            receipts.c.symbol,
            receipts.c.source,
            receipts.c.version,
            receipts.c.retrieved,
            receipts.c.known,
            func.min(observations.c.day).label("first_day"),
            func.max(observations.c.day).label("last_day"),
        )
        .join_from(receipts, observations)
        .group_by(receipts.c.id)
    )
    if symbol:
        query = query.where(receipts.c.symbol == symbol)
    if known_at is not None:
        query = query.where(receipts.c.known <= _stamp(known_at))
    return {
        "states": [
            {
                **_fields(r, r.last_day, r.first_day),
                "firstObservation": r.first_day,
                "lastObservation": r.last_day,
            }
            for r in conn.execute(query.order_by(receipts.c.known.desc(), receipts.c.id))
        ]
    }


def _snapshot(r, as_of):
    packet = r.raw
    end = _day(as_of) if as_of else packet["tradingDays"][-1]
    if end not in packet["tradingDays"]:
        raise KeyError("所选日期未在这份龙虎榜回执的交易日覆盖内。")
    subset = {
        **packet,
        "tradingDays": [d for d in packet["tradingDays"] if d <= end],
        "missingSeatDays": [d for d in packet["missingSeatDays"] if d <= end],
    }
    for col in ("disclosures", "seats"):
        subset[col] = [v for v in packet[col] if day(v["trade_date"]) <= end]
    rows = rows_for(subset)
    listed = [row for row in rows if row["listed"]]
    last = None
    if listed:
        last_row = listed[-1]
        last = {
            **listed_fact(last_row),
            "streak": last_row["streak"],
            "streakAtLeast": last_row["streakAtLeast"],
            "reasonCount": len(last_row["reasons"]),
        }
        last["reasons"] = last["reasons"][:10]
    ref = r.ref
    if "receipts" in ref:
        ref = {**ref, "receipts": [p for p in ref["receipts"] if p["date"] <= end]}
    summary = {
        "coverage": "listed" if rows[-1]["listed"] else "not_listed",
        "sessionCount": len(rows),
        "listedDays": len(listed),
        "lastListedDay": last["date"] if last else None,
        "lastListedObservation": last,
        "sourceRef": {k: v for k, v in ref.items() if k != "receipts"},
    }
    return {
        **_fields(r, end, packet["tradingDays"][0]),
        "summary": summary,
        "snapshot": {"rows": rows, "raw": subset, "sourceRef": ref},
    }


def get_snapshot(conn, state_id, as_of=None, *, known_at=None):
    return _snapshot(_receipt(conn, state_id, known_at), as_of)


def _days(symbol):
    return (
        select(
            observations.c.day,
            observations.c.fact,
            observations.c.fingerprint,
            receipts.c.id,
            receipts.c.state,
            receipts.c.source,
            receipts.c.version,
            receipts.c.retrieved,
            receipts.c.known,
            receipts.c.ref,
        )
        .join_from(observations, receipts, observations.c.receipt == receipts.c.id)
        .where(observations.c.symbol == symbol)
    )


def _newest(rows):
    """Reject equally recent incompatible versions, e.g. a source-time collision across two jobs."""
    ranked = [(_day_version(r.ref, r.day, r.retrieved), r) for r in rows]
    latest = max((order for order, _ in ranked), default=None)
    winners = [r for order, r in ranked if order == latest]
    if len({r.fingerprint for r in winners}) > 1:
        raise ValueError("同一龙虎榜取得时刻存在冲突的日披露。")
    return max(winners, key=lambda r: (r.known, r.id), default=None)


def _preferred_source(rows):
    """Use the first formal source in each market day until the shared market collector covers it."""
    first = min(rows, key=lambda r: (r.ref["kind"] != "market", r.known, r.id), default=None)
    return (first.ref["kind"], first.source) if first else None


def _transition(trade_day, after, previous):
    before = previous.fact if previous else None
    if before == after:
        return None
    if (
        before
        and after
        and (before["seatCoverage"] == "unavailable" or after["seatCoverage"] == "unavailable")
    ):
        # A change of seat permissions alone is not an amendment to the reported listing.
        def listing(f):
            return [(r["reason"], r["buy"], r["sell"], r["net"]) for r in f["reasons"]]

        if listing(before) == listing(after):
            return None
    return {
        "layer": KINDS[0],
        "objectId": "list-" + trade_day,
        "confirmedAt": trade_day,
        "operation": "confirmed" if before is None else "withdrawn" if after is None else "revised",
        "before": before,
        "after": after,
    }


def get_events(conn, state_id, as_of=None, *, after=None, limit=50, known_at=None):
    r = _receipt(conn, state_id, known_at)
    end = _day(as_of) if as_of else r.raw["tradingDays"][-1]
    if end not in r.raw["tradingDays"] or type(limit) is not int or not 1 <= limit <= 100:
        raise ValueError("龙虎榜事件查询范围无效。")
    cursor = _day(after) if after else ""
    if cursor > end:
        raise ValueError("龙虎榜事件起始日超过截止日。")
    changes = (
        select(updates.c.day, updates.c.change)
        .where(updates.c.receipt == r.id, updates.c.day > cursor, updates.c.day <= end)
        .order_by(updates.c.day)
        .limit(limit + 1)
    )
    events = [
        {"day": row.day, "type": "changes", "changes": [row.change]}
        for row in conn.execute(changes)
    ]
    return {
        **_fields(r, end, r.raw["tradingDays"][0]),
        "events": events[:limit],
        "nextAfter": events[limit - 1]["day"] if len(events) > limit else None,
    }


def _published(symbol):
    return (
        select(
            receipts.c.id,
            receipts.c.state,
            receipts.c.known,
            receipts.c.version,
            receipts.c.retrieved,
            updates.c.day,
            updates.c.change,
        )
        .join_from(updates, receipts)
        .join(
            dispatches,
            and_(updates.c.receipt == dispatches.c.receipt, updates.c.day == dispatches.c.day),
        )
        .where(receipts.c.symbol == symbol)
        .order_by(receipts.c.known, receipts.c.id, updates.c.day)
    )


def publications_on(store, instance, day, after, through):
    symbol, end = instance["symbol"], _day(day)
    with store.db.connect() as conn:
        published = _published(symbol).where(
            updates.c.day <= end,
            receipts.c.known > _stamp(after),
            receipts.c.known <= _stamp(through),
        )
        for cur in conn.execute(published):
            if cur.day == end or cur.change["operation"] == "withdrawn":
                ref = {
                    "frameworkId": ID,
                    "stateId": cur.state,
                    "runId": cur.id,
                    "dataVersion": cur.version,
                    "ruleVersion": RULE,
                    "archiveDay": cur.day,
                    "sourceRetrievedAt": cur.retrieved,
                    "objectId": cur.change["objectId"],
                }
                yield _instant(cur.known), cur.change, ref


def observation_at(store, instance, day, through, source_ref=None):
    symbol, cutoff = instance["symbol"], _day(day)
    end = _stamp(through)
    with store.db.connect() as conn:
        if source_ref:
            r = _receipt(conn, source_ref["stateId"], end)
            if (r.symbol, r.id, r.version, cutoff) != (
                symbol,
                source_ref.get("runId"),
                source_ref.get("dataVersion"),
                source_ref.get("archiveDay"),
            ):
                raise KeyError("龙虎榜事件与冻结回执不符。")
            if (
                source_ref.get("ruleVersion", RULE) != RULE
                or source_ref.get("frameworkId", ID) != ID
            ):
                raise KeyError("龙虎榜事件与研究规则不符。")
            return _snapshot(r, cutoff)
        query = _days(symbol).where(receipts.c.known <= end, observations.c.day <= cutoff)
        latest = conn.execute(query.order_by(observations.c.day.desc()).limit(1)).first()
        if not latest:
            raise KeyError("截至该时点尚无该股票的龙虎榜覆盖。")
        rows = conn.execute(query.where(observations.c.day == latest.day)).all()
        lead = _preferred_source(rows)
        cur = _newest([r for r in rows if (r.ref["kind"], r.source) == lead])
        return get_snapshot(conn, cur.state, cur.day, known_at=end)
