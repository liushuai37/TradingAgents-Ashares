"""Transactional storage for local SQLite and PostgreSQL deployments."""
from datetime import datetime, timezone
from contextlib import contextmanager
import hashlib
import json
import logging
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import (
    JSON, BigInteger, Column, ForeignKey, Integer, MetaData, String, Table, Text,
    UniqueConstraint, create_engine, func, inspect, insert, literal, select, update,
)
from sqlalchemy.exc import SQLAlchemyError

from .snapshots import retain_snapshot
from .research_sessions import (
    CHECKPOINT_VERSION, build_checkpoint, context_entry, decode_checkpoint, encode_checkpoint, report_excerpt,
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
task_states = Table("research_task_state_observations", schema,
    Column("seq", Integer, primary_key=True),
    Column("task", String(36), ForeignKey("research_tasks.id"), nullable=False, index=True),
    Column("status", String(12), nullable=False), Column("recorded_at", String(32), nullable=False, index=True),
    Column("origin", String(12), nullable=False))
research_sessions = Table(
    "research_sessions", schema,
    Column("id", String(36), primary_key=True),
    Column("symbol", String(32)), Column("mode", String(16)),
    Column("source", String(24), nullable=False), Column("created_at", String(32)),
)
session_archives = Table(
    "research_session_archives", schema,
    Column("session_id", String(36), ForeignKey("research_sessions.id"), primary_key=True),
    Column("archived_at", String(32), nullable=False),
)
session_runs = Table(
    "research_session_runs", schema,
    Column("task", String(36), ForeignKey("research_tasks.id"), primary_key=True),
    Column("session_id", String(36), ForeignKey("research_sessions.id"), nullable=False),
    Column("number", Integer, nullable=False),
    UniqueConstraint("session_id", "number"),
)
run_checkpoints = Table(
    "research_run_checkpoints", schema,
    Column("task", String(36), ForeignKey("research_session_runs.task"), primary_key=True),
    Column("format_version", Integer, nullable=False), Column("created_at", String(32), nullable=False),
    Column("status", String(12), nullable=False), Column("payload", Text), Column("digest", String(64)),
    Column("reason", String(120)),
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


def request_hash(data, retry_of, session_id=None):
    # Keep pre-session request keys replayable, and scope each continuation to its session.
    identity = [retry_of, data] if session_id is None else ["continue", session_id, data]
    body = json.dumps(identity, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(body.encode()).hexdigest()


class Store:
    def __init__(self, url):
        from . import archive_backtests  # Include independently reproducible market replay results.
        from . import automatic_research, research_notifications  # Register trigger and notification tables in workers.
        from . import cockpit_archive  # Register retained dashboard observations for standalone workers.
        from . import framework_instances  # Register run evidence tables in standalone workers too.
        from . import daily_framework_sync  # Remember the last shared daily publication consumed by each series.
        from . import position_risk  # Register immutable per-cycle price limits and evaluations.
        from . import position_exit  # Register strategy exit rules and archived event evaluations.
        from . import position_disclosures  # Register point-in-time audit disclosure coverage and records.
        from . import position_announcements  # Register retained company notices and their position links.
        from . import dragon_disclosures  # Register frozen stock-level lists and seat disclosures.
        from . import dragon_research_import, dragon_sync  # Register source import and collection progress.
        from . import sector_rotation_sync  # Include stock industry observations and their sync queue.
        from . import material_proposals, research_materials  # Register run-bound text and operator decisions.
        from . import cycle_improvements, research_cycles, session_proposals  # Include review history in worker startup.
        from .portfolio import allow_unlinked_fills
        from .portfolio_sessions import backfill_trade_sessions

        self.db = create_engine(url)
        with self._write() as conn:
            schema.create_all(conn)
            framework_instances.backfill_instance_changes(conn)
            allow_unlinked_fills(conn)
            existing = {c["name"] for c in inspect(conn).get_columns(tasks.name)}
            for column in tasks.columns:
                if column.name not in existing:
                    sql_type = column.type.compile(dialect=conn.dialect)
                    conn.exec_driver_sql(f"ALTER TABLE research_tasks ADD COLUMN {column.name} {sql_type}")
            conn.exec_driver_sql("CREATE UNIQUE INDEX IF NOT EXISTS research_request_key ON research_tasks(request_key)")
            conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS research_queue ON research_tasks(status,created_at,id)")
            conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS research_retries ON research_tasks(retry_of)")
            self._backfill_sessions(conn)
            first_seen = datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
            missing_states = ~select(task_states.c.seq).where(task_states.c.task == tasks.c.id).exists()
            conn.execute(insert(task_states).from_select(["task", "status", "recorded_at", "origin"],
                         select(tasks.c.id, tasks.c.status, literal(first_seen), literal("baseline")).where(missing_states)))
            backfill_trade_sessions(conn, self)
            self._expire(conn, self._now(conn))

    def _backfill_sessions(self, conn):
        pending = self.summaries().where(session_runs.c.task.is_(None))
        created = pending.selected_columns.createdAt
        # Old rows can have tied or missing timestamps. Always link ancestors before their retries.
        rows = conn.execute(pending.order_by(created.asc().nulls_first(), tasks.c.id)).mappings().all()
        waiting = {row["id"]: row for row in rows}
        for candidate in rows:
            chain = []
            next_id = candidate["id"]
            while next_id in waiting:
                row = waiting.pop(next_id)
                chain.append(row)
                next_id = row["retryOf"] or row["rootId"]
            for row in reversed(chain):
                data = row["input"]
                parent_id = row["retryOf"] or row["rootId"]
                parent = self._task(conn, parent_id) if parent_id != row["id"] else None
                if (parent and parent["sessionId"] and all(
                        parent["input"].get(k) == data.get(k) for k in ("symbol", "mode"))):
                    session_id = parent["sessionId"]
                else:
                    session_id = self._create_session(conn, data, row["createdAt"])
                self._link_run(conn, session_id, row["id"])

    @staticmethod
    def _create_session(conn, data, created, *, source="MANUAL"):
        session_id = str(uuid4())
        conn.execute(insert(research_sessions).values(id=session_id, symbol=data.get("symbol"),
                     mode=data.get("mode"), source=source, created_at=created))
        return session_id

    @staticmethod
    def _link_run(conn, session_id, task_id):
        last = conn.scalar(select(func.max(session_runs.c.number)).where(session_runs.c.session_id == session_id))
        conn.execute(insert(session_runs).values(task=task_id, session_id=session_id, number=(last or 0) + 1))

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
    def _record_state(conn, task_id, status, stamp=None):
        at = stamp or datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
        conn.execute(insert(task_states).values(task=task_id, status=status, recorded_at=at, origin="transition"))

    @staticmethod
    def _expire(conn, now):
        expired = conn.scalars(update(tasks).where(tasks.c.status.in_(ACTIVE),
                     (tasks.c.expires.is_(None) | (tasks.c.expires <= now))).values(
            status="failed", error="执行进程中断或租约已过期，请按需重试。", lease=None, expires=None).returning(tasks.c.id)).all()
        for job_id in expired:
            Store._record_state(conn, job_id, "failed")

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

    def existing_request(self, data, key, retry_of=None, *, session_id=None):
        if not key:
            return None
        with self.db.connect() as conn:
            return self._duplicate(conn, key, request_hash(data, retry_of, session_id))

    def enqueue(self, data, config, key=None, retry_of=None, *, session_id=None):
        from .framework_instances import prepare

        if session_id and retry_of:
            raise HTTPException(422, "重试任务的会话由原任务确定。")
        fingerprint = request_hash(data, retry_of, session_id)
        if data.get("frameworkInstanceIds") and not retry_of:
            if existing := self.existing_request(data, key, session_id=session_id):
                return existing
            captures = prepare(self, data)
        else:
            captures = []
        with self._write() as conn:
            return self._enqueue(conn, data, config, key, fingerprint, captures, retry_of, session_id)

    def _enqueue(self, conn, data, config, key, fingerprint, captures, retry_of=None, session_id=None, *, source="MANUAL"):
        """Persist one run in the caller's transaction, including its already selected observations."""
        from .framework_instances import attach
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
            if data != original["input"]:
                raise HTTPException(409, "重试必须复用原任务输入。")
            session_id = original["sessionId"]
            root_id = original["rootId"]
            if original["config"] is not None:
                config = original["config"]
        created = datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
        if session_id:
            session = conn.execute(self._sessions().where(research_sessions.c.id == session_id)).mappings().first()
            if session is None:
                raise HTTPException(404, "研究会话不存在")
            if session["archivedAt"]:
                raise HTTPException(409, "已归档的研究会话仅供查询。")
            previous = conn.execute(self.summaries().where(session_runs.c.session_id == session_id)
                                    .order_by(session_runs.c.number.desc()).limit(1)).mappings().first()
            if any(not data.get(k) or session[k] != data[k] for k in ("symbol", "mode")):
                raise HTTPException(409, "研究对象和数据来源须与原会话一致。")
            self._expire(conn, self._now(conn))
            active = conn.scalar(select(session_runs.c.task).select_from(session_runs.join(tasks))
                                 .where(session_runs.c.session_id == session_id,
                                        tasks.c.status.in_(("queued", *ACTIVE))).limit(1))
            if active:
                raise HTTPException(409, "该会话已有待执行或执行中的任务。")
            if not retry_of and previous and previous["config"] is not None:
                config = previous["config"]
        else:
            session_id = self._create_session(conn, data, created, source=source)
        conn.execute(insert(tasks).values(id=job_id, status="queued", input=data, config=config,
                     created_at=created, root_id=root_id, retry_of=retry_of, request_key=key,
                     request_hash=fingerprint))
        self._link_run(conn, session_id, job_id)
        self._record_state(conn, job_id, "queued", created)
        if data.get("cockpitSnapshotId"):
            from .cockpit_archive import bind_snapshot
            bind_snapshot(conn, job_id, data)
        if captures or retry_of:
            attach(conn, job_id, captures, retry_of, require_enabled=source != "AUTO_SIGNAL")
        from .research_materials import attach_materials
        attach_materials(conn, job_id, data, config, retry_of)
        if retry_of and data.get("automaticEventId"):
            from .research_notifications import inherit_notification
            inherit_notification(conn, retry_of, job_id)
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
            self._record_state(conn, job_id, "running")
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
            if extension is not None and extension.get("tool") == "dragon_disclosures":
                from .dragon_research_import import retain
                args = conn.scalar(select(tasks.c.input).where(tasks.c.id == task_id))
                retain(conn, task_id, envelope, extension, args, datetime.now(timezone.utc))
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
            self._record_state(conn, task_id, status)
            if status == "succeeded":
                self._save_checkpoint(conn, task_id, report)
            return status

    def _save_checkpoint(self, conn, task_id, report):
        """The immutable report and events must still commit if compression fails."""
        metadata = {"task": task_id, "format_version": CHECKPOINT_VERSION,
                    "created_at": datetime.now(timezone.utc).isoformat(timespec="microseconds")}
        try:
            with conn.begin_nested():
                job = self._task(conn, task_id)
                seq = events.c.seq
                first, last, count = conn.execute(select(func.min(seq), func.max(seq), func.count(seq))
                                                  .where(events.c.task == task_id)).one()
                evidence_events = select(seq, events.c.envelope).where(
                    events.c.task == task_id, events.c.envelope["event"]["type"].as_string() == "tool.completed"
                ).order_by(seq)
                refs = []
                for sequence, envelope in conn.execute(evidence_events):
                    event = envelope["event"]
                    refs.append({"seq": sequence, **{key: event[key] for key in ("call", "evidence", "source", "asOf")
                                                     if key in event}})
                answer = self._raw_answer(conn, task_id, report)
                if not isinstance(answer, str) or not answer.strip():
                    conn.execute(insert(run_checkpoints).values(**metadata, status="failed", reason="missing_report_text"))
                    return
                payload = build_checkpoint(job, answer, {"first": first, "last": last, "count": count}, refs)
                raw, digest = encode_checkpoint(payload)
                conn.execute(insert(run_checkpoints).values(**metadata, status="ready", payload=raw, digest=digest))
        except Exception as error:
            # Persist the failure category without storing the exception text or interfering with the report.
            reason = type(error).__name__
            logging.getLogger(__name__).warning("研究上下文检查点未保存 run=%s cause=%s", task_id, reason)
            try:
                with conn.begin_nested():
                    conn.execute(insert(run_checkpoints).values(**metadata, status="failed", reason=reason))
            except SQLAlchemyError:
                logging.getLogger(__name__).warning("检查点故障记录暂不可写 run=%s", task_id)

    @staticmethod
    def _raw_answer(conn, task_id, report):
        try:
            excerpt = report_excerpt(report)
        except (TypeError, KeyError, RecursionError):
            excerpt = ""
        if excerpt:
            return excerpt
        event = events.c.envelope["event"]
        return conn.scalar(select(event["answer"].as_string()).where(
            events.c.task == task_id, event["type"].as_string() == "turn.completed"
        ).order_by(events.c.seq.desc()).limit(1))

    def cancel(self, task_id):
        with self._write() as conn:
            status = conn.scalar(select(tasks.c.status).where(tasks.c.id == task_id))
            if status is None:
                raise HTTPException(404, "研究任务不存在")
            if status in ("succeeded", "failed"):
                raise HTTPException(409, "已结束的任务无法取消。")
            if status in ("queued", "running"):
                status = "cancelled" if status == "queued" else "cancelling"
                conn.execute(update(tasks).where(tasks.c.id == task_id).values(status=status))
                self._record_state(conn, task_id, status)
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
                       session_runs.c.session_id.label("sessionId"), session_runs.c.number.label("runNumber"),
                       tasks.c.retry_of.label("retryOf"), func.coalesce(tasks.c.root_id, tasks.c.id).label("rootId"))
                .select_from(tasks.outerjoin(events, (tasks.c.id == events.c.task) & (events.c.seq == 0))
                             .outerjoin(session_runs, session_runs.c.task == tasks.c.id)))

    @staticmethod
    def _sessions():
        latest = (select(session_runs.c.session_id, func.max(session_runs.c.number).label("last"))
                  .group_by(session_runs.c.session_id).subquery())
        joined = (research_sessions.outerjoin(latest, latest.c.session_id == research_sessions.c.id)
                  .outerjoin(session_runs, (session_runs.c.session_id == latest.c.session_id) &
                             (session_runs.c.number == latest.c.last)).outerjoin(tasks, session_runs.c.task == tasks.c.id)
                  .outerjoin(session_archives, session_archives.c.session_id == research_sessions.c.id))
        return select(research_sessions.c.id, research_sessions.c.symbol, research_sessions.c.mode,
                      research_sessions.c.source, research_sessions.c.created_at.label("createdAt"),
                      func.coalesce(latest.c.last, 0).label("runCount"), tasks.c.id.label("lastRunId"),
                      session_archives.c.archived_at.label("archivedAt"),
                      tasks.c.status.label("lastRunStatus")).select_from(joined)

    @staticmethod
    def _session_info(row):
        state = {"queued": "created", "running": "running", "cancelling": "running", "failed": "failed",
                 "succeeded": "suspended", "cancelled": "suspended", None: "suspended"}
        return {**row, "status": state[row["lastRunStatus"]]}

    def session(self, session_id):
        with self.db.connect() as conn:
            row = conn.execute(self._sessions().where(research_sessions.c.id == session_id)).mappings().first()
            return self._session_info(row) if row else None

    def sessions(self, limit=50, offset=0, symbol=None):
        query = self._sessions()
        if symbol:
            code = research_sessions.c.symbol
            query = query.where(code.in_([symbol + suffix for suffix in (".SH", ".SZ", ".BJ")])
                                if symbol.isdigit() else code == symbol)
        with self.db.connect() as conn:
            activity = func.coalesce(tasks.c.created_at, research_sessions.c.created_at)
            rows = conn.execute(query.order_by(activity.desc().nulls_last(), research_sessions.c.id)
                                .limit(limit).offset(offset)).mappings()
            return [self._session_info(row) for row in rows]

    def archive_session(self, session_id):
        from .portfolio_sessions import session_has_open_position
        with self._write() as conn:
            query = self._sessions().where(research_sessions.c.id == session_id)
            row = conn.execute(query).mappings().first()
            if not row:
                raise HTTPException(404, "研究会话不存在")
            if row["archivedAt"]:
                return self._session_info(row)
            if row["lastRunStatus"] in ("queued", *ACTIVE):
                raise HTTPException(409, "运行结束后可归档此会话。")
            if session_has_open_position(conn, session_id):
                raise HTTPException(409, "此会话仍有关联持仓，清仓后可归档。")
            stamp = datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
            conn.execute(insert(session_archives).values(session_id=session_id, archived_at=stamp))
            return self._session_info(conn.execute(query).mappings().one())

    def session_history(self, session_id, limit=50, offset=0):
        with self.db.connect() as conn:
            if not conn.scalar(select(research_sessions.c.id).where(research_sessions.c.id == session_id)):
                raise HTTPException(404, "研究会话不存在")
            rows = conn.execute(self.summaries().where(session_runs.c.session_id == session_id)
                                .order_by(session_runs.c.number.desc()).limit(limit).offset(offset)).mappings()
            return [dict(row) for row in rows]

    def _session_run(self, conn, session_id, task_id):
        job = self._task(conn, task_id)
        if not job or job["sessionId"] != session_id:
            raise HTTPException(404, "该会话中没有此轮研究。")
        return job

    def run_journal(self, session_id, task_id, after=-1, limit=50):
        if after < -1 or not 1 <= limit <= 100:
            raise HTTPException(422, "研究事件页码或条数无效。")
        with self.db.connect() as conn:
            job = self._session_run(conn, session_id, task_id)
            envelopes = list(conn.scalars(select(events.c.envelope).where(events.c.task == task_id,
                                          events.c.seq > after).order_by(events.c.seq).limit(limit + 1)))
            return {"sessionId": session_id, "runId": task_id, "runNumber": job["runNumber"],
                    "question": job["input"].get("question"), "submittedAt": job["createdAt"],
                    "status": job["status"], "events": envelopes[:limit],
                    "nextAfter": envelopes[limit - 1]["seq"] if len(envelopes) > limit else None}

    def run_checkpoint(self, session_id, task_id):
        with self.db.connect() as conn:
            job = self._session_run(conn, session_id, task_id)
            row = conn.execute(select(run_checkpoints).where(run_checkpoints.c.task == task_id)).mappings().first()
            result = {"sessionId": session_id, "runId": task_id, "runNumber": job["runNumber"],
                      "status": "missing", "formatVersion": None, "createdAt": None, "checkpoint": None,
                      "reason": None}
            if row:
                result.update(status=row["status"], formatVersion=row["format_version"],
                              createdAt=row["created_at"], reason=row["reason"])
                if row["status"] == "ready":
                    if row["format_version"] == CHECKPOINT_VERSION:
                        result["checkpoint"] = decode_checkpoint(row["payload"], row["digest"], job)
                    if result["checkpoint"] is None:
                        result.update(status="invalid", reason="检查点内容或版本无法校验")
            return result

    def session_context(self, task_id):
        with self.db.connect() as conn:
            task = self._task(conn, task_id)
            if not task or not task["sessionId"]:
                raise HTTPException(404, "研究任务不存在或未关联会话。")
            session_id = task["sessionId"]
            boundary = task["runNumber"]
            if task["retryOf"]:
                first = self._task(conn, task["rootId"])
                if first and first["sessionId"] == session_id:
                    boundary = first["runNumber"]
            inputs = task["input"]
            if any(not inputs.get(k) for k in ("date", "symbol", "mode")):
                return {"sessionId": session_id, "runs": []}
            query = (select(tasks.c.id, tasks.c.input, session_runs.c.number.label("runNumber"),
                            session_runs.c.session_id.label("sessionId"), run_checkpoints.c.payload,
                            run_checkpoints.c.digest, run_checkpoints.c.format_version, run_checkpoints.c.status)
                     .select_from(session_runs.join(tasks).outerjoin(run_checkpoints, run_checkpoints.c.task == tasks.c.id))
                     .where(session_runs.c.session_id == session_id, session_runs.c.number < boundary,
                            tasks.c.status == "succeeded", tasks.c.input["date"].as_string() <= inputs["date"],
                            tasks.c.input["symbol"].as_string() == inputs["symbol"],
                            tasks.c.input["mode"].as_string() == inputs["mode"])
                     .order_by(session_runs.c.number.desc()))
            runs = []
            for row in conn.execute(query).mappings():
                checkpoint = None
                if row["status"] == "ready" and row["format_version"] == CHECKPOINT_VERSION:
                    checkpoint = decode_checkpoint(row["payload"], row["digest"], row)
                if checkpoint:
                    entry = checkpoint["summary"]
                else:
                    # Historical releases, failed compression and damaged checkpoints use the original record.
                    report = conn.scalar(select(tasks.c.report).where(tasks.c.id == row["id"]))
                    entry = context_entry(row["id"], row["input"], self._raw_answer(conn, row["id"], report))
                if entry:
                    runs.append(entry)
                    if len(runs) == 3:
                        break
            return {"sessionId": session_id, "runs": list(reversed(runs))}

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
