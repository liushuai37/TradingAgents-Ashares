"""Manual A-share cash equity fills and reproducible end-of-day portfolio valuations."""
from contextlib import nullcontext
from dataclasses import dataclass
from datetime import date as Date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, Header, HTTPException, Path, Request
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import JSON, Column, ForeignKey, Integer, MetaData, String, Table, insert, inspect, select

from .snapshots import retain_snapshot
from .portfolio_cash import account_cash, flows, known_by
from .portfolio_distributions import (distribution_movements, portfolio_distributions, merge_movements,
                                      validate_distributions)
from .portfolio_ledger import ledger_query, original_query, partition_ledger
from .portfolio_sessions import link_fill, read_monitors, session_trades, set_monitor
from .store import events, price_series, run_checkpoints, schema, task_states, tasks

router = APIRouter(prefix="/api/research/portfolio")
Mode = Literal["offline", "tushare"]
UNASSIGNED_STRATEGY = "未分配"
fills = Table("research_portfolio_fills", schema,
    Column("seq", Integer, primary_key=True), Column("id", String(36), unique=True, nullable=False),
    Column("request_key", String(160), unique=True, nullable=False),
    Column("mode", String(8), nullable=False), Column("symbol", String(12), nullable=False),
    Column("date", String(10), nullable=False), Column("time", String(8), nullable=False),
    Column("task", String(36), ForeignKey("research_tasks.id")),
    Column("research_date", String(10)), Column("payload", JSON, nullable=False))
snapshots = Table("research_portfolio_snapshots", schema,
    Column("id", String(64), primary_key=True), Column("payload", JSON, nullable=False))


class Fill(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    mode: Mode
    symbol: str = Field(pattern=r"^[0-9]{6}\.(SH|SZ|BJ)$")
    strategy: str = Field(default=UNASSIGNED_STRATEGY, min_length=1, max_length=80, pattern=r"^[^\x00-\x1f\x7f]+$")
    date: Date
    time: str = Field(pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$")
    side: Literal["buy", "sell"]
    quantity: int = Field(strict=True, gt=0, le=1_000_000_000)
    price: Decimal = Field(gt=0, max_digits=13, decimal_places=4)
    fees: Decimal = Field(ge=0, max_digits=14, decimal_places=2)
    judgment: str = Field(default="", max_length=2000)
    sessionId: str | None = Field(None, min_length=1, max_length=36)
    taskId: str | None = Field(default=None, min_length=1, max_length=36)
    evidence: str | None = Field(default=None, pattern=r"^e[1-9]\d{0,7}$")

    @model_validator(mode="after")
    def check_reference(self):
        if (self.taskId is None) != (self.evidence is None):
            raise ValueError("关联研究时请一并选择任务和证据。")
        return self


def allow_unlinked_fills(conn):
    """Called under the Store startup transaction, so existing readers see an entire schema version."""
    columns = inspect(conn).get_columns(fills.name)
    required = [col["name"] for col in columns if col["name"] in ("task", "research_date") and not col["nullable"]]
    if not required:
        return
    if conn.dialect.name == "postgresql":
        for column in required:
            conn.exec_driver_sql(f"ALTER TABLE research_portfolio_fills ALTER COLUMN {column} DROP NOT NULL")
        return
    # SQLite cannot relax column nullability in place. Preserve explicit indexes and triggers;
    # unique auto-indexes and the foreign key are part of the declared table definition.
    objects = list(conn.exec_driver_sql(
        "SELECT sql FROM sqlite_master WHERE tbl_name = 'research_portfolio_fills' "
        "AND type IN ('index', 'trigger') AND sql IS NOT NULL").scalars())
    temporary = MetaData()
    tasks.to_metadata(temporary)
    new = fills.to_metadata(temporary, name="research_portfolio_fills_upgrade")
    new.create(conn)
    conn.execute(insert(new).from_select(fills.c.keys(), select(*fills.c)))
    fills.drop(conn)
    conn.exec_driver_sql("ALTER TABLE research_portfolio_fills_upgrade RENAME TO research_portfolio_fills")
    for ddl in objects:
        conn.exec_driver_sql(ddl)


def check_day(day):
    if day > datetime.now(timezone(timedelta(hours=8))).date():
        raise HTTPException(422, "请选择已到达的上海当地日期。")


def check_observation(conn, fill):
    check_day(fill.date)
    if fill.date.weekday() >= 5:
        raise HTTPException(422, "普通 A 股成交日不能是周末。")
    if fill.taskId is None:
        return None, None
    row = conn.execute(select(tasks.c.status, tasks.c.input).where(tasks.c.id == fill.taskId)).first()
    if row is None:
        raise HTTPException(404, "找不到绑定的研究任务。")
    research = row.input
    if row.status != "succeeded" or (research.get("mode"), research.get("symbol")) != (fill.mode, fill.symbol):
        raise HTTPException(422, "请选择同一数据模式、同一股票的已完成研究。")
    if not research.get("date") or research["date"] >= fill.date.isoformat():
        raise HTTPException(422, "所引日终研究的截止日须早于成交日。")
    known = conn.scalar(select(events.c.seq).where(events.c.task == fill.taskId,
        events.c.envelope["event"]["type"].as_string() == "tool.completed",
        events.c.envelope["event"]["evidence"].as_string() == fill.evidence).limit(1))
    if known is None:
        raise HTTPException(422, "这份研究没有所选工具证据。")
    completed_at = conn.scalar(select(events.c.envelope["ts"].as_string()).where(events.c.task == fill.taskId,
        events.c.envelope["event"]["type"].as_string() == "turn.completed").order_by(events.c.seq.desc()).limit(1))
    return research["date"], completed_at


def research_timing(stamp, execution):
    if not stamp:
        return "unknown"
    at = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    if at.tzinfo is None:
        return "unknown"
    return "prior" if at <= execution else "retrospective"


def public_fill(row):
    return {**row["payload"], "strategy": row["payload"].get("strategy", UNASSIGNED_STRATEGY),
            "price": float(row["payload"]["price"]), "fees": float(row["payload"]["fees"]),
            "sessionId": row["session_id"], "recordedAt": row["recorded_at"],
            "actualAt": f'{row["date"]}T{row["time"]}+08:00',
            "revision": row.get("revision", 1), "correctedAt": row.get("corrected_at"),
            "correctionReason": row.get("correction_reason"),
            "id": row["id"], "researchDate": row["research_date"]}


@dataclass
class Holding:
    quantity: int = 0
    today_buys: int = 0
    day: str = ""
    cost: Decimal = Decimal(0)
    realized: Decimal = Decimal(0)
    fees: Decimal = Decimal(0)
    net_cash: Decimal = Decimal(0)
    dividend_cash: Decimal = Decimal(0)

    def apply(self, fill):
        day, quantity = fill["date"], fill["quantity"]
        if day != self.day:
            self.day, self.today_buys = day, 0
        if fill["side"] == "distribution":
            cash = Decimal(fill["cashAmount"])
            self.quantity += quantity
            self.dividend_cash += cash
            self.net_cash += cash
            self.realized += cash
            return
        amount, fees_paid = quantity * Decimal(fill["price"]), Decimal(fill["fees"])
        self.fees += fees_paid
        if fill["side"] == "buy":
            self.quantity += quantity
            self.today_buys += quantity
            self.cost += amount + fees_paid
            self.net_cash -= amount + fees_paid
            return
        if quantity > self.quantity - self.today_buys:
            raise HTTPException(409, f"{day} 的卖出股数超过当时可售持仓，请核对早先的成交及 T+1。")
        released = self.cost if quantity == self.quantity else self.cost * quantity / self.quantity
        self.cost -= released
        self.quantity -= quantity
        self.net_cash += amount - fees_paid
        self.realized += amount - fees_paid - released


def strategy_key(row):
    return row["symbol"], row["payload"].get("strategy", UNASSIGNED_STRATEGY)


def strategy_holdings(rows):
    positions = {}
    for row in rows:
        data = row["payload"]
        key = strategy_key(row)
        if key not in positions:
            positions[key] = Holding()
        positions[key].apply(data)
    return positions


def account_holdings(strategies):
    positions = {}
    for (symbol, _), holding in strategies.items():
        if symbol not in positions:
            positions[symbol] = Holding()
        total = positions[symbol]
        total.quantity += holding.quantity
        total.cost += holding.cost
        total.realized += holding.realized
        total.fees += holding.fees
        total.net_cash += holding.net_cash
        total.dividend_cash += holding.dividend_cash
    return positions


def fill_data(fill):
    data = fill.model_dump(mode="json")
    data.update(price=format(fill.price.normalize(), "f"), fees=format(fill.fees.normalize(), "f"))
    if len(data["time"]) == 5:
        data["time"] += ":00"
    return data


def checked_fill(conn, fill, data):
    research_date, completed_at = check_observation(conn, fill)
    opening_day = conn.scalar(select(flows.c.day).where(flows.c.mode == fill.mode, flows.c.kind == "opening"))
    if opening_day and data["date"] < opening_day:
        raise HTTPException(409, "成交日期不能早于该账户的期初资金日期。")
    execution = datetime.fromisoformat(f"{data['date']}T{data['time']}+08:00")
    if execution > datetime.now(timezone.utc):
        raise HTTPException(422, "人工成交时间不得晚于当前时间。")
    timing = research_timing(completed_at, execution) if fill.taskId else "unlinked"
    return dict(date=data["date"], time=data["time"], task=fill.taskId, research_date=research_date,
                payload={**data, "researchAvailableAt": completed_at, "researchTiming": timing})


def record_fill(store, key, fill, *, connection=None):
    data = fill_data(fill)
    with (store._write() if connection is None else nullcontext(connection)) as conn:
        existing = conn.execute(original_query().where(fills.c.request_key == key)).mappings().first()
        if existing:
            recorded = {"strategy": UNASSIGNED_STRATEGY, **existing["payload"]}
            if any(recorded.get(field) != value for field, value in data.items()):
                raise HTTPException(409, "此提交标识已用于另一笔成交。")
            return public_fill(existing)
        row = dict(id=str(uuid4()), request_key=key, mode=fill.mode, symbol=fill.symbol,
                   **checked_fill(conn, fill, data))
        with conn.begin_nested():
            conn.execute(insert(fills).values(**row))
            rows = conn.execute(ledger_query(fill.mode).where(fills.c.symbol == fill.symbol)).mappings()
            rows = merge_movements(rows, distribution_movements(conn, fill.mode, symbol=fill.symbol))
            strategy_holdings(rows)
            link = link_fill(conn, store, row, rows)
            validate_distributions(conn, fill.mode, fill.symbol)
        return public_fill({**row, **link})


def mark_candidates(conn, mode, as_of, symbols, known_at=None):
    if not symbols:
        return
    query = (select(price_series.c.task, price_series.c.snapshot, tasks.c.input)
             .join(tasks, tasks.c.id == price_series.c.task)
             .where(tasks.c.status == "succeeded", tasks.c.input["mode"].as_string() == mode,
                    tasks.c.input["date"].as_string() <= as_of,
                    price_series.c.snapshot["symbol"].as_string().in_(symbols))
             .order_by(tasks.c.input["date"].as_string(), tasks.c.created_at, tasks.c.id, price_series.c.seq))
    if known_at is not None:
        boundary = known_at.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
        success_seen = select(task_states.c.seq).where(task_states.c.task == tasks.c.id,
                       task_states.c.status == "succeeded", task_states.c.recorded_at <= boundary).exists()
        # Checkpoints from older releases were persisted in the report completion transaction.
        checkpoint_seen = select(run_checkpoints.c.task).where(run_checkpoints.c.task == tasks.c.id,
                          run_checkpoints.c.created_at <= boundary).exists()
        query = query.where(tasks.c.created_at.is_(None) | (tasks.c.created_at <= boundary),
                            success_seen | checkpoint_seen)
        completed = (select(events.c.envelope["ts"].as_string())
                     .where(events.c.task == tasks.c.id, events.c.envelope["event"]["type"].as_string() == "turn.completed")
                     .order_by(events.c.seq.desc()).limit(1).correlate(tasks).scalar_subquery())
        query = query.add_columns(completed)
    for task, series, task_input, *stamp in conn.execute(query):
        if ((known_at is None or stamp[0] is None or known_by(stamp[0], known_at))
                and series.get("currency") == "CNY" and series.get("priceBasis") == "unadjusted"):
            yield task, series, task_input["date"]


def marks(conn, mode, as_of, symbols, known_at=None):
    selected = {}
    for task, series, cutoff in mark_candidates(conn, mode, as_of, symbols, known_at):
        symbol = series["symbol"]
        for bar in series["bars"]:
            price, day = bar.get("close"), bar["date"]
            if price is None or price <= 0 or day > cutoff:
                continue
            if known_at is not None and datetime.fromisoformat(day + "T15:00:00+08:00") > known_at:
                continue
            # A tie uses the earliest qualifying saved study to describe that date.
            if symbol in selected and selected[symbol]["date"] >= day:
                continue
            selected[symbol] = {"price": price, "date": day, "taskId": task, "evidence": series["evidence"],
                "source": series["source"], "staleDays": (Date.fromisoformat(as_of) - Date.fromisoformat(day)).days}
    return selected


def rounded(number, precision="0.01"):
    return None if number is None else float(number.quantize(Decimal(precision), rounding=ROUND_HALF_UP))


def marked_value(holding, mark):
    if not holding.quantity:
        return Decimal(0)
    return None if mark is None else holding.quantity * Decimal(str(mark["price"]))


def position(symbol, holding, mark, value, portfolio_value):
    average = holding.cost / holding.quantity if holding.quantity else None
    profit = None if value is None else value - holding.cost
    weight = value * 100 / portfolio_value if portfolio_value else None
    return {"symbol": symbol, "quantity": holding.quantity, "cost": rounded(holding.cost),
            "averageCost": rounded(average, "0.0001"), "realized": rounded(holding.realized),
            "dividendCash": rounded(holding.dividend_cash),
            "unrealized": rounded(profit), "value": rounded(value), "mark": mark,
            "weightPct": rounded(weight, "0.0001")}


def report_positions(book, quotes):
    values = {s: marked_value(h, quotes.get(s)) for s, h in book.items()}
    market_value = None if None in values.values() else sum(values.values(), Decimal(0))
    result = [position(s, book[s], quotes.get(s), values[s], market_value) for s in sorted(book)]
    totals = {label: sum((getattr(h, field) for h in book.values()), Decimal(0))
              for label, field in (("cost", "cost"), ("realized", "realized"), ("fees", "fees"),
                                   ("netCashFlow", "net_cash"), ("dividendCash", "dividend_cash"))}
    unrealized = None if market_value is None else market_value - totals["cost"]
    totals.update(value=market_value, unrealized=unrealized,
                  pnl=None if unrealized is None else totals["realized"] + unrealized)
    return result, {key: rounded(n) for key, n in totals.items()}, market_value


def portfolio(store, mode, day, *, known_at=None, connection=None, monitor_quotes=None):
    check_day(day)
    as_of = day.isoformat()
    transaction = (nullcontext(connection) if connection is not None else
                   store._write() if known_at is None else store.db.connect())
    with transaction as conn:
        rows, unknown, voids = partition_ledger(conn, ledger_query(mode, known_at, through=as_of, include_voids=True), known_at)
        uncertain_strategies = {strategy_key(r) for r in unknown}
        distributions, movements = portfolio_distributions(conn, mode, as_of, known_at)
        strategies = strategy_holdings(r for r in merge_movements(rows, movements) if strategy_key(r) not in uncertain_strategies)
        book = account_holdings(strategies)
        quotes = marks(conn, mode, as_of, [symbol for symbol, h in book.items() if h.quantity], known_at)
        for symbol, quote in (monitor_quotes or {}).items():
            saved = quotes.get(symbol)
            if (not saved or quote["date"] > saved["date"]
                    or (quote["date"] == saved["date"] and quote.get("kind") != "minute")):
                quotes[symbol] = quote
        positions, totals, gross_value = report_positions(book, quotes)
        strategy_positions = []
        for (symbol, strategy), holding in sorted(strategies.items()):
            mark = quotes.get(symbol)
            detail = position(symbol, holding, mark, marked_value(holding, mark), gross_value)
            today_buys = holding.today_buys if holding.day == as_of else 0
            strategy_positions.append({**detail, "strategy": strategy, "sellableQuantity": holding.quantity - today_buys})
        if unknown:
            # A known sale may have been funded by an older un-timestamped buy.
            # Neither its cost nor broker inventory at this knowledge boundary can be reconstructed.
            uncertain_symbols = {symbol for symbol, _ in uncertain_strategies}
            empty = dict.fromkeys(("quantity", "cost", "averageCost", "realized", "unrealized", "value", "mark", "weightPct", "dividendCash"))
            positions = [p for p in positions if p["symbol"] not in uncertain_symbols]
            positions.extend({"symbol": symbol, **empty} for symbol in sorted(uncertain_symbols))
            previously_visible = uncertain_strategies.intersection(strategy_key(r) for r in rows)
            strategy_positions.extend({"symbol": symbol, "strategy": strategy, "sellableQuantity": None, **empty}
                                      for symbol, strategy in sorted(previously_visible))
            for pos in (*positions, *strategy_positions):
                pos["weightPct"] = None
            totals = dict.fromkeys(totals)
        payload = {"version": "2.0.0", "mode": mode, "asOf": as_of, "trades": [public_fill(r) for r in rows],
            "voidedTrades": [public_fill(r) for r in voids],
            "account": account_cash(conn, mode, as_of, totals, known_at), "distributions": distributions,
            "strategyPositions": strategy_positions,
            "positions": positions, "totals": totals, "notes": [
                "人民币现货按策略分别计算移动平均成本和 T+1 可售数量。买入费用计入对应策略成本，卖出费用从该策略回款扣除。账户按证券汇总各策略，历史未标注策略的成交归入“未分配”。",
                "估值采用研究截止日内已保存的未复权人民币日线，显示报价日和自然日滞后。缺少任何在仓标的报价时，组合总市值、未实现盈亏和权重均未知。",
                "账户现金包括外部资金流水、成交净现金流和券商实际到账的净分红。现金分红计入策略已实现收益，送转股摊薄策略平均成本。期初资金缺失时现金和总资产未知。",
                "成交来自人工录入的交割记录，停牌、节假日和成交明细请按交割单核实。研究实际在成交后才完成时，绑定的报告仅供事后复盘。",
                "日线快照按研究截止日筛选，历史数据可能经供应商修订。快照编号固定本次账本、估值和所用证据。"]}
        if known_at is not None:
            payload["account"]["unknownRecordedAtCount"] = len(unknown)
            return payload
        ref = retain_snapshot(conn, snapshots, payload)
    return {**payload, "snapshotId": ref}


def stored_snapshot(store, ref):
    with store.db.connect() as conn:
        payload = conn.scalar(select(snapshots.c.payload).where(snapshots.c.id == ref))
    if payload is None:
        raise HTTPException(404, "找不到这份组合快照。")
    return {**payload, "snapshotId": ref}


@router.post("/trades", status_code=201)
def add_trade(fill: Fill, request: Request, idempotency_key: str = Header(min_length=1, max_length=160)):
    return record_fill(request.app.state.store, idempotency_key, fill)


@router.get("")
def get_portfolio(request: Request, mode: Mode, asOf: Date, knownAt: AwareDatetime | None = None):
    report = portfolio(request.app.state.store, mode, asOf, known_at=knownAt)
    if knownAt is not None:
        report["knownAt"] = knownAt.isoformat()
    return report


@router.get("/snapshots/{ref}")
def get_snapshot(ref: str, request: Request):
    return stored_snapshot(request.app.state.store, ref)


class MonitorSetting(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = Field(strict=True)


@router.get("/sessions/{session_id}/trades")
def read_session_trades(session_id: str, request: Request, asOf: Date, knownAt: datetime | None = None):
    return session_trades(request.app.state.store, session_id, asOf, knownAt)


@router.get("/monitors")
def get_monitors(request: Request, mode: Mode):
    return read_monitors(request.app.state.store, mode)


@router.put("/monitors/{symbol}")
def configure_monitor(request: Request, mode: Mode, setting: MonitorSetting,
                      symbol: str = Path(pattern=r"^[0-9]{6}\.(SH|SZ|BJ)$")):
    return set_monitor(request.app.state.store, mode, symbol, setting.enabled)
