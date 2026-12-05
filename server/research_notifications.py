"""Durable report notifications. SMTP delivery takes place outside research transactions."""
import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timezone
from email.errors import HeaderParseError
from email.headerregistry import Address
from email.message import EmailMessage
from email.utils import format_datetime
import hashlib
import ipaddress
import logging
import os
import smtplib
import ssl
from urllib.parse import urlencode, urlsplit
from uuid import uuid4

from fastapi import APIRouter, Query, Request
from sqlalchemy import BigInteger, Column, ForeignKey, Index, Integer, String, Table, insert, select, update
from sqlalchemy.exc import SQLAlchemyError

from .research_sessions import report_excerpt
from .store import Store, schema, tasks


router = APIRouter(prefix="/api/research")
logger = logging.getLogger(__name__)
outbox = Table("research_report_notifications", schema,
    Column("run_id", String(36), ForeignKey("research_tasks.id"), primary_key=True),
    Column("rule_id", String(64), nullable=False, index=True),
    Column("status", String(16), nullable=False), Column("created_at", BigInteger, nullable=False),
    Column("attempts", Integer, nullable=False), Column("next_attempt", BigInteger, nullable=False),
    Column("last_attempt", BigInteger), Column("delivered_at", BigInteger),
    Column("lease", String(36)), Column("last_error", String(120)))
Index("research_report_notification_due", outbox.c.status, outbox.c.next_attempt)
POLL_SECONDS = 10
LEASE_SECONDS = 300


def enabled():
    return os.getenv("RESEARCH_SMTP_ENABLED", "").lower() in ("true", "1")


@dataclass(frozen=True)
class MailConfig:
    host: str
    port: int
    security: str
    sender: str
    recipient: str
    username: str = field(repr=False)
    password: str = field(repr=False)


def _mailbox(value):
    if not value.isascii() or not value.isprintable() or len(value) > 254 or any(c.isspace() for c in value):
        raise ValueError
    try:
        address = Address(addr_spec=value)
    except (HeaderParseError, IndexError, AttributeError) as exc:
        # The stdlib parser can raise IndexError/AttributeError for truncated domain literals.
        raise ValueError from exc
    if not address.username or not address.domain or address.addr_spec != value:
        raise ValueError
    return address.addr_spec


def mail_config():
    if not enabled():
        return "disabled", None
    try:
        host = os.environ["RESEARCH_SMTP_HOST"].strip()
        security = os.getenv("RESEARCH_SMTP_SECURITY", "starttls").lower()
        port = int(os.getenv("RESEARCH_SMTP_PORT", "465" if security == "tls" else "587"))
        if not host or not 1 <= port <= 65535 or security not in ("starttls", "tls", "local"):
            raise ValueError
        if security == "local" and not ipaddress.ip_address(host).is_loopback:
            raise ValueError
        sender = _mailbox(os.environ["RESEARCH_SMTP_FROM"])
        recipient = _mailbox(os.environ["RESEARCH_SMTP_TO"])
        username = os.getenv("RESEARCH_SMTP_USERNAME", "")
        password = os.getenv("RESEARCH_SMTP_PASSWORD", "")
        if bool(username) != bool(password):
            raise ValueError
    except (KeyError, ValueError):
        return "configuration_required", None
    return "ready", MailConfig(host, port, security, sender, recipient, username, password)


def enqueue_report_notification(conn, run_id, rule_id):
    """Call inside the serialized transaction that creates the rule's run."""
    if conn.scalar(select(outbox.c.run_id).where(outbox.c.run_id == run_id)) is None:
        now = Store._now(conn)
        conn.execute(insert(outbox).values(run_id=run_id, rule_id=rule_id, created_at=now, attempts=0,
                     status="waiting_report" if enabled() else "disabled", next_attempt=now))


def inherit_notification(conn, parent_run, new_run):
    previous = conn.execute(select(outbox.c.rule_id, outbox.c.status).where(outbox.c.run_id == parent_run)).first()
    if previous is None:
        return
    enqueue_report_notification(conn, new_run, previous.rule_id)
    if previous.status == "disabled":
        conn.execute(update(outbox).where(outbox.c.run_id == new_run).values(status="disabled"))


def _claim(store):
    with store._write() as conn:
        now = store._now(conn)
        waiting = outbox.c.status == "waiting_report"
        terminal = select(tasks.c.id).where(tasks.c.status.in_(("failed", "cancelled")))
        conn.execute(update(outbox).where(waiting, outbox.c.run_id.in_(terminal)).values(status="no_report"))
        row = conn.execute(select(outbox, tasks.c.report, tasks.c.input)
                           .join(tasks, outbox.c.run_id == tasks.c.id)
                           .where(tasks.c.status == "succeeded",
                                  outbox.c.status.in_(("waiting_report", "retry", "sending")),
                                  outbox.c.next_attempt <= now)
                           .order_by(outbox.c.next_attempt, outbox.c.created_at, outbox.c.run_id)
                           .limit(1)).mappings().first()
        if row is None:
            return None
        condition = outbox.c.run_id == row["run_id"]
        if not row["report"]:
            conn.execute(update(outbox).where(condition).values(status="no_report"))
            return {"status": "no_report"}
        lease = str(uuid4())
        attempt = row["attempts"] + 1
        conn.execute(update(outbox).where(condition).values(status="sending", lease=lease,
                     attempts=attempt, last_attempt=now, next_attempt=now + LEASE_SECONDS))
        return {**row, "status": "sending", "lease": lease, "attempts": attempt}


def _message(config, row):
    msg = EmailMessage()
    msg["From"], msg["To"] = config.sender, config.recipient
    run_id = row["run_id"]
    symbol, day = row["input"]["symbol"], row["input"]["date"]
    msg["Subject"] = f"{symbol} · {day} 自动研究报告"
    digest = hashlib.sha256(run_id.encode()).hexdigest()
    msg["Message-ID"] = f"<research-{digest}@tradingagents.invalid>"
    msg["Date"] = format_datetime(datetime.fromtimestamp(row["created_at"], timezone.utc))
    console = os.getenv("RESEARCH_CONSOLE_URL", "http://127.0.0.1:8000").rstrip("/")
    target = urlsplit(console)
    if (target.scheme not in ("http", "https") or not target.hostname or target.username is not None
            or target.password is not None or target.query or target.fragment):
        raise ValueError("无效的控制台报告地址")
    link = console + "/#" + urlencode({"task": run_id, "view": "report"})
    parts = [f"{symbol} 的 {day} 研究报告已生成。", report_excerpt(row["report"]), f"完整报告与来源：{link}"]
    msg.set_content("\n\n".join(filter(None, parts)))
    return msg


def _send(config, message):
    if config.security == "tls":
        smtp = smtplib.SMTP_SSL(config.host, config.port, timeout=10, context=ssl.create_default_context())
    else:
        smtp = smtplib.SMTP(config.host, config.port, timeout=10)
    try:
        if config.security == "starttls":
            smtp.starttls(context=ssl.create_default_context())
        if config.username:
            smtp.login(config.username, config.password)
        smtp.send_message(message)
    finally:
        # DATA acceptance completes this single-recipient delivery even if QUIT fails.
        smtp.close()


def deliver_one(store, config):
    row = _claim(store)
    if row is None:
        return False
    if row["status"] == "no_report":
        return True
    error = None
    try:
        _send(config, _message(config, row))
    except (OSError, smtplib.SMTPException, ValueError) as exc:
        # SMTP responses may echo credentials, messages and recipients. Store only a type/code.
        code = getattr(exc, "smtp_code", None)
        error = type(exc).__name__ + (f" ({code})" if isinstance(code, int) else "")
    with store._write() as conn:
        now = store._now(conn)
        outcome = {"status": "sent", "delivered_at": now}
        if error:
            delay = min(3600, 30 * 2 ** min(row["attempts"] - 1, 7))
            outcome = {"status": "retry", "next_attempt": now + delay}
        conn.execute(update(outbox).where(outbox.c.run_id == row["run_id"], outbox.c.lease == row["lease"])
                     .values(**outcome, lease=None, last_error=error))
    return True


async def monitor_notifications(store, stop):
    while not stop.is_set():
        _, config = mail_config()
        if config is not None:
            try:
                if await asyncio.to_thread(deliver_one, store, config):
                    continue
            except SQLAlchemyError:
                logger.exception("研究报告通知队列暂时不可用")
        try:
            await asyncio.wait_for(stop.wait(), timeout=POLL_SECONDS)
        except TimeoutError:
            pass


def _time(epoch):
    return None if epoch is None else datetime.fromtimestamp(epoch, timezone.utc).isoformat()


def notification_statuses(conn, run_ids):
    if not run_ids:
        return {}
    return dict(conn.execute(select(outbox.c.run_id, outbox.c.status).where(outbox.c.run_id.in_(run_ids))).all())


@router.get("/notifications")
def notifications(request: Request, runId: str | None = None, ruleId: str | None = None,
                  limit: int = Query(25, ge=1, le=100), offset: int = Query(0, ge=0)):
    query = select(outbox, tasks.c.status.label("run_status")).join(tasks, tasks.c.id == outbox.c.run_id)
    if runId:
        query = query.where(outbox.c.run_id == runId)
    if ruleId:
        query = query.where(outbox.c.rule_id == ruleId)
    with request.app.state.store.db.connect() as conn:
        rows = conn.execute(query.order_by(outbox.c.created_at.desc(), outbox.c.run_id)
                            .offset(offset).limit(limit + 1)).mappings().all()
    state, _ = mail_config()
    return {"configuration": state, "notifications": [
        {"runId": r["run_id"], "ruleId": r["rule_id"], "status": r["status"], "runStatus": r["run_status"],
         "createdAt": _time(r["created_at"]), "attempts": r["attempts"], "lastAttemptAt": _time(r["last_attempt"]),
         "nextAttemptAt": _time(r["next_attempt"]) if r["status"] == "retry" else None,
         "deliveredAt": _time(r["delivered_at"]), "error": r["last_error"]} for r in rows[:limit]],
        "nextOffset": offset + limit if len(rows) > limit else None}
