"""Read-only portfolio projections at the trusted research Run's information boundary."""
from datetime import date, datetime

from fastapi import APIRouter, HTTPException, Request
from sqlalchemy import func, select

from .market_collection import SHANGHAI
from .portfolio import fills, ledger_query, portfolio, public_fill
from . import portfolio_sessions
from .portfolio_corrections import version_row
from .portfolio_ledger import corrections, original_query, partition_ledger
from .research_search import original_run_boundary
from .session_archive import Offset, PageSize, visible_runs

router = APIRouter(prefix="/api/research/sessions/{session_id}/archive/{anchor_id}")


def knowledge_boundary(store, session_id, anchor_id, day):
    with store.db.connect() as conn:
        visible_runs(store, conn, session_id, anchor_id, day.isoformat())
        root, known = original_run_boundary(conn, store, session_id, anchor_id)
    return root["input"]["mode"], root["input"]["symbol"], known


def pick(record, names):
    return {name: record[name] for name in names if name in record}


def scoped_position(scope, position):
    fields = ("symbol", "strategy", "quantity", "cost", "averageCost", "sellableQuantity",
              "realized", "unrealized", "value", "weightPct", "dividendCash")
    item = {"scope": scope, **pick(position, fields)}
    if mark := position.get("mark"):
        item["mark"] = pick(mark, ("price", "date", "source", "staleDays"))
    return item


def archive_trade(row, status, available_at):
    trade = public_fill(row)
    fields = ("id", "symbol", "strategy", "actualAt", "date", "time", "side",
              "quantity", "price", "fees", "revision", "correctedAt", "correctionReason")
    recorded = portfolio_sessions.entry_instant(trade["recordedAt"])
    return {"scope": "session", "status": status, "versionKnownAt": available_at,
            "recordedAt": recorded, **pick(trade, fields)}


def trade_versions(conn, session_id, symbol, trade_id, as_of, known, offset, limit):
    missing = HTTPException(404, "本轮会话在该观察时点没有这笔可查成交。")
    original = conn.execute(original_query().where(fills.c.id == trade_id, fills.c.symbol == symbol,
        portfolio_sessions.trade_links.c.session_id == session_id)).mappings().first()
    if not original:
        raise missing
    visible = (corrections.c.trade == trade_id) & (
        corrections.c.recorded_at <= known.isoformat(timespec="microseconds").replace("+00:00", "Z"))
    latest, first_change = conn.execute(select(func.max(corrections.c.revision),
        func.min(corrections.c.recorded_at)).where(visible)).one()
    latest = latest or 1
    first_known = portfolio_sessions.entry_instant(original["recorded_at"]) or portfolio_sessions.entry_instant(first_change)
    local = known.astimezone(SHANGHAI)
    day = local.date().isoformat()
    show_original = bool(first_known and first_known <= known and original["date"] <= as_of.isoformat()
        and datetime.fromisoformat(f'{original["date"]}T{original["time"]}+08:00') <= known)
    versions = select(corrections).where(visible, corrections.c.date <= as_of.isoformat(),
        (corrections.c.date < day) | ((corrections.c.date == day) & (corrections.c.time <= local.strftime("%H:%M:%S"))))
    if not show_original and conn.execute(versions.limit(1)).first() is None:
        raise missing
    items = []
    if show_original and offset == 0:
        items.append(archive_trade(original, "active" if latest == 1 else "superseded", first_known))
    page = versions.order_by(corrections.c.revision).offset(max(0, offset - int(show_original))).limit(limit + 1 - len(items))
    for change in conn.execute(page).mappings():
        status = "voided" if change["voided"] else "active" if change["revision"] == latest else "superseded"
        items.append(archive_trade(version_row(original, change), status, change["recorded_at"]))
    return items


@router.get("/trades", name="session_archive_trades")
def read_trades(request: Request, session_id: str, anchor_id: str, asOf: date, offset: Offset = 0,
                limit: PageSize = 5, tradeId: str | None = None, includeVoided: bool = False):
    store = request.app.state.store
    mode, symbol, known = knowledge_boundary(store, session_id, anchor_id, asOf)
    voided_count = None
    with store.db.connect() as conn:
        if tradeId is not None:
            items = trade_versions(conn, session_id, symbol, tradeId, asOf, known, offset, limit)
        else:
            query = ledger_query(mode, known, through=asOf.isoformat(), include_voids=True).where(
                fills.c.symbol == symbol, portfolio_sessions.trade_links.c.session_id == session_id)
            active, _, voids = partition_ledger(conn, query, known)
            voided_count = len(voids)
            rows = sorted(active + (voids if includeVoided else []), key=lambda r: (r["date"], r["time"], r["seq"]))
            items = [archive_trade(r, "voided" if r["voided"] else "active", r["corrected_at"] or r["recorded_at"])
                     for r in rows[offset:offset + limit + 1]]
    return {"sessionId": session_id, "symbol": symbol, "asOf": asOf, "knownAt": known, "scope": "session",
            "tradeId": tradeId, "voidedCount": voided_count, "items": items[:limit],
            "nextOffset": offset + limit if len(items) > limit else None}


@router.get("/positions", name="session_archive_positions")
@router.get("/account-assets", name="session_archive_account_assets")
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
                                                          "unknownRecordedAtCount", "dividendCash")),
                  **pick(view["totals"], ("cost", "value", "realized", "unrealized", "fees", "pnl"))}]
    elif resource == "monitor_status":
        scope = "stock"
        state = portfolio_sessions.monitor_at(store, mode, symbol, asOf, known)
        items = [{"scope": scope, **pick(state, ("enabled", "required", "quantity", "status",
                                                "executionStatus", "unknownRecordedAtCount"))}]
    else:
        view = portfolio_sessions.session_trades(store, session_id, asOf, known_at=known)
        scope = "stock"
        valuation = portfolio(store, mode, asOf, known_at=known)
        items = [{"scope": "session-stock", "symbol": symbol, "quantity": view["sessionQuantity"]}]
        for key, label in (("positions", "account-stock"), ("strategyPositions", "account-strategy")):
            items.extend(scoped_position(label, p) for p in valuation[key] if p["symbol"] == symbol)
    return {"sessionId": session_id, "symbol": symbol, "asOf": asOf, "knownAt": known,
            "scope": scope, "items": items[offset:offset + limit],
            "nextOffset": offset + limit if len(items) > offset + limit else None}
