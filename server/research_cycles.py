"""Operator decisions and verifiable trading reviews for one research session."""
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
import hashlib
import json
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError
from sqlalchemy import JSON, Column, ForeignKey, Index, Integer, String, Table, UniqueConstraint, insert, select

from . import cockpit_archive, framework_instances, research_materials
from .automatic_research import signals
from .cycle_metrics import cycle_metrics
from .cycle_risk import position_alerts
from .market_collection import SHANGHAI
from .portfolio import check_day, fills, ledger_query, public_fill
from .portfolio_sessions import balance, monitor_samples, trade_links
from .position_disclosures import session_disclosure_coverage, session_disclosures
from .position_announcements import session_announcement_coverage, session_announcements
from .reviews import evaluations
from .store import (ACTIVE, Store, comparison_evidence, dataset_tables, extension_evidence, market_evidence,
                    price_series, request_hash, research_sessions, schema, session_archives, session_runs, tasks)

router = APIRouter(prefix="/api/research/sessions/{sid}/cycle")
entries = Table("research_cycle_entries", schema,
    Column("seq", Integer, primary_key=True), Column("id", String(36), unique=True, nullable=False),
    Column("session_id", ForeignKey(research_sessions.c.id), nullable=False),
    Column("kind", String(12), nullable=False), Column("request_key", String(160), nullable=False),
    Column("fingerprint", String(64), nullable=False), Column("payload", JSON, nullable=False),
    UniqueConstraint("session_id", "request_key"))
Index("research_cycle_session_history", entries.c.session_id, entries.c.seq)

ShortText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
Reference = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=36)]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class DecisionInput(Input):
    runId: Reference | None = None
    action: Literal["trade", "abstain"]
    reason: ShortText


class Issues(Input):
    algorithm: ShortText
    rule: ShortText
    analysis: ShortText
    execution: ShortText


class ReviewInput(Input):
    decisionId: Reference
    asOf: date
    followupRunId: Reference | None = None
    summary: ShortText
    issues: Issues
    suggestions: list[ShortText] = Field(default_factory=list, max_length=20)


class CloseInput(Input):
    reviewId: Reference
    reason: ShortText


class ReviewedChange(CloseInput):
    acknowledgedRunId: Reference
    expectedDigest: str = Field(pattern=r"^[0-9a-f]{64}$")
    operatorNote: ShortText


def _session(conn, sid):
    row = conn.execute(select(research_sessions).where(research_sessions.c.id == sid)).mappings().first()
    if row is None:
        raise HTTPException(404, "找不到此研究会话。")
    return row


def _history(conn, sid, kind):
    return list(conn.scalars(select(entries.c.payload).where(entries.c.session_id == sid, entries.c.kind == kind)
                             .order_by(entries.c.seq)))


def _last(conn, sid, kind):
    return conn.scalar(select(entries.c.payload).where(entries.c.session_id == sid, entries.c.kind == kind)
                       .order_by(entries.c.seq.desc()).limit(1))


def _begin(conn, sid, kind, body, key):
    _session(conn, sid)
    if not isinstance(key, str) or not key.strip() or len(key) > 160:
        raise HTTPException(422, "请求需要有效的幂等键。")
    fingerprint = request_hash([kind, body.model_dump(mode="json")], None, sid)
    previous = conn.execute(select(entries.c.fingerprint, entries.c.payload)
                            .where(entries.c.session_id == sid, entries.c.request_key == key)).first()
    if previous and previous.fingerprint != fingerprint:
        raise HTTPException(409, "该幂等键已用于不同的操作。")
    if not previous and _last(conn, sid, "close"):
        raise HTTPException(409, "此会话的复盘已经关闭。")
    return fingerprint, previous.payload if previous else None


def _save(conn, sid, kind, key, fingerprint, body, stamp):
    result = {**body, "id": str(uuid4()), "sessionId": sid, "recordedAt": stamp}
    conn.execute(insert(entries).values(id=result["id"], session_id=sid, kind=kind, request_key=key,
                                        fingerprint=fingerprint, payload=result))
    return result


def _runs(conn, sid, run_id=None):
    query = select(session_runs.c.number, tasks.c.id, tasks.c.input, tasks.c.config, tasks.c.report,
                   tasks.c.status, tasks.c.created_at).join(tasks, tasks.c.id == session_runs.c.task
                   ).where(session_runs.c.session_id == sid).order_by(session_runs.c.number)
    if run_id is not None:
        query = query.where(tasks.c.id == run_id)
    result = []
    for r in conn.execute(query):
        report = Store._raw_answer(conn, r.id, r.report) if r.status == "succeeded" else None
        workflow = (r.config or {}).get("workflow") or {}
        digest = hashlib.sha256(json.dumps(r.report or report, ensure_ascii=False, sort_keys=True,
                                separators=(",", ":")).encode("utf-8")).hexdigest() if report else None
        publication = "/report" if r.report else "/events"
        result.append({"runId": r.id, "number": r.number, "date": r.input.get("date"), "status": r.status,
                       "createdAt": r.created_at, "reportAvailable": bool(report and report.strip()),
                       "reportDigest": digest, "reportUrl": "/api/research/tasks/" + r.id + publication if report else None,
                       "workflowId": workflow.get("id"), "workflowVersion": workflow.get("version")})
    return result


def _ledger(conn, session):
    from .portfolio_distributions import distribution_movements, merge_movements
    sid = session["id"]
    trades = conn.execute(ledger_query(session["mode"]).where(trade_links.c.session_id == sid,
                         fills.c.symbol == session["symbol"])).mappings().all()
    credits = []
    for row in distribution_movements(conn, session["mode"], symbol=session["symbol"], include_cash_only=True):
        entry = row["payload"]
        # Cash belongs to the registration-day owner. Shares can join a different live cycle in the same strategy.
        amount = entry["cashAmount"] if entry["sourceSessionId"] == sid else "0.00"
        shares = entry["quantity"] if row["session_id"] == sid else 0
        if shares or Decimal(amount):
            credits.append({**row, "session_id": sid, "payload": {**entry, "quantity": shares, "cashAmount": amount}})
    return merge_movements(trades, credits)


def _report(runs, rid):
    run = next((r for r in runs if r["runId"] == rid), None)
    if not run:
        raise HTTPException(404, "此研究轮次不属于当前会话。")
    if not run["reportAvailable"] or not run["date"]:
        raise HTTPException(409, "所选轮次需要已完成且可查阅的研究报告。")
    check_day(date.fromisoformat(run["date"]))
    return run


def run_receipt(conn, sid, rid):
    """The exact completed report which the operator is asked to recheck before closing."""
    _session(conn, sid)
    return _report(_runs(conn, sid, rid), rid)


def save_decision(conn, sid, body: DecisionInput, key):
    fingerprint, previous = _begin(conn, sid, "decision", body, key)
    if previous:
        return previous
    session = _session(conn, sid)
    runs = _runs(conn, sid)
    day = None
    if body.runId:
        day = _report(runs, body.runId)["date"]
    elif not (body.action == "trade" and session["source"] == "TRADE_IMPORT"
              and not any(r["reportAvailable"] for r in runs) and _ledger(conn, session)):
        raise HTTPException(422, "请选择作出决策时参考的本会话报告。")
    return _save(conn, sid, "decision", key, fingerprint, {**body.model_dump(), "researchAsOf": day},
                 datetime.now(timezone.utc).isoformat())


def _latest_bar(snapshot, symbol, day):
    if snapshot.get("symbol") != symbol or not snapshot.get("source"):
        return None
    cutoff = min(day, snapshot.get("asOf") or day)
    latest = None
    for bar in snapshot.get("bars") or ():
        try:
            observed = date.fromisoformat(bar["date"]).isoformat()
            close = Decimal(str(bar["close"]))
        except (KeyError, TypeError, ValueError, InvalidOperation):
            continue
        if close.is_finite() and close > 0 and observed <= cutoff and (not latest or observed > latest["date"]):
            latest = {"date": observed, "close": str(close)}
    return latest


def _risk_samples(conn, session, rows, as_of, now):
    # The monitor is stock-wide. Attribute only quote warnings during this session's actual holding intervals.
    spans, opened, quantity = [], None, 0
    for row in rows:
        at = datetime.fromisoformat(f'{row["date"]}T{row["time"]}+08:00').astimezone(timezone.utc)
        if not quantity:
            opened = at
        quantity += balance(row)
        if not quantity:
            spans.append((opened, at))
    if quantity:
        spans.append((opened, now))
    if not spans:
        return []
    grouped = {}
    query = select(monitor_samples.c.day, monitor_samples.c.recorded_at, monitor_samples.c.sample).where(
        monitor_samples.c.symbol == session["symbol"], monitor_samples.c.mode == session["mode"],
        monitor_samples.c.day >= rows[0]["date"], monitor_samples.c.day <= min(as_of, spans[-1][1].astimezone(SHANGHAI).date().isoformat()),
        monitor_samples.c.recorded_at <= now.isoformat(timespec="microseconds").replace("+00:00", "Z")
    ).order_by(monitor_samples.c.minute)
    for r in conn.execute(query):
        at = datetime.fromisoformat(r.recorded_at)
        if at.tzinfo is None or not any(left <= at <= right for left, right in spans):
            continue
        kind, message = r.sample.get("result"), r.sample.get("reason")
        if kind == "observed" and not message:
            continue
        item = grouped.setdefault((r.day, kind, message), {"day": r.day, "kind": kind, "message": message,
                                  "count": 0, "firstAt": r.recorded_at, "lastAt": r.recorded_at})
        item["count"] += 1
        item["lastAt"] = r.recorded_at
    return list(grouped.values())


def _evidence(conn, session, runs, rows, day, now):
    from .portfolio_distributions import distribution_receipts
    selected = {r["runId"]: r for r in runs if r["date"] and r["date"] <= day}
    ids = tuple(selected)
    shares = [row for row in rows if balance(row)]
    disclosure_coverage = session_disclosure_coverage(conn, session, shares, day, now)
    announcement_coverage = session_announcement_coverage(conn, session, shares, day, now)
    evidence = {"asOf": day, "knownAt": now.isoformat(), "runs": list(selected.values()),
                "trades": [public_fill(r) for r in rows if r["payload"]["side"] != "distribution"], "signals": [], "frameworks": [],
                "materials": [], "observations": [], "cockpits": [], "evaluations": [],
                "disclosureCoverage": disclosure_coverage,
                "announcementCoverage": announcement_coverage,
                "monitorAlerts": (_risk_samples(conn, session, shares, day, now)
                                  + position_alerts(conn, session, shares, day, now)
                                  + session_disclosures(conn, session, shares, day, now, coverage=disclosure_coverage)
                                  + session_announcements(conn, session, shares, day, now, coverage=announcement_coverage))}
    receipts = distribution_receipts(conn, session["mode"], symbol=session["symbol"], through=day,
                                     known_at=now, session_id=session["id"])
    if receipts:
        evidence["distributions"] = receipts
    evidence["coverage"] = {"reports": "captured" if any(r["reportAvailable"] for r in selected.values()) else "unrecorded",
                            "initialSignal": "unrecorded"}
    if not ids:
        return evidence
    for r in conn.execute(select(signals).where(signals.c.run.in_(ids)).order_by(signals.c.known, signals.c.id)):
        ctx = r.context or {}
        evidence["signals"].append({"runId": r.run, "id": r.id, "day": r.day, "knownAt": r.known,
                                    "ruleId": r.rule, "revision": r.revision, "strategy": ctx.get("strategy"),
                                    "signal": ctx.get("signal"), "sourceObservationId": ctx.get("sourceObservationId")})
    if evidence["signals"]:
        evidence["coverage"]["initialSignal"] = "captured"
    framework = framework_instances.bindings
    for r in conn.execute(select(framework).where(framework.c.task.in_(ids)).order_by(framework.c.task, framework.c.ordinal)):
        evidence["frameworks"].append({**r.header, "runId": r.task, "instanceId": r.instance, "observationId": r.observation})
    materials = research_materials.bindings
    for r in conn.execute(select(materials).where(materials.c.task.in_(ids)).order_by(materials.c.task, materials.c.ordinal)):
        evidence["materials"].append({"runId": r.task, "materialId": r.material, "version": r.version})
    captured = set(conn.scalars(select(research_materials.captures.c.task).where(research_materials.captures.c.task.in_(ids))))
    for rid, run in selected.items():
        run["materialCoverage"] = "captured" if rid in captured else "unrecorded"
    context = cockpit_archive.run_context
    snapshots = cockpit_archive.snapshots
    seen_alerts = {(a["alertId"], a["kind"]) for a in evidence["monitorAlerts"] if a.get("alertId")}
    for r in conn.execute(select(context.c.task, snapshots.c.id, snapshots.c.payload)
                          .select_from(context.join(snapshots)).where(context.c.task.in_(ids)).order_by(context.c.task)):
        snapshot = cockpit_archive.decode(r)
        evidence["cockpits"].append({"runId": r.task, "snapshotId": r.id, "asOf": snapshot["asOf"],
                                     "knownAt": snapshot["knownAt"]})
        for alert in snapshot.get("portfolio", {}).get("alerts", []):
            if alert.get("symbol") != session["symbol"] or alert.get("sessionId") not in (None, session["id"]):
                continue
            if alert.get("runId") and alert["runId"] not in ids:
                continue
            alert_id = alert.get("alertId")
            if alert_id:
                identity = (alert_id, (alert.get("kind") or "").removeprefix("dynamic_exit_"))
                if identity in seen_alerts:
                    continue
                seen_alerts.add(identity)
            evidence["monitorAlerts"].append({"source": "cockpit", "runId": r.task, "snapshotId": r.id, "alertId": alert_id,
                                              "day": snapshot["asOf"], "kind": alert.get("kind"), "count": 1,
                                              "firstAt": alert.get("at"), "lastAt": alert.get("at"), "message": alert.get("message")})
    for r in conn.execute(select(evaluations).where(evaluations.c.task.in_(ids))
                          .order_by(evaluations.c.created_at, evaluations.c.id)):
        value = r.result
        # Old cross-session simulations can still be read separately; they are not this review's verification.
        if value.get("verificationTaskId") not in ids or not value.get("asOf") or value["asOf"] > day:
            continue
        evidence["evaluations"].append({"runId": r.task, "id": r.id, "asOf": value["asOf"], "recordedAt": r.created_at,
                                        "verificationRunId": value["verificationTaskId"], "summary": value.get("summary")})
    for kind, table in (("price", price_series), ("dataset", dataset_tables), ("comparison", comparison_evidence),
                        ("extension", extension_evidence)):
        for r in conn.execute(select(table).where(table.c.task.in_(ids)).order_by(table.c.task, table.c.seq)):
            snap = r.snapshot
            item = {"kind": kind, "runId": r.task, "seq": r.seq, "evidence": snap.get("evidence"),
                    "asOf": snap.get("asOf"), "source": snap.get("source")}
            if kind == "price":
                item["observation"] = _latest_bar(snap, session["symbol"], selected[r.task]["date"])
                item["priceBasis"] = snap.get("priceBasis")
            evidence["observations"].append(item)
    for r in conn.execute(select(market_evidence).where(market_evidence.c.task.in_(ids)).order_by(market_evidence.c.task, market_evidence.c.seq)):
        evidence["observations"].append({"kind": "market", "runId": r.task, "seq": r.seq, "evidence": r.evidence,
                                        "asOf": selected[r.task]["date"], "snapshotId": r.snapshot_id})
    return evidence


def _metrics(conn, session, rows, day, now):
    from .cycle_prices import collect_cycle_prices
    closes, days, source = {}, None, None
    if rows:
        # The realized holding interval can end long before a retrospective review is recorded.
        end = day if sum(balance(r) for r in rows) else rows[-1]["date"]
        closes, days, source = collect_cycle_prices(conn, session, rows[0]["date"], end, now)
    return cycle_metrics(rows, closes, days, as_of=day, calendar_source=source)


def _basis(runs, rows, did):
    # Initial fills retain the fingerprint used by reviews saved before trade revisions existed.
    trades = [r["id"] if r.get("revision", 1) == 1 else [r["id"], r["revision"]] for r in rows]
    return request_hash([[(r["runId"], r["status"], r["reportDigest"]) for r in runs],
                         trades, did], None)


def _framework_day(item, symbol):
    if item.get("frameworkId") == "dragon-tiger" and item.get("symbol") == symbol:
        # Only a positive listing supplies a later disclosure for the stock.
        summary = item.get("summary") or {}
        return summary.get("lastListedDay")
    if item.get("frameworkId") == "turtle" and item.get("symbol") == symbol:
        return (item.get("summary") or {}).get("lastQuoteDate")
    if item.get("frameworkId") == "price-evidence" and item.get("symbol") == symbol:
        # A cutoff can be a known suspension/gap. Only a newer valid close verifies a later price observation.
        last = (item.get("summary") or {}).get("last") or {}
        return last.get("date")
    count = item.get("barCount") if item.get("samplingPeriod") == "1m" else (item.get("summary") or {}).get("counts", {}).get("bars")
    if item.get("symbol") == symbol and isinstance(count, int) and count > 0:
        day = item.get("tradeDate") or item.get("asOf")
        if isinstance(day, str):
            return day
    return None


def _followup(body, decision, runs, evidence, symbol):
    if not body.followupRunId:
        raise HTTPException(422, "请提供后续验证所依据的冻结研究轮次。")
    initial = _report(runs, decision["runId"])
    later = _report(runs, body.followupRunId)
    if (later["number"] <= initial["number"] or
            not initial["date"] < later["date"] <= body.asOf.isoformat()):
        raise HTTPException(422, "后续验证须在原报告之后，且落在本次复盘截止日内。")
    for r in evidence["observations"]:
        obs = r.get("observation")
        if r["runId"] == later["runId"] and obs and initial["date"] < obs["date"] <= later["date"]:
            return
    for r in evidence["frameworks"]:
        at = _framework_day(r, symbol)
        if r["runId"] == later["runId"] and at and initial["date"] < at <= later["date"]:
            return
    raise HTTPException(409, "后续轮次缺少本股票在原观察日之后的冻结行情或框架证据。")


def save_review(conn, sid, body: ReviewInput, key):
    fingerprint, previous = _begin(conn, sid, "review", body, key)
    if previous:
        return previous
    result = _review_payload(conn, sid, body)
    return _save(conn, sid, "review", key, fingerprint, result, result["evidence"]["knownAt"])


def _review_payload(conn, sid, body):
    check_day(body.asOf)
    now = datetime.now(timezone.utc)
    day = body.asOf.isoformat()
    decision = _last(conn, sid, "decision")
    if decision is None or decision["id"] != body.decisionId:
        raise HTTPException(409, "请选择本会话最新的人工决策。")
    if (decision["researchAsOf"] or "") > day:
        raise HTTPException(422, "复盘截止日早于决策所引用的研究日。")
    session = _session(conn, sid)
    runs = _runs(conn, sid)
    rows = _ledger(conn, session)
    if rows and rows[-1]["date"] > day:
        raise HTTPException(409, "复盘截止日须覆盖本会话的最后一笔成交。")
    traded = decision["action"] == "trade"
    if bool(rows) != traded:
        raise HTTPException(409, "所选决策路径与本会话实际成交不符。")
    evidence = _evidence(conn, session, runs, rows, day, now)
    metrics = _metrics(conn, session, rows, day, now)
    if traded:
        if metrics["totals"]["realized"] is None or not metrics["strategies"] or any(
                s["quantity"] != 0 for s in metrics["strategies"]):
            raise HTTPException(409, "请先核对本会话所有策略的成交，并将关联持仓全部清仓。")
        if body.followupRunId:
            later = _report(runs, body.followupRunId)
            if later["date"] > day:
                raise HTTPException(422, "后续报告超出复盘日期。")
    else:
        _followup(body, decision, runs, evidence, session["symbol"])
    return {
        **body.model_dump(mode="json"), "path": "traded" if traded else "abstained", "decision": decision,
        "metrics": metrics, "evidence": evidence, "basis": _basis(evidence["runs"], rows, decision["id"])}


def close_cycle(conn, sid, body: CloseInput, key):
    fingerprint, previous = _begin(conn, sid, "close", body, key)
    if previous:
        return previous
    return _finish_close(conn, sid, body, key, fingerprint)


def _finish_close(conn, sid, body, key, fingerprint):
    session = _session(conn, sid)
    review = _last(conn, sid, "review")
    if not review or review["id"] != body.reviewId:
        raise HTTPException(409, "请先完成人工复盘，核对最新版本后再关闭会话。")
    runs = _runs(conn, sid)
    if any(r["status"] in ("queued", *ACTIVE) for r in runs):
        raise HTTPException(409, "会话中仍有待执行或运行中的研究。")
    rows = _ledger(conn, session)
    decision = _last(conn, sid, "decision")
    if review["basis"] != _basis(runs, rows, decision["id"]):
        raise HTTPException(409, "复盘后有新的决策、研究或成交，请重新复核。")
    now = datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
    archive = conn.scalar(select(session_archives.c.archived_at).where(session_archives.c.session_id == sid))
    if archive is None:
        conn.execute(insert(session_archives).values(session_id=sid, archived_at=now))
    return _save(conn, sid, "close", key, fingerprint, {**body.model_dump(), "closedAt": now,
                                                        "archivedAt": archive or now}, now)


def close_after_refresh(conn, sid, body: CloseInput, key, *, acknowledged_run, expected_digest, operator_note):
    """Accept exactly one explicitly reviewed new report and freeze a superseding review in the caller's transaction."""
    try:
        change = ReviewedChange(**body.model_dump(), acknowledgedRunId=acknowledged_run,
                                expectedDigest=expected_digest, operatorNote=operator_note)
    except ValidationError as error:
        raise HTTPException(422, "请确认新增报告的版本，并填写人工复核说明。") from error
    fingerprint, previous = _begin(conn, sid, "close", change, key)
    if previous:
        return previous
    review = _last(conn, sid, "review")
    if not review or review["id"] != body.reviewId:
        raise HTTPException(409, "复盘已更新，请核对最新复盘。")
    runs = _runs(conn, sid)
    receipt = _report(runs, acknowledged_run)
    rows = _ledger(conn, _session(conn, sid))
    did = _last(conn, sid, "decision")["id"]
    if (receipt != runs[-1] or receipt["reportDigest"] != expected_digest or receipt["date"] > review["asOf"]
            or review["basis"] != _basis(runs[:-1], rows, did)):
        raise HTTPException(409, "会话变化超出已确认的这份新增报告，请重新复盘。")
    inputs = ReviewInput.model_validate({k: review[k] for k in ReviewInput.model_fields})
    reviewed_change = {"previousReviewId": body.reviewId, "runId": acknowledged_run,
                       "reportDigest": expected_digest, "operatorNote": change.operatorNote}
    updated = _review_payload(conn, sid, inputs)
    # Restrict approval to the displayed run. Newly backfilled market marks or warnings require a full manual review.
    older = {k: ([item for item in value if item.get("runId") != acknowledged_run] if isinstance(value, list) else value)
             for k, value in updated["evidence"].items() if k not in ("knownAt", "coverage")}
    expected = {k: value for k, value in review["evidence"].items() if k not in ("knownAt", "coverage")}
    if "trades" in expected:
        # A saved review predating amendments contains only original fills.
        expected["trades"] = [{"revision": 1, "correctedAt": None, "correctionReason": None, **trade}
                              for trade in expected["trades"]]
    if older != expected or updated["metrics"] != review["metrics"]:
        raise HTTPException(409, "原复盘的证据或成交指标也已变化，请另行记录人工复盘。")
    updated["reviewedChange"] = reviewed_change
    with conn.begin_nested():
        revised = _save(conn, sid, "review", str(uuid4()), fingerprint, updated, updated["evidence"]["knownAt"])
        return _finish_close(conn, sid, CloseInput(reviewId=revised["id"], reason=body.reason), key, fingerprint)


def read_cycle(conn, sid):
    session = _session(conn, sid)
    archive = conn.scalar(select(session_archives.c.archived_at).where(session_archives.c.session_id == sid))
    decisions, reviews = _history(conn, sid, "decision"), _history(conn, sid, "review")
    closed = _last(conn, sid, "close")
    if closed:
        evidence, metrics = reviews[-1]["evidence"], reviews[-1]["metrics"]
        state = "closed"
    else:
        now = datetime.now(timezone.utc)
        day = now.astimezone(SHANGHAI).date().isoformat()
        runs, rows = _runs(conn, sid), _ledger(conn, session)
        evidence = _evidence(conn, session, runs, rows, day, now)
        metrics = _metrics(conn, session, rows, day, now)
        state = "reviewed" if reviews and reviews[-1]["basis"] == _basis(runs, rows, decisions[-1]["id"]) else "open"
    return {"sessionId": sid, "state": state, "archivedAt": archive, "closedAt": closed and closed["closedAt"],
            "closeReason": closed and closed["reason"], "decisions": decisions, "reviews": reviews,
            "runs": evidence["runs"], "metrics": metrics, "evidence": evidence}


def _operator(request: Request, action: str = Header(alias="X-Research-Decision")):
    if action != "user" or request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(403, "请在复盘页面确认此操作。")


Key = Annotated[str, Header(alias="Idempotency-Key", min_length=1, max_length=160)]


@router.get("")
def cycle_get(sid: str, request: Request):
    with request.app.state.store.db.connect() as conn:
        return read_cycle(conn, sid)


@router.post("/decisions", dependencies=[Depends(_operator)])
def decision_post(sid: str, body: DecisionInput, key: Key, request: Request):
    with request.app.state.store._write() as conn:
        return save_decision(conn, sid, body, key)


@router.post("/reviews", dependencies=[Depends(_operator)])
def review_post(sid: str, body: ReviewInput, key: Key, request: Request):
    with request.app.state.store._write() as conn:
        return save_review(conn, sid, body, key)


@router.post("/close", dependencies=[Depends(_operator)])
def close_post(sid: str, body: CloseInput, key: Key, request: Request):
    with request.app.state.store._write() as conn:
        return close_cycle(conn, sid, body, key)
