"""Immutable human validation of review suggestions against an independent historical sample."""
from datetime import datetime, timezone
import hashlib
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import JSON, Column, ForeignKey, Integer, String, Table, UniqueConstraint, insert, select

from . import framework_instances as frameworks
from .research_cycles import (Input, Key, Reference, ShortText, _framework_day, _latest_bar, _operator, entries,
                              run_receipt)
from .store import price_series, request_hash, research_sessions, schema, session_runs, tasks

router = APIRouter(prefix="/api/research/sessions/{sid}/cycle/reviews/{review_id}/improvements")
validations = Table("research_cycle_improvement_validations", schema,
    Column("id", String(36), primary_key=True), Column("session_id", ForeignKey(research_sessions.c.id), nullable=False),
    Column("review_id", ForeignKey(entries.c.id), nullable=False), Column("item_index", Integer, nullable=False),
    Column("request_key", String(160), nullable=False), Column("fingerprint", String(64), nullable=False),
    Column("verification_run", ForeignKey(tasks.c.id), nullable=False), Column("payload", JSON, nullable=False),
    UniqueConstraint("session_id", "request_key"), UniqueConstraint("review_id", "item_index"))


class ValidationInput(Input):
    outcome: Literal["accept", "reject"]
    reason: ShortText
    sampleSessionId: Reference
    sampleRunId: Reference


def _review(conn, sid, rid):
    record = conn.execute(select(entries.c.payload, research_sessions.c.symbol, research_sessions.c.mode)
        .join(research_sessions, research_sessions.c.id == entries.c.session_id)
        .where(entries.c.session_id == sid, entries.c.id == rid, entries.c.kind == "review")).first()
    if record is None:
        raise HTTPException(404, "此会话没有指定的复盘。")
    return record


def _candidates(sid, record):
    review = record.payload
    first_day = review["decision"]["researchAsOf"] or review["metrics"]["period"]["start"]
    research_day = tasks.c.input["date"].as_string()
    return (select(session_runs.c.session_id.label("sid"), tasks.c.id.label("rid"), research_day.label("day"))
        .select_from(research_sessions.join(session_runs).join(tasks, tasks.c.id == session_runs.c.task))
        .where(research_sessions.c.id != sid, research_sessions.c.symbol == record.symbol,
               research_sessions.c.mode == record.mode, tasks.c.input["symbol"].as_string() == record.symbol,
               tasks.c.input["mode"].as_string() == record.mode, tasks.c.status == "succeeded",
               research_day < first_day,
               select(price_series.c.task).where(price_series.c.task == tasks.c.id).exists() |
               select(frameworks.bindings.c.task).where(frameworks.bindings.c.task == tasks.c.id).exists())
        .order_by(research_day.desc(), tasks.c.id))


def _frozen_sample(conn, candidate, symbol):
    try:
        receipt = run_receipt(conn, candidate.sid, candidate.rid)
    except HTTPException as error:
        if error.status_code == 409:
            return None
        raise
    url = "/api/research/tasks/" + candidate.rid + "/evidence"
    proof = None
    for r in conn.execute(select(price_series.c.seq, price_series.c.snapshot)
                          .where(price_series.c.task == candidate.rid).order_by(price_series.c.seq)):
        sample = _latest_bar(r.snapshot, symbol, candidate.day)
        if sample:
            raw = frameworks.canonical(r.snapshot)
            proof = {"kind": "price", "seq": r.seq, "evidence": r.snapshot.get("evidence"), "source": r.snapshot["source"],
                     **sample, "digest": hashlib.sha256(raw).hexdigest()}
            break
    if proof is None:
        f = frameworks.bindings
        # Decode against the digest before offering the framework archive as independent evidence.
        query = select(frameworks.observations, f.c.instance).join(f, f.c.observation == frameworks.observations.c.id
                         ).where(f.c.task == candidate.rid).order_by(f.c.ordinal)
        for r in conn.execute(query):
            frozen = frameworks.decode_observation(r)
            day = _framework_day(frozen, symbol)
            if day and day <= candidate.day:
                url = f"/api/research/sessions/{candidate.sid}/runs/{candidate.rid}/frameworks/{r.instance}"
                proof = {"kind": "framework", "date": day, "digest": r.id, "instanceId": r.instance}
                break
    if proof:
        return {"sessionId": candidate.sid, "runId": candidate.rid, "date": candidate.day,
                "reportDigest": receipt["reportDigest"], "reportUrl": receipt["reportUrl"], "evidenceUrl": url,
                "evidence": proof, "createdAt": receipt["createdAt"]}
    return None


def list_improvements(conn, sid, review_id, offset=0, limit=20):
    record = _review(conn, sid, review_id)
    values = record.payload["suggestions"]
    saved = dict(conn.execute(select(validations.c.item_index, validations.c.payload)
                 .where(validations.c.review_id == review_id)).all())
    samples = []
    if values:
        for candidate in conn.execute(_candidates(sid, record)):
            sample = _frozen_sample(conn, candidate, record.symbol)
            if not sample:
                continue
            if offset > 0:
                offset -= 1
            else:
                samples.append(sample)
                if len(samples) > limit:
                    break
    return {"sessionId": sid, "reviewId": review_id, "suggestions": [
            {"index": i, "text": text, "decision": saved.get(i)} for i, text in enumerate(values)],
            "samples": samples[:limit], "hasMoreSamples": len(samples) > limit}


def validate_improvement(conn, sid, review_id, index, body, key):
    record = _review(conn, sid, review_id)
    if not 0 <= index < len(record.payload["suggestions"]):
        raise HTTPException(404, "未找到这条改进建议。")
    if not isinstance(key, str) or not key.strip() or len(key) > 160:
        raise HTTPException(422, "请提供有效的幂等键。")
    fingerprint = request_hash([review_id, index, body.model_dump()], None, sid)
    prior = conn.execute(select(validations.c.fingerprint, validations.c.payload).where(
        validations.c.session_id == sid, validations.c.request_key == key)).first()
    if prior:
        if prior.fingerprint != fingerprint:
            raise HTTPException(409, "该幂等键已用于另一项核验。")
        return prior.payload
    if conn.scalar(select(validations.c.id).where(validations.c.review_id == review_id, validations.c.item_index == index)):
        raise HTTPException(409, "这条建议已有人工核验记录。")
    candidate = conn.execute(_candidates(sid, record).where(session_runs.c.session_id == body.sampleSessionId,
                             tasks.c.id == body.sampleRunId)).first()
    sample = _frozen_sample(conn, candidate, record.symbol) if candidate else None
    if sample is None:
        raise HTTPException(422, "请引用另一个会话中研究日期更早、具有同股同来源冻结行情证据的样本。")
    result = {"id": str(uuid4()), "sessionId": sid, "reviewId": review_id, "index": index, "outcome": body.outcome,
              "reason": body.reason, "recordedAt": datetime.now(timezone.utc).isoformat(), "sample": sample}
    conn.execute(insert(validations).values(id=result["id"], session_id=sid, review_id=review_id, item_index=index,
                 request_key=key, fingerprint=fingerprint, verification_run=body.sampleRunId, payload=result))
    return result


@router.get("")
def get_improvements(sid: str, review_id: str, request: Request,
                     offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100)):
    with request.app.state.store.db.connect() as conn:
        return list_improvements(conn, sid, review_id, offset, limit)


@router.post("/{index}/decision", dependencies=[Depends(_operator)])
def record_validation(sid: str, review_id: str, index: int, body: ValidationInput, key: Key, request: Request):
    with request.app.state.store._write() as conn:
        return validate_improvement(conn, sid, review_id, index, body, key)
