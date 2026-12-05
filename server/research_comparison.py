"""Operator comparison of two recorded research judgments at a common knowledge cutoff."""
from datetime import datetime, timezone
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Request
from sqlalchemy import select

from .research_search import SearchInput, search_history
from .research_sessions import report_excerpt
from .store import tasks


router = APIRouter(prefix="/api/research/history")
RunId = Annotated[str, Query(min_length=1, max_length=36)]
EXCERPT_CHARS = 4000


def _report_summary(report):
    if not isinstance(report, dict):
        return None
    excerpt = report_excerpt(report, limit=EXCERPT_CHARS + 1)
    sources = report.get("sources")
    return {"title": report.get("title"), "excerpt": excerpt[:EXCERPT_CHARS],
            "truncated": len(excerpt) > EXCERPT_CHARS,
            "sources": [s for s in sources if isinstance(s, str)] if isinstance(sources, list) else []}


@router.get("/compare")
def compare(request: Request, left: RunId, right: RunId, knownAt: datetime | None = None):
    if left == right:
        raise HTTPException(422, "请选择两轮不同的研究。")
    now = datetime.now(timezone.utc)
    boundary = knownAt or now
    if boundary.utcoffset() is None or boundary > now:
        raise HTTPException(422, "请选择已经到达的带时区知识时间。")
    items = []
    with request.app.state.store.db.connect() as conn:
        for run in (left, right):
            page = search_history(conn, SearchInput(runId=run, limit=1), known_at=boundary)
            if not page["items"]:
                raise HTTPException(404, "所选研究在此知识时点尚不可查。")
            item = page["items"][0]
            report = None
            if item["reportAvailable"]:
                report = _report_summary(conn.scalar(select(tasks.c.report).where(tasks.c.id == run)))
            items.append({**item, "report": report})
    return {"knownAt": boundary, "left": items[0], "right": items[1]}
