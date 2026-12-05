"""Monitor a held strategy against confirmed exits of its selected, archived framework."""

import contextlib
from datetime import date, datetime, time, timedelta
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import (
    JSON,
    Column,
    ForeignKey,
    Index,
    Integer,
    String,
    Table,
    UniqueConstraint,
    insert,
    literal,
    select,
    union_all,
)

from . import position_risk as risk
from .framework_instances import instance_changes, instances
from .market_collection import SHANGHAI
from .store import schema

Hash = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
Condition = Literal["turtle_exit", "channel_exit", "protective_stop"]
CONDITIONS = ("turtle_exit", "channel_exit", "protective_stop")
LIVE_SOURCES = {"tushare", "tushare-compatible", "tushare-pro"}
rules = Table(
    "research_position_exit_rules",
    schema,
    Column("seq", Integer, primary_key=True),
    Column("id", String(36), unique=True, nullable=False),
    Column("revision", String(64), unique=True, nullable=False),
    Column("mode", String(8), nullable=False),
    Column("symbol", String(12), nullable=False),
    Column("strategy", String(80), nullable=False),
    Column("cycle", String(36), nullable=False),
    Column("session", String(36), nullable=False),
    Column("recorded", String(32), nullable=False),
    Column("request_key", String(160), unique=True, nullable=False),
    Column("fingerprint", String(64), nullable=False),
    Column("payload", JSON, nullable=False),
)
Index("exit_rule_scope", rules.c.mode, rules.c.symbol, rules.c.strategy, rules.c.recorded)
Index("exit_rule_cycle", rules.c.cycle, rules.c.seq)
evaluations = Table(
    "research_position_exit_evaluations",
    schema,
    Column("seq", Integer, primary_key=True),
    Column("id", String(36), unique=True, nullable=False),
    Column("revision", String(64), ForeignKey(rules.c.revision), nullable=False),
    Column("monitor_id", String(36), nullable=False),
    Column("recorded", String(32), nullable=False),
    Column("entry_key", String(80), nullable=False),
    Column("alert_id", String(36), unique=True),
    Column("alert_key", String(64), unique=True),
    Column("payload", JSON, nullable=False),
    UniqueConstraint("revision", "entry_key"),
)
Index("exit_eval_revision", evaluations.c.revision, evaluations.c.seq)
Index("exit_eval_monitor", evaluations.c.monitor_id, evaluations.c.seq)


class ExitInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    instanceId: Hash | None
    condition: Condition | None
    expectedRevision: Hash
    reason: str = Field(default="", max_length=1000)
    sourceRunId: UUID | None = None
    sourceEvidenceId: str | None = Field(None, pattern=r"^e[1-9][0-9]{0,15}$")

    @model_validator(mode="after")
    def pairs(self):
        if bool(self.instanceId) != bool(self.condition):
            raise ValueError("框架实例和退出条件须同时选择，或同时清除。")
        if not self.reason and not self.sourceRunId:
            raise ValueError("请填写人工说明或选择可核验的研究报告。")
        if (
            self.sourceEvidenceId
            and not self.sourceRunId
            or self.sourceRunId
            and not self.instanceId
        ):
            raise ValueError("来源证据须属于所选研究轮和框架实例。")
        return self


def _choices(conn, mode, symbol, at):
    active = (
        select(instance_changes.c.enabled)
        .where(
            instance_changes.c.instance == instances.c.id,
            instance_changes.c.recorded_at <= risk._stamp(at),
        )
        .order_by(instance_changes.c.recorded_at.desc(), instance_changes.c.seq.desc())
        .limit(1)
        .scalar_subquery()
    )
    rows = conn.execute(
        select(instances.c.id, instances.c.definition, active.label("active"))
        .where(
            instances.c.symbol == symbol,
            instances.c.definition["frameworkId"].as_string() == "turtle",
        )
        .order_by(instances.c.id)
    )
    result = {}
    for row in rows:
        d = row.definition
        if (
            not row.active
            or d.get("symbol") != symbol
            or d.get("samplingPeriod") != "1d"
            or "getEvents" not in d.get("operations", ())
            or not d.get("source")
            or mode == "tushare"
            and d["source"].lower() not in LIVE_SOURCES
        ):
            continue
        result[row.id] = {
            **d,
            "instanceId": row.id,
            "enabled": bool(row.active),
            "conditions": list(CONDITIONS),
        }
    return result


def _token(cycle):
    return risk._hash(["new-position-exit", cycle])


def _history(conn, mode, symbol, strategy, at, offset, limit, session_id, cycle):
    scope = [
        rules.c.mode == mode,
        rules.c.symbol == symbol,
        rules.c.strategy == strategy,
        rules.c.recorded <= risk._stamp(at),
    ]
    if session_id:
        scope.extend([rules.c.session == session_id, rules.c.cycle == cycle])
    changed = select(
        literal("rule").label("type"), rules.c.seq, rules.c.recorded, rules.c.payload
    ).where(*scope)
    checked = (
        select(
            literal("evaluation").label("type"),
            evaluations.c.seq,
            evaluations.c.recorded,
            evaluations.c.payload,
        )
        .select_from(evaluations.join(rules, rules.c.revision == evaluations.c.revision))
        .where(*scope, evaluations.c.recorded <= risk._stamp(at))
    )
    q = union_all(changed, checked).subquery()
    rows = conn.execute(
        select(q)
        .order_by(q.c.recorded.desc(), q.c.type, q.c.seq.desc())
        .offset(offset)
        .limit(limit + 1)
    ).all()
    return [
        {
            **r.payload,
            "recordedAt": r.recorded,
            "type": "alert" if r.payload.get("alertId") else r.type,
        }
        for r in rows[:limit]
    ], offset + limit if len(rows) > limit else None


def _state(p, rule, last, at):
    if p and not p["verified"]:
        return "waiting_evidence", "持仓成交时间或归属待核实。"
    if not p or not p["cycle"]:
        return "no_position", "此时点没有该策略的持仓。"
    if not rule:
        return "unconfigured", None
    if not rule["condition"]:
        return "cleared", None
    if not last:
        return "waiting_evidence", "等待本规则生效后的框架核验。"
    if at - risk._instant(last["checkedAt"]) > timedelta(minutes=3):
        return "stale_evidence", "最近一次退出条件轮询超过三分钟。"
    return last["state"], last["reason"]


def read_exit(
    conn, mode, symbol, strategy, *, as_of=None, known_at=None, offset=0, limit=20, session_id=None
):
    day, at = risk._boundary(as_of, known_at)
    p = risk._load_positions(conn, mode, [symbol], day, at).get((symbol, strategy))
    if session_id and (not p or not p["verified"] or p["session"] != session_id):
        p = None
    cycle = p["cycle"] if p and p["verified"] else None
    row = risk._latest(conn, rules, rules.c.cycle, [cycle], at).get(cycle) if cycle else None
    rule = row["payload"] if row else None
    revision = rule["revision"] if rule else _token(cycle) if cycle else None
    ev = (
        risk._latest(conn, evaluations, evaluations.c.monitor_id, [rule["monitorId"]], at).get(
            rule["monitorId"]
        )
        if rule
        else None
    )
    last = ev["payload"] if ev else None
    state, reason = _state(p, rule, last, at)
    history, more = (
        _history(conn, mode, symbol, strategy, at, offset, limit, session_id, cycle)
        if not session_id or cycle
        else ([], None)
    )
    return {
        "mode": mode,
        "symbol": symbol,
        "strategy": strategy,
        "asOf": day.isoformat(),
        "knownAt": risk._stamp(at),
        "cycleId": cycle,
        "sessionId": p["session"] if cycle else None,
        "quantity": max(0, p["quantity"]) if p else 0,
        "positionVerified": not p or p["verified"],
        "revision": revision,
        "rule": rule,
        "state": state,
        "stateReason": reason,
        "lastEvaluation": last,
        "history": history,
        "nextOffset": more,
        "choices": list(_choices(conn, mode, symbol, at).values())
        if not session_id or cycle
        else [],
    }


def set_exit(
    conn, mode, symbol, strategy, body: ExitInput, key, *, expected_session_id=None, source=None
):
    if not isinstance(key, str) or not key.strip() or len(key) > 160:
        raise HTTPException(422, "请提供有效的幂等标识。")
    fingerprint = risk._hash([mode, symbol, strategy, body.model_dump(mode="json")])
    prior = conn.execute(select(rules).where(rules.c.request_key == key)).mappings().first()
    if prior:
        if (
            prior["fingerprint"] != fingerprint
            or expected_session_id
            and prior["session"] != expected_session_id
        ):
            raise HTTPException(409, "该幂等标识已用于其他持仓退出条件。")
        return prior["payload"]
    day, at = risk._boundary(None, None)
    p = risk._load_positions(conn, mode, [symbol], day, at).get((symbol, strategy))
    if (
        not p
        or not p["verified"]
        or not p["cycle"]
        or p["quantity"] <= 0
        or expected_session_id
        and p["session"] != expected_session_id
    ):
        raise HTTPException(409, "该策略没有归属于本次操作的可核实持仓。")
    latest = risk._latest(conn, rules, rules.c.cycle, [p["cycle"]], at).get(p["cycle"])
    if body.expectedRevision != (latest["revision"] if latest else _token(p["cycle"])):
        raise HTTPException(409, "持仓周期或退出条件已有变化，请刷新。")
    item = _choices(conn, mode, symbol, at).get(body.instanceId) if body.instanceId else {}
    if body.instanceId and not item:
        raise HTTPException(422, "请选择该股票已启用且具有退出事件的框架实例。")
    if (body.sourceRunId or source is not None) and (
        not body.sourceEvidenceId
        or not isinstance(source, dict)
        or source.get("runId") != str(body.sourceRunId)
        or source.get("sessionId") != p["session"]
        or source.get("evidenceId") != body.sourceEvidenceId
        or source.get("instanceId") != body.instanceId
    ):
        raise HTTPException(422, "报告来源与本次已核验的持仓、实例或研究轮不符。")
    ident = str(uuid4())
    revision = risk._hash([ident, fingerprint])
    old = latest["payload"] if latest else {}
    unchanged = bool(
        body.condition
        and (old.get("instanceId"), old.get("condition")) == (body.instanceId, body.condition)
    )
    payload = {
        "id": ident,
        "revision": revision,
        "cycleId": p["cycle"],
        "sessionId": p["session"],
        "mode": mode,
        "symbol": symbol,
        "strategy": strategy,
        "instanceId": body.instanceId,
        "condition": body.condition,
        "frameworkId": item.get("frameworkId"),
        "variant": item.get("variant"),
        "seedStateId": item.get("stateId"),
        "ruleVersion": item.get("ruleVersion"),
        "reason": body.reason,
        "source": source,
        "recordedAt": risk._stamp(at),
        "conditionSince": old["conditionSince"] if unchanged else risk._stamp(at),
        "monitorId": old["monitorId"] if unchanged else ident,
    }
    conn.execute(
        insert(rules).values(
            id=ident,
            revision=revision,
            mode=mode,
            symbol=symbol,
            strategy=strategy,
            cycle=p["cycle"],
            session=p["session"],
            recorded=payload["recordedAt"],
            request_key=key,
            fingerprint=fingerprint,
            payload=payload,
        )
    )
    return payload


def _brief(value, instance):
    if (
        value["symbol"] != instance["symbol"]
        or value["frameworkId"] != instance["frameworkId"]
        or value["ruleVersion"] != instance["ruleVersion"]
        or value["source"] != instance["source"]
        or value["variant"] != instance["variant"]
        or not value.get("dataVersion")
    ):
        raise ValueError("归档版本与选定的退出框架不一致。")
    headers = {
        k: value[k]
        for k in (
            "frameworkId",
            "stateId",
            "runId",
            "asOf",
            "source",
            "dataVersion",
            "ruleVersion",
            "availableAt",
            "sourceRetrievedAt",
            "viewerUrl",
            "summary",
        )
    }
    return {**headers, "status": value["summary"]["status"]}


def _capture(store, instance, start, at, active_day, condition_since):
    from . import framework_signals

    # Advance at most one week in a poll. Persist the exclusive watermark and continue
    # from it after a restart. Each scan reads only this registered stock and framework.
    end = min(at, start + timedelta(days=7))
    day = start.astimezone(SHANGHAI).date()
    last = end.astimezone(SHANGHAI).date()
    tracked = {date.fromisoformat(active_day)} if active_day else set()
    events = {}
    while day <= last:
        midnight = datetime.combine(day, time.min, SHANGHAI)
        left = max(start, midnight - timedelta(microseconds=1))
        right = min(end, midnight + timedelta(days=1, microseconds=-1))
        for market_day in sorted({day} | tracked):
            for event in framework_signals.scan(store, instance, market_day, left, right):
                if event["kind"] != "turtleExit" or event["eventId"] in events:
                    continue
                actual_day = date.fromisoformat(event["tradeDate"])
                known = risk._instant(event["knownAt"])
                confirmed = risk._instant(event["confirmedAt"])
                if (
                    not known
                    or not confirmed
                    or not left < known <= right
                    or confirmed > known
                    or event["instanceId"] != instance["instanceId"]
                    or event["symbol"] != instance["symbol"]
                    or event["sourceRef"]["archiveDay"] != actual_day.isoformat()
                ):
                    raise ValueError("退出事件的时间或来源无效。")
                value = _brief(
                    framework_signals.observation_at(
                        store, instance, actual_day, known, source_ref=event["sourceRef"]
                    ),
                    instance,
                )
                ref = event["sourceRef"]
                if any(
                    value[k] != ref[k] for k in ("stateId", "runId", "dataVersion", "ruleVersion")
                ):
                    raise ValueError("退出事件与冻结观察的版本不符。")
                matches = [x for x in value["summary"]["events"] if x["id"] == ref["objectId"]]
                after = event["after"]
                if after:
                    if (
                        value["asOf"] != event["tradeDate"]
                        or matches != [after]
                        or after["kind"] != "turtleExit"
                        or after["status"] != "confirmed"
                        or after["reason"] not in CONDITIONS[1:]
                        or value["summary"]["status"] != "observed"
                    ):
                        raise ValueError("归档观察不能复核该退出事件。")
                elif matches or event["operation"] != "withdrawn":
                    raise ValueError("退出撤回记录与归档冲突。")
                tracked.add(actual_day)
                events[event["eventId"]] = (event, value)
        day += timedelta(days=1)
    current = None
    missing_days = []
    with contextlib.suppress(KeyError):
        snapshot = framework_signals.observation_at(store, instance, last, end)
        current = _brief(snapshot, instance)
        # A later consolidated snapshot can identify trading days which were never
        # available during those sessions. Report the coverage gap without firing the
        # historical event, or silently reporting the missed checks as negative.
        for bar in snapshot["snapshot"]["rows"]:
            d = date.fromisoformat(bar["date"])
            close = datetime.combine(d, time(15), SHANGHAI)
            if d < start.astimezone(SHANGHAI).date() or d >= last or close <= condition_since:
                continue
            known = datetime.combine(d, time.max, SHANGHAI)
            then = None
            with contextlib.suppress(KeyError):
                then = framework_signals.observation_at(store, instance, d, known)
            if not then or then["asOf"] != d.isoformat() or then["summary"]["status"] == "gap":
                missing_days.append(d.isoformat())
    return {
        "through": risk._stamp(end),
        "observation": current,
        "unverifiedDays": missing_days,
        "events": sorted(
            events.values(), key=lambda e: (e[0]["knownAt"], e[0]["tradeDate"], e[0]["eventId"])
        ),
    }


def prepare_exit(store, mode, symbol, at):
    """Perform archive I/O outside the shared database write lock, for held enabled rules only."""
    at = risk._instant(at)
    if not at or at > risk._now():
        return {}
    day = at.astimezone(SHANGHAI).date()
    with store.db.connect() as conn:
        if not conn.scalar(
            select(rules.c.seq)
            .where(
                rules.c.mode == mode, rules.c.symbol == symbol, rules.c.recorded <= risk._stamp(at)
            )
            .limit(1)
        ):
            return {}
        positions = risk._load_positions(conn, mode, [symbol], day, at)
        current = risk._latest(
            conn, rules, rules.c.cycle, [p["cycle"] for p in positions.values() if p["cycle"]], at
        )
        active = [r["payload"] for r in current.values() if r["payload"]["condition"]]
        if not active:
            return {}
        choices = _choices(conn, mode, symbol, at)
        previous = risk._latest(
            conn, evaluations, evaluations.c.monitor_id, [r["monitorId"] for r in active], at
        )
    result, cache = {}, {}
    for rule in active:
        rev, instance_id = rule["revision"], rule["instanceId"]
        old = previous[rule["monitorId"]]["payload"] if rule["monitorId"] in previous else {}
        cursor = old.get("scanThrough") or rule["conditionSince"]
        if instance_id not in choices:
            result[rev] = {
                "from": cursor,
                "through": cursor,
                "plannedAt": risk._stamp(at),
                "events": [],
                "error": "所选框架实例已停用或无法核验。",
            }
            continue
        active_day = (old.get("activeEvent") or {}).get("tradeDate")
        key = instance_id, cursor, active_day, rule["conditionSince"]
        if key not in cache:
            try:
                cache[key] = _capture(
                    store,
                    choices[instance_id],
                    risk._instant(cursor),
                    at,
                    active_day,
                    risk._instant(rule["conditionSince"]),
                )
            except (
                ValueError,
                KeyError,
                TypeError,
                OSError,
                ArithmeticError,
                HTTPException,
            ) as exc:
                cache[key] = {
                    "through": cursor,
                    "events": [],
                    "error": "所选版本的退出事件暂不可核验，保留扫描进度并重试。",
                    "errorType": type(exc).__name__,
                }
        result[rev] = {**cache[key], "from": cursor, "plannedAt": risk._stamp(at)}
    return result


def _matching(condition, obj):
    return bool(
        obj
        and obj["reason"] in CONDITIONS[1:]
        and (condition == "turtle_exit" or condition == obj["reason"])
    )


def _summary(capture, sample, at, active, withdrawn, rule):
    if capture.get("error"):
        return "failed", capture["error"]
    if risk._instant(capture["through"]) < at:
        return "waiting_evidence", "正在补查暂停轮询期间的归档。"
    obs = capture["observation"]
    if not obs:
        return "waiting_evidence", "尚无在此时点可以核验的日线框架归档。"
    local = at.astimezone(SHANGHAI)
    expected = (sample.get("quote") or {}).get("expectedCloseDate")
    same_close = obs["asOf"] == local.date().isoformat() and local.time() >= time(15)
    if not same_close and (not expected or expected != obs["asOf"]):
        return "stale_evidence", "已有归档尚未核对至最近应观察的交易日。"
    close = datetime.combine(date.fromisoformat(obs["asOf"]), time(15), SHANGHAI)
    if close <= risk._instant(rule["conditionSince"]):
        return "waiting_evidence", "最近可见的日线收盘早于本条件生效时间。"
    summary = obs["summary"]
    if summary["status"] != "observed" or summary.get("units") is None:
        return "waiting_evidence", "当日归档为停牌、缺口或预热阶段，无法判定退出条件。"
    if active:
        return "matched", "已确认的退出事件仍有效。"
    if withdrawn:
        return "withdrawn", "原退出报警对应的框架事件已撤回或订正。"
    if capture.get("unverifiedDays"):
        return "stale_evidence", "补查区间内有交易日缺少当时可核验的归档。"
    if any(
        e["kind"] == "turtleExit" and _matching(rule["condition"], e) for e in summary["events"]
    ):
        return "stale_evidence", "归档中有退出记录，但缺少持仓生效期间可触发的当期发布。"
    return "no_match", "已核验最近交易日的框架观察，未命中所选退出条件。"


def _save_eval(
    conn,
    rule,
    at,
    key,
    state,
    reason,
    quantity,
    observation,
    event,
    alert,
    active,
    *,
    cursor,
    related=None,
    alert_key=None,
    missing_days=(),
):
    ident = str(uuid4())
    value = {
        k: rule[k]
        for k in (
            "revision",
            "cycleId",
            "sessionId",
            "mode",
            "symbol",
            "strategy",
            "condition",
            "instanceId",
        )
    }
    value.update(
        id=ident,
        checkedAt=risk._stamp(at),
        asOf=at.astimezone(SHANGHAI).date().isoformat(),
        state=state,
        reason=reason,
        quantity=quantity,
        observation=observation,
        event=event,
        alertId=alert,
        activeAlertId=active.get("id"),
        activeAlertAt=active.get("at"),
        activeEvent=active.get("event"),
        relatedAlertId=related,
        scanThrough=cursor,
        unverifiedDays=list(missing_days),
    )
    conn.execute(
        insert(evaluations).values(
            id=ident,
            revision=rule["revision"],
            monitor_id=rule["monitorId"],
            recorded=value["checkedAt"],
            entry_key=key,
            alert_id=alert,
            alert_key=alert_key,
            payload=value,
        )
    )
    return value


def _record_events(conn, rule, rows, capture, at, active):
    retracted = None
    for event, obs in capture["events"]:
        if risk._instant(event["confirmedAt"]) <= risk._instant(rule["conditionSince"]):
            continue
        key = "event/" + event["eventId"]
        if conn.scalar(
            select(evaluations.c.seq).where(
                evaluations.c.revision == rule["revision"], evaluations.c.entry_key == key
            )
        ):
            continue
        object_id = event["sourceRef"]["objectId"]
        alert_key = risk._hash([rule["monitorId"], object_id])
        origin = conn.scalar(
            select(evaluations.c.payload).where(evaluations.c.alert_key == alert_key)
        )
        after_match = _matching(rule["condition"], event["after"])
        before_match = _matching(rule["condition"], event["before"])
        if not (after_match or before_match) or event["historicalReplay"] and not origin:
            continue
        when = risk._instant(event["knownAt"])
        enabled = conn.scalar(
            select(instance_changes.c.enabled)
            .where(
                instance_changes.c.instance == rule["instanceId"],
                instance_changes.c.recorded_at <= risk._stamp(when),
            )
            .order_by(instance_changes.c.recorded_at.desc(), instance_changes.c.seq.desc())
            .limit(1)
        )
        p = risk._positions(rows, when).get((rule["symbol"], rule["strategy"]))
        if not enabled or not p or not p["verified"] or p["cycle"] != rule["cycleId"]:
            continue
        related = origin["alertId"] if origin else None
        alert = None
        if after_match:
            if not origin:
                alert = str(uuid4())
            if not active or active["event"]["confirmedAt"] <= event["confirmedAt"]:
                active.update(
                    id=related or alert,
                    at=origin["checkedAt"] if origin else risk._stamp(at),
                    event=event,
                )
            retracted = None
            state, reason = "matched", "已核实选定的退出事件。"
        elif related:
            if active.get("id") == related:
                active.clear()
                retracted = related
            state, reason = "withdrawn", "已核实原报警所引用的事件撤回或条件订正。"
        else:
            continue
        _save_eval(
            conn,
            rule,
            at,
            key,
            state,
            reason,
            p["quantity"],
            obs,
            event,
            alert,
            active,
            cursor=capture["from"],
            related=related,
            alert_key=alert_key if alert else None,
        )
    return retracted


def evaluate_exit(conn, mode, symbol, sample, rows, prepared):
    at = risk._instant(sample["checkedAt"])
    if not prepared or not at or at > risk._now():
        return
    positions = risk._positions(rows, at)
    current = risk._latest(
        conn, rules, rules.c.cycle, [p["cycle"] for p in positions.values() if p["cycle"]], at
    )
    for (stock, _strategy), p in positions.items():
        row = current.get(p["cycle"])
        if stock != symbol or not p["verified"] or not row:
            continue
        rule = row["payload"]
        rev = rule["revision"]
        capture = prepared.get(rev)
        if not capture:
            continue
        previous = (
            conn.scalar(
                select(evaluations.c.payload)
                .where(evaluations.c.monitor_id == rule["monitorId"])
                .order_by(evaluations.c.seq.desc())
                .limit(1)
            )
            or {}
        )
        if (
            previous.get("scanThrough", rule["conditionSince"]) != capture["from"]
            or previous.get("checkedAt", "")[:16] >= risk._stamp(at)[:16]
        ):
            continue
        active = (
            {
                "id": previous["activeAlertId"],
                "at": previous["activeAlertAt"],
                "event": previous["activeEvent"],
            }
            if previous.get("activeAlertId")
            else {}
        )
        withdrawn = _record_events(conn, rule, rows, capture, at, active)
        if not withdrawn and previous.get("state") == "withdrawn":
            withdrawn = previous.get("relatedAlertId")
        # The sample may finish after the disk scan; coverage is measured at the scan's own cutoff.
        end = risk._instant(capture.get("plannedAt", sample["checkedAt"]))
        state, reason = _summary(capture, sample, end, active, withdrawn, rule)
        _save_eval(
            conn,
            rule,
            at,
            "poll/" + risk._stamp(at)[:16],
            state,
            reason,
            p["quantity"],
            capture.get("observation"),
            active.get("event"),
            None,
            active,
            cursor=capture["through"],
            related=withdrawn,
            missing_days=capture.get("unverifiedDays", ()),
        )


def exit_overview(conn, mode, day, at, strategy_positions):
    keys = {
        (p["symbol"], p["strategy"]) for p in strategy_positions if (p.get("quantity") or 0) > 0
    }
    if not keys:
        return []
    day, at = risk._boundary(day, at)
    positions = risk._load_positions(conn, mode, [k[0] for k in keys], day, at)
    current = risk._latest(
        conn,
        rules,
        rules.c.cycle,
        [p["cycle"] for k, p in positions.items() if k in keys and p["cycle"]],
        at,
    )
    last = risk._latest(
        conn,
        evaluations,
        evaluations.c.monitor_id,
        [r["payload"]["monitorId"] for r in current.values()],
        at,
    )
    items = []
    for key in sorted(keys):
        p = positions.get(key)
        row = current.get(p["cycle"]) if p else None
        if not row or not row["payload"]["condition"]:
            continue
        rule = row["payload"]
        latest = last.get(rule["monitorId"])
        ev = latest["payload"] if latest else {}
        state, reason = _state(p, rule, ev, at)
        kinds = {
            "matched": "dynamic_exit_matched",
            "waiting_evidence": "dynamic_exit_waiting",
            "failed": "dynamic_exit_failed",
            "stale_evidence": "dynamic_exit_stale",
            "withdrawn": "dynamic_exit_withdrawn",
        }
        if state not in kinds:
            continue
        event = ev.get("activeEvent") or ev.get("event") or {}
        items.append(
            {
                "symbol": key[0],
                "strategy": key[1],
                "kind": kinds[state],
                "message": reason,
                "at": (ev.get("activeAlertAt") if state == "matched" else None)
                or ev.get("checkedAt", rule["recordedAt"]),
                "checkedAt": ev.get("checkedAt"),
                "sessionId": p["session"],
                "cycleId": p["cycle"],
                "quantity": p["quantity"],
                "revision": rule["revision"],
                "condition": rule["condition"],
                "instanceId": rule["instanceId"],
                "sourceRef": event.get("sourceRef"),
                "alertId": ev.get("activeAlertId"),
                "relatedAlertId": ev.get("relatedAlertId"),
            }
        )
    return items
