"""Opt-in stock research rules, immutable trigger evidence and one new session per accepted signal."""
import asyncio
from datetime import date, datetime, time, timedelta, timezone
import hashlib
from functools import lru_cache
import logging
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import Boolean, Column, ForeignKey, Index, JSON, String, Table, UniqueConstraint, func, insert, select, update

from .framework_instances import Symbol, canonical, instance_changes, instance_operations, instances, observations, pack_observation, record
from .framework_signals import DRAGON_KINDS, KINDS as CHAN_KINDS, SECTOR_KINDS, TURTLE_KINDS
from .market_collection import SHANGHAI
from .settings import resolve_task_config
from .store import request_hash, schema, tasks

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/research")
Mode = Literal["offline", "tushare"]
Digest = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
Kind = Literal["fractals", "strokes", "segments", "centers", "moves", "strokeCenters", "strokeMoves",
               "turtleEntry", "turtleAdd", "turtleExit", "dragonListing", "sectorTopEntry", "sectorTopExit"]
TRIGGER_KINDS = {"chanlun": CHAN_KINDS, "turtle": TURTLE_KINDS, "dragon-tiger": DRAGON_KINDS,
                 "sector-rotation": SECTOR_KINDS}
rules = Table("research_signal_rules", schema,
    Column("id", String(36), primary_key=True), Column("symbol", String(16), nullable=False),
    Column("mode", String(12), nullable=False), Column("strategy", String(80), nullable=False),
    Column("config", JSON, nullable=False), Column("enabled", Boolean, nullable=False),
    Column("revision", String(36), nullable=False), Column("since", String(32), nullable=False),
    Column("checked", String(32), nullable=False), Column("error", String(240)),
    UniqueConstraint("symbol", "mode", "strategy"))
signals = Table("research_signal_events", schema,
    Column("id", String(64), primary_key=True), Column("rule", String(36), ForeignKey(rules.c.id), nullable=False),
    Column("revision", String(36), nullable=False), Column("day", String(10), nullable=False),
    Column("known", String(32), nullable=False), Column("detected", String(32), nullable=False),
    Column("status", String(24), nullable=False), Column("reason", String(240)), Column("context", JSON, nullable=False),
    Column("run", String(36), ForeignKey(tasks.c.id), unique=True), Column("queued", String(32)))
Index("research_signals_by_rule", signals.c.rule, signals.c.known, signals.c.id)
Index("research_signals_pending", signals.c.status, signals.c.detected)


class TriggerCondition(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kinds: list[Kind] = Field(min_length=1, max_length=7)
    operations: list[Literal["confirmed", "revised"]] = Field(min_length=1, max_length=2)


class RuleInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    mode: Mode
    strategy: str = Field(min_length=1, max_length=80)
    triggerInstanceIds: list[Digest] = Field(min_length=1, max_length=8)
    researchInstanceIds: list[Digest] = Field(min_length=1, max_length=8)
    triggerConditions: dict[Digest, TriggerCondition] = Field(default_factory=dict, max_length=8)
    cooldownMinutes: int = Field(default=30, ge=0, le=1440)
    dailyBudget: int = Field(default=3, ge=1, le=100)
    notify: bool = False

    @field_validator("triggerInstanceIds", "researchInstanceIds")
    @classmethod
    def distinct(cls, value):
        if len(set(value)) != len(value):
            raise ValueError("同一范围内不能重复选择框架实例。")
        return value

    @model_validator(mode="after")
    def selected_conditions(self):
        if set(self.triggerConditions).difference(self.triggerInstanceIds):
            raise ValueError("触发条件须属于本条规则已选的触发实例。")
        return self


class Toggle(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool


def stamp(value):
    return value.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def public_rule(row):
    return {**row.config, "ruleId": row.id, "symbol": row.symbol, "enabled": row.enabled,
            "enabledSince": row.since, "checkedAt": row.checked, "lastError": row.error}


def _retire_pending(conn, rule_id):
    conn.execute(update(signals).where(signals.c.rule == rule_id, signals.c.status == "pending")
                 .values(status="disabled", reason="规则已更新或暂停。"))


def configure(store, symbol, body):
    config = body.model_dump()
    needed = set(body.triggerInstanceIds + body.researchInstanceIds)
    with store._write() as conn:
        found = dict(conn.execute(select(instances.c.id, instances.c.definition).where(instances.c.symbol == symbol,
                    instances.c.enabled.is_(True), instances.c.id.in_(needed))).all())
        if needed != found.keys():
            raise HTTPException(422, "请选择本股已启用的框架实例。")
        for ident in body.triggerInstanceIds:
            kind = found[ident]["frameworkId"]
            if kind not in TRIGGER_KINDS or "getEvents" not in instance_operations(found[ident]):
                raise HTTPException(422, "触发条件需要支持确认事件的框架实例。")
            condition = body.triggerConditions.get(ident)
            if condition and set(condition.kinds).difference(TRIGGER_KINDS[kind]):
                raise HTTPException(422, "所选事件类别不适用于该触发框架。")
        row = conn.execute(select(rules).where(rules.c.symbol == symbol, rules.c.mode == body.mode,
                           rules.c.strategy == body.strategy)).first()
        if row and row.config == config:
            return public_rule(row)
        now = stamp(datetime.now(timezone.utc))
        values = dict(config=config, revision=str(uuid4()), since=now, checked=now, error=None)
        rule_id = row.id if row else str(uuid4())
        if row:
            _retire_pending(conn, rule_id)
            conn.execute(update(rules).where(rules.c.id == rule_id).values(**values))
        else:
            conn.execute(insert(rules).values(id=rule_id, mode=body.mode, symbol=symbol,
                         strategy=body.strategy, enabled=True, **values))
        return public_rule(conn.execute(select(rules).where(rules.c.id == rule_id)).one())


@router.post("/automatic/{symbol}")
def save_rule(symbol: Symbol, body: RuleInput, request: Request):
    return configure(request.app.state.store, symbol, body)


@router.patch("/automatic/{symbol}/{rule_id}")
def change_rule(symbol: Symbol, rule_id: str, body: Toggle, request: Request):
    with request.app.state.store._write() as conn:
        condition = (rules.c.id == rule_id) & (rules.c.symbol == symbol)
        row = conn.execute(select(rules).where(condition)).first()
        if row is None:
            raise HTTPException(404, "未找到该股票的自动研究规则。")
        if row.enabled != body.enabled:
            now = stamp(datetime.now(timezone.utc))
            _retire_pending(conn, row.id)
            conn.execute(update(rules).where(condition).values(enabled=body.enabled, checked=now, since=now,
                         revision=str(uuid4()), error=None))
        return public_rule(conn.execute(select(rules).where(condition)).one())


@router.get("/automatic/{symbol}")
def dashboard(symbol: Symbol, mode: Mode, request: Request):
    from .research_notifications import mail_config, notification_statuses
    from .store import session_runs
    with request.app.state.store.db.connect() as conn:
        choices = [record(r) for r in conn.execute(select(instances).where(instances.c.symbol == symbol)
                   .order_by(instances.c.id))]
        configured = conn.execute(select(rules).where(rules.c.symbol == symbol, rules.c.mode == mode)
                                  .order_by(rules.c.strategy)).all()
        condition = signals.c.rule.in_([r.id for r in configured])
        recent = conn.execute(select(signals, tasks.c.status.label("run_status"), session_runs.c.session_id)
                 .outerjoin(tasks, tasks.c.id == signals.c.run).outerjoin(session_runs, session_runs.c.task == signals.c.run)
                 .where(condition).order_by(signals.c.detected.desc(), signals.c.id.desc()).limit(100)).all()
        originals = [r.run for r in recent if r.run]
        attempts = {}
        if originals:
            for attempt in conn.execute(select(tasks.c.id, tasks.c.root_id, tasks.c.status).where(
                    tasks.c.root_id.in_(originals)).order_by(tasks.c.created_at, tasks.c.id)):
                attempts[attempt.root_id] = attempt
        deliveries = notification_statuses(conn, [r.id for r in attempts.values()])
    def event_row(r):
        latest = attempts.get(r.run)
        run_id = latest.id if latest else r.run
        return {"id": r.id, "ruleId": r.rule, "kind": r.context["signal"]["kind"], "status": r.status,
                "operation": r.context["signal"]["operation"], "detectedAt": r.detected, "knownAt": r.known,
                "reason": r.reason, "initialRunId": r.run, "runId": run_id, "sessionId": r.session_id,
                "runStatus": latest.status if latest else r.run_status, "notificationStatus": deliveries.get(run_id)}
    return {"rules": [public_rule(r) for r in configured], "instances": choices, "notificationConfiguration": mail_config()[0],
            "events": [event_row(r) for r in recent]}


def _event_id(rule, event):
    return hashlib.sha256(canonical([rule.id, event["instanceId"], event["eventId"]])).hexdigest()


def _source_observation(context):
    if "sourceObservationId" in context:
        return context["sourceObservationId"]
    # An older archive can still prove the source if the triggering instance was also
    # included in that run's research selections and captured with its original pin.
    return next((item["observationId"] for item in context["frameworks"]
                 if item["triggered"] and item["status"] == "captured"), None)


def _enabled_at(conn, ident, known):
    query = select(instance_changes.c.enabled).where(instance_changes.c.instance == ident,
            instance_changes.c.recorded_at <= stamp(known)).order_by(instance_changes.c.recorded_at.desc(),
            instance_changes.c.seq.desc()).limit(1)
    return conn.scalar(query) is True


def _capture_reader(store, choices, day):
    from .framework_signals import observation_at

    # Several objects can change in the same publication. Cache compressed evidence for
    # this one poll; a new poll rechecks the durable source even for missing readings.
    @lru_cache(maxsize=16)
    def read(ident, known, version=()):
        try:
            state = observation_at(store, choices[ident], day, known, source_ref=dict(version) or None)
        except KeyError:
            return None
        return pack_observation(ident, state)
    return read


def retain(store, rule, event, choices, detected, read_capture=None):
    from .signal_dimensions import dimensions_at

    known = datetime.fromisoformat(event["knownAt"])
    day = date.fromisoformat(event["tradeDate"])
    late_withdrawal = (event["operation"] == "withdrawn"
                       and (event.get("sourceRef") or {}).get("frameworkId") in ("turtle", "dragon-tiger", "sector-rotation"))
    if ((not event.get("triggerEligible", True) and not late_withdrawal) or known.tzinfo is None or known > detected
            or stamp(known) <= rule.since or event["symbol"] != rule.symbol
            or event["instanceId"] not in rule.config["triggerInstanceIds"]):
        return
    condition = rule.config.get("triggerConditions", {}).get(event["instanceId"])
    if condition and (event["kind"] not in condition["kinds"] or
            (event["operation"] != "withdrawn" and event["operation"] not in condition["operations"])):
        return
    ref = _event_id(rule, event)
    with store.db.connect() as conn:
        if conn.scalar(select(signals.c.id).where(signals.c.id == ref)):
            return
        if late_withdrawal and event.get("historicalReplay"):
            archived = signals.c.context["signal"]
            if not conn.scalar(select(signals.c.id).where(signals.c.rule == rule.id, signals.c.day == day.isoformat(),
                    archived["instanceId"].as_string() == event["instanceId"],
                    archived["sourceRef"]["objectId"].as_string() == event["sourceRef"]["objectId"]).limit(1)):
                return
        if not _enabled_at(conn, event["instanceId"], known):
            return
        enabled = {ident for ident in rule.config["researchInstanceIds"] if _enabled_at(conn, ident, known)}
    if read_capture is None:
        read_capture = _capture_reader(store, choices, day)
    trigger_id = event["instanceId"]
    # A version identifies the complete observation. An event row or object identifies
    # one member of that observation and remains in the archived signal.sourceRef.
    pin = tuple((k, event["sourceRef"][k]) for k in ("stateId","dataVersion","generation","runId","archiveDay","frameworkId","ruleVersion")
                if k in event["sourceRef"])
    source_capture = read_capture(trigger_id, known, pin) if pin else None
    captures, selected = ([source_capture] if source_capture else []), []
    for ident in rule.config["researchInstanceIds"]:
        item = choices[ident]
        entry = {"instanceId": ident, "frameworkId": item["frameworkId"], "period": item["samplingPeriod"],
                 "triggered": ident == event["instanceId"]}
        capture = None
        if ident == trigger_id:
            capture = source_capture
        elif ident in enabled:
            capture = read_capture(ident, known)
        if capture:
            if ident != trigger_id:
                captures.append(capture)
            entry.update(status="captured", observationId=capture[1], header=capture[3])
        else:
            entry.update(status="missing")
        selected.append(entry)

    with store._write() as conn:
        current = conn.execute(select(rules).where(rules.c.id == rule.id)).one()
        if current.revision != rule.revision or not current.enabled:
            return
        if conn.scalar(select(signals.c.id).where(signals.c.id == ref)):
            return
        for ident, digest, packed, header in captures:
            if conn.scalar(select(observations.c.id).where(observations.c.id == digest)) is None:
                conn.execute(insert(observations).values(id=digest, payload=packed))
        ctx = {"id": ref, "ruleId": current.id, "strategy": current.strategy, "mode": current.mode,
               "sourceObservationId": source_capture[1] if source_capture else None,
               "signal": event, "frameworks": selected,
               "dimensions": dimensions_at(conn, current.mode, current.symbol, day, known, captures=captures)}
        status, reason = "pending", None
        if not source_capture:
            status, reason = "source_missing", "在触发时点未找到对应版本的原始结构观察。"
        elif event["operation"] == "withdrawn":
            status, reason = "withdrawn", "已确认的结构被后续版本撤回。"
        conn.execute(insert(signals).values(id=ref, rule=current.id, revision=current.revision, day=day.isoformat(),
                     known=stamp(known), detected=stamp(detected), status=status, reason=reason, context=ctx))
        if event["operation"] == "withdrawn":
            # A retraction arriving during catch-up should invalidate its unstarted predecessors.
            prior = conn.execute(select(signals).where(signals.c.rule == rule.id, signals.c.day == day.isoformat(),
                                 signals.c.status == "pending", signals.c.known <= stamp(known))).all()
            for old in prior:
                previous = old.context["signal"]
                if (previous["instanceId"], previous["kind"], previous["sourceRef"]["objectId"]) == (
                        event["instanceId"], event["kind"], event["sourceRef"]["objectId"]):
                    conn.execute(update(signals).where(signals.c.id == old.id)
                                 .values(status="invalidated", reason="结构在研究排队前已撤回。"))


def dispatch(store, ref, now):
    from .research_notifications import enqueue_report_notification

    with store.db.connect() as conn:
        entry = conn.execute(select(signals, rules.c.config, rules.c.symbol, rules.c.mode)
                 .join(rules, rules.c.id == signals.c.rule).where(signals.c.id == ref, signals.c.status == "pending",
                 rules.c.checked >= signals.c.known)).first()
    if entry is None:
        return
    context = entry.context
    event = context["signal"]
    retained = [f for f in context["frameworks"] if f["status"] == "captured"]
    data = {"mode": entry.mode, "symbol": entry.symbol, "date": entry.day, "automaticEventId": ref,
            "question": f"根据策略「{context['strategy']}」在 {event['knownAt']} 的结构信号，核对触发依据、各框架与六项研究维度。"}
    if retained:
        data["frameworkInstanceIds"] = [f["instanceId"] for f in retained]
    try:
        config = resolve_task_config(store, data)
    except HTTPException as exc:
        with store._write() as conn:
            conn.execute(update(signals).where(signals.c.id == ref, signals.c.status == "pending")
                         .values(reason=str(exc.detail)[:240]))
        return
    with store._write() as conn:
        row = conn.execute(select(signals, rules.c.config, rules.c.enabled, rules.c.revision.label("current_revision"))
              .join(rules, rules.c.id == signals.c.rule).where(signals.c.id == ref)).one()
        if row.status != "pending" or not row.enabled or row.current_revision != row.revision:
            return
        queued = select(signals.c.known, signals.c.queued).where(signals.c.rule == row.rule, signals.c.run.is_not(None))
        last = conn.execute(queued.order_by(signals.c.known.desc()).limit(1)).first()
        local_start = datetime.combine(now.astimezone(SHANGHAI).date(), time.min, SHANGHAI)
        day_counts = conn.execute(select(func.count().filter(signals.c.queued >= stamp(local_start)),
                                  func.count().filter(signals.c.day == row.day)).where(
                                  signals.c.rule == row.rule, signals.c.run.is_not(None))).one()
        def skip(status, reason):
            conn.execute(update(signals).where(signals.c.id == ref).values(status=status, reason=reason))
        source_id = _source_observation(row.context)
        if not source_id or not conn.scalar(select(observations.c.id).where(observations.c.id == source_id)):
            return skip("source_missing", "未找到本次触发已留存的原始结构观察。")
        trigger_id = row.context["signal"]["instanceId"]
        stopped = conn.scalar(select(instance_changes.c.seq).where(instance_changes.c.instance == trigger_id,
                             instance_changes.c.enabled.is_(False), instance_changes.c.recorded_at > row.known).limit(1))
        if stopped or not conn.scalar(select(instances.c.enabled).where(instances.c.id == trigger_id)):
            return skip("disabled", "研究排队前触发实例已停用。")
        cooldown = row.config["cooldownMinutes"]
        if last and cooldown and datetime.fromisoformat(row.known) < datetime.fromisoformat(last.known) + timedelta(minutes=cooldown):
            return skip("cooldown", "在此策略配置的信号冷却时间内。")
        if max(day_counts) >= row.config["dailyBudget"]:
            return skip("budget", "此策略当日研究次数已达上限。")
        captures = []
        for f in retained:
            payload = conn.execute(select(observations.c.payload).where(observations.c.id == f["observationId"])).scalar_one()
            captures.append((f["instanceId"], f["observationId"], payload, f["header"]))
        job = store._enqueue(conn, data, config, "auto-" + ref, request_hash(data, None), captures, source="AUTO_SIGNAL")
        conn.execute(update(signals).where(signals.c.id == ref).values(run=job["id"], status="queued", queued=stamp(now), reason=None))
        if row.config["notify"]:
            enqueue_report_notification(conn, job["id"], row.rule)


def _scan_rule(store, rule, now):
    from .framework_signals import scan

    after = datetime.fromisoformat(rule.checked)
    if after >= now:
        return
    day = (after + timedelta(microseconds=1)).astimezone(SHANGHAI).date()
    through = min(now, datetime.combine(day, time.max, SHANGHAI))
    with store.db.connect() as conn:
        choices = {r.id: record(r) for r in conn.execute(select(instances).where(instances.c.symbol == rule.symbol))}
    events = []
    for ident in rule.config["triggerInstanceIds"]:
        if not choices[ident]["enabled"]:
            continue
        events.extend(scan(store, choices[ident], day, after, through))
    # Do not sort simultaneous source revisions by digest; each source returns journal order.
    readers = {}
    for event in sorted(events, key=lambda e: datetime.fromisoformat(e["knownAt"])):
        trade_day = date.fromisoformat(event["tradeDate"])
        if trade_day not in readers:
            readers[trade_day] = _capture_reader(store, choices, trade_day)
        retain(store, rule, event, choices, now, readers[trade_day])
    with store._write() as conn:
        conn.execute(update(rules).where(rules.c.id == rule.id, rules.c.revision == rule.revision,
                     rules.c.checked == rule.checked).values(checked=stamp(through), error=None))


def poll(store, instant=None):
    instant = instant or datetime.now(timezone.utc)
    # Wait for local daily archives stamped through this poll's cutoff to become
    # visible before advancing rule cursors. The scan itself runs outside the lock.
    with store._write() as conn:
        active = conn.execute(select(rules).where(rules.c.enabled.is_(True)).order_by(rules.c.checked)).all()
    for rule in active:
        try:
            _scan_rule(store, rule, instant)
        except Exception as exc:
            logger.exception("自动研究信号扫描失败 %s", rule.id)
            with store._write() as conn:
                conn.execute(update(rules).where(rules.c.id == rule.id, rules.c.revision == rule.revision)
                             .values(error=f"读取框架事件失败（{type(exc).__name__}），下轮重试。"))
    with store.db.connect() as conn:
        pending = list(conn.scalars(select(signals.c.id).where(signals.c.status == "pending")
                       .order_by(signals.c.known, signals.c.detected, signals.c.id)))
    for ref in pending:
        dispatch(store, ref, instant)


async def monitor_automatic(store, stop):
    while not stop.is_set():
        try:
            await asyncio.to_thread(poll, store)
        except Exception:
            logger.exception("自动研究调度暂不可用，下轮重试")
        try:
            await asyncio.wait_for(stop.wait(), timeout=30)
        except TimeoutError:
            pass


def run_trigger(store, sid, rid):
    with store.db.connect() as conn:
        job = store._session_run(conn, sid, rid)
        ref = job["input"].get("automaticEventId")
        if not ref:
            return None
        row = conn.execute(select(signals).where(signals.c.id == ref)).one()
        if row.run not in (rid, job["rootId"]):
            raise HTTPException(409, "信号证据与本轮研究不匹配。")
        return {**row.context, "sourceObservationId": _source_observation(row.context),
                "frameworks": [{k: v for k, v in item.items() if k != "header"}
                                               for item in row.context["frameworks"]]}


@router.get("/sessions/{sid}/runs/{rid}/trigger-observation")
def trigger_observation(sid: str, rid: str, request: Request):
    from .framework_instances import decode_observation

    store = request.app.state.store
    trigger = run_trigger(store, sid, rid)
    if not trigger or not trigger["sourceObservationId"]:
        raise HTTPException(404, "当前运行没有留存触发框架的原始观察。")
    with store.db.connect() as conn:
        row = conn.execute(select(observations).where(observations.c.id == trigger["sourceObservationId"])).first()
    if row is None:
        raise HTTPException(409, "触发信号所引用的原始观察已缺失。")
    return decode_observation(row)


@router.get("/sessions/{sid}/archive/{rid}/trigger")
def read_trigger(sid: str, rid: str, asOf: date, request: Request):
    store = request.app.state.store
    with store.db.connect() as conn:
        job = store._session_run(conn, sid, rid)
    if asOf.isoformat() != job["input"]["date"]:
        raise HTTPException(422, "信号证据属于本轮冻结的研究日。")
    value = run_trigger(store, sid, rid)
    return {"sessionId": sid, "anchorRunId": rid, "asOf": asOf, "coverage": "captured" if value else "unrecorded", "trigger": value}
