"""Index real, retained workflow disclosures with the original evidence pointer and knowledge time."""
from datetime import datetime, time, timezone

from sqlalchemy import Column, ForeignKey, Integer, String, Table, and_, insert, select

from market_research.data import SHANGHAI
from market_research.instruments import exchange_for
from .dragon_disclosures import ingest
from .store import events, extension_evidence, schema, tasks

imports = Table("research_dragon_extension_imports", schema,
    Column("task", String(36), ForeignKey(tasks.c.id), primary_key=True), Column("seq", Integer, primary_key=True),
    Column("status", String(32), nullable=False))


def retain(conn, task_id, envelope, ext, research_input, now):
    if ext.get("tool") != "dragon_disclosures" or research_input.get("mode") != "tushare":
        return
    seq = envelope["seq"]
    if conn.scalar(select(imports.c.status).where(imports.c.task == task_id, imports.c.seq == seq)):
        return
    status = "invalid_evidence"
    raw = ext.get("payload")
    if isinstance(raw, dict) and raw.get("source") == ext.get("source") == "Tushare":
        try:
            stamp = datetime.fromisoformat(envelope["ts"])
            if stamp.utcoffset() is None or stamp > now:
                raise ValueError("Invalid research event time")
            symbol, as_of = raw["symbol"], raw["asOf"]
            if (ext.get("subject") != symbol or symbol != research_input["symbol"] or as_of != ext.get("asOf")
                    or as_of != research_input["date"] or not ext.get("evidence")):
                raise ValueError("Evidence does not belong to the research request")
            # Older workflow packets used SSE for all symbols. Their original evidence remains inspectable.
            if raw.get("exchange", "SSE") != exchange_for(symbol):
                status = "unverified_calendar"
            elif raw.get("unverifiedDays") != []:
                # Older research tools filtered foreign rows without retaining the scope check.
                status = "unverified_scope"
            elif len(raw["tradingDays"]) != 10:
                status = "incomplete_window"
            elif (stamp.astimezone(SHANGHAI).date().isoformat() == as_of
                  and stamp.astimezone(SHANGHAI).time() < time(18)):
                status = "before_disclosure_window"
            else:
                ingest(conn, raw, retrieved_at=stamp, recorded_at=now,
                    source_ref={"kind": "research", "runId": task_id, "evidence": ext["evidence"]}, mode="tushare")
                status = "archived"
        except (KeyError, TypeError, ValueError):
            pass
    conn.execute(insert(imports).values(task=task_id, seq=seq, status=status))


def import_history(store, limit=32):
    with store._write() as conn:
        matches = and_(events.c.task == extension_evidence.c.task, events.c.seq == extension_evidence.c.seq)
        imported = and_(imports.c.task == extension_evidence.c.task, imports.c.seq == extension_evidence.c.seq)
        rows = conn.execute(select(extension_evidence.c.task, extension_evidence.c.snapshot, events.c.envelope, tasks.c.input)
            .select_from(extension_evidence.join(tasks, tasks.c.id == extension_evidence.c.task)
                         .join(events, matches).outerjoin(imports, imported))
            .where(imports.c.task.is_(None), tasks.c.input["mode"].as_string() == "tushare",
                   extension_evidence.c.snapshot["tool"].as_string() == "dragon_disclosures")
            .order_by(events.c.envelope["ts"].as_string(), events.c.task, events.c.seq).limit(limit)).all()
        for r in rows:
            retain(conn, r.task, r.envelope, r.snapshot, r.input, datetime.now(timezone.utc))
        return len(rows)
