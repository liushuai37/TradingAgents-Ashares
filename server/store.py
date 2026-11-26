"""Transactional storage for local SQLite and PostgreSQL deployments."""
from datetime import datetime, timezone

from sqlalchemy import (
    JSON, Column, ForeignKey, Integer, MetaData, String, Table, Text,
    create_engine, func, inspect, insert, select, update,
)

schema = MetaData()
tasks = Table(
    "research_tasks", schema,
    Column("id", String(36), primary_key=True),
    Column("status", String(12), nullable=False),
    Column("input", JSON, nullable=False),
    Column("error", Text),
    Column("report", JSON),
    Column("created_at", String(32)),
)
events = Table(
    "research_events", schema,
    Column("task", String(36), ForeignKey("research_tasks.id"), primary_key=True),
    Column("seq", Integer, primary_key=True),
    Column("envelope", JSON, nullable=False),
)
price_series = Table(
    "research_price_series", schema,
    Column("task", String(36), ForeignKey("research_tasks.id"), primary_key=True),
    Column("seq", Integer, primary_key=True),
    Column("snapshot", JSON, nullable=False),
)
dataset_tables = Table(
    "research_dataset_tables", schema,
    Column("task", String(36), ForeignKey("research_tasks.id"), primary_key=True),
    Column("seq", Integer, primary_key=True),
    Column("snapshot", JSON, nullable=False),
)


class Store:
    def __init__(self, url):
        self.db = create_engine(url)
        schema.create_all(self.db)
        # Each database belongs to a single console worker.
        with self.db.begin() as conn:
            if "created_at" not in {col["name"] for col in inspect(conn).get_columns(tasks.name)}:
                conn.exec_driver_sql("ALTER TABLE research_tasks ADD COLUMN created_at VARCHAR(32)")
            conn.execute(update(tasks).where(tasks.c.status == "running").values(
                status="failed", error="研究服务重启，任务已中断。"
            ))

    def create(self, job):
        created = datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
        with self.db.begin() as conn:
            conn.execute(insert(tasks).values(**job, created_at=created))
        return {**job, "createdAt": created}

    def event(self, task_id, envelope, series=None, table=None):
        with self.db.begin() as conn:
            conn.execute(insert(events).values(task=task_id, seq=envelope["seq"], envelope=envelope))
            if series is not None:
                conn.execute(insert(price_series).values(task=task_id, seq=envelope["seq"], snapshot=series))
            if table is not None:
                conn.execute(insert(dataset_tables).values(task=task_id, seq=envelope["seq"], snapshot=table))

    def finish(self, task_id, status, report=None, error=None):
        with self.db.begin() as conn:
            conn.execute(update(tasks).where(tasks.c.id == task_id).values(
                status=status, report=report, error=error
            ))

    def task(self, task_id):
        with self.db.connect() as conn:
            row = conn.execute(self.summaries().where(tasks.c.id == task_id)).mappings().first()
            return dict(row) if row else None

    @staticmethod
    def summaries():
        # Old jobs have no submission date. Their first real event dates them when available.
        created = func.coalesce(tasks.c.created_at, events.c.envelope["ts"].as_string()).label("createdAt")
        return (select(tasks.c.id, tasks.c.input, tasks.c.status, tasks.c.error, created)
                .select_from(tasks.outerjoin(events, (tasks.c.id == events.c.task) & (events.c.seq == 0))))

    def history(self, limit, offset):
        query = self.summaries()
        created = query.selected_columns.createdAt
        with self.db.connect() as conn:
            rows = conn.execute(query.order_by(created.desc().nulls_last(), tasks.c.id)
                                .limit(limit).offset(offset)).mappings()
            return [dict(row) for row in rows]

    def evidence(self, task_id):
        with self.db.connect() as conn:
            return list(conn.execute(select(price_series.c.snapshot)
                        .where(price_series.c.task == task_id).order_by(price_series.c.seq)).scalars())

    def report(self, task_id):
        with self.db.connect() as conn:
            return conn.execute(select(tasks.c.report).where(tasks.c.id == task_id)).scalar_one()

    def tables(self, task_id):
        with self.db.connect() as conn:
            return list(conn.execute(select(dataset_tables.c.snapshot)
                        .where(dataset_tables.c.task == task_id).order_by(dataset_tables.c.seq)).scalars())

    def since(self, task_id, cursor):
        with self.db.connect() as conn:
            return list(conn.execute(select(events.c.envelope)
                        .where(events.c.task == task_id, events.c.seq > cursor)
                        .order_by(events.c.seq).limit(100)).scalars())
