"""Search the evidence retained by research runs at a bounded knowledge time."""
from datetime import date, datetime, timezone
import json
from typing import Annotated, Literal

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import (JSON, DateTime, String, and_, case, cast, func, literal, or_, select, true,
                        type_coerce, union_all)

from . import automatic_research, framework_instances, research_cycles, research_materials
from .market_collection import SHANGHAI
from .research_sessions import report_excerpt
from .store import events, extension_evidence, run_checkpoints, session_runs, task_states, tasks

router = APIRouter(prefix="/api/research")
Identifier = Annotated[str, Field(min_length=1, max_length=128)]
Signal = Literal["B1", "B2", "B3", "S1", "S2", "S3", "turtleEntry", "turtleAdd", "turtleExit", "dragonListing",
                 "sectorTopEntry", "sectorTopExit"]
Outcome = Literal["profit", "loss", "flat", "abstained"]
Lease = Annotated[str, Header(alias="X-Research-Run-Lease", min_length=1, max_length=160)]
TURTLE_SIGNALS = ("turtleEntry", "turtleAdd", "turtleExit")
CHAN_SIGNALS = ("B1", "B2", "B3", "S1", "S2", "S3")


class SearchInput(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, populate_by_name=True, str_strip_whitespace=True)
    runId: Identifier | None = None
    sessionId: Identifier | None = None
    symbol: str | None = Field(None, pattern=r"^(?:T?[0-9]{6}[.](?:SH|SZ|BJ)|A股市场)$")
    mode: Literal["offline", "tushare"] | None = None
    start: date | None = Field(None, alias="from")
    to: date | None = None
    frameworkId: Identifier | None = None
    ruleVersion: Identifier | None = None
    materialId: Identifier | None = None
    materialVersion: str | None = Field(None, pattern="^[0-9a-f]{64}$")
    signalKind: Signal | None = None
    outcome: Outcome | None = None
    minReturnPct: float | None = None
    maxReturnPct: float | None = None
    knownAt: AwareDatetime | None = None
    offset: int = Field(0, ge=0, le=1000000)
    limit: int = Field(20, ge=1, le=50)

    @field_validator("symbol", mode="before")
    @classmethod
    def uppercase(cls, value):
        return value.strip().upper() if isinstance(value, str) else value

    @model_validator(mode="after")
    def ranges(self):
        if self.start and self.to and self.start > self.to:
            raise ValueError("起始日须早于或等于截止日。")
        if self.minReturnPct is not None and self.maxReturnPct is not None and self.minReturnPct > self.maxReturnPct:
            raise ValueError("实际收益率下限不能高于上限。")
        return self


class SourceRead(BaseModel):
    model_config = ConfigDict(extra="forbid")
    runId: Identifier
    offset: int = Field(0, ge=0, le=1000000)
    limit: int = Field(10, ge=1, le=20)


def _utc(value):
    if not isinstance(value, (str, datetime)):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00")) if isinstance(value, str) else value
        if parsed.tzinfo:
            return parsed.astimezone(timezone.utc)
    except (ValueError, OverflowError):
        pass
    return None


def _stamp(value):
    parsed = _utc(value)
    return parsed.isoformat(timespec="microseconds") if parsed else None


class Visibility:
    def __init__(self, conn, instant, day=None):
        self.pg = conn.dialect.name == "postgresql"
        self.instant = _stamp(instant)
        self.bound = instant if self.pg else self.instant
        self.day = min(instant.astimezone(SHANGHAI).date(), day or date.max).isoformat()
        if not self.pg:
            conn.connection.driver_connection.create_function("research_utc", 1, _stamp, deterministic=True)

    def timestamp(self, column):
        """Keep microseconds and explicit time zones in both storage dialects."""
        if not self.pg:
            return func.research_utc(column)
        qualified = column.op("~")(r"[T ][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$")
        return case((and_(qualified, func.pg_input_is_valid(column, "timestamp with time zone")),
                     cast(column, DateTime(timezone=True))))

    def by(self, column):
        return self.timestamp(column) <= self.bound

    def array(self, value, name, *, text=False):
        if self.pg:
            items = case((func.json_typeof(value) == "array", value), else_=literal([], JSON))
            expand = func.json_array_elements_text if text else func.json_array_elements
            return expand(items).table_valued("value").alias(name)
        items = case((func.json_type(value) == "array", value), else_=literal("[]"))
        return func.json_each(items).table_valued("value").alias(name)


def visible_runs(filters, vis, exclude=None):
    d = tasks.c.input
    day, symbol, mode = d["date"].as_string(), d["symbol"].as_string(), d["mode"].as_string()
    present = and_(tasks.c.status == "succeeded", or_(tasks.c.report["title"].as_string().is_not(None),
                   tasks.c.report["text"].as_string().is_not(None), tasks.c.report["parts"][0].as_string().is_not(None)))
    q = select(tasks.c.id.label("rid"), session_runs.c.session_id.label("sid"), session_runs.c.number,
               tasks.c.created_at, day.label("day"), symbol.label("symbol"), mode.label("mode"),
               d["question"].as_string().label("question"), d["automaticEventId"].as_string().label("trigger"),
               func.coalesce(tasks.c.root_id, tasks.c.id).label("root"), present.label("has_document")
               ).select_from(tasks.join(session_runs, session_runs.c.task == tasks.c.id))
    q = q.where(day <= vis.day, day >= "0001-01-01", mode.in_(("offline","tushare")), symbol.is_not(None))
    for column, expected in ((tasks.c.id, filters.runId), (session_runs.c.session_id, filters.sessionId),
                             (symbol, filters.symbol), (mode, filters.mode)):
        if expected is not None:
            q = q.where(column == expected)
    if filters.start:
        q = q.where(day >= filters.start.isoformat())
    if filters.to:
        q = q.where(day <= filters.to.isoformat())
    if exclude:
        q = q.where(func.coalesce(tasks.c.root_id, tasks.c.id) != exclude)
    candidates = q.cte("selected_run_headers")
    state_at = vis.timestamp(task_states.c.recorded_at)
    succeeded = task_states.c.status == "succeeded"
    state = select(task_states.c.task, func.min(state_at).label("observed"),
                   func.min(case((and_(succeeded, task_states.c.origin == "transition"), state_at))).label("transition"),
                   func.min(case((and_(succeeded, task_states.c.origin == "baseline"), state_at))).label("baseline")
             ).select_from(task_states.join(candidates, candidates.c.rid == task_states.c.task)
             ).group_by(task_states.c.task).cte("search_state_receipts")
    ev, event_at = events.c.envelope["event"], vis.timestamp(events.c.envelope["ts"].as_string())
    completed = and_(ev["type"].as_string() == "turn.completed",func.length(func.trim(ev["answer"].as_string())) > 0)
    journal = select(events.c.task, func.min(event_at).label("observed"), func.max(case((
                     completed, event_at))).label("terminal")
              ).select_from(events.join(candidates,candidates.c.rid == events.c.task)
              ).group_by(events.c.task).cte("search_journal_receipts")
    cpt = vis.timestamp(run_checkpoints.c.created_at)
    table = candidates.outerjoin(run_checkpoints,run_checkpoints.c.task == candidates.c.rid).outerjoin(
        state,state.c.task == candidates.c.rid).outerjoin(journal,journal.c.task == candidates.c.rid)
    # min() in SQLite propagates NULL when used with several arguments. Compare explicitly.
    first = case((state.c.observed.is_(None),journal.c.observed),(journal.c.observed.is_(None),state.c.observed),
                 (state.c.observed < journal.c.observed,state.c.observed),else_=journal.c.observed)
    first_known = func.coalesce(vis.timestamp(candidates.c.created_at), first, cpt)
    report_at = func.coalesce(cpt, state.c.transition, journal.c.terminal, state.c.baseline)
    basis = case((cpt.is_not(None),"checkpoint"),(state.c.transition.is_not(None),"transition"),
                 (journal.c.terminal.is_not(None),"terminal"),(state.c.baseline.is_not(None),"baseline"))
    receipts = select(candidates,first_known.label("first_known"), report_at.label("report_at"),
                      basis.label("time_basis")).select_from(table).cte("run_receipts")
    first, published = receipts.c.first_known, receipts.c.report_at
    return select(receipts,and_(receipts.c.has_document,published <= vis.bound).label("report")
                  ).where(first <= vis.bound).cte("eligible_runs")


def _facets(runs, vis):
    """Each facet row is one immutable source or a signal within precisely that source."""
    fr, ex, auto = framework_instances.bindings, extension_evidence, automatic_research.signals
    h, r = fr.c.header, runs.c
    header = select(r.rid, r.trigger, fr.c.instance, fr.c.observation, h["frameworkId"].as_string().label("framework"),
                    h["ruleVersion"].as_string().label("rule"), func.coalesce(
                        h["morphologyVersion"].as_string(), h["summary"]["methodVersion"].as_string()).label("alt"),
                    h["asOf"].as_string().label("day"), h["dataVersion"].as_string().label("data"),
                    h["summary"]["events"].label("turtle_events"),
                    h["summary"]["lastListedDay"].as_string().label("listing_day"),
                    h["summary"]["coverage"].as_string().label("disclosure_coverage")).select_from(
                        runs.join(fr, fr.c.task == r.rid)).where(h["symbol"].as_string() == r.symbol,
                        h["asOf"].as_string() <= r.day, h["ruleVersion"].as_string().is_not(None),
                        h["frameworkId"].as_string().is_not(None), h["dataVersion"].as_string().is_not(None))
    for field in ("sourceRetrievedAt", "availableAt", "consumedAt"):
        at = h[field].as_string()
        header = header.where(or_(at.is_(None), vis.by(at)))
    headers = header.cte("bound_observations")
    s, p = ex.c.snapshot, ex.c.snapshot["payload"]
    b = p["details"]["snapshot"]
    event_at = events.c.envelope["ts"].as_string()
    method_id = func.coalesce(p["method"].as_string(), p["methodId"].as_string())
    version = func.coalesce(p["version"].as_string(), p["methodVersion"].as_string())
    method_day = func.coalesce(p["asOf"].as_string(), p["cutoff"].as_string())
    methods = select(r.rid, method_id.label("framework"),
                     func.coalesce(b["rule_version"].as_string(), p["details"]["rule_version"].as_string(),
                                   version).label("rule"),
                     version.label("alt"), s["evidence"].as_string().label("evidence"),
                     b["signals"].label("points"), b["as_of"].as_string().label("cutoff")).select_from(
        runs.join(ex, ex.c.task == r.rid).join(events, and_(events.c.task == ex.c.task, events.c.seq == ex.c.seq))
    ).where(events.c.envelope["event"]["type"].as_string() == "tool.completed", vis.by(event_at),
            method_id.is_not(None), version.is_not(None), s["evidence"].as_string().is_not(None),
            p["symbol"].as_string() == r.symbol, method_day <= r.day,
            or_(b["as_of"].as_string().is_(None), vis.by(b["as_of"].as_string()))).cte("retained_methods")
    cols = ("rid", "type", "framework", "rule", "alt", "instance", "observation", "data", "day", "signal",
            "status", "evidence", "signalrule")

    def facet(table, rid, kind, framework, rule, **extra):
        values = dict(rid=rid, type=literal(kind), framework=framework, rule=rule, **extra)
        return select(*(values.get(k, literal(None, String)).label(k) for k in cols)).select_from(table)

    f, m = headers.c, methods.c
    fw = facet(headers, f.rid, "framework", f.framework, f.rule, alt=f.alt, instance=f.instance,
               observation=f.observation, data=f.data, day=f.day)
    method = facet(methods, m.rid, "method", m.framework, m.rule, alt=m.alt, evidence=m.evidence)
    listing = facet(headers, f.rid, "signal", f.framework, f.rule, instance=f.instance,
                    observation=f.observation, data=f.data, day=f.day, signal=literal("dragonListing"),
                    status=literal("confirmed"), evidence=f.observation).where(
                        f.framework == "dragon-tiger", f.disclosure_coverage == "listed", f.listing_day == f.day,
                        ~select(auto.c.id).where(auto.c.id == f.trigger,
                            auto.c.context["sourceObservationId"].as_string() == f.observation).exists())
    arr = vis.array(f.turtle_events, "turtle_event")
    item = type_coerce(arr.c.value, JSON)
    turtle = facet(headers.join(arr, true()), f.rid, "signal", f.framework, f.rule, alt=f.alt,
                   signal=item["kind"].as_string(), status=item["status"].as_string(),
                   evidence=item["id"].as_string()).where(f.framework == "turtle", item["date"].as_string() == f.day,
                        item["kind"].as_string().in_(TURTLE_SIGNALS), item["status"].as_string() == "confirmed",
                        item["id"].as_string().is_not(None))
    arr = vis.array(m.points, "chan_event")
    item = type_coerce(arr.c.value, JSON)
    revised = item["revision_available_at"].as_string()
    when = func.coalesce(revised, item["available_at"].as_string())
    chan = facet(methods.join(arr, true()), m.rid, "signal", m.framework, m.rule, alt=m.alt,
                 signal=item["kind"].as_string(), status=item["status"].as_string(), evidence=m.evidence,
                 signalrule=item["rule_version"].as_string()).where(m.framework == "chan-theory",
                        item["kind"].as_string().in_(CHAN_SIGNALS), item["status"].as_string().in_(("confirmed","candidate")),
                        vis.timestamp(when) <= vis.timestamp(m.cutoff), vis.by(m.cutoff))
    # The triggering instance may have been omitted from the optional research attachments.
    ctx = auto.c.context["signal"]
    ref = ctx["sourceRef"]
    triggered = facet(runs.join(auto, and_(auto.c.id == r.trigger, auto.c.run == r.root)),
                      r.rid, "signal", ref["frameworkId"].as_string(), ref["ruleVersion"].as_string(),
                      signal=ctx["kind"].as_string(), status=ctx["operation"].as_string(),
                      evidence=ctx["eventId"].as_string()).where(
        ctx["symbol"].as_string() == r.symbol,
        ctx["eventId"].as_string().is_not(None), ctx["operation"].as_string().in_(("confirmed","revised","withdrawn")),
        or_(and_(ref["frameworkId"].as_string() == "turtle", ctx["kind"].as_string().in_(TURTLE_SIGNALS)),
            and_(ref["frameworkId"].as_string() == "dragon-tiger", ctx["kind"].as_string() == "dragonListing"),
            and_(ref["frameworkId"].as_string() == "sector-rotation",
                 ctx["kind"].as_string().in_(("sectorTopEntry", "sectorTopExit")))),
        auto.c.day <= r.day, vis.by(auto.c.known), vis.by(auto.c.detected))
    return union_all(fw, method, turtle, chan, listing, triggered).cte("source_facets")


def _reviews(runs, vis):
    e = research_cycles.entries
    p = e.c.payload
    totals = p["metrics"]["totals"]
    reviewed = select(runs.c.rid, e.c.id, p["path"].as_string().label("path"),
                      p["asOf"].as_string().label("day"), p["recordedAt"].as_string().label("recorded"),
                      totals["realized"].as_float().label("realized"), totals["returnPct"].as_float().label("pct"),
                      totals["quantity"].as_integer().label("quantity"),
                      totals["buyAmount"].as_float().label("bought"),p["metrics"]["tradeIds"][0].as_string().label("trade_id"),
                      func.row_number().over(partition_by=runs.c.rid, order_by=e.c.seq.desc()).label("rank")
                 ).select_from(runs.join(e, and_(e.c.session_id == runs.c.sid,
                             p["decision"]["runId"].as_string() == runs.c.rid))).where(
        e.c.kind == "review", p["asOf"].as_string() <= vis.day, vis.by(p["recordedAt"].as_string())).cte("reviews_by_run")
    v = reviewed.c
    traded = and_(v.path == "traded", v.quantity == 0, v.realized.is_not(None), v.bought > 0, v.trade_id.is_not(None))
    kind = case((v.path == "abstained", "abstained"), (and_(traded, v.realized > 0), "profit"),
                (and_(traded, v.realized < 0), "loss"), (and_(traded, v.realized == 0), "flat"))
    return select(v.rid, v.id, v.day, v.recorded, kind.label("kind"), case((traded, v.pct)).label("pct")
                  ).where(v.rank == 1).cte("visible_review")


def _bound_materials(runs, vis):
    m = research_materials.bindings
    return select(m.c.task.label("rid"), m.c.material, m.c.version, m.c.ordinal).select_from(
        runs.join(m, m.c.task == runs.c.rid)).where(vis.by(m.c.updated)).cte("bound_materials")


def _search(conn, filters, vis, exclude=None):
    runs = visible_runs(filters, vis, exclude)
    facet = _facets(runs, vis)
    materials = _bound_materials(runs, vis)
    review = _reviews(runs, vis)
    q = select(runs, review.c.id.label("review_id"), review.c.day.label("review_day"),
               review.c.recorded, review.c.kind, review.c.pct).select_from(
                   runs.outerjoin(review, review.c.rid == runs.c.rid))
    if filters.frameworkId or filters.ruleVersion or filters.signalKind:
        source = select(1).select_from(facet).where(facet.c.rid == runs.c.rid)
        if filters.frameworkId:
            source = source.where(facet.c.framework == filters.frameworkId)
        if filters.ruleVersion:
            source = source.where(or_(*(column == filters.ruleVersion for column in
                                        (facet.c.rule, facet.c.alt, facet.c.signalrule))))
        if filters.signalKind:
            source = source.where(facet.c.signal == filters.signalKind)
        q = q.where(source.exists())
    if filters.materialId or filters.materialVersion:
        binding = select(1).select_from(materials).where(materials.c.rid == runs.c.rid)
        if filters.materialId:
            binding = binding.where(materials.c.material == filters.materialId)
        if filters.materialVersion:
            binding = binding.where(materials.c.version == filters.materialVersion)
        q = q.where(binding.exists())
    if filters.outcome:
        q = q.where(review.c.kind == filters.outcome)
    if filters.minReturnPct is not None:
        q = q.where(review.c.pct >= filters.minReturnPct)
    if filters.maxReturnPct is not None:
        q = q.where(review.c.pct <= filters.maxReturnPct)
    rows = conn.execute(q.order_by(runs.c.day.desc(), runs.c.first_known.desc(), runs.c.rid.desc())
                        .offset(filters.offset).limit(filters.limit + 1)).mappings().all()
    items = {}
    for row in rows[:filters.limit]:
        rid = row["rid"]
        href = "#task=" + rid + "&view="
        items[rid] = dict(runId=rid, sessionId=row["sid"], runNumber=row["number"], date=row["day"],
                          symbol=row["symbol"], mode=row["mode"], question=row["question"] or "", createdAt=_stamp(row["created_at"]),
                          firstKnownAt=_stamp(row["first_known"]), reportKnownAt=_stamp(row["report_at"]) if row["report"] else None,
                          reportTimeBasis=row["time_basis"] if row["report"] else None,
                          reportAvailable=bool(row["report"]), reportHref=href+"report" if row["report"] else None,
                          evidenceHref=href+"studio", frameworks=[], methods=[], signals=[], materials=[],
                          outcome=dict(reviewId=row["review_id"], asOf=row["review_day"], recordedAt=row["recorded"],
                                       kind=row["kind"], returnPct=row["pct"]) if row["kind"] else None)
    if items:
        # Apply the page's primary keys before expanding potentially long archived signal arrays.
        page = select(runs).where(runs.c.rid.in_(items)).cte("page_runs")
        visible = _facets(page, vis)
        for row in conn.execute(select(visible).distinct().order_by(visible.c.rid, visible.c.type,
                                visible.c.framework, visible.c.instance, visible.c.evidence, visible.c.signal,
                                visible.c.status, visible.c.rule)):
            item = items[row.rid]
            if row.type == "framework":
                item["frameworks"].append(dict(instanceId=row.instance, frameworkId=row.framework, ruleVersion=row.rule,
                    dataVersion=row.data, observationId=row.observation, asOf=row.day))
            elif row.type == "method":
                item["methods"].append(dict(methodId=row.framework, ruleVersion=row.rule, methodVersion=row.alt,
                                            evidence=row.evidence))
            else:
                item["signals"].append(dict(kind=row.signal, status=row.status, source=row.framework,
                                            evidence=row.evidence, ruleVersion=row.signalrule or row.rule))
        for row in conn.execute(select(materials).where(materials.c.rid.in_(items)).order_by(materials.c.ordinal)):
            items[row.rid]["materials"].append({"id":row.material, "version":row.version})
    return {"knownAt":vis.instant, "offset":filters.offset, "limit":filters.limit,
            "nextOffset":filters.offset+filters.limit if len(rows)>filters.limit else None, "items":list(items.values())}


def search_history(conn, filters: SearchInput, *, known_at=None):
    now = datetime.now(timezone.utc)
    instant = known_at or filters.knownAt or now
    if not _utc(instant) or instant > now:
        raise HTTPException(422, "知识时点须包含时区，且不能晚于当前时刻。")
    return _search(conn, filters, Visibility(conn, instant))


def original_run_boundary(conn, store, sid, rid):
    task = store._session_run(conn, sid, rid)
    root = store._session_run(conn, sid, task["rootId"]) if task.get("retryOf") else task
    data = root["input"]
    # Store summaries can infer a display date from the first event on legacy runs.
    # An execution event is not the original submission boundary.
    start = _utc(conn.scalar(select(tasks.c.created_at).where(tasks.c.id == root["id"])))
    if not start or not data.get("date") or not data.get("symbol") or not data.get("mode"):
        raise HTTPException(409, "原始研究轮缺少可核实的检索边界。")
    if ref := data.get("automaticEventId"):
        sig = automatic_research.signals
        triggered = _utc(conn.scalar(select(sig.c.known).where(sig.c.id == ref, sig.c.run == root["id"])))
        if not triggered:
            raise HTTPException(409, "自动触发的知识时间未记录。")
        start = min(start, triggered)
    return root, start


def _anchor(conn, store, sid, rid, lease, supplied):
    if conn.scalar(store._owner(conn, rid, lease)) != "running":
        raise HTTPException(403, "只接受当前正在运行的研究轮租约。")
    root, start = original_run_boundary(conn, store, sid, rid)
    data = root["input"]
    day = date.fromisoformat(data["date"])
    if ((supplied.symbol and supplied.symbol != data["symbol"]) or (supplied.mode and supplied.mode != data["mode"])
            or (supplied.to and supplied.to > day) or (supplied.knownAt and supplied.knownAt > start)):
        raise HTTPException(422, "检索条件超出当前研究轮的股票、账户、观察日或知识时间。")
    pinned = supplied.model_copy(update={"symbol":data["symbol"], "mode":data["mode"]})
    return pinned, Visibility(conn, supplied.knownAt or start, day), root["id"]


@router.post("/history/search")
def history_search(body: SearchInput, request: Request):
    with request.app.state.store.db.connect() as conn:
        return search_history(conn, body)


@router.post("/sessions/{sid}/runs/{rid}/history/search")
def agent_search(sid: str, rid: str, body: SearchInput, request: Request, lease: Lease):
    store = request.app.state.store
    with store.db.connect() as conn:
        filters, vis, root = _anchor(conn, store, sid, rid, lease, body)
        result = _search(conn, filters.model_copy(update={"limit":min(filters.limit, 5)}), vis, root)
        for item in result["items"]:
            fields = ("frameworks", "methods", "signals", "materials")
            item["facetCounts"] = {name:len(item[name]) for name in fields}
            for name in fields:
                item[name] = item[name][:8]
            item["question"] = (item["question"] or "")[:400]
        return result


def _source_page(conn, row, vis, page):
    from .store import comparison_evidence, dataset_tables, market_evidence, price_series
    rid = row["runId"]
    sources = []
    def add(ref, kind, label, excerpt):
        sources.append({"ref":ref, "kind":kind, "label":label, "excerpt":str(excerpt or "")[:512]})
    for item in row["frameworks"]:
        add(item["observationId"], "framework", item["frameworkId"],
            f'{item["asOf"]} · {item["ruleVersion"]} · {item["dataVersion"]}')
    for item in row["signals"]:
        add(item["evidence"], "signal", item["kind"], f'{item["source"]} · {item["status"]} · {item["ruleVersion"] or ""}')
    if item := row["outcome"]:
        pct = f' · 实际收益率 {item["returnPct"]}%' if item["returnPct"] is not None else ""
        add(item["reviewId"], "review", "人工复盘", f'{item["asOf"]} · {item["kind"]}{pct}')
    for item in row["materials"]:
        add(item["id"]+"@"+item["version"], "material", item["id"], item["version"])
    # Each additional reference must join its own completed, timestamped tool call in this run.
    if len(sources) < page.offset+page.limit+1:
        tool_event = events.c.envelope["event"]
        timeline = []
        for kind, table in (("price",price_series), ("dataset",dataset_tables), ("comparison",comparison_evidence),
                            ("extension",extension_evidence), ("market",market_evidence)):
            tool = literal({"price":"price_history","dataset":"tushare_dataset","comparison":"ashare_comparison",
                            "market":"ashare_market"}.get(kind))
            ref = table.c.evidence if kind == "market" else table.c.snapshot["evidence"].as_string()
            if kind == "extension":
                tool = table.c.snapshot["tool"].as_string()
            summary = (table.c.snapshot["summary"].as_string() if kind == "extension"
                       else tool_event["summary"].as_string())
            observed = tool_event["asOf"].as_string()
            capture = true()
            if kind in ("price","dataset","extension"):
                observed = func.coalesce(table.c.snapshot["asOf"].as_string(), observed)
                captured_at = table.c.snapshot["capturedAt"].as_string()
                capture = or_(captured_at.is_(None), vis.by(captured_at))
            timeline.append(select(table.c.seq.label("seq"), ref.label("ref"), literal(kind).label("kind"),
               tool.label("tool"), events.c.envelope["ts"].as_string().label("stamp"),
               func.substr(summary, 1, 512).label("summary")
            ).select_from(table.join(events, and_(events.c.task == table.c.task, events.c.seq == table.c.seq))).where(
                table.c.task == rid, ref.is_not(None), tool_event["type"].as_string() == "tool.completed",
                capture, or_(observed.is_(None),func.substr(observed,1,10) <= row["date"]),
                vis.by(events.c.envelope["ts"].as_string())))
        calls = union_all(*timeline).subquery()
        skip = max(0, page.offset-len(sources))
        for hit in conn.execute(select(calls).order_by(calls.c.seq, calls.c.kind, calls.c.ref)
                                .offset(skip).limit(page.limit+1)):
            add(hit.ref, hit.kind, hit.tool or hit.kind, hit.stamp + (" · " + hit.summary if hit.summary else ""))
        start = page.offset-skip
    else:
        start = page.offset
    visible = sources[start:start+page.limit]
    observations = {s["ref"]:s for s in visible if s["kind"] == "framework"}
    if observations:
        fr = framework_instances.bindings
        for digest, summary in conn.execute(select(fr.c.observation, fr.c.header["summary"]).where(
                fr.c.task == rid, fr.c.observation.in_(observations))):
            source = observations[digest]
            if isinstance(summary,dict):
                source["excerpt"] = (source["excerpt"] + " · " + json.dumps(summary,ensure_ascii=False,separators=(",",":")))[:512]
    reviews = {s["ref"]:s for s in visible if s["kind"] == "review"}
    if reviews:
        e = research_cycles.entries
        for ref, summary in conn.execute(select(e.c.id,func.substr(e.c.payload["summary"].as_string(),1,512)).where(
                e.c.session_id == row["sessionId"],e.c.id.in_(reviews))):
            if summary:
                reviews[ref]["excerpt"] = (reviews[ref]["excerpt"]+" · "+summary)[:512]
    # Load only the original, bound editions requested by this page.
    versions = [s["ref"].split("@", 1) for s in visible if s["kind"] == "material"]
    if versions:
        t = research_materials.texts
        words = {m+"@"+v:content for m,v,content in conn.execute(
            select(t.c.material,t.c.version,func.substr(t.c.content,1,512)).where(
                or_(*(and_(t.c.material == m,t.c.version == v) for m,v in versions))))}
        for item in visible:
            if item["kind"] == "material":
                item["excerpt"] = words.get(item["ref"], "")
    return visible, page.offset+page.limit if len(sources)>start+page.limit else None


@router.post("/sessions/{sid}/runs/{rid}/history/read")
def agent_read(sid: str, rid: str, body: SourceRead, request: Request, lease: Lease):
    store = request.app.state.store
    with store.db.connect() as conn:
        filters, vis, root = _anchor(conn, store, sid, rid, lease, SearchInput(runId=body.runId, limit=1))
        match = _search(conn, filters, vis, root)["items"]
        if not match:
            raise HTTPException(404, "此轮次不在当前研究可见的历史中。")
        row = match[0]
        report = conn.scalar(select(tasks.c.report).where(tasks.c.id == body.runId)) if row["reportAvailable"] else None
        sources, next_offset = _source_page(conn, row, vis, body)
        return {"runId":body.runId, "sessionId":row["sessionId"], "knownAt":vis.instant,
                "reportExcerpt":report_excerpt(report,1500) or None, "sources":sources, "nextOffset":next_offset}
