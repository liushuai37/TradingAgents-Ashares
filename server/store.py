"""Transactional storage for local SQLite and PostgreSQL deployments."""
from sqlalchemy import (
    JSON, Column, ForeignKey, Integer, MetaData, String, Table, Text,
    create_engine, insert, select, update,
)

schema = MetaData()
tasks = Table(
    "research_tasks", schema,
    Column("id", String(36), primary_key=True),
    Column("status", String(12), nullable=False),
    Column("input", JSON, nullable=False),
    Column("error", Text),
    Column("report", JSON),
)
events = Table(
    "research_events", schema,
    Column("task", String(36), ForeignKey("research_tasks.id"), primary_key=True),
    Column("seq", Integer, primary_key=True),
    Column("envelope", JSON, nullable=False),
)


class Store:
    def __init__(self, url):
        self.db = create_engine(url)
        schema.create_all(self.db)
        # Each database belongs to a single console worker.
        with self.db.begin() as conn:
            conn.execute(update(tasks).where(tasks.c.status == "running").values(
                status="failed", error="研究服务重启，任务已中断。"
            ))

    def create(self, job):
        with self.db.begin() as conn:
            conn.execute(insert(tasks).values(**job))

    def event(self, task_id, envelope):
        with self.db.begin() as conn:
            conn.execute(insert(events).values(task=task_id, seq=envelope["seq"], envelope=envelope))

    def finish(self, task_id, status, report=None, error=None):
        with self.db.begin() as conn:
            conn.execute(update(tasks).where(tasks.c.id == task_id).values(
                status=status, report=report, error=error
            ))

    def task(self, task_id):
        with self.db.connect() as conn:
            row = conn.execute(select(tasks.c.id, tasks.c.input, tasks.c.status, tasks.c.error)
                               .where(tasks.c.id == task_id)).mappings().first()
            return dict(row) if row else None

    def report(self, task_id):
        with self.db.connect() as conn:
            return conn.execute(select(tasks.c.report).where(tasks.c.id == task_id)).scalar_one()

    def since(self, task_id, cursor):
        with self.db.connect() as conn:
            return list(conn.execute(select(events.c.envelope)
                        .where(events.c.task == task_id, events.c.seq > cursor)
                        .order_by(events.c.seq).limit(100)).scalars())
