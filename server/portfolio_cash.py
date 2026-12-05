"""External cash movements for the single CNY account in each data mode."""
from contextlib import nullcontext
from datetime import date as Date, datetime, timezone
from decimal import Decimal
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import Column, Integer, JSON, String, Table, insert, select

from .store import schema

router = APIRouter(prefix="/api/research/portfolio")
flows = Table("research_portfolio_cash_flows", schema,
              Column("seq", Integer, primary_key=True), Column("id", String(36), unique=True, nullable=False),
              Column("request_key", String(160), unique=True, nullable=False), Column("mode", String(8), nullable=False),
              Column("day", String(10), nullable=False), Column("kind", String(12), nullable=False),
              Column("recorded_at", String(32), nullable=False), Column("payload", JSON, nullable=False))


class CashMovement(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    mode: Literal["offline", "tushare"]
    date: Date
    kind: Literal["opening", "deposit", "withdrawal"]
    amount: Decimal = Field(ge=0, max_digits=16, decimal_places=2)
    note: str = Field(min_length=1, max_length=500)


def public_movement(row):
    return {**row["payload"], "id": row["id"], "recordedAt": row["recorded_at"]}


def record_movement(store, key, data, *, connection=None):
    from .portfolio import check_day, ledger_query
    check_day(data.date)
    if data.amount == 0 and data.kind != "opening":
        raise HTTPException(422, "转入或转出金额须大于零。")
    payload = data.model_dump(mode="json")
    payload["amount"] = format(data.amount, ".2f")
    with (store._write() if connection is None else nullcontext(connection)) as conn:
        existing = conn.execute(select(flows).where(flows.c.request_key == key)).mappings().first()
        if existing:
            if existing["payload"] != payload:
                raise HTTPException(409, "该提交标识已用于其他资金流水。")
            return public_movement(existing)
        opening = conn.scalar(select(flows.c.day).where(flows.c.mode == data.mode, flows.c.kind == "opening"))
        day = payload["date"]
        if opening and (data.kind == "opening" or day < opening):
            raise HTTPException(409, "每个账户仅有一笔期初资金，后续流水日期须在期初日或之后。")
        if data.kind == "opening":
            earlier_flow = conn.scalar(select(flows.c.id).where(flows.c.mode == data.mode, flows.c.day < day).limit(1))
            ledger = ledger_query(data.mode).order_by(None).subquery()
            earlier_fill = conn.scalar(select(ledger.c.id).where(ledger.c.date < day).limit(1))
            if earlier_flow or earlier_fill:
                raise HTTPException(409, "期初资金的日期须早于或等于首笔成交及资金流水的日期。")
        row = dict(id=str(uuid4()), request_key=key, mode=data.mode, day=day, kind=data.kind, payload=payload,
                   recorded_at=datetime.now(timezone.utc).isoformat(timespec="microseconds"))
        conn.execute(insert(flows).values(**row))
        return public_movement(row)


def known_by(stamp, cutoff):
    if not stamp:
        return False
    try:
        at = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        return at.tzinfo is not None and at <= cutoff
    except ValueError:
        return False


def account_cash(conn, mode, day, totals, known_at=None):
    rows = conn.execute(select(flows).where(flows.c.mode == mode, flows.c.day <= day)
                        .order_by(flows.c.day, flows.c.seq)).mappings().all()
    if known_at is not None:
        rows = [r for r in rows if known_by(r["recorded_at"], known_at)]
    settlements = sum((Decimal(r["payload"]["amount"]) * (-1 if r["kind"] == "withdrawal" else 1)
                       for r in rows), Decimal(0))
    known = any(r["kind"] == "opening" for r in rows)
    cash = settlements + Decimal(str(totals["netCashFlow"])) if known and totals["netCashFlow"] is not None else None
    nav = cash + Decimal(str(totals["value"])) if cash is not None and totals["value"] is not None else None
    return {"currency": "CNY", "openingKnown": known, "dividendCash": totals["dividendCash"],
            "cash": float(cash) if cash is not None else None,
            "netFunding": float(settlements), "totalAssets": float(nav) if nav is not None else None,
            "cashFlows": [public_movement(r) for r in rows]}


@router.post("/cash-flows", status_code=201)
def cash_flow(data: CashMovement, request: Request, idempotency_key: str = Header(min_length=1, max_length=160)):
    return record_movement(request.app.state.store, idempotency_key, data)
