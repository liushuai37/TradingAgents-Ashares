"""Broker-confirmed CNY dividends and bonus shares in the single-account strategy ledger."""

import json
from contextlib import nullcontext
from datetime import UTC, date as Date, datetime
from decimal import Decimal
from typing import Literal
from uuid import NAMESPACE_URL, uuid5

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import (
    JSON,
    Column,
    ForeignKey,
    Index,
    Integer,
    String,
    Table,
    UniqueConstraint,
    func,
    insert,
    select,
    true,
)

from .portfolio_ledger import cutoff_time, ledger_query, partition_ledger
from .portfolio_sessions import _change_monitor, utc_stamp
from .store import research_sessions, schema, session_archives

receipts = Table(
    "research_portfolio_distributions",
    schema,
    Column("seq", Integer, primary_key=True),
    Column("id", String(36), nullable=False, unique=True),
    Column("mode", String(8), nullable=False),
    Column("symbol", String(12), nullable=False),
    Column("reference", String(160), nullable=False),
    Column("credit_date", String(10), nullable=False),
    Column("recorded_at", String(32), nullable=False),
    Column("payload", JSON, nullable=False),
    UniqueConstraint("mode", "symbol", "reference"),
    Index("research_distribution_date", "mode", "credit_date", "seq"),
)
request_keys = Table(
    "research_distribution_requests",
    schema,
    Column("request_key", String(160), primary_key=True),
    Column(
        "receipt", String(36), ForeignKey("research_portfolio_distributions.id"), nullable=False
    ),
)


class DistributionInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    mode: Literal["offline", "tushare"]
    symbol: str = Field(pattern=r"^[0-9]{6}\.(SH|SZ|BJ)$")
    recordDate: Date
    creditDate: Date
    cashAmount: Decimal = Field(ge=0, max_digits=16, decimal_places=2)
    bonusShares: int = Field(strict=True, ge=0, le=1_000_000_000)
    reference: str = Field(min_length=1, max_length=160, pattern=r"^[^\x00-\x1f\x7f]+$")

    @model_validator(mode="after")
    def dates_and_amount(self):
        if self.creditDate < self.recordDate or (not self.cashAmount and not self.bonusShares):
            raise ValueError("到账日须在股权登记日或之后，实收现金或股数至少有一项大于零。")
        return self


def _terms(data):
    result = data.model_dump(mode="json")
    result["cashAmount"] = format(data.cashAmount or Decimal(0), ".2f")
    return result


def _id(*parts):
    return str(
        uuid5(NAMESPACE_URL, json.dumps(["broker-distribution", *parts], ensure_ascii=False))
    )


def _query(mode, *, through=None, known_at=None, symbol=None, symbols=None):
    q = select(receipts).where(receipts.c.mode == mode)
    if through is not None:
        q = q.where(receipts.c.credit_date <= str(through))
    if symbol is not None:
        q = q.where(receipts.c.symbol == symbol)
    if symbols is not None:
        q = q.where(receipts.c.symbol.in_(symbols))
    if known_at is not None:
        # Only actual arrivals can be booked. Every receipt's recorded_at is on or after its effective instant.
        cutoff = cutoff_time(known_at)
        q = q.where(
            receipts.c.recorded_at
            <= cutoff.isoformat(timespec="microseconds").replace("+00:00", "Z")
        )
    return q


def _rows(conn, mode, **filters):
    q = _query(mode, **filters).with_only_columns(receipts.c.seq, receipts.c.payload)
    return conn.execute(q.order_by(receipts.c.credit_date, receipts.c.seq))


def distribution_receipts(conn, mode, *, through=None, known_at=None, symbol=None, session_id=None):
    result = []
    for _, event in _rows(conn, mode, through=through, known_at=known_at, symbol=symbol):
        if session_id is None:
            result.append(event)
            continue
        allocations = [
            a for a in event["allocations"] if session_id in (a["sessionId"], a["creditSessionId"])
        ]
        if allocations:
            result.append({**event, "allocations": allocations})
    return result


def list_distributions(
    store, mode, as_of, *, known_at=None, symbol=None, offset=0, limit=20, connection=None
):
    with store.db.connect() if connection is None else nullcontext(connection) as conn:
        base = _query(mode, through=as_of, known_at=known_at, symbol=symbol)
        page = (
            base.order_by(receipts.c.credit_date.desc(), receipts.c.seq.desc())
            .limit(limit)
            .offset(offset)
            .subquery()
        )
        total = base.with_only_columns(func.count(receipts.c.seq).label("count")).subquery()
        q = (
            select(total.c.count, page.c.payload)
            .select_from(total.outerjoin(page, true()))
            .order_by(page.c.credit_date.desc(), page.c.seq.desc())
        )
        rows = conn.execute(q).all()
        return {
            "total": rows[0][0],
            "rows": [payload for _, payload in rows if payload is not None],
            "offset": offset,
            "limit": limit,
        }


def _movements(events, include_cash_only=False):
    rows = []
    for seq, event in events:
        for a in event["allocations"]:
            if not a["bonusShares"] and not (include_cash_only and Decimal(a["cashAmount"])):
                continue
            info = {
                "date": event["creditDate"],
                "time": event["effectiveTime"],
                "strategy": a["strategy"],
                "side": "distribution",
                "quantity": a["bonusShares"],
                "cashAmount": a["cashAmount"],
                "sourceSessionId": a["sessionId"],
                "sourceCycleId": a["cycleId"],
                "distributionId": event["id"],
                "recordDate": event["recordDate"],
            }
            rows.append(
                {
                    "id": _id(event["id"], a["strategy"]),
                    "seq": seq,
                    "mode": event["mode"],
                    "symbol": event["symbol"],
                    "session_id": a["creditSessionId"],
                    "cycle_id": a["creditCycleId"],
                    "recorded_at": event["recordedAt"],
                    "date": info["date"],
                    "time": info["time"],
                    "payload": info,
                }
            )
    return rows


def distribution_movements(
    conn, mode, *, through=None, known_at=None, symbol=None, symbols=None, include_cash_only=False
):
    return _movements(
        _rows(conn, mode, through=through, known_at=known_at, symbol=symbol, symbols=symbols),
        include_cash_only,
    )


def portfolio_distributions(conn, mode, through, known_at):
    events = list(_rows(conn, mode, through=through, known_at=known_at))
    return [event for _, event in events], _movements(events, include_cash_only=True)


def _order(row):
    # Day-only credits are available before the day's fills. A same-day entitlement follows all registration-day fills.
    phase = (
        (1 if row["date"] == row["payload"]["recordDate"] else -1)
        if row["payload"]["side"] == "distribution"
        else 0
    )
    return row["date"], row["time"], phase, row["seq"]


def merge_movements(rows, movements):
    return sorted([*rows, *movements], key=_order)


def _split(units, positions):
    total = sum(p[0] for p in positions.values())
    divided = {s: divmod(units * p[0], total) for s, p in positions.items()}
    result = {s: n for s, (n, _) in divided.items()}
    for s in sorted(divided, key=lambda s: (-divided[s][1], s))[: units - sum(result.values())]:
        result[s] += 1
    return result


def _owners(rows):
    positions = {}
    for row in rows:
        f = row["payload"]
        key = f.get("strategy", "未分配")
        qty, sid, cycle = positions.get(key, (0, None, None))
        if not qty:
            sid, cycle = row["session_id"], row.get("cycle_id") or row["id"]
        if sid != row["session_id"]:
            raise HTTPException(409, "同一策略的连续持仓包含多个会话，请核对成交归属和到账日。")
        qty += -f["quantity"] if f["side"] == "sell" else f["quantity"]
        if qty < 0:
            raise HTTPException(409, "成交及分配按时间回放后持仓不足。")
        positions[key] = (qty, sid, cycle)
    return {s: p for s, p in positions.items() if p[0]}


def _basis_before_credit(event, seq, trades, events):
    day = event["creditDate"]
    # A same-day post-close credit does not increase its own or any co-registered entitlement.
    other = [(n, e) for n, e in events if e["id"] != event["id"]]
    history = merge_movements(trades, _movements(other))
    basis = _owners(
        r
        for r in history
        if r["date"] <= event["recordDate"]
        and not (r["date"] == event["recordDate"] and _order(r)[2] == 1)
    )
    key = (day, event["effectiveTime"], 1 if day == event["recordDate"] else -1, seq)
    before = _owners(r for r in history if _order(r) < key)
    return basis, before


def _prepare(conn, data, known_at=None):
    from .portfolio import fills

    event = _terms(data)
    event["id"] = _id(data.mode, data.symbol, data.reference)
    cutoff = cutoff_time(known_at) if known_at else datetime.now(UTC)
    trades, unknown, _ = partition_ledger(
        conn,
        ledger_query(data.mode, cutoff, through=event["creditDate"]).where(
            fills.c.symbol == data.symbol
        ),
        cutoff,
    )
    event["effectiveTime"] = "00:00:00"
    if data.creditDate == data.recordDate:
        # The broker supplies a date. Freeze a post-close boundary after all already observed registration-day fills.
        event["effectiveTime"] = max(
            ["15:00:00", *(r["time"] for r in trades if r["date"] == event["recordDate"])]
        )
    if datetime.fromisoformat(f"{event['creditDate']}T{event['effectiveTime']}+08:00") > cutoff:
        raise HTTPException(422, "此观察时刻尚未到实际到账时点。")
    if unknown:
        raise HTTPException(409, "相关成交缺少可核实的录入时间，无法在该时点分摊。")
    events = list(
        _rows(conn, data.mode, through=event["creditDate"], known_at=known_at, symbol=data.symbol)
    )
    basis, before = _basis_before_credit(
        event, max((n for n, _ in events), default=0) + 1, trades, events
    )
    if not basis:
        raise HTTPException(409, "股权登记日收盘没有该股票的持仓。")
    cash = _split(int(data.cashAmount * 100), basis)
    shares = _split(data.bonusShares, basis)
    allocations = []
    for strategy, (qty, sid, cycle) in sorted(basis.items()):
        dest, dest_cycle = sid, cycle
        if shares[strategy]:
            if strategy in before:
                _, dest, dest_cycle = before[strategy]
            else:
                dest_cycle = _id(event["id"], strategy)
                archived = select(session_archives.c.session_id).where(
                    session_archives.c.session_id == sid
                )
                if known_at:
                    archived = archived.where(
                        session_archives.c.archived_at
                        <= cutoff.isoformat(timespec="microseconds").replace("+00:00", "Z")
                    )
                if conn.scalar(archived):
                    dest = _id(event["id"], strategy, "session")
        allocations.append(
            {
                "strategy": strategy,
                "recordShares": qty,
                "sessionId": sid,
                "cycleId": cycle,
                "creditSessionId": dest,
                "creditCycleId": dest_cycle,
                "cashAmount": format(Decimal(cash[strategy]).scaleb(-2), ".2f"),
                "bonusShares": shares[strategy],
            }
        )
    return {
        **event,
        "totalRecordShares": sum(p[0] for p in basis.values()),
        "allocations": allocations,
    }


def preview_distribution(store, data, *, connection=None, known_at=None):
    with store.db.connect() if connection is None else nullcontext(connection) as conn:
        return _prepare(conn, data, known_at)


def validate_distributions(conn, mode, symbol):
    """Backdated changes may proceed if they preserve previously booked entitlements and credit ownership."""
    from .portfolio import fills, strategy_holdings

    events = list(_rows(conn, mode, symbol=symbol))
    if not events:
        return
    trades = conn.execute(ledger_query(mode).where(fills.c.symbol == symbol)).mappings().all()
    history = merge_movements(trades, _movements(events))
    strategy_holdings(history)
    owners = _owners(history)
    for _, sid, _ in owners.values():
        if conn.scalar(
            select(session_archives.c.session_id).where(session_archives.c.session_id == sid)
        ):
            raise HTTPException(409, "此变更会在已归档会话内留下未平仓股数。")
    for seq, event in events:
        basis, before = _basis_before_credit(event, seq, trades, events)
        if basis != {
            a["strategy"]: (a["recordShares"], a["sessionId"], a["cycleId"])
            for a in event["allocations"]
        }:
            raise HTTPException(409, "此变更会改变已入账分配的登记日持股或归属，请核对原交割记录。")
        for a in event["allocations"]:
            if not a["bonusShares"]:
                continue
            prior = before.get(a["strategy"])
            if (prior and prior[1:] != (a["creditSessionId"], a["creditCycleId"])) or (
                not prior and a["creditCycleId"] != _id(event["id"], a["strategy"])
            ):
                raise HTTPException(409, "此变更会改变已入账送转股的持仓周期。")


def record_distribution(store, key, data, *, connection=None, expected_allocations=None):
    with store._write() if connection is None else nullcontext(connection) as conn:
        existing_id = conn.scalar(
            select(request_keys.c.receipt).where(request_keys.c.request_key == key)
        )
        ident = _id(data.mode, data.symbol, data.reference)
        existing = conn.scalar(
            select(receipts.c.payload).where(receipts.c.id == (existing_id or ident))
        )
        if existing:
            if any(existing[k] != v for k, v in _terms(data).items()):
                raise HTTPException(409, "该提交标识或券商流水号已用于另一笔分配。")
            if not existing_id:
                conn.execute(insert(request_keys).values(request_key=key, receipt=ident))
            return existing
        event = _prepare(conn, data)
        if expected_allocations is not None and expected_allocations != event["allocations"]:
            raise HTTPException(409, "登记日持仓或到账归属已变化，请重新预览。")
        event["recordedAt"] = stamp = utc_stamp()
        with conn.begin_nested():
            for a in event["allocations"]:
                if a["creditSessionId"] == _id(ident, a["strategy"], "session"):
                    conn.execute(
                        insert(research_sessions).values(
                            id=a["creditSessionId"],
                            symbol=data.symbol,
                            mode=data.mode,
                            source="TRADE_IMPORT",
                            created_at=stamp,
                        )
                    )
            conn.execute(
                insert(receipts).values(
                    id=ident,
                    mode=data.mode,
                    symbol=data.symbol,
                    reference=data.reference,
                    credit_date=event["creditDate"],
                    recorded_at=stamp,
                    payload=event,
                )
            )
            conn.execute(insert(request_keys).values(request_key=key, receipt=ident))
            validate_distributions(conn, data.mode, data.symbol)
            if data.bonusShares:
                from .portfolio import fills

                trades = conn.execute(
                    ledger_query(data.mode).where(fills.c.symbol == data.symbol)
                ).mappings()
                if _owners(
                    merge_movements(
                        trades, distribution_movements(conn, data.mode, symbol=data.symbol)
                    )
                ):
                    _change_monitor(
                        conn,
                        data.mode,
                        data.symbol,
                        True,
                        "distribution",
                        event["creditDate"],
                        ident,
                        recorded_at=stamp,
                    )
        return event
