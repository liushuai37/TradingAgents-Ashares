"""Read-only structure and revision queries over frozen daily evidence."""
from datetime import date, datetime
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from sqlalchemy import and_, select

from ..chart_layers import find_price_series
from ..store import events, extension_evidence, price_series, tasks
from .chart import chart_layers
from .comparison import History, check_extension, compare
from .engine import RULE_VERSION, SUPPORTED_RULE_VERSIONS
from .replay import replay_frames
from .snapshot import daily_snapshot, snapshot_inputs

router = APIRouter(prefix="/api/research/tasks")


def _task_cutoff(store, task, day):
    research = store.task(task)
    if research is None:
        raise HTTPException(404, "找不到研究任务。")
    end = date.fromisoformat(research["input"]["date"])
    if day and day > end:
        raise HTTPException(422, "截止日不能超过原研究日期。")
    return day or end, research["input"]


def _captured(timestamp):
    return datetime.fromisoformat(timestamp.replace("Z", "+00:00")) if timestamp else None


def _load_history(conn, task, evidence, cutoff):
    seq, series = find_price_series(conn, task, evidence)
    stamp = conn.scalar(select(events.c.envelope["ts"].as_string()).where(
        events.c.task == task, events.c.seq == seq))
    return History.read(task, series, cutoff, _captured(stamp))


def _frozen_method(conn, task, evidence, symbol):
    records = conn.scalars(select(extension_evidence.c.snapshot).where(
        extension_evidence.c.task == task, extension_evidence.c.snapshot["tool"].as_string() == "analyze_chan"
    ).order_by(extension_evidence.c.seq))
    return next((s for record in records if evidence in record.get("inputs", [])
                 if (s := record.get("payload", {}).get("details", {}).get("snapshot"))
                 and s.get("symbol") == symbol and evidence in s.get("evidence_ids", [])), None)


def _replay_version(frozen):
    version = frozen.get("rule_version") if frozen else RULE_VERSION
    if version not in SUPPORTED_RULE_VERSIONS:
        raise HTTPException(409, "此份冻结报告的规则版本无法重放，请查看原报告的截止日快照。")
    return version


@router.get("/{task}/chanlun/compare/sources")
def comparison_sources(task: str, evidence: str, request: Request, asOf: date | None = None):
    store = request.app.state.store
    cutoff, research = _task_cutoff(store, task, asOf)
    try:
        with store.db.connect() as conn:
            base = _load_history(conn, task, evidence, cutoff)
            sources = [base.info()]
            first_day = sources[0]["start"]
            stmt = (select(price_series.c.task, price_series.c.snapshot, events.c.envelope["ts"].as_string(),
                           tasks.c.input["date"].as_string())
                    .select_from(price_series.join(tasks, price_series.c.task == tasks.c.id)
                                 .outerjoin(events, and_(price_series.c.task == events.c.task,
                                                        price_series.c.seq == events.c.seq)))
                    .where(tasks.c.input["mode"].as_string() == research["mode"],
                           *(price_series.c.snapshot[k].as_string() == base.series.get(k)
                             for k in ("symbol", "source", "priceBasis", "currency")))
                    .order_by((price_series.c.task == task).desc(), price_series.c.task, price_series.c.seq)
                    .execution_options(yield_per=32))
            for task_id, series, stamp, other_day in conn.execute(stmt):
                if task_id == task and series["evidence"] == evidence:
                    continue
                if not any(row["date"] < first_day for row in series["bars"]):
                    continue
                try:
                    extra = History.read(task_id, series, min(cutoff, date.fromisoformat(other_day)), _captured(stamp))
                    check_extension(base, extra)
                except ValueError:
                    continue
                sources.append(extra.info())
        return {"sources": sources}
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/{task}/chanlun/compare")
def compare_chanlun(task: str, evidence: str, mode: Literal["start", "expand"], start: date, request: Request,
                    asOf: date | None = None, baselineStart: date | None = None,
                    rangeTask: str | None = None, rangeEvidence: str | None = None):
    store = request.app.state.store
    cutoff, research = _task_cutoff(store, task, asOf)
    try:
        with store.db.connect() as conn:
            base = _load_history(conn, task, evidence, cutoff)
            extra = None
            version = _replay_version(_frozen_method(conn, task, evidence, base.series["symbol"]))
            if rangeTask and not rangeEvidence:
                raise ValueError("请选择扩展行情的证据编号。")
            if rangeEvidence and (rangeTask or task, rangeEvidence) != (task, evidence):
                task_id = rangeTask or task
                other_day, other = _task_cutoff(store, task_id, None)
                if other["mode"] != research["mode"]:
                    raise ValueError("两份冻结证据的数据模式不同。")
                extra = _load_history(conn, task_id, rangeEvidence, min(cutoff, other_day))
        return compare(base, mode, start, baselineStart, extra, rule_version=version)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/{task}/chanlun")
def get_chanlun(task: str, evidence: str, request: Request, asOf: date | None = None, history: bool = False):
    store = request.app.state.store
    end, _ = _task_cutoff(store, task, asOf)
    with store.db.connect() as conn:
        seq, series = find_price_series(conn, task, evidence)
        timestamp = conn.scalar(select(events.c.envelope["ts"].as_string()).where(
            events.c.task == task, events.c.seq == seq))
        frozen = _frozen_method(conn, task, evidence, series["symbol"])
    try:
        if frozen and not history and (asOf or end).isoformat() == frozen["as_of"][:10]:
            return {**frozen, "snapshot_source": "frozen_report", "chart_layers": chart_layers(frozen)}
        version = _replay_version(frozen)
        captured_at = _captured(timestamp)
        if history:
            bars, context = snapshot_inputs(series, asOf or end, captured_at)
            events_seen = [item for _, batch in replay_frames(bars, **context, rule_version=version) for item in batch]
            return {**context, "rule_version": version, "evidence_ids": [evidence], "events": events_seen}
        snapshot = daily_snapshot(series, asOf or end, captured_at, rule_version=version)
        return {**snapshot, "snapshot_source": "recomputed", "chart_layers": chart_layers(snapshot)}
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
