"""Configured stock frameworks and immutable observations retained by a research run."""
import hashlib
import json
import zlib
from datetime import date, datetime, timezone
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Path, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import JSON, Boolean, Column, ForeignKey, Integer, LargeBinary, String, Table, insert, select, update

from market_research.frameworks import registry
from .store import schema

router = APIRouter(prefix="/api/research")
Symbol = Annotated[str, Path(pattern=r"^(?:\d{6}\.(?:SH|SZ|BJ)|T\d{6}\.SH)$")]
instances = Table("stock_framework_instances", schema,
    Column("id", String(64), primary_key=True), Column("symbol", String(16), nullable=False, index=True),
    Column("definition", JSON, nullable=False), Column("enabled", Boolean, nullable=False))
instance_changes = Table("stock_framework_instance_changes", schema,
    Column("seq", Integer, primary_key=True),
    Column("instance", String(64), ForeignKey("stock_framework_instances.id"), nullable=False, index=True),
    Column("enabled", Boolean, nullable=False), Column("recorded_at", String(32), nullable=False))
observations = Table("research_framework_observations", schema,
    Column("id", String(64), primary_key=True), Column("payload", LargeBinary, nullable=False))
bindings = Table("research_run_frameworks", schema,
    Column("task", String(36), ForeignKey("research_session_runs.task"), primary_key=True),
    Column("instance", String(64), ForeignKey("stock_framework_instances.id"), primary_key=True),
    Column("observation", String(64), ForeignKey("research_framework_observations.id"), nullable=False),
    Column("ordinal", Integer, nullable=False), Column("header", JSON, nullable=False))


def canonical(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")).encode()


class InstanceInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    samplingPeriod: Literal["1d", "1m", "disclosure"]
    frameworkId: str = Field("chanlun", pattern=r"^[a-z][a-z0-9-]{0,63}$")
    stateId: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")


class EnabledInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool


def instance_operations(item):
    if "operations" in item:
        return item["operations"]
    if item.get("frameworkId") == "chanlun" and item.get("samplingPeriod") == "1m":
        return ["getSnapshot", "getEvents", "replay"]
    try:
        states = registry.get(item["frameworkId"]).states(item["symbol"])["states"]
        return next((s["operations"] for s in states if s["stateId"] == item.get("stateId")), [])
    except KeyError:
        return []


def record(row):
    return {**row.definition, "instanceId": row.id, "enabled": row.enabled, "operations": instance_operations(row.definition)}


def _record_enabled(conn, instance_id, enabled):
    stamp = datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
    conn.execute(insert(instance_changes).values(instance=instance_id, enabled=enabled, recorded_at=stamp))


def backfill_instance_changes(conn):
    old = select(instances.c.id, instances.c.enabled).where(
        ~select(instance_changes.c.seq).where(instance_changes.c.instance == instances.c.id).exists())
    for item in conn.execute(old).all():
        _record_enabled(conn, item.id, item.enabled)


@router.get("/framework-instances/{symbol}")
def stock_instances(symbol: Symbol, request: Request):
    with request.app.state.store.db.connect() as conn:
        rows = conn.execute(select(instances).where(instances.c.symbol == symbol).order_by(instances.c.id))
        return {"instances": [record(row) for row in rows]}


@router.post("/framework-instances/{symbol}")
def configure(symbol: Symbol, body: InstanceInput, request: Request):
    if body.frameworkId == "sector-rotation":
        from market_research.frameworks.sector_rotation import definition as sector_definition
        if body.samplingPeriod != "1d" or body.stateId is not None:
            raise HTTPException(422, "板块轮动按个股跟踪日线，具体版本随当日行业归属与行情归档。")
        try:
            definition = sector_definition(symbol)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
    elif body.samplingPeriod == "disclosure":
        from market_research.frameworks.dragon import definition as disclosure_definition
        if body.frameworkId != "dragon-tiger" or body.stateId is not None:
            raise HTTPException(422, "披露实例按股票跟踪龙虎榜，版本在收到回执后确定。")
        try:
            definition = disclosure_definition(symbol)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
    elif body.samplingPeriod == "1d":
        try:
            framework = registry.get(body.frameworkId)
        except KeyError as exc:
            raise HTTPException(422, "请选择已注册的研究框架。") from exc
        if "1d" not in framework.get_capabilities().sampling_periods:
            raise HTTPException(422, "所选框架没有日线采样状态。")
        states = framework.states(symbol)["states"]
        state = next((s for s in states if s["stateId"] == body.stateId), None)
        if state is None or state["samplingPeriod"] != body.samplingPeriod:
            raise HTTPException(422, "请选择该股票已发布的日线状态。")
        definition = {key: state[key] for key in ("frameworkId", "symbol", "stateId", "samplingPeriod",
                                                   "t0", "variant", "parameters", "dataVersion", "ruleVersion")}
        if body.frameworkId == "turtle":
            definition["source"] = state["source"]
        definition["operations"] = state["operations"]
    else:
        if body.frameworkId != "chanlun":
            raise HTTPException(422, "该框架没有已注册的分钟观察。")
        if body.stateId:
            raise HTTPException(422, "分钟实例按交易日从共享行情读取版本。")
        definition = {"frameworkId": "chanlun", "symbol": symbol, "samplingPeriod": "1m",
                      "parameters": {"scope": "trade-date", "adjustment": "none"}}
    instance_id = hashlib.sha256(canonical({k: v for k, v in definition.items() if k != "operations"})).hexdigest()
    # Capabilities describe a publication and do not change the historical instance identity.
    definition["operations"] = instance_operations(definition)
    with request.app.state.store._write() as conn:
        prior = conn.execute(select(instances).where(instances.c.id == instance_id)).first()
        if prior:
            return record(prior)
        conn.execute(insert(instances).values(id=instance_id, symbol=symbol, definition=definition, enabled=True))
        _record_enabled(conn, instance_id, True)
    return {**definition, "instanceId": instance_id, "enabled": True}


@router.patch("/framework-instances/{symbol}/{instance_id}")
def set_enabled(symbol: Symbol, instance_id: str, body: EnabledInput, request: Request):
    with request.app.state.store._write() as conn:
        condition = (instances.c.id == instance_id) & (instances.c.symbol == symbol)
        old = conn.execute(select(instances).where(condition)).first()
        if old is None:
            raise HTTPException(404, "此股票没有该框架实例。")
        if old.enabled == body.enabled:
            return record(old)
        conn.execute(update(instances).where(condition).values(enabled=body.enabled))
        _record_enabled(conn, instance_id, body.enabled)
        return record(conn.execute(select(instances).where(condition)).one())


def prepare(store, data):
    selected = data.get("frameworkInstanceIds") or []
    if not selected:
        return []
    if len(selected) > 8 or len(set(selected)) != len(selected):
        raise HTTPException(422, "每轮可选择一至八个不同的框架实例。")
    # Daily publications become visible under the same lock. Take one knowledge
    # cutoff for all selected instances before reading their archives.
    with store._write() as conn:
        known = datetime.now(timezone.utc)
        rows = {row.id: row for row in conn.execute(select(instances).where(instances.c.id.in_(selected),
                instances.c.symbol == data["symbol"], instances.c.enabled.is_(True)))}
    if len(rows) != len(selected):
        raise HTTPException(409, "所选框架实例已停用或不属于此股票。")
    captures = []
    for instance_id in selected:
        item = rows[instance_id].definition
        if item["samplingPeriod"] == "1m":
            from .minute_frameworks import retained_minute
            value = retained_minute(store, item["symbol"], date.fromisoformat(data["date"]))
        elif item["frameworkId"] in ("turtle", "dragon-tiger", "sector-rotation"):
            from .framework_signals import observation_at
            try:
                value = observation_at(store, item, date.fromisoformat(data["date"]), known)
            except (KeyError, ValueError) as exc:
                raise HTTPException(409, str(exc.args[0])) from exc
        else:
            try:
                value = registry.get(item["frameworkId"]).observe_at_or_before(item["stateId"], data["date"])
            except KeyError as exc:
                raise HTTPException(409, str(exc.args[0])) from exc
        captures.append(pack_observation(instance_id, value))
    return captures


def pack_observation(instance_id, value):
    raw = canonical(value)
    header = {k: value[k] for k in (
        "stateId", "frameworkId", "runId", "symbol", "variant", "t0", "actualStart", "asOf", "samplingPeriod",
        "parameters", "dataVersion", "ruleVersion", "morphologyVersion", "viewerUrl", "summary", "tradeDate",
        "generation", "availableAt", "consumedAt", "coverage", "status", "barCount",
        "sourceRetrievedAt", "source",
        "lastMinuteEndAt", "continuityCount", "internalMissingSlotCount", "hasInternalGaps",
    ) if k in value}
    return instance_id, hashlib.sha256(raw).hexdigest(), zlib.compress(raw, level=3), header


def attach(conn, task, captures, retry_of=None, *, require_enabled=True):
    if retry_of:
        for row in conn.execute(select(bindings).where(bindings.c.task == retry_of)).mappings().all():
            conn.execute(insert(bindings).values({**row, "task": task}))
        return
    for ordinal, (instance, digest, payload, header) in enumerate(captures):
        if require_enabled and not conn.scalar(select(instances.c.enabled).where(instances.c.id == instance)):
            raise HTTPException(409, "所选框架在提交前已停用。")
        if conn.scalar(select(observations.c.id).where(observations.c.id == digest)) is None:
            conn.execute(insert(observations).values(id=digest, payload=payload))
        conn.execute(insert(bindings).values(task=task, instance=instance, observation=digest,
                                             ordinal=ordinal, header=header))


def run_frameworks(store, session_id, run_id):
    with store.db.connect() as conn:
        job = store._session_run(conn, session_id, run_id)
        rows = conn.execute(select(bindings).where(bindings.c.task == run_id).order_by(bindings.c.ordinal))
        headers = [{**row.header, "instanceId": row.instance, "observationId": row.observation} for row in rows]
        return {"frameworks": headers, "coverage": "captured" if headers else "unrecorded",
                "evidenceAsOf": job["input"].get("date")}


def _frozen_source(store, trigger, headers, framework):
    """The worker reads retained bytes by run binding or by the trigger's original observation."""
    selected = next((h for h in headers if h["frameworkId"] == framework), None)
    if trigger and trigger["signal"]["sourceRef"].get("frameworkId") == framework:
        ident = trigger["sourceObservationId"]
    elif selected:
        ident = selected["observationId"]
    else:
        return None
    with store.db.connect() as conn:
        row = conn.execute(select(observations).where(observations.c.id == ident)).first()
    if row is None:
        raise ValueError("本轮引用的框架原始观察已缺失。")
    value = decode_observation(row)
    if value["frameworkId"] != framework:
        raise ValueError("本轮冻结的观察与框架不匹配。")
    ref = {"observationId": ident, **{key: value[key] for key in
            ("symbol", "asOf", "stateId", "dataVersion", "sourceRetrievedAt", "availableAt")}}
    return ref, value


def frozen_disclosure(store, trigger, headers):
    source = _frozen_source(store, trigger, headers, "dragon-tiger")
    if source:
        ref, value = source
        return {**ref, "raw": value["snapshot"]["raw"]}


def frozen_rotation(store, trigger, headers):
    source = _frozen_source(store, trigger, headers, "sector-rotation")
    if source:
        ref, value = source
        snapshot = value["snapshot"]
        return {**ref, "source": value["source"], "sourceRef": snapshot["sourceRef"],
                "sectors": snapshot["sectors"], "rows": snapshot["rows"]}


@router.get("/sessions/{session_id}/runs/{run_id}/frameworks")
def stored_frameworks(session_id: str, run_id: str, request: Request):
    return run_frameworks(request.app.state.store, session_id, run_id)


@router.get("/sessions/{session_id}/runs/{run_id}/frameworks/{instance_id}")
def stored_observation(session_id: str, run_id: str, instance_id: str, request: Request):
    store = request.app.state.store
    with store.db.connect() as conn:
        store._session_run(conn, session_id, run_id)
        row = conn.execute(select(observations.c.id, observations.c.payload)
                           .join(bindings, bindings.c.observation == observations.c.id)
                           .where(bindings.c.task == run_id, bindings.c.instance == instance_id)).first()
    if row is None:
        raise HTTPException(404, "此轮研究未保存该框架观察。")
    return decode_observation(row)


def decode_observation(row):
    try:
        raw = zlib.decompress(row.payload)
        if hashlib.sha256(raw).hexdigest() != row.id:
            raise ValueError("digest mismatch")
        return json.loads(raw)
    except (ValueError, zlib.error) as exc:
        raise HTTPException(409, "留存观察的完整性校验失败。") from exc
