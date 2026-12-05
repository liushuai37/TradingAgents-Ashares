"""Completed report citations backed by the exact Turtle observation consumed by that run."""

from hashlib import sha256

from fastapi import HTTPException
from sqlalchemy import JSON, and_, func, literal, or_, select, true, type_coerce

from .framework_instances import bindings, canonical, decode_observation, observations
from .research_search import SearchInput, Visibility, _stamp, visible_runs
from .store import events, extension_evidence, tasks


def sources(
    conn, mode, symbol, instance, day, at, *, sid=None, rid=None, evidence=None, offset=0, limit=20
):
    if not sid and not rid:
        return {"items": [], "nextOffset": None}
    vis = Visibility(conn, at, day)
    runs = visible_runs(SearchInput(mode=mode, symbol=symbol, sessionId=sid, runId=rid), vis)
    ex = extension_evidence
    terminal = events.alias("completed_report")
    ev = events.c.envelope["event"]
    end = terminal.c.envelope["event"]
    array = vis.array(ex.c.snapshot["payload"]["frameworks"], "consumed_framework")
    citations = vis.array(end["sources"], "report_citation")
    fw = type_coerce(array.c.value, JSON)
    cite = type_coerce(citations.c.value, JSON)
    # The final report displays numbered source lines; the terminal event maps each number to an evidence ID.
    lines = vis.array(tasks.c.report["sources"], "report_source", text=True)
    header = bindings.c.header
    eid = ex.c.snapshot["evidence"].as_string()
    tool = "read_framework_snapshots"
    prefix = literal("[") + cite["n"].as_string() + literal("] " + tool)
    table = (
        runs.join(tasks, tasks.c.id == runs.c.rid)
        .join(bindings, bindings.c.task == runs.c.rid)
        .join(ex, ex.c.task == runs.c.rid)
        .join(events, and_(events.c.task == runs.c.rid, events.c.seq == ex.c.seq))
        .join(terminal, and_(terminal.c.task == runs.c.rid, terminal.c.seq > ex.c.seq))
        .join(array, true())
        .join(citations, true())
        .join(lines, true())
    )
    query = (
        select(
            runs.c.rid,
            runs.c.sid,
            runs.c.day,
            runs.c.report_at,
            eid.label("eid"),
            bindings.c.observation,
            *(
                header[key].as_string().label(key)
                for key in ("stateId", "asOf", "dataVersion", "ruleVersion")
            ),
        )
        .select_from(table)
        .where(
            runs.c.report.is_(True),
            bindings.c.instance == instance,
            ev["type"].as_string() == "tool.completed",
            ev["evidence"].as_string() == eid,
            ex.c.snapshot["tool"].as_string() == tool,
            vis.by(events.c.envelope["ts"].as_string()),
            end["type"].as_string() == "turn.completed",
            func.length(func.trim(end["answer"].as_string())) > 0,
            vis.by(terminal.c.envelope["ts"].as_string()),
            cite["tool"].as_string() == tool,
            cite["id"].as_string() == eid,
            func.substr(lines.c.value, 1, func.length(prefix)) == prefix,
            func.substr(lines.c.value, func.length(prefix) + 1, 1).in_(("", " ")),
            header["symbol"].as_string() == symbol,
            header["frameworkId"].as_string() == "turtle",
            header["samplingPeriod"].as_string() == "1d",
            header["asOf"].as_string() <= runs.c.day,
            fw["instanceId"].as_string() == instance,
            fw["observationId"].as_string() == bindings.c.observation,
            fw["summary"]["tradeDate"].as_string() == header["asOf"].as_string(),
            fw["summary"]["status"].as_string() == header["summary"]["status"].as_string(),
            *(
                fw["summary"][key]
                .as_float()
                .is_not_distinct_from(header["summary"][key].as_float())
                for key in ("rawClose", "adjustedClose", "exitLow", "stopPrice", "units")
            ),
            *(
                fw[k].as_string() == header[k].as_string()
                for k in (
                    "symbol",
                    "asOf",
                    "frameworkId",
                    "samplingPeriod",
                    "stateId",
                    "ruleVersion",
                    "dataVersion",
                )
            ),
        )
    )
    for key in ("sourceRetrievedAt", "consumedAt", "availableAt"):
        stamp = header[key].as_string()
        query = query.where(or_(stamp.is_(None), vis.by(stamp)))
    if evidence is not None:
        query = query.where(eid == evidence)
    rows = (
        conn.execute(
            query.distinct()
            .order_by(runs.c.report_at.desc(), runs.c.rid, eid)
            .offset(offset)
            .limit(limit + 1)
        )
        .mappings()
        .all()
    )
    reports = {
        k: sha256(canonical(v)).hexdigest()
        for k, v in conn.execute(
            select(tasks.c.id, tasks.c.report).where(
                tasks.c.id.in_({r["rid"] for r in rows[:limit]})
            )
        )
    }
    items = [
        {
            "sessionId": r["sid"],
            "runId": r["rid"],
            "evidenceId": r["eid"],
            "instanceId": instance,
            "frameworkId": "turtle",
            "stateId": r["stateId"],
            "symbol": symbol,
            "mode": mode,
            "asOf": r["asOf"],
            "runDate": r["day"],
            "reportedAt": _stamp(r["report_at"]),
            "dataVersion": r["dataVersion"],
            "ruleVersion": r["ruleVersion"],
            "observationId": r["observation"],
            "reportDigest": reports[r["rid"]],
            "reportUrl": "#task=" + r["rid"] + "&view=report",
        }
        for r in rows[:limit]
    ]
    return {"items": items, "nextOffset": offset + limit if len(rows) > limit else None}


def verified_source(conn, mode, symbol, body, day, at, *, sid=None):
    if not body.sourceRunId:
        if body.sourceEvidenceId:
            raise HTTPException(422, "请同时选择证据所属的报告。")
        return None
    if not body.instanceId or not body.condition:
        raise HTTPException(422, "清除条件无需报告依据。")
    matched = sources(
        conn,
        mode,
        symbol,
        body.instanceId,
        day,
        at,
        sid=sid,
        rid=str(body.sourceRunId),
        evidence=body.sourceEvidenceId,
        limit=2,
    )["items"]
    if len(matched) != 1:
        raise HTTPException(409, "请指定已完成报告实际引用且在当前范围可核验的框架证据。")
    source = matched[0]
    row = conn.execute(
        select(observations).where(observations.c.id == source["observationId"])
    ).first()
    if not row:
        raise HTTPException(409, "该报告引用的框架原始观察缺失。")
    observed = decode_observation(row)
    if any(
        observed.get(k) != source[k]
        for k in ("symbol", "frameworkId", "stateId", "dataVersion", "ruleVersion", "asOf")
    ):
        raise HTTPException(409, "留存观察与报告来源不符。")
    return source
