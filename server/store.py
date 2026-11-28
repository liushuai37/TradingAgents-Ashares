"""Transactional storage for local SQLite and PostgreSQL deployments."""
from datetime import datetime, timezone
from contextlib import contextmanager
import hashlib
import json
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import (
    JSON, BigInteger, Column, ForeignKey, Integer, MetaData, String, Table, Text,
    create_engine, func, inspect, insert, select, update,
)

from .snapshots import retain_snapshot

schema = MetaData()
tasks = Table(
    "research_tasks", schema,
    Column("id", String(36), primary_key=True),
    Column("status", String(12), nullable=False),
    Column("input", JSON, nullable=False),
    Column("error", Text),
    Column("report", JSON),
    Column("created_at", String(32)),
    Column("config", JSON),
    Column("root_id", String(36)), Column("retry_of", String(36)),
    Column("request_key", String(160)), Column("request_hash", String(64)),
    Column("lease", String(36)), Column("expires", BigInteger),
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
comparison_evidence = Table(
    "research_comparison_evidence", schema,
    Column("task", String(36), ForeignKey("research_tasks.id"), primary_key=True),
    Column("seq", Integer, primary_key=True),
    Column("snapshot", JSON, nullable=False),
)


market_snapshots = Table(
    "market_snapshots", schema,
    Column("id", String(64), primary_key=True), Column("payload", JSON, nullable=False),
)
rotation_captures = Table(
    "rotation_watch_captures", schema,
    Column("snapshot_id", String(64), ForeignKey("market_snapshots.id"), primary_key=True),
    Column("revision", BigInteger, nullable=False, unique=True),
)
rotation_watch_reports = Table(
    "rotation_watch_reports", schema,
    Column("next_session", String(10), primary_key=True), Column("payload", JSON, nullable=False),
)
extension_evidence = Table(
    "research_extension_evidence", schema,
    Column("task", String(36), ForeignKey("research_tasks.id"), primary_key=True),
    Column("seq", Integer, primary_key=True),
    Column("snapshot", JSON, nullable=False),
)
market_evidence = Table(
    "research_market_evidence", schema,
    Column("task", String(36), ForeignKey("research_tasks.id"), primary_key=True),
    Column("seq", Integer, primary_key=True), Column("evidence", String(32), nullable=False),
    Column("snapshot_id", String(64), ForeignKey("market_snapshots.id"), nullable=False),
)

ACTIVE = ("running", "cancelling")
TERMINAL = ("succeeded", "failed", "cancelled")
LEASE_SECONDS = 20


def request_hash(data, retry_of):
    body = json.dumps([retry_of, data], ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(body.encode()).hexdigest()


class Store:
    def __init__(self, url):
        from .portfolio import allow_unlinked_fills

        self.db = create_engine(url)
        with self._write() as conn:
            schema.create_all(conn)
            allow_unlinked_fills(conn)
            existing = {c["name"] for c in inspect(conn).get_columns(tasks.name)}
            for column in tasks.columns:
                if column.name not in existing:
                    sql_type = column.type.compile(dialect=conn.dialect)
                    conn.exec_driver_sql(f"ALTER TABLE research_tasks ADD COLUMN {column.name} {sql_type}")
            conn.exec_driver_sql("CREATE UNIQUE INDEX IF NOT EXISTS research_request_key ON research_tasks(request_key)")
            conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS research_queue ON research_tasks(status,created_at,id)")
            conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS research_retries ON research_tasks(retry_of)")
            self._expire(conn, self._now(conn))

    @contextmanager
    def _write(self):
        # Serialize short queue decisions across API and worker processes (including first-start migrations).
        with self.db.begin() as conn:
            if conn.dialect.name == "sqlite":
                conn.exec_driver_sql("BEGIN IMMEDIATE")
            else:
                conn.exec_driver_sql("SELECT pg_advisory_xact_lock(628734691)")
            yield conn

    @staticmethod
    def _now(conn):
        sql = ("SELECT CAST(strftime('%s', 'now') AS INTEGER)" if conn.dialect.name == "sqlite"
               else "SELECT CAST(EXTRACT(EPOCH FROM clock_timestamp()) AS BIGINT)")
        return conn.exec_driver_sql(sql).scalar_one()

    @staticmethod
    def _expire(conn, now):
        conn.execute(update(tasks).where(tasks.c.status.in_(ACTIVE),
                     (tasks.c.expires.is_(None) | (tasks.c.expires <= now))).values(
            status="failed", error="执行进程中断或租约已过期，请按需重试。", lease=None, expires=None))

    def reap_expired(self):
        with self._write() as conn:
            self._expire(conn, self._now(conn))

    def _duplicate(self, conn, key, fingerprint):
        if key is None:
            return None
        row = conn.execute(select(tasks.c.id, tasks.c.request_hash).where(tasks.c.request_key == key)).first()
        if row and row.request_hash != fingerprint:
            raise HTTPException(409, "该幂等键已经用于其他研究请求。")
        return self._task(conn, row.id) if row else None

    def existing_request(self, data, key, retry_of=None):
        if not key:
            return None
        with self.db.connect() as conn:
            return self._duplicate(conn, key, request_hash(data, retry_of))

    def enqueue(self, data, config, key=None, retry_of=None):
        fingerprint = request_hash(data, retry_of)
        with self._write() as conn:
            existing = self._duplicate(conn, key, fingerprint)
            if existing:
                return existing
            job_id = str(uuid4())
            root_id = job_id
            if retry_of:
                original = self._task(conn, retry_of)
                if not original:
                    raise HTTPException(404, "研究任务不存在")
                if original["status"] not in ("failed", "cancelled"):
                    raise HTTPException(409, "仅失败或已取消的任务可以重试。")
                root_id = original["rootId"]
                if original["config"] is not None:
                    config = original["config"]
            created = datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
            conn.execute(insert(tasks).values(id=job_id, status="queued", input=data, config=config,
                         created_at=created, root_id=root_id, retry_of=retry_of, request_key=key,
                         request_hash=fingerprint))
            return self._task(conn, job_id)

    def claim(self):
        with self._write() as conn:
            now = self._now(conn)
            self._expire(conn, now)
            active = conn.scalar(select(func.count()).select_from(tasks).where(tasks.c.status.in_(ACTIVE)))
            if active >= 2:
                return None
            job_id = conn.scalar(select(tasks.c.id).where(tasks.c.status == "queued")
                                 .order_by(tasks.c.created_at, tasks.c.id).limit(1))
            if job_id is None:
                return None
            lease = str(uuid4())
            conn.execute(update(tasks).where(tasks.c.id == job_id).values(
                status="running", lease=lease, expires=now + LEASE_SECONDS))
            return {**self._task(conn, job_id), "lease": lease}

    @staticmethod
    def _owner(conn, task_id, lease):
        return select(tasks.c.status).where(tasks.c.id == task_id, tasks.c.lease == lease,
                    tasks.c.expires > Store._now(conn), tasks.c.status.in_(ACTIVE))

    def heartbeat(self, task_id, lease):
        with self._write() as conn:
            status = conn.scalar(self._owner(conn, task_id, lease))
            if status:
                conn.execute(update(tasks).where(tasks.c.id == task_id).values(expires=self._now(conn) + LEASE_SECONDS))
            return status

    def event(self, task_id, lease, envelope, series=None, table=None, comparison=None, market=None, extension=None):
        with self._write() as conn:
            if conn.scalar(self._owner(conn, task_id, lease)) != "running":
                return False
            self._append(conn, task_id, envelope)
            for destination, snapshot in ((price_series, series), (dataset_tables, table),
                                          (comparison_evidence, comparison), (extension_evidence, extension)):
                if snapshot is not None:
                    conn.execute(insert(destination).values(task=task_id, seq=envelope["seq"], snapshot=snapshot))
            if market is not None:
                ref = retain_snapshot(conn, market_snapshots, market["market"])
                conn.execute(insert(market_evidence).values(task=task_id, seq=envelope["seq"],
                             evidence=market["evidence"], snapshot_id=ref))
            return True

    @staticmethod
    def _append(conn, task_id, envelope):
        conn.execute(insert(events).values(task=task_id, seq=envelope["seq"], envelope=envelope))

    def finish(self, task_id, lease, *, report=None, error=None, final_event=None):
        return self.finish_status(task_id, lease, report=report, error=error, final_event=final_event) is not None

    def finish_status(self, task_id, lease, *, report=None, error=None, final_event=None):
        with self._write() as conn:
            current = conn.scalar(self._owner(conn, task_id, lease))
            if current is None:
                return None
            event_type = final_event["event"]["type"] if final_event is not None else None
            status = "failed" if error is not None else "succeeded"
            if current == "cancelling" or event_type == "turn.cancelled":
                status, report, error = "cancelled", None, None
            terminal_events = {"succeeded": "turn.completed", "failed": "turn.failed", "cancelled": "turn.cancelled"}
            if event_type == terminal_events[status]:
                self._append(conn, task_id, final_event)
            conn.execute(update(tasks).where(tasks.c.id == task_id).values(
                status=status, report=report, error=error, lease=None, expires=None))
            return status

    def cancel(self, task_id):
        with self._write() as conn:
            status = conn.scalar(select(tasks.c.status).where(tasks.c.id == task_id))
            if status is None:
                raise HTTPException(404, "研究任务不存在")
            if status in ("succeeded", "failed"):
                raise HTTPException(409, "已结束的任务无法取消。")
            if status in ("queued", "running"):
                conn.execute(update(tasks).where(tasks.c.id == task_id).values(
                    status="cancelled" if status == "queued" else "cancelling"))
            return self._task(conn, task_id)

    def task(self, task_id):
        with self.db.connect() as conn:
            job = self._task(conn, task_id)
            if job:
                job["retryIds"] = list(conn.scalars(select(tasks.c.id).where(tasks.c.retry_of == task_id)
                                                    .order_by(tasks.c.created_at, tasks.c.id)))
            return job

    def _task(self, conn, task_id):
        row = conn.execute(self.summaries().where(tasks.c.id == task_id)).mappings().first()
        return dict(row) if row else None

    @staticmethod
    def summaries():
        # Old jobs have no submission date. Their first real event dates them when available.
        created = func.coalesce(tasks.c.created_at, events.c.envelope["ts"].as_string()).label("createdAt")
        return (select(tasks.c.id, tasks.c.input, tasks.c.status, tasks.c.error, created, tasks.c.config,
                       tasks.c.retry_of.label("retryOf"), func.coalesce(tasks.c.root_id, tasks.c.id).label("rootId"))
                .select_from(tasks.outerjoin(events, (tasks.c.id == events.c.task) & (events.c.seq == 0))))

    def history(self, limit, offset, status=None, symbol=None):
        query = self.summaries()
        created = query.selected_columns.createdAt
        if status:
            query = query.where(tasks.c.status == status)
        if symbol:
            code = tasks.c.input["symbol"].as_string()
            query = query.where(code.in_([symbol + suffix for suffix in (".SH", ".SZ", ".BJ")])
                                if symbol.isdigit() else code == symbol)
        with self.db.connect() as conn:
            rows = conn.execute(query.order_by(created.desc().nulls_last(), tasks.c.id)
                                .limit(limit).offset(offset)).mappings()
            return [dict(row) for row in rows]

    def _snapshots(self, task_id, table):
        with self.db.connect() as conn:
            return list(conn.scalars(select(table.c.snapshot).where(table.c.task == task_id).order_by(table.c.seq)))

    def evidence(self, task_id):
        return self._snapshots(task_id, price_series)

    def report(self, task_id):
        with self.db.connect() as conn:
            return conn.execute(select(tasks.c.report).where(tasks.c.id == task_id)).scalar_one()

    def tables(self, task_id):
        return self._snapshots(task_id, dataset_tables)

    def comparisons(self, task_id):
        return self._snapshots(task_id, comparison_evidence)

    def extensions(self, task_id):
        return self._snapshots(task_id, extension_evidence)

    def save_market(self, payload):
        with self._write() as conn:
            ref = retain_snapshot(conn, market_snapshots, payload)
            if payload.get("kind") == "rotation" and payload["data"].get("source") == "Tushare":
                # A repeat capture of identical content can confirm a formerly disputed session.
                revision = (conn.scalar(select(func.max(rotation_captures.c.revision))) or 0) + 1
                updated = conn.execute(update(rotation_captures)
                                       .where(rotation_captures.c.snapshot_id == ref).values(revision=revision))
                if not updated.rowcount:
                    conn.execute(insert(rotation_captures).values(snapshot_id=ref, revision=revision))
        return {"snapshotId": ref, "market": payload}

    def load_market(self, ref):
        with self.db.connect() as conn:
            payload = conn.scalar(select(market_snapshots.c.payload).where(market_snapshots.c.id == ref))
        if payload is None:
            raise HTTPException(404, "找不到市场研究快照，请重新查询。")
        return payload

    def markets(self, task_id):
        stmt = (select(market_evidence.c.evidence, market_snapshots.c.payload.label("market"))
                .join_from(market_evidence, market_snapshots).where(market_evidence.c.task == task_id)
                .order_by(market_evidence.c.seq))
        with self.db.connect() as conn:
            return [dict(row) for row in conn.execute(stmt).mappings()]

    def since(self, task_id, cursor):
        with self.db.connect() as conn:
            return list(conn.execute(select(events.c.envelope)
                        .where(events.c.task == task_id, events.c.seq > cursor)
                        .order_by(events.c.seq).limit(100)).scalars())
