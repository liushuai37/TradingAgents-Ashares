"""Operator-set, fixed CNY thresholds for a single strategy's continuous long position."""

import json
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal, InvalidOperation
from hashlib import sha256
from typing import Annotated
from uuid import uuid4

from fastapi import APIRouter, Header, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import (
    JSON,
    Column,
    ForeignKey,
    Index,
    Integer,
    String,
    Table,
    UniqueConstraint,
    func,
    insert,
    literal,
    select,
    union_all,
)

from .market_collection import SHANGHAI
from .portfolio import UNASSIGNED_STRATEGY, Mode, check_day
from .portfolio_sessions import balance, position_rows
from .store import schema

router = APIRouter(prefix="/api/research/portfolio")
rules = Table(
    "research_position_risk_rules",
    schema,
    Column("seq", Integer, primary_key=True),
    Column("id", String(36), nullable=False, unique=True),
    Column("revision", String(64), nullable=False, unique=True),
    Column("mode", String(8), nullable=False),
    Column("symbol", String(12), nullable=False),
    Column("strategy", String(80), nullable=False),
    Column("cycle", String(36), nullable=False),
    Column("session", String(36), nullable=False),
    Column("recorded", String(32), nullable=False),
    Column("request_key", String(160), nullable=False, unique=True),
    Column("fingerprint", String(64), nullable=False),
    Column("payload", JSON, nullable=False),
)
Index("risk_rules_scope", rules.c.mode, rules.c.symbol, rules.c.strategy, rules.c.recorded)
Index("risk_rules_cycle", rules.c.cycle, rules.c.seq)
evaluations = Table(
    "research_position_risk_evaluations",
    schema,
    Column("seq", Integer, primary_key=True),
    Column("id", String(36), nullable=False, unique=True),
    Column("revision", String(64), ForeignKey(rules.c.revision), nullable=False),
    Column("minute", String(16), nullable=False),
    Column("recorded", String(32), nullable=False),
    Column("zone", String(16)),
    Column("last_quote_at", String(32)),
    Column("alert_id", String(36), unique=True),
    Column("payload", JSON, nullable=False),
    UniqueConstraint("revision", "minute"),
)
Index("risk_evaluations_revision", evaluations.c.revision, evaluations.c.seq)

Price = Annotated[str, Field(pattern=r"^[0-9]{1,12}([.][0-9]{1,4})?$")]
Symbol = Annotated[str, Query(pattern=r"^[0-9]{6}[.](SH|SZ|BJ)$")]
Strategy = Annotated[str, Query(min_length=1, max_length=80, pattern=r"^[^\x00-\x1f\x7f]+$")]


class RiskInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    stopLoss: Price | None
    takeProfit: Price | None
    expectedRevision: str = Field(pattern="^[0-9a-f]{64}$")
    reason: str = Field(min_length=1, max_length=1000)

    @field_validator("stopLoss", "takeProfit")
    @classmethod
    def canonical_price(cls, value):
        if value is None:
            return None
        price = Decimal(value)
        if price <= 0:
            raise ValueError("价格必须为正数。")
        return format(price.normalize(), "f")

    @model_validator(mode="after")
    def order(self):
        if self.stopLoss and self.takeProfit and Decimal(self.stopLoss) >= Decimal(self.takeProfit):
            raise ValueError("止损价须低于止盈价。")
        return self


def _instant(value):
    try:
        parsed = (
            datetime.fromisoformat(value.replace("Z", "+00:00"))
            if isinstance(value, str)
            else value
        )
        return parsed.astimezone(UTC) if isinstance(parsed, datetime) and parsed.tzinfo else None
    except (OverflowError, ValueError):
        return None


def _stamp(at):
    return at.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _now():
    return datetime.now(UTC)


def _hash(value):
    return sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


def _boundary(as_of, known_at):
    now = _now()
    day = as_of or (known_at or now).astimezone(SHANGHAI).date()
    check_day(day)
    if known_at is not None and (not _instant(known_at) or known_at > now):
        raise HTTPException(422, "已知时点须包含时区且不能晚于当前时刻。")
    return day, min(known_at or now, datetime.combine(day, time.max, SHANGHAI)).astimezone(UTC)


def _positions(rows, at):
    positions = {}
    for row in rows:
        execution = _instant(f"{row['date']}T{row['time']}+08:00")
        recorded = _instant(row.get("corrected_at") or row["recorded_at"])
        if not execution or execution > at or (recorded and recorded > at):
            continue
        key = row["symbol"], row["payload"].get("strategy", UNASSIGNED_STRATEGY)
        p = positions.setdefault(
            key,
            {"quantity": 0, "verified": True, "cycle": None, "session": None, "lastTrade": None},
        )
        if not recorded:
            p["verified"] = False
            continue
        if p["quantity"] == 0:
            credit = row["payload"]["side"] == "distribution"
            p.update(cycle=row.get("cycle_id") or row["id"], session=row["session_id"], lastTrade=None,
                     openingDate=row["date"], openingRecordedAt=_instant(row["recorded_at"]) or recorded,
                     openingDistributionId=row["payload"].get("distributionId") if credit else None)
        if not row["session_id"] or row["session_id"] != p["session"]:
            p["verified"] = False
        p["quantity"] += balance(row)
        if p["quantity"] < 0:
            p["verified"] = False
        p["lastTrade"] = max(execution, recorded, p["lastTrade"] or execution)
        if p["quantity"] == 0:
            p.update(cycle=None, session=None, lastTrade=None)
    return positions


def _load_positions(conn, mode, symbols, day, at):
    return _positions(position_rows(conn, mode, symbols=symbols, through=day.isoformat(), known_at=at), at)


def _latest(conn, table, group, values, at):
    if not values:
        return {}
    newest = (
        select(func.max(table.c.seq))
        .where(group.in_(values), table.c.recorded <= _stamp(at))
        .group_by(group)
    )
    return {
        row[group.name]: row
        for row in conn.execute(select(table).where(table.c.seq.in_(newest))).mappings()
    }


def _token(cycle):
    return _hash(["new-position-risk", cycle])


def _state(position, rule, latest, at):
    if position and not position["verified"]:
        return "waiting_quote", "存在录入时点或归属待核实的成交。"
    if not position or not position["cycle"]:
        return "no_position", "此时点无该策略的可核实持仓。"
    if not rule:
        return "unconfigured", None
    if not rule["stopLoss"] and not rule["takeProfit"]:
        return "cleared", None
    if not latest:
        return "waiting_quote", "等待规则生效后的可用报价。"
    if at - _instant(latest["checkedAt"]) > timedelta(seconds=180):
        return "waiting_quote", "最近一次风险监控超过三分钟。"
    return latest["state"], latest["reason"]


def _history(conn, mode, symbol, strategy, at, offset, limit, session_id, cycle):
    conditions = [
        rules.c.mode == mode,
        rules.c.symbol == symbol,
        rules.c.strategy == strategy,
        rules.c.recorded <= _stamp(at),
    ]
    if session_id:
        conditions.extend((rules.c.session == session_id, rules.c.cycle == cycle))
    changed = select(
        literal("rule").label("type"), rules.c.id, rules.c.recorded, rules.c.payload
    ).where(*conditions)
    alert = (
        select(
            literal("alert").label("type"),
            evaluations.c.alert_id.label("id"),
            evaluations.c.recorded,
            evaluations.c.payload,
        )
        .select_from(evaluations.join(rules, rules.c.revision == evaluations.c.revision))
        .where(
            *conditions, evaluations.c.alert_id.is_not(None), evaluations.c.recorded <= _stamp(at)
        )
    )
    data = union_all(changed, alert).subquery()
    rows = conn.execute(
        select(data)
        .order_by(data.c.recorded.desc(), data.c.id.desc())
        .offset(offset)
        .limit(limit + 1)
    ).all()
    return [
        {**r.payload, "type": r.type, "id": r.id, "recordedAt": r.recorded} for r in rows[:limit]
    ], offset + limit if len(rows) > limit else None


def read_risk(
    conn, mode, symbol, strategy, *, as_of=None, known_at=None, offset=0, limit=20, session_id=None
):
    day, at = _boundary(as_of, known_at)
    p = _load_positions(conn, mode, [symbol], day, at).get((symbol, strategy))
    if session_id and (not p or not p["verified"] or p["session"] != session_id):
        p = None
    cycle = p["cycle"] if p and p["verified"] else None
    rule = _latest(conn, rules, rules.c.cycle, [cycle], at).get(cycle) if cycle else None
    rule = rule["payload"] if rule else None
    revision = rule["revision"] if rule else _token(cycle) if cycle else None
    last = (
        _latest(conn, evaluations, evaluations.c.revision, [revision], at).get(revision)
        if rule
        else None
    )
    last = last["payload"] if last else None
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
        "knownAt": _stamp(at),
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
    }


def set_risk(conn, mode, symbol, strategy, body: RiskInput, key, *, expected_session_id=None):
    if not isinstance(key, str) or not key.strip() or len(key) > 160:
        raise HTTPException(422, "请提供有效的幂等标识。")
    fingerprint = _hash([mode, symbol, strategy, body.model_dump()])
    prior = conn.execute(select(rules).where(rules.c.request_key == key)).mappings().first()
    if prior:
        if prior["fingerprint"] != fingerprint or (
            expected_session_id and prior["session"] != expected_session_id
        ):
            raise HTTPException(409, "此幂等键已用于其他风险设置。")
        return prior["payload"]
    day, at = _boundary(None, None)
    p = _load_positions(conn, mode, [symbol], day, at).get((symbol, strategy))
    if not p or not p["verified"] or not p["cycle"] or p["quantity"] <= 0:
        raise HTTPException(409, "当前没有可核实的该策略持仓。")
    if expected_session_id and p["session"] != expected_session_id:
        raise HTTPException(409, "此持仓周期属于另一研究会话。")
    old = _latest(conn, rules, rules.c.cycle, [p["cycle"]], at).get(p["cycle"])
    if body.expectedRevision != (old["revision"] if old else _token(p["cycle"])):
        raise HTTPException(409, "持仓周期或风险规则已有变化，请刷新。")
    ident = str(uuid4())
    revision = _hash([ident, fingerprint])
    result = {
        "id": ident,
        "revision": revision,
        "cycleId": p["cycle"],
        "sessionId": p["session"],
        "mode": mode,
        "symbol": symbol,
        "strategy": strategy,
        "stopLoss": body.stopLoss,
        "takeProfit": body.takeProfit,
        "reason": body.reason,
        "recordedAt": _stamp(at),
    }
    conn.execute(
        insert(rules).values(
            id=ident,
            revision=revision,
            cycle=p["cycle"],
            session=p["session"],
            mode=mode,
            symbol=symbol,
            strategy=strategy,
            recorded=result["recordedAt"],
            request_key=key,
            fingerprint=fingerprint,
            payload=result,
        )
    )
    return result


def risk_overview(conn, mode, day, at, strategy_positions):
    keys = {
        (p["symbol"], p["strategy"]) for p in strategy_positions if (p.get("quantity") or 0) > 0
    }
    if not keys:
        return []
    day, at = _boundary(day, at)
    positions = _load_positions(conn, mode, {k[0] for k in keys}, day, at)
    current = _latest(
        conn,
        rules,
        rules.c.cycle,
        [p["cycle"] for k, p in positions.items() if k in keys and p["cycle"]],
        at,
    )
    last = _latest(
        conn, evaluations, evaluations.c.revision, [r["revision"] for r in current.values()], at
    )
    items = []
    for symbol, strategy in sorted(keys):
        p = positions.get((symbol, strategy))
        record = current.get(p["cycle"]) if p else None
        if not record:
            continue
        rule = record["payload"]
        observation = last.get(rule["revision"])
        ev = observation["payload"] if observation else None
        state, reason = _state(p, rule, ev, at)
        if state not in ("waiting_quote", "failed", "stop_loss", "take_profit"):
            continue
        moment = ev["checkedAt"] if ev else rule["recordedAt"]
        threshold = (
            rule["stopLoss" if state == "stop_loss" else "takeProfit"]
            if state in ("stop_loss", "take_profit")
            else None
        )
        message = (
            f"{'止损' if state == 'stop_loss' else '止盈'}阈值 {threshold} 元，核实报价 {ev['quote']['price']} 元。"
            if threshold
            else reason
        )
        active_at = ev.get("activeAlertAt") if ev else None
        active_id = ev.get("activeAlertId") if ev else None
        items.append(
            {
                "symbol": symbol,
                "strategy": strategy,
                "kind": state,
                "at": (active_at or moment) if threshold else moment,
                "message": message,
                "sessionId": p["session"],
                "cycleId": p["cycle"],
                "revision": rule["revision"],
                "quantity": p["quantity"],
                "checkedAt": ev["checkedAt"] if ev else None,
                "quote": ev["quote"] if ev else None,
                "threshold": threshold,
                "alertId": active_id,
                "activeAlertAt": active_at,
            }
        )
    return items


def needs_daily_check(conn, mode, symbol, day, at):
    positions = _load_positions(conn, mode, [symbol], day, at)
    current = _latest(
        conn,
        rules,
        rules.c.cycle,
        [p["cycle"] for p in positions.values() if p["cycle"] and p["verified"]],
        at,
    )
    return any(r["payload"]["stopLoss"] or r["payload"]["takeProfit"] for r in current.values())


def _usable_quote(mode, sample, at, not_before):
    q = sample.get("quote")
    if not q:
        return (
            None,
            "failed" if sample.get("result") == "failed" else "waiting_quote",
            sample.get("reason") or "行情暂不可用。",
        )
    kind, source, version = q.get("kind"), q.get("source"), q.get("dataVersion")
    if (
        not isinstance(source, str)
        or not source.strip()
        or not isinstance(version, str)
        or not version.strip()
        or q.get("priceBasis") != "unadjusted"
        or q.get("currency") != "CNY"
    ):
        return None, "waiting_quote", "缺少可核实的未复权人民币报价或来源版本。"
    if mode == "tushare" and any(
        word in source.lower() for word in ("synthetic", "fixture", "mock", "合成", "模拟")
    ):
        return None, "waiting_quote", "模拟来源不能作为正式账户的报价。"
    quoted, available = _instant(q.get("quotedAt")), _instant(q.get("availableAt"))
    if not quoted or not available or quoted > at or available > at or available < quoted:
        return None, "waiting_quote", "该报价的交易或发布时间未能在此时点核实。"
    local = quoted.astimezone(SHANGHAI)
    if (
        local.date() != at.astimezone(SHANGHAI).date()
        or q.get("date") != local.date().isoformat()
        or quoted < not_before
    ):
        return None, "waiting_quote", "报价早于当前规则或本次持仓变动，或不是当日行情。"
    if sample.get("result") != "observed":
        return None, "waiting_quote", sample.get("reason") or "等待当前交易时段的有效报价。"
    if kind == "minute":
        valid_slot = time(9, 30) < local.time() <= time(11, 30) or time(13) < local.time() <= time(
            15
        )
        lag = sum(
            max(
                0,
                (
                    min(at, datetime.combine(local.date(), end, SHANGHAI))
                    - max(quoted, datetime.combine(local.date(), start, SHANGHAI))
                ).total_seconds(),
            )
            for start, end in ((time(9, 30), time(11, 30)), (time(13), time(15)))
        )
        if (
            mode != "tushare"
            or q.get("sourceEndpoint") not in ("rt_min", "rt_min_daily", "stk_mins")
            or not isinstance(q.get("releaseId"), int)
            or q["releaseId"] <= 0
            or q.get("marketPhase") not in ("trading", "lunch")
            or not valid_slot
            or lag > 180
            or not isinstance(q.get("tradingLagSeconds"), (int, float))
            or not 0 <= q["tradingLagSeconds"] <= 180
        ):
            return None, "waiting_quote", "分钟行情已过期或交易时段尚未核实。"
    elif kind in ("daily", "saved-daily"):
        if (
            local.time() != time(15)
            or ((kind == "daily") != (mode == "tushare"))
            or (kind == "daily" and q.get("marketPhase") != "post_close")
        ):
            return None, "waiting_quote", "等待当日正式收盘报价。"
        if kind == "daily" and q.get("suspensionStatus") != "checked":
            return (
                None,
                "waiting_quote",
                (
                    "整日停牌标记与当日收盘报价冲突。"
                    if q.get("suspensionStatus") == "conflict"
                    else "该报价版本的停复牌记录尚未核实。"
                ),
            )
    else:
        return None, "waiting_quote", "报价种类尚未核实。"
    try:
        price = Decimal(str(q.get("price")))
        if not price.is_finite() or price <= 0:
            raise ValueError
    except (InvalidOperation, ValueError):
        return None, "failed", "报价金额无效。"
    return (
        {
            **{
                k: q[k] for k in ("kind", "date", "source", "dataVersion", "priceBasis", "currency")
            },
            "price": format(price, "f"),
            "quotedAt": _stamp(quoted),
            "availableAt": _stamp(available),
            **{
                k: q[k]
                for k in ("releaseId", "sourceEndpoint", "taskId", "evidence", "suspensionStatus")
                if k in q
            },
        },
        None,
        None,
    )


def evaluate_rules(conn, mode, symbol, sample, rows):
    """Share the monitor's write transaction; a repeated minute can never emit a second edge."""
    at = _instant(sample.get("checkedAt"))
    if not at or at > _now() or at.astimezone(SHANGHAI).date().isoformat() != sample.get("asOf"):
        return
    positions = _positions(rows, at)
    current = _latest(
        conn, rules, rules.c.cycle, [p["cycle"] for p in positions.values() if p["cycle"]], at
    )
    prior = _latest(
        conn, evaluations, evaluations.c.revision, [r["revision"] for r in current.values()], at
    )
    minute = at.strftime("%Y-%m-%dT%H:%M")
    for (stock, strategy), p in positions.items():
        record = current.get(p["cycle"])
        if stock != symbol or not record:
            continue
        rule = record["payload"]
        low, high = rule["stopLoss"], rule["takeProfit"]
        if not (low or high):
            continue
        previous = prior.get(rule["revision"])
        if previous and previous["minute"] == minute:
            continue
        # Ignore out-of-order observations. A late retry must not rewrite the sequence of alert edges.
        if conn.scalar(
            select(evaluations.c.seq)
            .where(
                evaluations.c.revision == rule["revision"],
                evaluations.c.recorded >= _stamp(at),
            )
            .limit(1)
        ):
            continue
        zone = previous["zone"] if previous else None
        last_quote = previous["last_quote_at"] if previous else None
        active_id = previous["payload"].get("activeAlertId") if previous else None
        active_at = previous["payload"].get("activeAlertAt") if previous else None
        if not previous:
            before = conn.execute(
                select(evaluations.c.zone, evaluations.c.payload, rules.c.seq)
                .select_from(evaluations.join(rules, evaluations.c.revision == rules.c.revision))
                .where(
                    rules.c.cycle == p["cycle"],
                    rules.c.seq < record["seq"],
                    evaluations.c.recorded <= _stamp(at),
                )
                .order_by(evaluations.c.recorded.desc(), evaluations.c.seq.desc())
                .limit(1)
            ).first()
            if before and before.zone in ("stop_loss", "take_profit"):
                field = "stopLoss" if before.zone == "stop_loss" else "takeProfit"
                changed = (
                    select(rules.c.seq)
                    .where(
                        rules.c.cycle == p["cycle"],
                        rules.c.seq >= before.seq,
                        rules.c.seq < record["seq"],
                        rules.c.payload[field].as_string().is_distinct_from(rule[field]),
                    )
                    .limit(1)
                )
                if rule[field] is not None and conn.scalar(changed) is None:
                    zone = before.zone
                    active_id, active_at = (
                        before.payload["activeAlertId"],
                        before.payload["activeAlertAt"],
                    )
        quote, state, reason = _usable_quote(
            mode, sample, at, max(p["lastTrade"], _instant(rule["recordedAt"]))
        )
        if not p["verified"]:
            quote, state, reason = None, "waiting_quote", "该策略存在时间或归属未知的成交。"
        if quote and last_quote and quote["quotedAt"] < last_quote:
            quote, state, reason = None, "waiting_quote", "收到的报价早于已核实报价。"
        alert = threshold_price = None
        if quote:
            price = Decimal(quote["price"])
            state = (
                "stop_loss"
                if low and price <= Decimal(low)
                else "take_profit"
                if high and price >= Decimal(high)
                else "observed"
            )
            if state != "observed":
                threshold_price = low if state == "stop_loss" else high
                if zone != state:
                    alert = str(uuid4())
                    active_id, active_at = alert, _stamp(at)
            else:
                active_id, active_at = None, None
            zone, last_quote = state, quote["quotedAt"]
        ident = str(uuid4())
        value = {
            "id": ident,
            "revision": rule["revision"],
            "cycleId": p["cycle"],
            "sessionId": p["session"],
            "mode": mode,
            "symbol": symbol,
            "strategy": strategy,
            "quantity": p["quantity"],
            "checkedAt": _stamp(at),
            "state": state,
            "kind": state,
            "reason": reason,
            "quote": quote,
            "threshold": threshold_price,
            "alertId": alert,
            "activeAlertId": active_id,
            "activeAlertAt": active_at,
        }
        conn.execute(
            insert(evaluations).values(
                id=ident,
                revision=rule["revision"],
                minute=minute,
                recorded=_stamp(at),
                zone=zone,
                last_quote_at=last_quote,
                alert_id=alert,
                payload=value,
            )
        )


@router.get("/risk")
def get_risk(
    request: Request,
    mode: Mode,
    symbol: Symbol,
    strategy: Strategy,
    asOf: date | None = None,
    knownAt: datetime | None = None,
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
):
    with request.app.state.store.db.connect() as conn:
        return read_risk(
            conn, mode, symbol, strategy, as_of=asOf, known_at=knownAt, offset=offset, limit=limit
        )


@router.put("/risk")
def put_risk(
    request: Request,
    mode: Mode,
    symbol: Symbol,
    strategy: Strategy,
    body: RiskInput,
    key: Annotated[str, Header(alias="Idempotency-Key", min_length=1, max_length=160)],
    decision: Annotated[str, Header(alias="X-Research-Decision")],
):
    if decision != "user" or request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(403, "请由用户在本机持仓页面确认风险设置。")
    with request.app.state.store._write() as conn:
        return set_risk(conn, mode, symbol, strategy, body, key)
