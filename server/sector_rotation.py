"""Content-addressed SW2021 market windows and stock observations at their actual knowledge time."""

import re
from datetime import UTC, date, datetime, time

from sqlalchemy import JSON, Boolean, Column, ForeignKey, Index, Integer, String, Table, select

from market_research.data import SHANGHAI
from market_research.frameworks.contract import state_identity
from market_research.frameworks.sector_rotation import (
    BENCHMARK,
    ID,
    RULE,
    SAMPLING,
    definition,
    digest,
    iso,
    normalize,
    rows_for,
    transition,
)

from .store import schema

markets = Table(
    "research_sector_markets",
    schema,
    Column("id", String(64), primary_key=True),
    Column("payload", JSON, nullable=False),
)
receipts = Table(
    "research_sector_receipts",
    schema,
    Column("seq", Integer, primary_key=True),
    Column("id", String(64), unique=True, nullable=False),
    Column("state", String(64), unique=True, nullable=False),
    Column("symbol", String(16), nullable=False),
    Column("market", ForeignKey(markets.c.id), nullable=False),
    Column("membership", JSON, nullable=False),
    Column("first", String(10), nullable=False),
    Column("last", String(10), nullable=False),
    Column("ref", JSON, nullable=False),
    Column("source", String(128), nullable=False),
    Column("version", String(64), nullable=False),
    Column("retrieved", String(32), nullable=False),
    Column("known", String(32), nullable=False),
)
days = Table(
    "research_sector_observations",
    schema,
    Column("receipt", ForeignKey(receipts.c.id), primary_key=True),
    Column("day", String(10), primary_key=True),
    Column("head", Boolean, nullable=False),
    Column("has_previous", Boolean, nullable=False),
    Column("determinate", Boolean, nullable=False),
    Column("fact", JSON),
    Column("proof", String(64), nullable=False),
)
changes = Table(
    "research_sector_changes",
    schema,
    Column("receipt", ForeignKey(receipts.c.id), primary_key=True),
    Column("day", String(10), primary_key=True),
    Column("items", JSON, nullable=False),
)
Index("ix_sector_receipt_stock_known", receipts.c.symbol, receipts.c.known)
Index("ix_sector_observation_day", days.c.day)


def instant(value):
    t = datetime.fromisoformat(value) if isinstance(value, str) else value
    if not isinstance(t, datetime) or t.utcoffset() is None:
        raise ValueError("行业观察的知识时点必须含时区。")
    return t.astimezone(UTC)


def stamp(value):
    return instant(value).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _day(value):
    return value.isoformat() if type(value) is date else iso(value)


def _watermark(ref):
    m = re.fullmatch(r"([^:\s]+):(\d+)", ref.get("dataVersion", ""))
    if not m:
        raise ValueError("行业归档缺少固定的共享行情发布水位。")
    return m[1], int(m[2])


def _joined(symbol):
    return (
        select(
            receipts,
            days.c.day,
            days.c.has_previous,
            days.c.head,
            days.c.determinate,
            days.c.fact,
            days.c.proof,
        )
        .join_from(receipts, days, receipts.c.id == days.c.receipt)
        .where(receipts.c.symbol == symbol)
        .order_by(receipts.c.known, receipts.c.seq)
    )


def _event_changes(before, after):
    if before == after:
        return []

    def change(old, new):
        fact = new or old
        return {
            "layer": fact["kind"],
            "objectId": fact["id"],
            "confirmedAt": fact["date"],
            "before": old,
            "after": new,
            "operation": "revised" if old and new else "confirmed" if new else "withdrawn",
        }

    if before and after and before["id"] != after["id"]:
        return [change(before, None), change(None, after)]
    return [change(before, after)]


def ingest(conn, payload, *, retrieved_at, recorded_at, source_ref, mode):
    """The caller holds the research Store write transaction, including per-date revision decisions."""
    if mode != "tushare" or payload.get("source") != "market-data-service":
        raise ValueError("行业轮动正式归档仅接受共享行情服务的数据。")
    if (
        not isinstance(source_ref, dict)
        or source_ref.get("kind") != "market"
        or not source_ref.get("receiptId")
    ):
        raise ValueError("行业观察缺少来源回执。")
    epoch, revision = _watermark(source_ref)
    if source_ref["receiptId"] != digest([source_ref["dataVersion"], payload]):
        raise ValueError("行业行情的股票、窗口或内容与来源回执摘要不符。")
    market, membership = normalize(payload)
    symbol, end = payload["symbol"], payload["asOf"]
    first, last = market["days"][0]["date"], market["days"][-1]["date"]
    retrieved = stamp(retrieved_at)
    if (
        instant(retrieved) < datetime.combine(date.fromisoformat(last), time(15), SHANGHAI)
        or end > instant(retrieved).astimezone(SHANGHAI).date().isoformat()
    ):
        raise ValueError("归档早于所查询的行情或最后一个交易日的收盘。")
    known = max(retrieved, stamp(recorded_at))
    market_id = digest(market)
    version = digest([market_id, membership, symbol])
    ident = digest([symbol, first, end, source_ref["dataVersion"]])
    state = state_identity(
        framework=ID,
        symbol=symbol,
        sampling=SAMPLING,
        t0=first,
        parameters={**definition(symbol)["parameters"], "receipt": ident},
        rule_version=RULE,
        data_version=version,
    )
    with conn.begin_nested():
        old = conn.execute(select(receipts).where(receipts.c.id == ident)).first()
        if old:
            if old.state != state or old.ref["receiptId"] != source_ref["receiptId"]:
                raise ValueError("同一行业归档发布水位与窗口返回了不同的行情。")
            return get_snapshot(conn, state)
        if not conn.scalar(select(markets.c.id).where(markets.c.id == market_id)):
            conn.execute(markets.insert().values(id=market_id, payload=market))
        prior = conn.execute(
            _joined(symbol).where(
                days.c.day.between(first, last), days.c.head.is_(True), receipts.c.known <= known
            )
        ).all()
        proofs = dict(
            conn.execute(
                select(days.c.day, days.c.proof)
                .join_from(days, receipts)
                .where(
                    receipts.c.symbol == symbol,
                    days.c.day.between(first, last),
                    receipts.c.ref["dataVersion"].as_string() == source_ref["dataVersion"],
                )
            ).all()
        )
        heads, judged = {}, {}
        for r in prior:
            heads[r.day] = r
            if r.determinate:
                judged[r.day] = r.fact
        conn.execute(
            receipts.insert().values(
                id=ident,
                state=state,
                symbol=symbol,
                market=market_id,
                membership=membership,
                first=first,
                last=last,
                ref=source_ref,
                source=payload["source"],
                version=version,
                retrieved=retrieved,
                known=known,
            )
        )
        previous = None
        batch, events = [], []
        for raw, row in zip(market["days"], rows_for(market, membership), strict=True):
            day = row["date"]
            determinate, fact = transition(previous, row)
            proof = digest([market["sectors"], raw, row["industryCodes"]])
            if day in proofs and proof != proofs[day]:
                raise ValueError("同一发布水位含冲突的行业行情或归属。")
            prior = heads.get(day)
            head = True
            if prior:
                prior_epoch, prior_revision = _watermark(prior.ref)
                if prior_epoch == epoch:
                    head = revision > prior_revision or (
                        revision == prior_revision
                        and previous is not None
                        and not prior.has_previous
                    )
                else:
                    head = retrieved > prior.retrieved
            if head and determinate:
                mods = _event_changes(judged.get(day), fact)
                if mods:
                    events.append({"receipt": ident, "day": day, "items": mods})
            batch.append(
                {
                    "receipt": ident,
                    "day": day,
                    "has_previous": previous is not None,
                    "head": head,
                    "determinate": determinate,
                    "fact": fact,
                    "proof": proof,
                }
            )
            previous = row
        conn.execute(days.insert(), batch)
        if events:
            conn.execute(changes.insert(), events)
        return get_snapshot(conn, state)


def _fields(r, end):
    return {
        **definition(r.symbol),
        "stateId": r.state,
        "runId": r.id,
        "t0": r.first,
        "actualStart": r.first,
        "variant": "industry",
        "asOf": end,
        "dataVersion": r.version,
        "source": r.source,
        "sourceRetrievedAt": r.retrieved,
        "availableAt": r.known,
    }


def states(conn, symbol=None, *, known_at=None):
    q = select(receipts)
    if symbol is not None:
        q = q.where(receipts.c.symbol == symbol)
    if known_at is not None:
        q = q.where(receipts.c.known <= stamp(known_at))
    return {
        "states": [
            {**_fields(r, r.last), "firstObservation": r.first, "lastObservation": r.last}
            for r in conn.execute(q.order_by(receipts.c.known.desc(), receipts.c.seq.desc()))
        ]
    }


def _receipt(conn, state, known_at):
    q = select(receipts).where(receipts.c.state == state)
    if known_at is not None:
        q = q.where(receipts.c.known <= stamp(known_at))
    r = conn.execute(q).first()
    if not r:
        raise KeyError("该知识时点尚无指定的行业观察版本。")
    return r


def get_snapshot(conn, state_id, as_of=None, *, known_at=None):
    r = _receipt(conn, state_id, known_at)
    market = conn.scalar(select(markets.c.payload).where(markets.c.id == r.market))
    end = _day(as_of) if as_of is not None else r.last
    rows = [row for row in rows_for(market, r.membership) if row["date"] <= end]
    if not rows or rows[-1]["date"] != end:
        raise KeyError("选择日期不在这份行业行情归档的开市日内。")
    ref = {
        k: r.ref[k]
        for k in (
            "kind",
            "receiptId",
            "dataVersion",
            "calendar",
            "classification",
            "membershipSource",
        )
        if k in r.ref
    }
    summary = {k: v for k, v in rows[-1].items() if k not in ("pct", "close", "amount")}
    summary.update(
        benchmark=BENCHMARK,
        sourceRef=ref,
        sessionCount=len(rows),
        sectorCount=len(market["sectors"]),
    )
    return {
        **_fields(r, end),
        "summary": summary,
        "snapshot": {
            "sectors": market["sectors"],
            "rows": rows,
            "sourceRef": ref,
            "benchmark": BENCHMARK,
        },
    }


def get_events(conn, state_id, as_of=None, *, after=None, limit=50, known_at=None):
    r = _receipt(conn, state_id, known_at)
    end = _day(as_of) if as_of is not None else r.last
    if not conn.scalar(select(days.c.day).where(days.c.receipt == r.id, days.c.day == end)):
        raise KeyError("日期不在所选行业窗口内。")
    start = _day(after) if after else ""
    if type(limit) is not int or not 1 <= limit <= 100 or start > end:
        raise ValueError("行业事件查询起止日期或条数无效。")
    rows = conn.execute(
        select(changes)
        .where(changes.c.receipt == r.id, changes.c.day > start, changes.c.day <= end)
        .order_by(changes.c.day)
        .limit(limit + 1)
    ).all()
    return {
        **_fields(r, end),
        "events": [{"day": v.day, "type": "changes", "changes": v.items} for v in rows[:limit]],
        "nextAfter": rows[limit - 1].day if len(rows) > limit else None,
    }


def publications_on(store, instance, day, after, through):
    end = _day(day)
    with store.db.connect() as conn:
        q = (
            select(receipts, changes.c.day, changes.c["items"])
            .join(changes, changes.c.receipt == receipts.c.id)
            .where(
                receipts.c.symbol == instance["symbol"],
                changes.c.day <= end,
                receipts.c.known > stamp(after),
                receipts.c.known <= stamp(through),
            )
            .order_by(receipts.c.known, receipts.c.seq, changes.c.day)
        )
        for r in conn.execute(q):
            for item in r.items:
                if r.day == end or item["operation"] == "withdrawn":
                    ref = {
                        "frameworkId": ID,
                        "stateId": r.state,
                        "runId": r.id,
                        "dataVersion": r.version,
                        "ruleVersion": RULE,
                        "archiveDay": r.day,
                        "sourceRetrievedAt": r.retrieved,
                        "objectId": item["objectId"],
                    }
                    yield instant(r.known), item, ref


def observation_at(store, instance, day, through, source_ref=None):
    end = _day(day)
    with store.db.connect() as conn:
        if source_ref:
            r = _receipt(conn, source_ref["stateId"], through)
            if (
                r.symbol != instance["symbol"]
                or source_ref.get("archiveDay") != end
                or source_ref.get("runId") != r.id
                or source_ref.get("dataVersion") != r.version
                or source_ref.get("ruleVersion") != RULE
                or source_ref.get("frameworkId") != ID
            ):
                raise KeyError("行业事件与冻结的行情回执不匹配。")
            return get_snapshot(conn, r.state, end)
        latest = conn.execute(
            select(receipts.c.state, days.c.day)
            .join_from(receipts, days, days.c.receipt == receipts.c.id)
            .where(
                receipts.c.symbol == instance["symbol"],
                days.c.day <= end,
                receipts.c.known <= stamp(through),
                days.c.head.is_(True),
            )
            .order_by(days.c.day.desc(), receipts.c.known.desc(), receipts.c.seq.desc())
            .limit(1)
        ).first()
        if not latest:
            raise KeyError("截至该时点未取得这只股票的行业观察。")
        return get_snapshot(conn, latest.state, latest.day)
