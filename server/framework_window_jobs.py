"""Leased per-stock and cutoff-date queue for collecting immutable research windows."""

import re
from datetime import date
from uuid import uuid4

from pydantic import BaseModel, ConfigDict
from sqlalchemy import JSON, BigInteger, Column, String, Table, insert, select, update

from .store import schema

TERMINAL = {"complete", "partial", "unavailable", "failed"}


class SyncBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    asOf: date


def empty_state(symbol, day):
    return {"symbol": symbol, "asOf": day, "state": "idle", "completedDays": 0, "totalDays": 0}


class WindowJobs:
    def __init__(self, name, cutoff, earliest=None):
        self.table = Table(
            name,
            schema,
            Column("symbol", String(16), primary_key=True),
            Column("day", String(10), primary_key=True),
            Column("due", BigInteger, nullable=False, index=True),
            Column("lease", String(32)),
            Column("state", JSON, nullable=False),
            Column("work", JSON, nullable=False),
        )
        self.cutoff = cutoff
        self.earliest = earliest

    def key(self, symbol, day):
        return (self.table.c.symbol == symbol) & (self.table.c.day == day)

    def status(self, conn, symbol, day):
        return conn.scalar(select(self.table.c.state).where(self.key(symbol, day))) or empty_state(
            symbol, day
        )

    def schedule(self, conn, symbol, day: date, now, *, manual=False):
        if not re.fullmatch(r"\d{6}\.(?:SH|SZ|BJ)", symbol) or day > self.cutoff(now):
            raise ValueError("请选择有效股票和已到盘后采集时间的日期。")
        if self.earliest and day < self.earliest:
            raise ValueError(f"当前行业分类自 {self.earliest} 起可查询。")
        key = self.key(symbol, day.isoformat())
        old = conn.execute(select(self.table).where(key)).first()
        if old and (
            old.state["state"] not in TERMINAL
            or int(now.timestamp()) < old.due
            and not (manual and old.state["state"] in {"failed", "unavailable"})
        ):
            return old.state
        state = {
            **empty_state(symbol, day.isoformat()),
            "state": "queued",
            "updatedAt": now.isoformat(),
        }
        values = {"state": state, "work": {}, "lease": None, "due": int(now.timestamp())}
        if old:
            conn.execute(update(self.table).where(key).values(**values))
        else:
            conn.execute(insert(self.table).values(symbol=symbol, day=day.isoformat(), **values))
        return state

    def claim(self, store, now):
        q, timestamp = self.table, int(now.timestamp())
        with store._write() as conn:
            row = conn.execute(
                select(q)
                .where(
                    q.c.due <= timestamp, q.c.state["state"].as_string().in_(("queued", "running"))
                )
                .order_by(q.c.due, q.c.symbol, q.c.day)
                .limit(1)
            ).first()
            if not row:
                return None
            key, lease = self.key(row.symbol, row.day), uuid4().hex
            state = {**row.state, "state": "running", "updatedAt": now.isoformat()}
            conn.execute(update(q).where(key).values(lease=lease, state=state, due=timestamp + 300))
            return row, key, lease, state

    def owns(self, conn, key, lease):
        return conn.scalar(select(self.table.c.lease).where(key)) == lease

    def finish(self, conn, key, state, work, at):
        state["updatedAt"] = at.isoformat()
        terminal = state["state"] in TERMINAL
        conn.execute(
            update(self.table)
            .where(key)
            .values(
                state=state,
                work={} if terminal else work,
                lease=None,
                due=int(at.timestamp()) + (3600 if terminal else 5),
            )
        )
