"""Persist the Python logging records actually emitted by the Web and worker processes."""
from contextlib import contextmanager
from copy import copy
import logging
import os
import re
from traceback import StackSummary, walk_tb

from fastapi.exceptions import ValidationException
from pydantic import ValidationError
from sqlalchemy.exc import SQLAlchemyError


EXCLUDED = ("uvicorn.access", "sqlalchemy.engine", "sqlalchemy.pool")
LEVELS = {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}
SQL_OR_INPUT = (SQLAlchemyError, ValidationError, ValidationException)


def safe_argument(value):
    if isinstance(value, SQL_OR_INPUT) or type(value).__module__.split(".")[0] in {"psycopg", "sqlite3"}:
        return type(value).__name__
    return value


def printed_parts(record):
    safe = copy(record)
    if isinstance(record.args, tuple):
        safe.args = tuple(safe_argument(arg) for arg in record.args)
    elif isinstance(record.args, dict):
        safe.args = {k: safe_argument(v) for k, v in record.args.items()}
    safe.msg = safe_argument(safe.msg)
    message = safe.getMessage()
    if record.exc_info and record.exc_info[1] is not None:
        exc = record.exc_info[1]
        frames = StackSummary.extract(walk_tb(record.exc_info[2]), limit=-32, lookup_lines=False)
        lines = [f'  File "{frame.filename}", line {frame.lineno}, in {frame.name}' for frame in frames]
        detail = safe_argument(exc)
        if detail is not exc:
            # SQLAlchemy and validation exception strings can include bound values or complete inputs.
            message = message.replace(str(exc), type(exc).__name__) if str(exc) else message
        else:
            detail = f"{type(exc).__name__}: {exc}"
        return message, "\n".join(["Traceback (most recent call last):", *lines, str(detail)])
    # Uvicorn can forward an already-formatted lifespan traceback as a single message.
    if record.name.startswith("uvicorn") and message.lstrip().startswith("Traceback ("):
        lines = message.splitlines()
        frames = [line for line in lines if re.fullmatch(r'  File ".+", line \d+, in [\w.<>]+', line)]
        errors = [m[1] for line in lines if (m := re.match(r"^([\w.]+(?:Error|Exception)):", line))]
        return "ASGI lifespan exception", "\n".join([*frames[-32:], *errors[-1:]])
    return message, None


def include_record(record):
    return not any(record.name == name or record.name.startswith(name + ".") for name in EXCLUDED)


class RuntimeLogHandler(logging.Handler):
    def __init__(self, journal, source):
        super().__init__()
        self.journal = journal
        self.source = source
        self.addFilter(include_record)

    def emit(self, record):
        try:
            message, trace = printed_parts(record)
            worker = record.name == "server.worker" or record.name.startswith("server.worker.")
            self.journal.emit_log(record.levelname, "worker" if worker else self.source, record.name, message,
                                  traceback=trace, task_id=getattr(record, "task_id", None))
        except Exception:
            # Logging may be called on an exception path or on the worker heartbeat thread.
            # A failed diagnostic sink must never interrupt the original operation.
            return


class ConsoleFormatter(logging.Formatter):
    def __init__(self, journal):
        super().__init__()
        self.journal = journal

    def format(self, record):
        try:
            message, trace = printed_parts(record)
            line = f"{record.levelname}:{record.name}:{message}"
            return self.journal.redact(f"{line}\n{trace}" if trace else line, limit=32768)
        except Exception:
            # StreamHandler.handleError otherwise prints the original, unredacted arguments.
            return "[运行日志格式化失败]"


@contextmanager
def capture_logging(journal, source="service"):
    """Leave the host's handlers in place, including Uvicorn's non-propagating logger."""
    root = logging.getLogger()
    project = logging.getLogger("server")
    prior_level = project.level
    desired = os.getenv("RESEARCH_LOG_LEVEL", "").upper()
    if desired in LEVELS:
        project.setLevel(desired)
    elif prior_level == logging.NOTSET and project.getEffectiveLevel() > logging.INFO:
        project.setLevel(logging.INFO)
    console = None
    if not root.handlers:
        console = logging.StreamHandler()
        console.setFormatter(ConsoleFormatter(journal))
        console.addFilter(include_record)
        root.addHandler(console)
    handler = RuntimeLogHandler(journal, source)
    targets = {root}
    for name in ("uvicorn.error", "server"):
        logger = logging.getLogger(name)
        while logger.parent is not None and logger.propagate:
            logger = logger.parent
        targets.add(logger)
    for target in targets:
        target.addHandler(handler)
    try:
        yield
    finally:
        for target in targets:
            target.removeHandler(handler)
        handler.close()
        if console is not None:
            root.removeHandler(console)
            console.close()
        project.setLevel(prior_level)
