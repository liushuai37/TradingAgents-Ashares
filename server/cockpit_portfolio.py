"""Account, monitored instruments and research activity visible to the cockpit at a cutoff."""
from collections import defaultdict
from datetime import date, datetime, time, timezone
from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, HTTPException, Path, Request
from sqlalchemy import func, select

from .framework_instances import instance_changes, instances
from .market_collection import SHANGHAI
from .portfolio import Mode, check_day, portfolio, rounded
from .portfolio_sessions import monitor_changes, monitor_samples, sample_state, set_monitor, trade_links
from .position_disclosures import disclosure_overview
from .position_announcements import announcement_overview
from .position_exit import exit_overview
from .position_risk import _load_positions, risk_overview
from .store import events, extension_evidence, research_sessions, run_checkpoints, session_runs, task_states, tasks

router = APIRouter(prefix="/api/cockpit")
Stock = Annotated[str, Path(pattern=r"^[0-9]{6}\.(?:SH|SZ|BJ)$")]


def _cutoff(day, known_at):
    check_day(day)
    now = datetime.now(timezone.utc)
    if known_at is not None and (known_at.tzinfo is None or known_at > now):
        raise HTTPException(422, "已知时点须带时区，且不能晚于当前时刻。")
    return min(known_at or now, datetime.combine(day, time.max, SHANGHAI)).astimezone(timezone.utc)


def _stamp(at):
    return at.isoformat(timespec="microseconds").replace("+00:00", "Z")


def _latest(conn, table, group, order, *conditions):
    """Bound history scans and return one observed row per instrument or configuration."""
    ranked = select(table, func.row_number().over(partition_by=group, order_by=order.desc()).label("rn")
                    ).where(*conditions).subquery()
    return conn.execute(select(ranked).where(ranked.c.rn == 1)).mappings().all()


def _monitor_inputs(conn, mode, day, stamp):
    changes = _latest(conn, monitor_changes, monitor_changes.c.symbol, monitor_changes.c.seq,
                      monitor_changes.c.mode == mode, monitor_changes.c.effective_date <= day,
                      monitor_changes.c.recorded_at <= stamp)
    cutoff = (monitor_samples.c.mode == mode, monitor_samples.c.day <= day, monitor_samples.c.recorded_at <= stamp)
    latest = _latest(conn, monitor_samples, monitor_samples.c.symbol, monitor_samples.c.minute, *cutoff)
    priced = _latest(conn, monitor_samples, monitor_samples.c.symbol, monitor_samples.c.minute, *cutoff,
                     monitor_samples.c.sample["quote"]["price"].as_string().is_not(None))
    quotes = {r["symbol"]: {**r["sample"]["quote"], "observedAt": r["recorded_at"]} for r in priced}
    return ({r["symbol"]: r for r in changes}, {r["symbol"]: r["sample"] for r in latest}, quotes)


def _frameworks(conn, symbols, stamp):
    by_symbol = defaultdict(list)
    if symbols:
        definitions = {r.id: r for r in conn.execute(select(instances).where(instances.c.symbol.in_(symbols)))}
        enabled = _latest(conn, instance_changes, instance_changes.c.instance, instance_changes.c.seq,
                          instance_changes.c.instance.in_(definitions), instance_changes.c.recorded_at <= stamp)
        for r in enabled:
            if r["enabled"]:
                instance = definitions[r["instance"]]
                by_symbol[instance.symbol].append({**instance.definition, "instanceId": instance.id,
                                                   "enabledAt": r["recorded_at"]})
    return by_symbol


def _ts(value):
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return parsed.astimezone(timezone.utc) if parsed.tzinfo else None
        except ValueError:
            return None


def _signals(conn, mode, day, at, symbols):
    """Only signal objects actually retained by a completed analysis tool are eligible."""
    if not symbols:
        return {}
    snap = extension_evidence.c.snapshot
    body = snap["payload"]["details"]["snapshot"]
    symbol = tasks.c.input["symbol"].as_string()
    capture = events.c.envelope["ts"].as_string()
    table = extension_evidence.join(tasks, tasks.c.id == extension_evidence.c.task).join(
        events, (events.c.task == extension_evidence.c.task) & (events.c.seq == extension_evidence.c.seq)
    ).join(session_runs, session_runs.c.task == tasks.c.id).outerjoin(run_checkpoints, run_checkpoints.c.task == tasks.c.id)
    # Canonical engine timestamps are UTC ISO. Apply an exact datetime comparison in Python as
    # fractional precision may vary across older worker versions.
    has_report = (tasks.c.status == "succeeded") & (
        tasks.c.report["title"].as_string().is_not(None) | tasks.c.report["text"].as_string().is_not(None))
    query = select(symbol, body["symbol"].as_string(), body["signals"], body["as_of"].as_string(), capture,
                   tasks.c.id, session_runs.c.session_id, snap["evidence"].as_string(),
                   tasks.c.input["date"].as_string(), extension_evidence.c.seq, body["rule_version"].as_string(),
                   run_checkpoints.c.created_at, has_report).select_from(table).where(
        tasks.c.input["mode"].as_string() == mode, tasks.c.input["date"].as_string() <= day,
        symbol.in_(symbols), snap["tool"].as_string() == "analyze_chan",
        capture < at.strftime("%Y-%m-%dT%H:%M:%S") + "Z~")
    selected = {}
    # A newer snapshot without a signal supersedes the older snapshot for that symbol.
    for (stock, evidence_symbol, rows, as_of, recorded, run, session, evidence, study_day, seq,
         engine_version, checkpoint_at, report_saved) in conn.execute(query):
        seen = _ts(recorded)
        snapshot_at = _ts(as_of)
        if (stock != evidence_symbol or not isinstance(rows, list) or not seen or not snapshot_at
                or seen > at or snapshot_at > seen or snapshot_at.astimezone(SHANGHAI).date().isoformat() > study_day):
            continue
        rank = snapshot_at, seen, run, seq
        if stock in selected and selected[stock][0] >= rank:
            continue
        eligible = []
        for row in rows:
            if isinstance(row, dict) and row.get("kind") and row.get("status") in ("candidate", "confirmed"):
                available = _ts(row.get("revision_available_at") or row.get("available_at"))
                if available and available <= min(at, snapshot_at):
                    eligible.append((available, str(row.get("id", "")), row))
        signal = None
        if eligible:
            available, identifier, row = max(eligible, key=lambda entry: entry[:2])
            published = _ts(checkpoint_at)
            signal = {"id": identifier, "kind": row["kind"], "status": row["status"], "at": _stamp(available),
                      "recordedAt": recorded, "asOf": as_of, "ruleVersion": row.get("rule_version"),
                      "sourceTool": "analyze_chan", "engineVersion": engine_version,
                      "reportAvailable": bool(report_saved and published and published <= at),
                      "quality": row.get("quality"), "runId": run, "sessionId": session, "evidence": evidence}
        selected[stock] = (rank, signal)
    return {stock: item[1] for stock, item in selected.items()}


def _recent_activity(conn, mode, day, at):
    stamp = _stamp(at)
    run = tasks.join(session_runs, session_runs.c.task == tasks.c.id)
    day_filter = (tasks.c.input["mode"].as_string() == mode, tasks.c.input["date"].as_string() <= day)
    cols = (tasks.c.id, session_runs.c.session_id, tasks.c.input["symbol"].as_string(),
            tasks.c.input["question"].as_string())
    items = []
    def add(kind, ts, status, run_id, session_id, symbol, title):
        moment = _ts(ts)
        if moment and moment <= at:
            items.append({"kind": kind, "at": _stamp(moment), "status": status, "runId": run_id,
                          "sessionId": session_id, "symbol": symbol, "title": title})
    latest_state = (select(func.max(task_states.c.seq)).where(task_states.c.task == tasks.c.id,
                    task_states.c.recorded_at <= stamp).correlate(tasks).scalar_subquery())
    observed = select(*cols, task_states.c.recorded_at, task_states.c.status).select_from(
        run.join(task_states, task_states.c.seq == latest_state)).where(*day_filter)
    active = task_states.c.status.in_(("queued", "running", "cancelling"))
    for query in (observed.where(active), observed.where(~active)):
        for rid, sid, sym, title, ts, status in conn.execute(query.order_by(task_states.c.seq.desc()).limit(20)):
            add("run", ts, status, rid, sid, sym, title)
    # Older tasks may have a real submission time but no state observations at this cutoff.
    legacy = select(*cols, tasks.c.created_at).select_from(run).where(
        *day_filter, tasks.c.created_at <= stamp, latest_state.is_(None))
    for rid, sid, sym, title, ts in conn.execute(legacy.order_by(tasks.c.created_at.desc()).limit(10)):
        add("submitted", ts, "submitted", rid, sid, sym, title)
    published = run_checkpoints.c.created_at
    reports = select(*cols, published, tasks.c.report["title"].as_string()).select_from(
        run.join(run_checkpoints, tasks.c.id == run_checkpoints.c.task)).where(
        *day_filter, tasks.c.status == "succeeded", published <= stamp, tasks.c.report.is_not(None))
    for rid, sid, sym, question, ts_value, title in conn.execute(reports.order_by(published.desc()).limit(15)):
        add("report", ts_value, "succeeded", rid, sid, sym, title or question)
    return sorted(items, key=lambda r: (r["at"], r["runId"], r["kind"]), reverse=True)[:60]


def _quote_change(quote):
    if not quote or quote.get("previousClose") is None:
        return None
    price, previous = Decimal(str(quote["price"])), Decimal(str(quote["previousClose"]))
    return rounded(100 * (price / previous - 1), "0.0001") if previous > 0 else None


_WARNINGS = {
    "overdue": "持仓或关注监控超过三分钟未更新。",
    "failed": "本次监控未能核验报价。",
    "older_minute": "最近的盘中分钟报价滞后。",
    "awaiting_daily_close": "收盘报价尚未发布，显示最后可见的分钟报价。",
    "calendar_unknown": "交易日历尚未确认。",
}


def _strategy_sessions(conn, mode, day, at, strategies):
    symbols = {p["symbol"] for p in strategies if (p["quantity"] or 0) > 0}
    positions = _load_positions(conn, mode, symbols, day, at) if symbols else {}
    active = [p for p in positions.values() if p["verified"] and p["cycle"]]
    sessions = {row.id: row for row in conn.execute(select(research_sessions).where(
        research_sessions.c.mode == mode, research_sessions.c.id.in_({p["session"] for p in active})))}
    links = {row.trade: row for row in conn.execute(select(trade_links).where(
        trade_links.c.trade.in_({p["cycle"] for p in active if not p["openingDistributionId"]})))}
    grouped = defaultdict(list)
    for strategy in strategies:
        symbol = strategy["symbol"]
        current = positions.get((symbol, strategy["strategy"]))
        owner = reason = opening_trade = distribution = None
        if current and current["verified"] and current["quantity"] == strategy["quantity"]:
            row = sessions.get(current["session"])
            if row and row.symbol == symbol:
                created = _ts(row.created_at)
                if created and created <= at:
                    if current["openingDistributionId"]:
                        owner, reason, distribution = row, "distribution", current["openingDistributionId"]
                    elif (link := links.get(current["cycle"])) and link.session_id == row.id:
                        owner, reason, opening_trade = row, link.reason, link.trade
        grouped[symbol].append({**strategy, "sessionId": owner.id if owner else None,
                                "sessionSource": owner.source if owner else None,
                                "sessionLinkReason": reason, "openingTradeId": opening_trade,
                                **({"openingDistributionId": distribution} if distribution else {})})
    return grouped


def portfolio_section(store, mode, as_of: date, known_at: datetime | None = None):
    if mode not in ("offline", "tushare"):
        raise HTTPException(422, "请选择离线或正式行情账本。")
    at = _cutoff(as_of, known_at)
    day, stamp = as_of.isoformat(), _stamp(at)
    with store.db.connect() as conn:
        if conn.dialect.name == "sqlite":
            conn.exec_driver_sql("BEGIN")
        else:
            conn.execution_options(isolation_level="REPEATABLE READ")
        changes, samples, quotes = _monitor_inputs(conn, mode, day, stamp)
        book = portfolio(store, mode, as_of, known_at=at, connection=conn, monitor_quotes=quotes)
        positions = {row["symbol"]: row for row in book["positions"]}
        symbols = {s for s, p in positions.items() if p["quantity"] is None or p["quantity"] > 0}
        symbols.update(s for s, cfg in changes.items() if cfg["enabled"])
        frameworks = _frameworks(conn, symbols, stamp)
        signals = _signals(conn, mode, day, at, symbols)
        activity = _recent_activity(conn, mode, day, at)
        strategies = _strategy_sessions(conn, mode, as_of, at, book["strategyPositions"])
        alerts = risk_overview(conn, mode, as_of, at, book["strategyPositions"])
        alerts.extend(exit_overview(conn, mode, as_of, at, book["strategyPositions"]))
        alerts.extend(disclosure_overview(conn, mode, as_of, at, book["strategyPositions"]))
        alerts.extend(announcement_overview(conn, mode, as_of, at, book["strategyPositions"]))

    cash, totals = book["account"], book["totals"]
    nav, market_value = cash["totalAssets"], totals["value"]
    account = {k: cash[k] for k in ("currency", "openingKnown", "cash", "netFunding", "totalAssets",
                                    "unknownRecordedAtCount")}
    account.update(marketValue=market_value, realized=totals["realized"], unrealized=totals["unrealized"],
                   pnl=totals["pnl"], cost=totals["cost"], fees=totals["fees"],
                   positionPct=round(market_value * 100 / nav, 4) if nav and nav > 0 and market_value is not None else None)
    holdings, watchlist = [], []
    for symbol in sorted(symbols):
        pos = positions.get(symbol, {})
        quantity = pos.get("quantity", 0)
        required = None if quantity is None else quantity > 0
        cfg = changes.get(symbol, {})
        sample = samples.get(symbol)
        status = sample_state(cfg.get("enabled"), sample, at, cfg.get("recorded_at"))["status"]
        quote = pos.get("mark") or quotes.get(symbol)
        if quote:
            quote = {**quote, "price": float(quote["price"]), "kind": quote.get("kind", "saved-daily")}
        signal = signals.get(symbol)
        row = {k: pos.get(k) for k in ("cost", "averageCost", "realized", "unrealized", "value")}
        row["weightPct"] = round(100 * row["value"] / nav, 4) if nav and nav > 0 and row["value"] is not None else None
        row.update(symbol=symbol, quantity=quantity, required=required, quote=quote, changePct=_quote_change(quote),
                   watchlisted=bool(cfg.get("enabled") and not required), monitorStatus=status,
                   monitoredAt=sample.get("checkedAt") if sample else None,
                   strategies=strategies[symbol], sessionIds=sorted({s["sessionId"] for s in strategies[symbol] if s["sessionId"]}),
                   frameworks=frameworks[symbol], signal=signal)
        warning = _WARNINGS.get(status)
        if status == "prior_close" and sample and sample.get("quote", {}).get("minuteMissing"):
            warning = "交易时段内缺少分钟报价，估值使用所列日期的收盘价。"
        if quantity is None:
            warning = "历史成交缺少可核实的录入时刻，仓位与收益待核对。"
        elif required and not cfg.get("enabled"):
            warning = "该持仓缺少可核实的监控启用记录。"
        if warning:
            alerts.append({"symbol": symbol, "kind": status if quantity is not None else "unknown_quantity",
                           "message": warning, "at": row["monitoredAt"] or cfg.get("recorded_at")})
        if signal and signal["kind"].startswith("S"):
            signal_state = "已确认" if signal["status"] == "confirmed" else "候选"
            alerts.append({"symbol": symbol, "kind": "signal", "at": signal["at"],
                           "message": f'归档研究记录了{signal_state}的 {signal["kind"]} 观察。',
                           "runId": signal["runId"], "sessionId": signal["sessionId"]})
        if signal:
            activity.append({"symbol": symbol, "kind": "signal", "at": signal["recordedAt"], "status": signal["status"],
                             "runId": signal["runId"], "sessionId": signal["sessionId"], "title": signal["kind"]})
        (watchlist if required is False else holdings).append(row)
    activity.sort(key=lambda item: (_ts(item["at"]), item["runId"]), reverse=True)
    return {"mode": mode, "asOf": day, "knownAt": stamp, "source": "研究账本、持仓监控与研究运行日志",
            "account": account, "holdings": holdings, "watchlist": watchlist, "alerts": alerts, "events": activity,
            "changeBasis": "未复权报价与交易日历指定的上次收盘价比较。缺少前收时涨跌幅留空。"}


@router.get("/portfolio")
def read_section(request: Request, mode: Mode, asOf: date, knownAt: datetime | None = None):
    return portfolio_section(request.app.state.store, mode, asOf, knownAt)


@router.put("/watchlist/{symbol}")
def watch(symbol: Stock, request: Request, mode: Mode):
    return set_monitor(request.app.state.store, mode, symbol, True)


@router.delete("/watchlist/{symbol}")
def unwatch(symbol: Stock, request: Request, mode: Mode):
    return set_monitor(request.app.state.store, mode, symbol, False)
