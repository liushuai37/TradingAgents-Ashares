"""Read-only portfolio projections at the trusted research Run's information boundary."""
from datetime import date, datetime, timezone

from fastapi import APIRouter, HTTPException, Request
from sqlalchemy import select

from .portfolio import portfolio
from . import portfolio_sessions
from .session_archive import Offset, PageSize, visible_runs
from .store import tasks

router = APIRouter(prefix="/api/research/sessions/{session_id}/archive/{anchor_id}")


def knowledge_boundary(store, session_id, anchor_id, day):
    with store.db.connect() as conn:
        anchor, _ = visible_runs(store, conn, session_id, anchor_id, day.isoformat())
        original_id = anchor["rootId"] if anchor["retryOf"] else anchor_id
        # The historical task summary may fall back to a later event for display.
        # Portfolio reads require the actual submission time of the original Run.
        stamp = conn.scalar(select(tasks.c.created_at).where(tasks.c.id == original_id))
    try:
        known = datetime.fromisoformat(stamp) if stamp else None
    except ValueError:
        known = None
    if known is None or known.tzinfo is None:
        raise HTTPException(409, "原始研究轮次缺少可核实的提交时间。")
    return anchor["input"]["mode"], anchor["input"]["symbol"], known.astimezone(timezone.utc)


def pick(record, names):
    return {name: record[name] for name in names if name in record}


def scoped_position(scope, position):
    fields = ("symbol", "strategy", "quantity", "cost", "averageCost", "sellableQuantity",
              "realized", "unrealized", "value", "weightPct")
    item = {"scope": scope, **pick(position, fields)}
    if mark := position.get("mark"):
        item["mark"] = pick(mark, ("price", "date", "source", "staleDays"))
    return item


@router.get("/positions", name="session_archive_positions")
@router.get("/account-assets", name="session_archive_account_assets")
@router.get("/trades", name="session_archive_trades")
@router.get("/monitor-status", name="session_archive_monitor_status")
def read_portfolio_archive(request: Request, session_id: str, anchor_id: str, asOf: date,
                           offset: Offset = 0, limit: PageSize = 5):
    resource = request.scope["route"].name.removeprefix("session_archive_")
    store = request.app.state.store
    mode, symbol, known = knowledge_boundary(store, session_id, anchor_id, asOf)
    if resource == "account_assets":
        view = portfolio(store, mode, asOf, known_at=known)
        scope = "account"
        items = [{"scope": scope, **pick(view["account"], ("currency", "openingKnown", "cash", "netFunding", "totalAssets",
                                                          "unknownRecordedAtCount")),
                  **pick(view["totals"], ("cost", "value", "realized", "unrealized", "fees", "pnl"))}]
    elif resource == "monitor_status":
        scope = "stock"
        state = portfolio_sessions.monitor_at(store, mode, symbol, asOf, known)
        items = [{"scope": scope, **pick(state, ("enabled", "required", "quantity", "status",
                                                "executionStatus", "unknownRecordedAtCount"))}]
    else:
        view = portfolio_sessions.session_trades(store, session_id, asOf, known_at=known)
        if resource == "trades":
            scope = "session"
            fields = ("id", "symbol", "strategy", "actualAt", "recordedAt", "date", "time", "side", "quantity", "price", "fees")
            items = [{"scope": scope, **pick(trade, fields)} for trade in view["trades"]]
        else:
            scope = "stock"
            valuation = portfolio(store, mode, asOf, known_at=known)
            items = [{"scope": "session-stock", "symbol": symbol, "quantity": view["sessionQuantity"]}]
            for key, label in (("positions", "account-stock"), ("strategyPositions", "account-strategy")):
                items.extend(scoped_position(label, p) for p in valuation[key] if p["symbol"] == symbol)
    return {"sessionId": session_id, "symbol": symbol, "asOf": asOf, "knownAt": known,
            "scope": scope, "items": items[offset:offset + limit],
            "nextOffset": offset + limit if len(items) > offset + limit else None}
