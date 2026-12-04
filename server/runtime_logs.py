"""Small local operations journal shared by web and worker processes on one host."""
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import re
import sqlite3
from sys import float_info
from threading import Lock
from weakref import finalize

from sqlalchemy.engine import make_url

from .log_redaction import configured_secrets, redact


MAX_LOGS = 20_000
RETENTION_DAYS = 14
REPOSITORY = Path(__file__).resolve().parents[1]
MESSAGES = {
    "api": {"API 请求完成", "API 请求未成功", "API 请求发生错误"},
    "service": {"Web 服务已启动", "Web 服务已停止", "研究数据库连接失败",
                "任务租约检查暂不可用", "任务租约检查已恢复"},
    "worker": {
        "独立研究执行器已启动", "独立研究执行器已停止", "研究任务已领取，开始执行",
        "研究任务已完成", "研究任务已取消", "研究任务租约已失效，本次结果未写入",
        "研究任务队列查询失败，稍后重试", "研究任务队列查询已恢复",
        "研究任务续租时数据库不可用，正在停止执行", "研究任务终态写入失败",
        "研究任务失败：模型认证失败", "研究任务失败：模型调用受限", "研究任务失败：模型服务异常",
        "研究任务失败：数据源异常", "研究任务失败：执行器未生成完整报告",
        "研究任务失败：执行器输出格式无效", "研究任务失败：执行进程读写异常",
        "研究任务失败：数据库操作异常", "研究任务失败：研究执行异常",
    },
}
METHODS = {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}
UUID_PATTERN = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.ASCII | re.I)
ROUTE_TEMPLATE = re.compile(r"/api(?:/(?:[a-z][a-z0-9_-]*|\{[a-z][a-z0-9_]*\}))*")
SCHEMA = """
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS runtime_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    level TEXT NOT NULL,
    source TEXT NOT NULL,
    message TEXT NOT NULL,
    taskId TEXT,
    method TEXT,
    route TEXT,
    status INTEGER,
    durationMs REAL
);
CREATE INDEX IF NOT EXISTS runtime_logs_time ON runtime_logs(timestamp);
CREATE INDEX IF NOT EXISTS runtime_logs_level ON runtime_logs(level, id);
CREATE INDEX IF NOT EXISTS runtime_logs_source ON runtime_logs(source, id);
"""


class RuntimeLogUnavailable(RuntimeError):
    """Local storage could not be queried."""


def resolve_log_path(database_url) -> Path | None:
    """Keep operations local even when research data is stored in PostgreSQL."""
    override = os.getenv("RESEARCH_LOG_PATH")
    if override:
        return Path(override).expanduser().resolve()
    url = make_url(database_url)
    if url.get_backend_name() == "sqlite":
        if (url.database in (None, "", ":memory:", "file::memory:")
                or url.query.get("mode") == "memory"):
            return None
        return Path(url.database).resolve().with_name("service-logs.sqlite3")
    return REPOSITORY / ".research" / "service-logs.sqlite3"


def _now():
    return datetime.now(timezone.utc)


def _utc_string(value):
    if isinstance(value, str):
        value = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat(timespec="microseconds")


def _matching_text(value, pattern):
    return value if isinstance(value, str) and len(value) <= 256 and pattern.fullmatch(value) else None


def _http_fields(method, route, status, duration_ms):
    method = method.upper() if isinstance(method, str) else None
    return (
        method if method in METHODS else None,
        _matching_text(route, ROUTE_TEMPLATE),
        status if type(status) is int and 100 <= status <= 599 else None,
        float(duration_ms) if type(duration_ms) in (int, float) and 0 <= duration_ms <= float_info.max else None,
    )


def _filters(since, until, level, source, query, before, kind):
    floor = _utc_string(_now() - timedelta(days=RETENTION_DAYS))
    clauses = ["timestamp >= ?"]
    params = [max(floor, _utc_string(since)) if since is not None else floor]
    for clause, value in (("timestamp <= ?", _utc_string(until) if until is not None else None),
                          ("level = ?", level), ("source = ?", source), ("id < ?", before)):
        if value is not None:
            clauses.append(clause)
            params.append(value)
    if kind == "output":
        clauses.append("logger IS NOT NULL")
    elif kind == "request":
        clauses.append("logger IS NULL AND source = 'api' AND (method IS NOT NULL OR status IS NOT NULL)")
    if query:
        clauses.append("(instr(lower(message), lower(?)) > 0 OR instr(lower(taskId), lower(?)) > 0 "
                       "OR instr(lower(route), lower(?)) > 0 OR instr(lower(logger), lower(?)) > 0 "
                       "OR instr(lower(traceback), lower(?)) > 0)")
        params.extend((query,) * 5)
    return " AND ".join(clauses), params


class RuntimeLogs:
    def __init__(self, path: Path | str | None):
        self.path = Path(path) if path is not None and str(path) != ":memory:" else None
        self._memory_db = None
        self._memory_lock = Lock()

    @contextmanager
    def _database(self):
        if self.path is None:
            with self._memory_lock:
                if self._memory_db is None:
                    self._memory_db = sqlite3.connect(":memory:", check_same_thread=False)
                    finalize(self, self._memory_db.close)
                yield self._prepare(self._memory_db)
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path, timeout=2)) as db:
            yield self._prepare(db)

    @staticmethod
    def _prepare(db):
        db.row_factory = sqlite3.Row
        if db.execute("PRAGMA user_version").fetchone()[0] == 0:
            with db:
                db.executescript(SCHEMA)  # BEGIN IMMEDIATE serializes concurrent migrations.
                columns = {row["name"] for row in db.execute("PRAGMA table_info(runtime_logs)")}
                for name in ("logger", "traceback"):
                    if name not in columns:
                        db.execute(f"ALTER TABLE runtime_logs ADD COLUMN {name} TEXT")
                db.execute("PRAGMA user_version=1")
        return db

    def record(self, level, source, message, *, task_id=None, method=None, route=None,
               status=None, duration_ms=None) -> bool:
        """Only accept known event text. Callers pass the registered route template."""
        if level not in {"INFO", "WARNING", "ERROR"} or message not in MESSAGES.get(source, ()):
            return False
        return self._append(level, source, message, task_id, _http_fields(method, route, status, duration_ms))

    @staticmethod
    def redact(text, limit=8192):
        """Apply the same masking to a stream formatter without adding a journal entry."""
        try:
            return redact(text, configured_secrets(REPOSITORY), limit)
        except (OSError, UnicodeError):
            return "[日志脱敏配置暂不可用]"

    def emit_log(self, level, source, logger, message, *, traceback=None, task_id=None):
        """Persist an actual emitted log record, preserving newlines and optional exception output."""
        if level not in {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}:
            return False
        if source not in {"service", "worker", "api", "engine"} or not isinstance(logger, str) or not logger:
            return False
        if not isinstance(message, str) or traceback is not None and not isinstance(traceback, str):
            return False
        try:
            secrets = configured_secrets(REPOSITORY)
        except (OSError, UnicodeError):
            return False
        return self._append(level, source, redact(message, secrets, 8192), task_id,
                            logger=redact(logger, secrets, 256),
                            trace=redact(traceback, secrets, 32768) if traceback else None)

    def _append(self, level, source, message, task_id, http=(None, None, None, None), *, logger=None, trace=None):
        stamp = _now()
        values = (_utc_string(stamp), level, source, message, _matching_text(task_id, UUID_PATTERN),
                  *http, logger, trace)
        try:
            with self._database() as db, db:
                inserted = db.execute(
                    "INSERT INTO runtime_logs (timestamp,level,source,message,taskId,method,route,status,durationMs,"
                    "logger,traceback) VALUES (?,?,?,?,?,?,?,?,?,?,?)", values)
                db.execute("DELETE FROM runtime_logs WHERE id <= ?", (inserted.lastrowid - MAX_LOGS,))
                db.execute("DELETE FROM runtime_logs WHERE timestamp < ?",
                           (_utc_string(stamp - timedelta(days=RETENTION_DAYS)),))
            return True
        except (OSError, sqlite3.Error):
            return False

    def search(self, *, since=None, until=None, level=None, source=None, query=None,
               before=None, limit=50, kind=None) -> dict:
        filters, params = _filters(since, until, level, source, query, before, kind)
        limit = max(1, min(100, limit))
        sql = f"SELECT * FROM runtime_logs WHERE {filters} ORDER BY id DESC LIMIT ?"
        try:
            with self._database() as db:
                rows = db.execute(sql, [*params, limit + 1]).fetchall()
        except (OSError, sqlite3.Error) as error:
            raise RuntimeLogUnavailable("服务日志暂不可用") from error
        logs = [{key: row[key] for key in row.keys() if row[key] is not None} for row in rows[:limit]]
        return {"logs": logs, "nextCursor": logs[-1]["id"] if len(rows) > limit else None}
