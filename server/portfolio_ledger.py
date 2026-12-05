"""Original fills and the effective append-only revisions visible at a knowledge boundary."""
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import (JSON, Boolean, Column, ForeignKey, Integer, String, Table, case, func,
                        select)

from .portfolio_sessions import trade_links, visible_trade_rows
from .store import schema


corrections = Table(
    "research_trade_corrections", schema,
    Column("trade", String(36), ForeignKey("research_portfolio_fills.id"), primary_key=True),
    Column("revision", Integer, primary_key=True),
    Column("request_key", String(160), nullable=False, unique=True),
    Column("fingerprint", String(64), nullable=False),
    Column("recorded_at", String(32), nullable=False),
    Column("reason", String(2000), nullable=False),
    Column("voided", Boolean, nullable=False),
    Column("date", String(10), nullable=False), Column("time", String(8), nullable=False),
    Column("task", String(36), ForeignKey("research_tasks.id")), Column("research_date", String(10)),
    Column("payload", JSON, nullable=False),
)


def cutoff_time(value):
    if isinstance(value, str):
        value = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if value.tzinfo is None:
        raise HTTPException(422, "历史观察时点需要包含时区。")
    return value.astimezone(timezone.utc)


def original_query():
    from .portfolio import fills
    return select(fills, trade_links.c.session_id, trade_links.c.recorded_at).outerjoin(
        trade_links, trade_links.c.trade == fills.c.id)


def ledger_query(mode=None, known_at=None, *, through=None, include_voids=False):
    """Resolve the revision before filtering execution dates, including for backdated corrections."""
    from .portfolio import fills
    latest = select(func.max(corrections.c.revision)).where(corrections.c.trade == fills.c.id)
    if known_at is not None:
        stamp = cutoff_time(known_at).isoformat(timespec="microseconds").replace("+00:00", "Z")
        latest = latest.where(corrections.c.recorded_at <= stamp)
    revision = latest.correlate(fills).scalar_subquery()
    joined = fills.outerjoin(trade_links, trade_links.c.trade == fills.c.id).outerjoin(
        corrections, (corrections.c.trade == fills.c.id) & (corrections.c.revision == revision))
    # CASE preserves a replacement's intentional NULL task/research_date (a removed reference).
    mutable = {field: case((corrections.c.revision.is_not(None), corrections.c[field]),
                           else_=fills.c[field]).label(field)
               for field in ("date", "time", "task", "research_date", "payload")}
    q = select(*(mutable.get(c.name, c) for c in fills.c), trade_links.c.session_id, trade_links.c.recorded_at,
               func.coalesce(corrections.c.revision, 1).label("revision"),
               func.coalesce(corrections.c.voided, False).label("voided"),
               corrections.c.recorded_at.label("corrected_at"), corrections.c.reason.label("correction_reason")
               ).select_from(joined)
    if not include_voids:
        q = q.where(corrections.c.voided.is_(False) | corrections.c.revision.is_(None))
    if mode is not None:
        q = q.where(fills.c.mode == mode)
    if through is not None:
        q = q.where(mutable["date"] <= through)
    return q.order_by(mutable["date"], mutable["time"], fills.c.seq)


def partition_ledger(conn, query, known_at):
    """Read effective and voided terms in one database snapshot."""
    visible, missing = visible_trade_rows(conn.execute(query).mappings().all(), known_at)
    return [r for r in visible if not r["voided"]], missing, [r for r in visible if r["voided"]]
