"""Session ownership of actual fills and persistent monitoring obligations."""
from datetime import date, datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy import JSON, Boolean, Column, ForeignKey, Integer, String, Table, insert, select, update

from .store import research_sessions, schema, session_archives, session_runs

trade_links = Table(
    "research_trade_sessions", schema,
    Column("trade", String(36), ForeignKey("research_portfolio_fills.id"), primary_key=True),
    Column("session_id", String(36), ForeignKey("research_sessions.id"), nullable=False, index=True),
    Column("recorded_at", String(32)), Column("reason", String(32), nullable=False),
)
monitors = Table(
    "research_position_monitors", schema,
    Column("mode", String(8), primary_key=True), Column("symbol", String(12), primary_key=True),
    Column("enabled", Boolean, nullable=False),
)
monitor_changes = Table(
    "research_position_monitor_changes", schema,
    Column("seq", Integer, primary_key=True), Column("mode", String(8), nullable=False),
    Column("symbol", String(12), nullable=False), Column("enabled", Boolean, nullable=False),
    Column("recorded_at", String(32), nullable=False), Column("effective_date", String(10), nullable=False),
    Column("origin", String(16), nullable=False), Column("trade", String(36)),
)
monitor_samples = Table(
    "research_position_monitor_samples", schema,
    Column("mode", String(8), primary_key=True), Column("symbol", String(12), primary_key=True),
    Column("minute", String(16), primary_key=True), Column("day", String(10), nullable=False),
    Column("recorded_at", String(32), nullable=False), Column("sample", JSON, nullable=False),
)


def utc_stamp():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _change_monitor(conn, mode, symbol, enabled, origin, day, trade=None, *, recorded_at=None):
    condition = (monitors.c.mode == mode) & (monitors.c.symbol == symbol)
    previous = conn.scalar(select(monitors.c.enabled).where(condition))
    if previous == enabled:
        return
    if previous is None:
        conn.execute(insert(monitors).values(mode=mode, symbol=symbol, enabled=enabled))
    else:
        conn.execute(update(monitors).where(condition).values(enabled=enabled))
    conn.execute(insert(monitor_changes).values(mode=mode, symbol=symbol, enabled=enabled,
                 recorded_at=recorded_at or utc_stamp(), effective_date=day, origin=origin, trade=trade))


def balance(row):
    fill = row["payload"]
    return -fill["quantity"] if fill["side"] == "sell" else fill["quantity"]


def position_rows(conn, mode, *, symbols=None, through=None, known_at=None):
    """Effective share movements, including credited stock distributions, in brokerage order."""
    from .portfolio import fills, ledger_query
    from .portfolio_distributions import distribution_movements, merge_movements

    query = ledger_query(mode, known_at, through=through)
    if symbols is not None:
        if not symbols:
            return []
        query = query.where(fills.c.symbol.in_(symbols))
    trades = conn.execute(query).mappings().all()
    credits = distribution_movements(conn, mode, symbols=symbols, through=through, known_at=known_at)
    return merge_movements(trades, credits)


def _cycle(rows, trade, strategy):
    """A strategy may be closed and reopened in an unrelated conversation."""
    quantity = 0
    current = []
    for row in rows:
        if row["payload"].get("strategy", "未分配") != strategy:
            continue
        current.append(row)
        quantity += balance(row)
        if quantity == 0:
            if any(item["id"] == trade for item in current):
                return current
            current = []
    return current


def link_fill(conn, store, fill, rows, *, migration=False):
    data = fill["payload"]
    mode, symbol = fill["mode"], fill["symbol"]
    strategy = data.get("strategy", "未分配")
    owners = {r["session_id"] for r in _cycle(rows, fill["id"], strategy) if r["session_id"]}
    explicit = None if migration else data.get("sessionId")
    if len(owners) > 1 or (owners and explicit and explicit not in owners):
        raise HTTPException(409, "此笔成交与已有持仓的会话归属冲突，请核对策略和成交时间。")
    session_id = next(iter(owners), None) or explicit
    reason = "position" if owners else "explicit"
    if not session_id and fill["task"]:
        session_id = conn.scalar(select(session_runs.c.session_id).where(session_runs.c.task == fill["task"]))
        if not session_id and not migration:
            store._backfill_sessions(conn)
            session_id = conn.scalar(select(session_runs.c.session_id).where(session_runs.c.task == fill["task"]))
        reason = "research"
    if not session_id and not migration:
        # An unassigned, unarchived research conversation can be used unambiguously only once.
        credited_sessions = {r["session_id"] for r in rows if r["payload"]["side"] == "distribution"}
        candidates = list(conn.scalars(select(research_sessions.c.id).where(
            research_sessions.c.symbol == symbol, research_sessions.c.mode == mode,
            ~research_sessions.c.id.in_(select(session_archives.c.session_id)),
            ~research_sessions.c.id.in_(select(trade_links.c.session_id)),
            ~research_sessions.c.id.in_(credited_sessions),
        ).order_by(research_sessions.c.id).limit(2)))
        if len(candidates) > 1:
            raise HTTPException(409, "该股有多个尚未关联成交的会话，请指定 sessionId。")
        if candidates:
            session_id, reason = candidates[0], "matching-session"
    recorded = data.get("recordedAt") if migration else utc_stamp()
    if session_id:
        session = conn.execute(select(research_sessions.c.mode, research_sessions.c.symbol)
                               .where(research_sessions.c.id == session_id)).first()
        if session is None or session.mode != mode or session.symbol != symbol:
            raise HTTPException(422, "成交所选会话须存在且属于同一股票和数据来源。")
        if not migration and conn.scalar(select(session_archives.c.session_id)
                                         .where(session_archives.c.session_id == session_id)):
            raise HTTPException(409, "归档会话不能追加新的成交。")
    else:
        session_id = store._create_session(conn, {"symbol": symbol, "mode": mode}, recorded, source="TRADE_IMPORT")
        reason = "trade-import"
    conn.execute(insert(trade_links).values(trade=fill["id"], session_id=session_id, recorded_at=recorded, reason=reason))
    if sum(balance(r) for r in rows) > 0:
        day = datetime.now(timezone(timedelta(hours=8))).date().isoformat() if migration else fill["date"]
        _change_monitor(conn, mode, symbol, True, "migration" if migration else "position", day, fill["id"])
    return {"session_id": session_id, "recorded_at": recorded, "link_reason": reason}


def backfill_trade_sessions(conn, store):
    from .portfolio import fills
    pending = select(fills).outerjoin(trade_links, trade_links.c.trade == fills.c.id).where(trade_links.c.trade.is_(None))
    # Import in execution order. The original trade and task references stay intact.
    for fill in conn.execute(pending.order_by(fills.c.mode, fills.c.symbol, fills.c.date, fills.c.time,
                                              fills.c.seq)).mappings().all():
        rows = position_rows(conn, fill["mode"], symbols=[fill["symbol"]])
        link_fill(conn, store, fill, rows, migration=True)


def session_has_open_position(conn, session_id):
    session = conn.execute(select(research_sessions.c.mode, research_sessions.c.symbol)
                           .where(research_sessions.c.id == session_id)).first()
    if not session or not session.symbol:
        return False
    rows = position_rows(conn, session.mode, symbols=[session.symbol])
    return sum(balance(row) for row in rows if row["session_id"] == session_id) > 0


def visible_trade_rows(rows, known_at):
    if known_at is None:
        return rows, []
    if isinstance(known_at, str):
        known_at = datetime.fromisoformat(known_at.replace("Z", "+00:00"))
    if known_at.tzinfo is None:
        raise HTTPException(422, "历史观察时点需要包含时区。")
    visible, missing = [], []
    for r in rows:
        if datetime.fromisoformat(f'{r["date"]}T{r["time"]}+08:00') > known_at:
            continue
        recorded = entry_instant(r.get("corrected_at") or r["recorded_at"])
        if recorded is None:
            missing.append(r)
        elif recorded <= known_at:
            visible.append(r)
    return visible, missing


def entry_instant(stamp):
    try:
        at = datetime.fromisoformat(stamp.replace("Z", "+00:00")) if stamp else None
        return at if at and at.tzinfo is not None else None
    except ValueError:
        return None


def session_trades(store, session_id, as_of, known_at=None):
    from .portfolio import check_day, fills, ledger_query, public_fill
    from .portfolio_corrections import session_trade_messages
    from .portfolio_ledger import partition_ledger
    from .portfolio_distributions import distribution_movements, distribution_receipts
    check_day(as_of)
    with store.db.connect() as conn:
        session = conn.execute(select(research_sessions).where(research_sessions.c.id == session_id)).mappings().first()
        if session is None:
            raise HTTPException(404, "找不到该研究会话。")
        query = ledger_query(session["mode"], known_at, through=as_of.isoformat(), include_voids=True)
        rows, unknown, voids = partition_ledger(conn, query.where(fills.c.symbol == session["symbol"]), known_at)
        linked = [r for r in rows if r["session_id"] == session_id]
        trades = [public_fill(r) for r in linked]
        credits = distribution_movements(conn, session["mode"], symbol=session["symbol"],
                                         through=as_of.isoformat(), known_at=known_at)
        receipts = distribution_receipts(conn, session["mode"], symbol=session["symbol"],
                                         through=as_of.isoformat(), known_at=known_at, session_id=session_id)
        messages = session_trade_messages(conn, session_id, as_of.isoformat(), known_at)
        return {"sessionId": session_id, "symbol": session["symbol"], "mode": session["mode"], "asOf": as_of.isoformat(),
                "knownAt": known_at.isoformat() if known_at else None,
                "stockQuantity": None if unknown else sum(balance(r) for r in (*rows, *credits)),
                "sessionQuantity": None if any(r["session_id"] == session_id for r in unknown) else
                    sum(balance(r) for r in linked) + sum(balance(r) for r in credits if r["session_id"] == session_id),
                "distributions": receipts,
                "unknownRecordedAtCount": len(unknown), "trades": trades, "messages": messages,
                "voidedTrades": [public_fill(row) for row in voids if row["session_id"] == session_id]}


def _monitor_records(conn, mode, symbol=None):
    query = select(monitors).where(monitors.c.mode == mode)
    if symbol:
        query = query.where(monitors.c.symbol == symbol)
    by_symbol = {}
    for row in position_rows(conn, mode, symbols=[symbol] if symbol else None):
        accounts = by_symbol.setdefault(row["symbol"], {})
        sid = row["session_id"]
        accounts[sid] = accounts.get(sid, 0) + balance(row)
    results = []
    for row in conn.execute(query.order_by(monitors.c.symbol)):
        positions = by_symbol.get(row.symbol, {})
        quantity = sum(positions.values())
        sample = conn.scalar(select(monitor_samples.c.sample).where(monitor_samples.c.mode == mode,
                             monitor_samples.c.symbol == row.symbol).order_by(monitor_samples.c.minute.desc()).limit(1))
        changed_at = conn.scalar(select(monitor_changes.c.recorded_at).where(monitor_changes.c.mode == mode,
                                 monitor_changes.c.symbol == row.symbol).order_by(monitor_changes.c.seq.desc()).limit(1))
        results.append({"mode": mode, "symbol": row.symbol, "quantity": quantity, "required": quantity > 0,
                        "enabled": row.enabled, **sample_state(row.enabled, sample, datetime.now(timezone.utc), changed_at),
                        "sessionIds": sorted(s for s, qty in positions.items() if qty > 0 and s)})
    return results


def read_monitors(store, mode):
    with store.db.connect() as conn:
        return {"monitors": _monitor_records(conn, mode)}


def sample_state(enabled, sample, at, changed_at):
    if not sample or (enabled and changed_at and sample["checkedAt"] < changed_at):
        status = "unknown" if enabled is None else ("awaiting_evaluation" if enabled else "disabled")
        if enabled and changed_at and at - datetime.fromisoformat(changed_at.replace("Z", "+00:00")) > timedelta(minutes=3):
            return {"status": "overdue", "executionStatus": "overdue", "lastSample": None}
        return {"status": status, "executionStatus": "unverified", "lastSample": None}
    stale = (at - datetime.fromisoformat(sample["checkedAt"].replace("Z", "+00:00"))).total_seconds() > 180
    execution = "overdue" if enabled and stale else sample["result"]
    return {"status": execution if enabled else "disabled", "executionStatus": execution, "lastSample": sample}


def monitor_at(store, mode, symbol, as_of, known_at):
    if isinstance(as_of, str):
        as_of = date.fromisoformat(as_of)
    if isinstance(known_at, str):
        known_at = datetime.fromisoformat(known_at.replace("Z", "+00:00"))
    if known_at is None or known_at.tzinfo is None:
        raise HTTPException(422, "历史监控需要指定带时区的已知时点。")
    stamp = known_at.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
    with store.db.connect() as conn:
        rows = position_rows(conn, mode, symbols=[symbol], through=as_of.isoformat(), known_at=known_at)
        visible, missing = visible_trade_rows(rows, known_at)
        balances = {}
        for row in visible:
            sid = row["session_id"]
            balances[sid] = balances.get(sid, 0) + balance(row)
        quantity = None if missing else sum(balances.values())
        change = conn.execute(select(monitor_changes.c.enabled, monitor_changes.c.recorded_at).where(
            monitor_changes.c.mode == mode, monitor_changes.c.symbol == symbol,
            monitor_changes.c.recorded_at <= stamp, monitor_changes.c.effective_date <= as_of.isoformat(),
        ).order_by(monitor_changes.c.seq.desc()).limit(1)).first()
        enabled, changed_at = change or (None, None)
        sample = conn.scalar(select(monitor_samples.c.sample).where(
            monitor_samples.c.mode == mode, monitor_samples.c.symbol == symbol,
            monitor_samples.c.recorded_at <= stamp, monitor_samples.c.day <= as_of.isoformat(),
        ).order_by(monitor_samples.c.minute.desc()).limit(1))
        return {"mode": mode, "symbol": symbol, "asOf": as_of.isoformat(), "knownAt": stamp,
                "enabled": enabled, **sample_state(enabled, sample, known_at, changed_at), "quantity": quantity,
                "required": None if quantity is None else quantity > 0, "unknownRecordedAtCount": len(missing),
                "sessionIds": sorted(sid for sid, qty in balances.items() if qty > 0 and sid)}


def set_monitor(store, mode, symbol, enabled):
    with store._write() as conn:
        rows = _monitor_records(conn, mode, symbol)
        if rows and rows[0]["required"] and not enabled:
            raise HTTPException(409, "持仓股票必须持续监控，清仓后可关闭。")
        day = datetime.now(timezone(timedelta(hours=8))).date().isoformat()
        _change_monitor(conn, mode, symbol, enabled, "manual", day)
        return _monitor_records(conn, mode, symbol)[0]
