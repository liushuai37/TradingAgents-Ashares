"""Point-in-time held-stock disclosure ledger and the audit opinion source."""

import asyncio
import contextlib
import json
import logging
import os
import re
import unicodedata
from datetime import UTC, date, datetime, time, timedelta
from http.client import HTTPException as TransportError
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, build_opener
from uuid import uuid4

from sqlalchemy import (
    and_,
    case,
    func,
    insert,
    or_,
    select,
    update,
)
from sqlalchemy.exc import SQLAlchemyError

from market_research.tushare import _NoRedirect

from . import position_risk as risk
from .held_disclosure_tables import DisclosureSource, ledger_tables
from .market_collection import SHANGHAI
from .portfolio import fills, ledger_query
from .portfolio_sessions import trade_links

log = logging.getLogger(__name__)
SOURCE = "fina_audit"
WINDOW = 400
LEASE = timedelta(minutes=2)
FRESH = timedelta(hours=2)
OK = ("observed", "empty")
REASONS = {
    "offline": "离线账户不采集真实审计意见。",
    "no_position": "此时点没有该策略的可核实持仓。",
    "waiting": "等待该股审计意见查询完成。",
    "unconfigured": "共享行情服务未启用此披露源或没有可用账户。",
    "unauthorized": "当前行情凭据无权读取该披露源。",
    "failed": "此次审计意见查询未能通过完整性核验。",
    "empty": "查询成功，公告日窗口内返回零条审计意见。",
    "observed": "已核对公告日窗口内返回的审计意见。",
    "stale": "最近一次披露轮询超过两小时，当前覆盖待核实。",
}


def classify(opinion):
    text = unicodedata.normalize("NFKC", opinion).strip().casefold()
    if text in {"adverse opinion", "disclaimer of opinion"}:
        return "adverse" if text == "adverse opinion" else "disclaimer"
    text = re.sub(r"\s+", "", text).translate(
        str.maketrans("無見發審計報類對負絕結論", "无见发审计报类对负绝结论")
    )
    text = re.sub(r"^(?:审计意见|查核意见|审计报告类型)[:：]", "", text)
    # Whole labels only. A narrative, negation, or qualified opinion mentioning one
    # of these terms does not establish a material audit conclusion.
    for label, meaning in (
        ("否定意见", "adverse"),
        ("否定查核意见", "adverse"),
        ("无法表示意见", "disclaimer"),
        ("无法发表意见", "disclaimer"),
        ("不表示意见", "disclaimer"),
        ("拒绝表示意见", "disclaimer"),
        ("无法表示查核意见", "disclaimer"),
    ):
        if text in {
            label,
            label + "审计报告",
            label + "的审计报告",
            label + "之审计报告",
            label + "之查核报告",
            label + "查核报告",
        }:
            return meaning
    return None


def _day(raw):
    if not isinstance(raw, str) or not re.fullmatch(r"\d{8}|\d{4}-\d{2}-\d{2}", raw):
        raise ValueError("invalid announcement date")
    return date.fromisoformat(raw).isoformat()


def _scope(conn, symbol, at):
    day = at.astimezone(SHANGHAI).date()
    positions = risk._load_positions(conn, "tushare", [symbol], day, at)
    return {
        p["cycle"]: (key[1], p)
        for key, p in positions.items()
        if p["verified"] and p["cycle"] and p["quantity"] > 0
    }


def _read(method, symbol, start, end, request_id=None, *, endpoint="audit-disclosures"):
    base = os.getenv("MARKET_DATA_URL", "http://127.0.0.1:8091").rstrip("/")
    parts = urlsplit(base)
    if (
        parts.scheme not in ("http", "https")
        or not parts.hostname
        or parts.username
        or parts.password
        or parts.query
        or parts.fragment
    ):
        return {"state": "unavailable", "reason": "feed_disabled"}
    params = {"symbol": symbol, "from": start, "to": end}
    if request_id:
        params["requestId"] = request_id
    headers = {"Accept": "application/json"}
    if token := os.getenv("MARKET_READ_TOKEN", "").strip():
        headers["Authorization"] = "Bearer " + token
    req = Request(
        base + f"/v1/market/{endpoint}?" + urlencode(params), method=method, headers=headers
    )
    try:
        with build_opener(_NoRedirect()).open(req, timeout=10) as response:
            raw = response.read(2 * 1024 * 1024 + 1)
            if len(raw) > 2 * 1024 * 1024:
                raise ValueError("oversize response")
            return json.loads(raw)
    except HTTPError as exc:
        exc.close()
        reason = {401: "permission", 403: "permission", 404: "feed_disabled", 429: "rate"}.get(
            exc.code, "transport"
        )
        return {"state": "blocked" if reason == "permission" else "unavailable", "reason": reason}


def _audit_document(raw):
    return _day(raw["ann_date"]) + "/" + _day(raw["end_date"])


def _audit_fields(raw):
    return {
        "endDate": _day(raw["end_date"]),
        "opinion": raw["audit_result"],
        "classification": classify(raw["audit_result"]),
    }


def _audit_rows(raw_rows, symbol, start, end, available):
    unique = {}
    for row in raw_rows:
        if (
            not isinstance(row, dict)
            or any(
                not isinstance(k, str)
                or not k.isascii()
                or v is not None
                and not isinstance(v, str)
                for k, v in row.items()
            )
            or row.get("ts_code") != symbol
            or not isinstance(row.get("audit_result"), str)
            or not row["audit_result"].strip()
            or len(row["audit_result"]) > 2000
        ):
            raise ValueError("invalid audit opinion")
        ann, period = _day(row["ann_date"]), _day(row["end_date"])
        if (
            not start <= ann <= end
            or period > ann
            or ann > available.astimezone(SHANGHAI).date().isoformat()
        ):
            raise ValueError("invalid source date")
        key = ann + "/" + period
        if key in unique and risk._hash(unique[key]) != risk._hash(row):
            raise ValueError("conflicting audit rows")
        unique[key] = row
    return [unique[key] for key in sorted(unique)]


def _message(value):
    if value["status"] == "missing":
        return f"{value['annDate']} 公告本次来源未返回，前次重大意见“{value['opinion']}”待核实。"
    if value["status"] == "withdrawn":
        return f"{value['annDate']} 公告的审计意见来源已订正或撤回。"
    prefix = "持仓首次核验" if value["status"] == "baseline" else "审计意见"
    return f"{value['annDate']} 公告，{value['endDate']} 报告期，{prefix}：{value['opinion']}。"


AUDIT = DisclosureSource(
    topic="disclosure",
    dataset=SOURCE,
    window=WINDOW,
    reasons=REASONS,
    tables=ledger_tables("disclosure", 22),
    normalize_rows=_audit_rows,
    document_key=_audit_document,
    project=_audit_fields,
    material_classes=frozenset({"adverse", "disclaimer"}),
    message=_message,
    read=_read,
    receipt_missing="此持仓周期没有留存在当时的审计意见采集回执。",
)


def _normalize(packet, symbol, start, end, at, *, feed=AUDIT):
    state = packet["state"]
    scope = {"symbol": symbol, "from": start, "to": end, "dataset": feed.dataset}
    if any(key in packet and packet[key] != value for key, value in scope.items()):
        raise ValueError("mismatched disclosure receipt scope")
    rid = packet.get("requestId")
    if rid is not None and (not isinstance(rid, str) or not rid or len(rid) > 160):
        raise ValueError("invalid upstream request")
    cov = {
        "source": feed.dataset,
        "sourceName": packet.get("source"),
        "requestId": rid,
        "from": start,
        "to": end,
        "checkedAt": risk._stamp(at),
        "firstSeenAt": None,
        "availableAt": None,
        "dataVersion": None,
        "count": None,
    }
    if state != "complete":
        why = packet.get("reason")
        if why in ("permission", "forbidden", "unauthorized", "no_authorized_account", "token"):
            status = "unauthorized"
        elif why in ("feed_disabled", "no_account", "not_configured"):
            status = "unconfigured"
        elif state in ("not_requested", "queued", "running"):
            status = "waiting"
        else:
            status = "failed"
        return {
            **cov,
            "state": status,
            "reason": feed.reasons[status],
            "upstreamState": state,
            "upstreamReason": why
            if isinstance(why, str) and re.fullmatch(r"[a-z_]{1,50}", why)
            else None,
        }, []
    available = risk._instant(packet.get("availableAt"))
    version = packet.get("dataVersion")
    if (
        not rid
        or not available
        or available > at
        or packet.get("symbol") != symbol
        or (packet.get("from"), packet.get("to")) != (start, end)
        or packet.get("dataset") != feed.dataset
        or not isinstance(packet.get("source"), str)
        or not packet["source"].strip()
        or not isinstance(version, str)
        or not re.fullmatch(r"[a-f0-9]{64}", version)
        or "nextCursor" not in packet
        or packet["nextCursor"] is not None
        or not isinstance(packet.get("rows"), list)
    ):
        raise ValueError("invalid archive coverage")
    rows = feed.normalize_rows(packet["rows"], symbol, start, end, available)
    if risk._hash(rows) != version:
        raise ValueError("packet did not match the immutable Java version")
    status = "observed" if rows else "empty"
    return {
        **cov,
        "state": status,
        "reason": feed.reasons[status],
        "upstreamState": state,
        "availableAt": risk._stamp(available),
        "count": len(rows),
        "firstSeenAt": risk._stamp(at),
        "dataVersion": version,
    }, rows


def _row_times(conn, rows, seen, *, feed=AUDIT):
    sources = feed.tables.sources
    if not rows:
        return {}
    symbol = rows[0]["ts_code"]
    by_digest = {risk._hash(raw): raw for raw in rows}
    known = dict(
        conn.execute(
            select(sources.c.digest, sources.c.first_seen).where(
                sources.c.symbol == symbol, sources.c.digest.in_(by_digest)
            )
        ).all()
    )
    fresh = [
        {"symbol": symbol, "digest": digest, "first_seen": seen, "raw": raw}
        for digest, raw in by_digest.items()
        if digest not in known
    ]
    if fresh:
        conn.execute(insert(sources), fresh)
        known.update((r["digest"], seen) for r in fresh)
    return known


def _link(conn, poll, coverage, raw_rows, positions, at, firsts=None, *, feed=AUDIT):
    links = feed.tables.links
    if not positions:
        return
    stamp = risk._stamp(at)
    existing = set(
        conn.scalars(
            select(links.c.cycle).where(links.c.poll == poll, links.c.cycle.in_(positions))
        )
    )
    positions = {k: v for k, v in positions.items() if k not in existing}
    if not positions:
        return
    success = coverage["state"] in OK
    if success and firsts is None:
        firsts = _row_times(conn, raw_rows, coverage["firstSeenAt"], feed=feed)
    for cycle, (strategy, p) in positions.items():
        conn.execute(
            insert(links).values(cycle=cycle, session=p["session"], poll=poll, recorded=stamp)
        )
        if success:
            _record_rows(
                conn, poll, coverage, raw_rows, firsts, cycle, strategy, p, stamp, feed=feed
            )


def _record_rows(conn, poll, cov, raw_rows, firsts, cycle, strategy, p, stamp, *, feed=AUDIT):
    links = feed.tables.links
    polls = feed.tables.polls
    records = feed.tables.records
    current = {feed.document_key(raw): raw for raw in raw_rows}
    previous = (
        select(func.max(records.c.seq)).where(records.c.cycle == cycle).group_by(records.c.document)
    )
    old = {
        r.document: r.payload
        for r in conn.execute(
            select(records.c.document, records.c.payload).where(
                records.c.seq.in_(previous),
                records.c.ann.between(cov["from"], cov["to"]) | records.c.document.in_(current),
            )
        )
    }
    opening = conn.execute(
        select(fills.c.symbol, fills.c.date, trade_links.c.recorded_at)
        .join(trade_links, trade_links.c.trade == fills.c.id)
        .where(fills.c.id == cycle)
    ).one()
    had_cover = (
        conn.scalar(
            select(links.c.seq)
            .join(polls, polls.c.id == links.c.poll)
            .where(
                links.c.cycle == cycle,
                links.c.poll != poll,
                polls.c.coverage["state"].as_string().in_(OK),
            )
            .limit(1)
        )
        is not None
    )
    for key in sorted(old.keys() | current.keys()):
        raw, prior = current.get(key), old.get(key)
        absent = raw is None
        if (
            absent
            and prior.get("absent")
            or (not absent and prior and not prior["absent"] and raw == prior["raw"])
        ):
            continue
        if absent:
            raw = prior["raw"]
        ann = _day(raw["ann_date"])
        fields = feed.project(raw)
        old_severity = prior.get("classification") if prior else None
        severity = fields["classification"]
        old_material = old_severity in feed.material_classes
        material = severity in feed.material_classes
        related = (prior.get("alertId") or prior.get("relatedAlertId")) if prior else None
        first_seen = prior["firstSeenAt"] if absent else firsts[risk._hash(raw)]
        known_before_open = risk._instant(first_seen) <= risk._instant(opening.recorded_at)
        opened_before = not known_before_open and ann > opening.date
        new_evidence = ann >= opening.date and first_seen == stamp
        if absent:
            status = "missing"
        elif old_material and not material:
            status = "withdrawn"
        elif prior and prior["absent"] and raw == prior["raw"]:
            status = "restored"
        elif (
            material
            and severity != old_severity
            and (had_cover or opened_before)
            and (not feed.new_evidence_alerts_only or new_evidence)
            and (prior or not known_before_open)
        ):
            status = "alert"
        elif prior:
            status = "revised"
        else:
            status = "baseline"
        ident = str(uuid4())
        value = {
            "id": ident,
            "mode": "tushare",
            "symbol": opening.symbol,
            "strategy": strategy,
            "cycleId": cycle,
            "sessionId": p["session"],
            "quantity": p["quantity"],
            "source": feed.dataset,
            "sourceName": cov["sourceName"],
            "requestId": cov["requestId"],
            "dataVersion": cov["dataVersion"],
            "availableAt": cov["availableAt"],
            "annDate": ann,
            "annPrecision": "day",
            **fields,
            "raw": raw,
            "priorClassification": old_severity,
            "status": status,
            "absent": absent,
            "openingDate": opening.date,
            "announcementRelation": "earlier_day"
            if ann < opening.date
            else "later_day"
            if ann > opening.date
            else "same_day",
            "riskSince": (prior["riskSince"] if prior and old_severity == severity else stamp)
            if material
            else None,
            "rawDataVersion": prior["rawDataVersion"] if absent else cov["dataVersion"],
            "rawAvailableAt": prior["rawAvailableAt"] if absent else cov["availableAt"],
            "firstSeenAt": first_seen,
            "recordedAt": stamp,
            "priorId": prior["id"] if prior else None,
            "alertId": ident if status == "alert" else None,
            "relatedAlertId": related,
        }
        conn.execute(
            insert(records).values(
                id=ident,
                symbol=opening.symbol,
                strategy=strategy,
                cycle=cycle,
                session=p["session"],
                document=key,
                ann=ann,
                recorded=stamp,
                poll=poll,
                payload=value,
            )
        )


def _window(day, *, feed=AUDIT):
    return (day - timedelta(days=feed.window - 1)).isoformat(), day.isoformat()


def _claim(store, symbol, at, *, feed=AUDIT):
    polls = feed.tables.polls
    work = feed.tables.work
    day = at.astimezone(SHANGHAI).date()
    start, end = _window(day, feed=feed)
    hour = at.astimezone(UTC).strftime("%Y-%m-%dT%H")
    with store._write() as conn:
        active = _scope(conn, symbol, at)
        if not active:
            return None
        old = conn.scalar(select(work.c.state).where(work.c.symbol == symbol)) or {}
        if old.get("lease") and risk._instant(old["expires"]) > at:
            return None
        same = old.get("from") == start and old.get("to") == end
        resume = (
            old.get("pending")
            and old.get("requestId")
            and old.get("submittedAt")
            and timedelta() <= at - risk._instant(old["submittedAt"]) < timedelta(hours=2)
        )
        if (same or resume) and old.get("next") and risk._instant(old["next"]) > at:
            # A newly opened holding also receives the latest coverage of this stock.
            # Linking a previously successful snapshot does not create a new source request.
            cached = (
                conn.execute(
                    select(polls).where(
                        polls.c.id == old.get("poll"), polls.c.recorded <= risk._stamp(at)
                    )
                )
                .mappings()
                .first()
            )
            if cached:
                _link(conn, cached["id"], cached["coverage"], cached["rows"], active, at, feed=feed)
            return None
        if old.get("checkedAt") and risk._instant(old["checkedAt"]) > at:
            return None
        rid = old.get("requestId") if resume else None
        if resume:
            start, end, hour = old["from"], old["to"], old["hour"]
        lease = str(uuid4())
        state = {
            **old,
            "from": start,
            "to": end,
            "hour": hour,
            "lease": lease,
            "expires": risk._stamp(at + LEASE),
        }
        if old:
            conn.execute(update(work).where(work.c.symbol == symbol).values(state=state))
        else:
            conn.execute(insert(work).values(symbol=symbol, state=state))
        return {
            "lease": lease,
            "cycles": set(active),
            "from": start,
            "to": end,
            "requestId": rid,
            "hour": hour,
            "submittedAt": old["submittedAt"] if resume else risk._stamp(at),
        }


def _failure(start, end, at, *, feed=AUDIT):
    cov, _ = _normalize(
        {"state": "failed", "reason": "invalid_response"}, "", start, end, at, feed=feed
    )
    return cov, []


def poll_symbol(store, symbol, *, at=None, read=None, mode="tushare", feed=AUDIT):
    """Reserve a stock once across workers, perform no network I/O inside the write transaction."""
    polls = feed.tables.polls
    versions = feed.tables.versions
    work = feed.tables.work
    if (
        mode != "tushare"
        or at is not None
        and read is None
        or not re.fullmatch(r"\d{6}\.(SH|SZ|BJ)", symbol)
    ):
        return None
    started = risk._instant(at or risk._now())
    if not started or started > risk._now():
        return None
    claim = _claim(store, symbol, started, feed=feed)
    if not claim:
        return None
    start, end = claim["from"], claim["to"]
    try:
        packet = (read or feed.read)(
            "GET" if claim["requestId"] else "POST", symbol, start, end, claim["requestId"]
        )
    except (TransportError, OSError, ValueError, TypeError):
        packet = {"state": "failed", "reason": "transport"}
    with store._write() as conn:
        received = started if at else risk._now()
        state = conn.scalar(select(work.c.state).where(work.c.symbol == symbol))
        if not state or state.get("lease") != claim["lease"] or received < started:
            return None
        try:
            if claim["requestId"] and packet.get("requestId") not in (claim["requestId"], None):
                raise ValueError("mismatched request")
            coverage, rows = _normalize(packet, symbol, start, end, received, feed=feed)
            if coverage["state"] in OK:
                prior = (
                    conn.execute(
                        select(versions).where(
                            versions.c.symbol == symbol,
                            versions.c.version == coverage["dataVersion"],
                        )
                    )
                    .mappings()
                    .first()
                )
                if prior:
                    coverage["firstSeenAt"] = prior["first_seen"]
                else:
                    conn.execute(
                        insert(versions).values(
                            symbol=symbol,
                            version=coverage["dataVersion"],
                            first_seen=coverage["firstSeenAt"],
                        )
                    )
        except (ValueError, TypeError, KeyError, AttributeError):
            coverage, rows = _failure(start, end, received, feed=feed)
        ident = str(uuid4())
        conn.execute(
            insert(polls).values(
                id=ident,
                symbol=symbol,
                recorded=risk._stamp(received),
                coverage=coverage,
                rows=rows,
            )
        )
        eligible = {
            cycle: position
            for cycle, position in _scope(conn, symbol, received).items()
            if cycle in claim["cycles"]
        }
        firsts = _row_times(conn, rows, risk._stamp(received), feed=feed)
        _link(conn, ident, coverage, rows, eligible, received, firsts, feed=feed)
        pending = coverage["state"] == "waiting" or coverage.get("upstreamReason") == "transport"
        next_time = (
            received + timedelta(minutes=1)
            if pending
            else received.astimezone(UTC).replace(minute=0, second=0, microsecond=0)
            + timedelta(hours=1)
        )
        if not pending and received.astimezone(UTC).strftime("%Y-%m-%dT%H") != claim["hour"]:
            next_time = received
        conn.execute(
            update(work)
            .where(work.c.symbol == symbol)
            .values(
                state={
                    "hour": claim["hour"],
                    "from": start,
                    "to": end,
                    "lease": None,
                    "requestId": coverage.get("requestId") or claim["requestId"],
                    "checkedAt": risk._stamp(received),
                    "next": risk._stamp(next_time),
                    "poll": ident,
                    "pending": pending,
                    "submittedAt": claim["submittedAt"],
                }
            )
        )
        return coverage


def held_symbols(store, at):
    local = at.astimezone(SHANGHAI)
    day = local.date().isoformat()
    quantity = fills.c.payload["quantity"].as_integer()
    signed = case((fills.c.payload["side"].as_string() == "buy", quantity), else_=-quantity)
    open_symbols = (
        select(fills.c.symbol)
        .outerjoin(trade_links, trade_links.c.trade == fills.c.id)
        .where(
            fills.c.mode == "tushare",
            (fills.c.date < day)
            | ((fills.c.date == day) & (fills.c.time <= local.strftime("%H:%M:%S"))),
            trade_links.c.recorded_at <= risk._stamp(at),
        )
        .group_by(fills.c.symbol, fills.c.payload["strategy"].as_string())
        .having(func.sum(signed) > 0)
    )
    # Earlier imports can have a timezone offset instead of the canonical UTC text
    # used by the grouped fast path. Recheck their stocks against the actual clock.
    imported = (
        select(fills.c.symbol)
        .join(trade_links, trade_links.c.trade == fills.c.id)
        .where(
            fills.c.mode == "tushare",
            fills.c.date <= day,
            (func.length(trade_links.c.recorded_at) != 27)
            | (~trade_links.c.recorded_at.endswith("Z")),
        )
    )
    with store.db.connect() as conn:
        rows = conn.execute(
            ledger_query("tushare").where(
                fills.c.date <= day, fills.c.symbol.in_(open_symbols.union(imported))
            )
        ).mappings()
        return sorted(
            {
                sym
                for (sym, _), p in risk._positions(rows, at).items()
                if p["verified"] and p["cycle"] and p["quantity"] > 0
            }
        )


async def run_disclosures(store, stop, *, feed=AUDIT):
    while not stop.is_set():
        try:
            for symbol in await asyncio.to_thread(held_symbols, store, risk._now()):
                if stop.is_set():
                    return
                await asyncio.to_thread(poll_symbol, store, symbol, feed=feed)
        except SQLAlchemyError:
            log.exception("持仓披露监控暂时无法读写数据库")
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), timeout=60)


def _latest_coverage(conn, cycles, at, *, feed=AUDIT):
    links = feed.tables.links
    polls = feed.tables.polls
    if not cycles:
        return {}
    latest = (
        select(func.max(links.c.seq))
        .where(links.c.cycle.in_(cycles), links.c.recorded <= risk._stamp(at))
        .group_by(links.c.cycle)
    )
    return {
        r.cycle: {**r.coverage, "linkedAt": r.recorded}
        for r in conn.execute(
            select(links.c.cycle, links.c.recorded, polls.c.coverage)
            .join(polls, polls.c.id == links.c.poll)
            .where(links.c.seq.in_(latest), polls.c.recorded <= risk._stamp(at))
        )
    }


def _coverage(mode, p, value, day, at, *, feed=AUDIT):
    status = (
        "offline" if mode != "tushare" else "no_position" if not p or not p["cycle"] else "waiting"
    )
    start, end = _window(day, feed=feed)
    base = {
        "state": status,
        "reason": feed.reasons[status],
        "source": feed.dataset,
        "sourceName": None,
        "requestId": None,
        "from": start if status == "waiting" else None,
        "to": end if status == "waiting" else None,
        "count": None,
        "firstSeenAt": None,
        "checkedAt": None,
        "linkedAt": None,
        "availableAt": None,
        "dataVersion": None,
    }
    if mode == "tushare" and p and not p["verified"]:
        return {**base, "state": "waiting", "reason": "历史成交的时间或归属待核实。"}
    if not value or status != "waiting":
        return base
    if at - risk._instant(value["checkedAt"]) > FRESH:
        return {
            **value,
            "state": "stale",
            "reason": feed.reasons["stale"],
            "lastState": value["state"],
        }
    return value


def read_disclosures(
    conn,
    mode,
    symbol,
    strategy,
    *,
    as_of=None,
    known_at=None,
    offset=0,
    limit=20,
    session_id=None,
    feed=AUDIT,
):
    records = feed.tables.records
    day, at = risk._boundary(as_of, known_at)
    p = risk._load_positions(conn, mode, [symbol], day, at).get((symbol, strategy))
    if session_id and (not p or not p["verified"] or p["session"] != session_id):
        p = None
    cycle = p["cycle"] if p and p["verified"] else None
    coverage = _coverage(
        mode,
        p,
        _latest_coverage(conn, [cycle], at, feed=feed).get(cycle) if cycle else None,
        day,
        at,
        feed=feed,
    )
    values = []
    if mode == "tushare" and (not session_id or cycle):
        q = select(records.c.payload).where(
            records.c.symbol == symbol,
            records.c.strategy == strategy,
            records.c.recorded <= risk._stamp(at),
            records.c.ann <= day.isoformat(),
        )
        if session_id:
            q = q.where(records.c.session == session_id, records.c.cycle == cycle)
        values = list(
            conn.scalars(
                q.order_by(records.c.recorded.desc(), records.c.seq.desc())
                .offset(offset)
                .limit(limit + 1)
            )
        )
    return {
        "mode": mode,
        "symbol": symbol,
        "strategy": strategy,
        "asOf": day.isoformat(),
        "knownAt": risk._stamp(at),
        "cycleId": cycle,
        "sessionId": p["session"] if cycle else None,
        "quantity": max(0, p["quantity"]) if p else 0,
        "positionVerified": not p or p["verified"],
        "state": coverage["state"],
        "stateReason": coverage["reason"],
        "coverage": coverage,
        "records": values[:limit],
        "nextOffset": offset + limit if len(values) > limit else None,
    }


def disclosure_overview(conn, mode, day, at, strategy_positions, *, feed=AUDIT):
    records = feed.tables.records
    if mode != "tushare":
        return []
    keys = {
        (p["symbol"], p["strategy"]) for p in strategy_positions if (p.get("quantity") or 0) > 0
    }
    if not keys:
        return []
    day, at = risk._boundary(day, at)
    ps = risk._load_positions(conn, mode, {s for s, _ in keys}, day, at)
    cycles = {
        p["cycle"]: (key, p)
        for key, p in ps.items()
        if key in keys and p["verified"] and p["cycle"]
    }
    if not cycles:
        return []
    covers = _latest_coverage(conn, cycles, at, feed=feed)
    newest = (
        select(func.max(records.c.seq))
        .where(
            records.c.cycle.in_(cycles),
            records.c.ann <= day.isoformat(),
            records.c.recorded <= risk._stamp(at),
        )
        .group_by(records.c.cycle, records.c.document)
    )
    items = []
    for v in conn.scalars(
        select(records.c.payload).where(records.c.seq.in_(newest)).order_by(records.c.seq.desc())
    ):
        if v["classification"] in feed.material_classes:
            outside = v["annDate"] < _window(day, feed=feed)[0]
            if feed.new_evidence_alerts_only and (
                outside or not (v["alertId"] or v["relatedAlertId"])
            ):
                continue
            items.append(
                {
                    "symbol": v["symbol"],
                    "strategy": v["strategy"],
                    "sessionId": v["sessionId"],
                    "cycleId": v["cycleId"],
                    "kind": feed.topic + "_missing"
                    if v["absent"] or outside
                    else feed.topic + "_" + v["classification"],
                    "message": feed.message(v)
                    + (" 当前公告日窗口已不再覆盖此记录。" if outside else ""),
                    "at": v["riskSince"],
                    "alertId": v["alertId"] or v["relatedAlertId"],
                    feed.topic: v,
                }
            )
    for cycle, ((symbol, strategy), p) in sorted(cycles.items()):
        cov = _coverage(mode, p, covers.get(cycle), day, at, feed=feed)
        if cov["state"] not in OK:
            items.append(
                {
                    "symbol": symbol,
                    "strategy": strategy,
                    "cycleId": cycle,
                    "sessionId": p["session"],
                    "kind": feed.topic + "_" + cov["state"],
                    "message": cov["reason"],
                    "at": cov["checkedAt"] or risk._stamp(p["lastTrade"]),
                    "alertId": None,
                    "coverage": cov,
                }
            )
    return items


def _intervals(session, rows, as_of, now):
    if session["mode"] != "tushare":
        return {}, None
    until = min(now, datetime.combine(date.fromisoformat(as_of), time.max, SHANGHAI))
    cycles, held, uncertain = {}, {}, set()
    for r in rows:
        if (
            r["session_id"] != session["id"]
            or r["symbol"] != session["symbol"]
            or r["mode"] != session["mode"]
        ):
            continue
        at = risk._instant(f"{r['date']}T{r['time']}+08:00")
        known = risk._instant(r["recorded_at"])
        if not at or at > until or known and known > until:
            continue
        strategy = r["payload"].get("strategy", "未分配")
        if not known:
            uncertain.add(strategy)
            continue
        cycle, qty = held.get(strategy, (None, 0))
        if qty == 0 and r["payload"]["side"] == "buy":
            cycle = r["id"]
            cycles[cycle] = {
                "cycleId": cycle,
                "sessionId": session["id"],
                "symbol": session["symbol"],
                "strategy": strategy,
                "openedAt": risk._stamp(at),
                "openedRecordedAt": risk._stamp(known),
                "closedAt": None,
            }
        qty += r["payload"]["quantity"] * (1 if r["payload"]["side"] == "buy" else -1)
        if qty == 0 and cycle:
            cycles[cycle]["closedAt"] = risk._stamp(at)
        if qty < 0:
            uncertain.add(strategy)
        held[strategy] = (cycle, qty)
    return {c: p for c, p in cycles.items() if p["strategy"] not in uncertain}, until


def _in_intervals(cycles, until, cycle_col, stamp_col):
    return or_(
        *(
            and_(
                cycle_col == cycle,
                stamp_col >= max(p["openedAt"], p["openedRecordedAt"]),
                stamp_col <= min(p["closedAt"] or risk._stamp(until), risk._stamp(until)),
            )
            for cycle, p in cycles.items()
        )
    )


def session_disclosure_coverage(conn, session, rows, as_of, now, *, feed=AUDIT):
    links = feed.tables.links
    polls = feed.tables.polls
    cycles, until = _intervals(session, rows, as_of, now)
    if not cycles:
        return []
    latest = (
        select(func.max(links.c.seq))
        .where(
            links.c.session == session["id"],
            _in_intervals(cycles, until, links.c.cycle, links.c.recorded),
        )
        .group_by(links.c.cycle)
    )
    found = {
        r.cycle: {**r.coverage, "linkedAt": r.recorded}
        for r in conn.execute(
            select(links.c.cycle, links.c.recorded, polls.c.coverage)
            .join(polls, polls.c.id == links.c.poll)
            .where(links.c.seq.in_(latest), polls.c.recorded <= risk._stamp(until))
        )
    }
    missing = {
        "state": "unverified",
        "reason": feed.receipt_missing,
        "source": feed.dataset,
        "checkedAt": None,
        "linkedAt": None,
        "dataVersion": None,
        "count": None,
        "from": None,
        "to": None,
        "requestId": None,
        "firstSeenAt": None,
        "availableAt": None,
        "sourceName": None,
    }
    return [{**p, "coverage": found.get(c, missing)} for c, p in cycles.items()]


def session_disclosures(conn, session, rows, as_of, now, *, coverage=None, feed=AUDIT):
    records = feed.tables.records
    cycles, until = _intervals(session, rows, as_of, now)
    if not cycles:
        return []
    q = (
        select(records.c.payload)
        .where(
            records.c.session == session["id"],
            records.c.symbol == session["symbol"],
            records.c.ann <= as_of,
            _in_intervals(cycles, until, records.c.cycle, records.c.recorded),
        )
        .order_by(records.c.seq)
    )
    items = [
        {
            "source": feed.topic,
            "kind": feed.topic + "_missing"
            if v["absent"]
            else feed.topic + "_" + (v["classification"] or "withdrawn"),
            "day": risk._instant(v["recordedAt"]).astimezone(SHANGHAI).date().isoformat(),
            "message": feed.message(v),
            "strategy": v["strategy"],
            "firstAt": v["recordedAt"],
            "lastAt": v["recordedAt"],
            "alertId": v["alertId"],
            "relatedAlertId": v["relatedAlertId"],
            "riskEvidence": {feed.topic: v},
        }
        for v in conn.scalars(q)
        if v["classification"] in feed.material_classes
        or v["priorClassification"] in feed.material_classes
    ]
    if coverage is None:
        coverage = session_disclosure_coverage(conn, session, rows, as_of, now, feed=feed)
    for p in coverage:
        cov = p["coverage"]
        if cov["state"] in ("unconfigured", "unauthorized", "failed"):
            linked = cov["linkedAt"]
            items.append(
                {
                    "source": feed.topic + "_coverage",
                    "kind": feed.topic + "_" + cov["state"],
                    "message": cov["reason"],
                    "day": risk._instant(linked).astimezone(SHANGHAI).date().isoformat(),
                    "strategy": p["strategy"],
                    "firstAt": linked,
                    "lastAt": linked,
                    "alertId": None,
                    "relatedAlertId": None,
                    "riskEvidence": {feed.topic + "Coverage": p},
                }
            )
    return sorted(items, key=lambda item: item["firstAt"])
