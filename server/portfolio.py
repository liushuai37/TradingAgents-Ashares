"""Manual A-share cash equity fills and reproducible end-of-day portfolio valuations."""
from dataclasses import dataclass
from datetime import date as Date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import JSON, Column, ForeignKey, Integer, MetaData, String, Table, insert, inspect, select

from .snapshots import retain_snapshot
from .store import events, price_series, schema, tasks

router = APIRouter(prefix="/api/research/portfolio")
Mode = Literal["offline", "tushare"]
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
    date: Date
    time: str = Field(pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$")
    side: Literal["buy", "sell"]
    quantity: int = Field(strict=True, gt=0, le=1_000_000_000)
    price: Decimal = Field(gt=0, max_digits=13, decimal_places=4)
    fees: Decimal = Field(ge=0, max_digits=14, decimal_places=2)
    judgment: str = Field(min_length=1, max_length=2000)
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
    return {**row["payload"], "price": float(row["payload"]["price"]), "fees": float(row["payload"]["fees"]),
            "id": row["id"], "researchDate": row["research_date"]}


def ledger_query(mode):
    return select(fills).where(fills.c.mode == mode).order_by(fills.c.date, fills.c.time, fills.c.seq)


@dataclass
class Holding:
    quantity: int = 0
    today_buys: int = 0
    day: str = ""
    cost: Decimal = Decimal(0)
    realized: Decimal = Decimal(0)
    fees: Decimal = Decimal(0)
    net_cash: Decimal = Decimal(0)

    def apply(self, fill):
        day, quantity = fill["date"], fill["quantity"]
        amount, fees_paid = quantity * Decimal(fill["price"]), Decimal(fill["fees"])
        if day != self.day:
            self.day, self.today_buys = day, 0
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


def holdings(rows):
    positions = {}
    for row in rows:
        symbol = row["symbol"]
        if symbol not in positions:
            positions[symbol] = Holding()
        positions[symbol].apply(row["payload"])
    return positions


def record_fill(store, key, fill):
    data = fill.model_dump(mode="json")
    data.update(price=format(fill.price.normalize(), "f"), fees=format(fill.fees.normalize(), "f"))
    if len(data["time"]) == 5:
        data["time"] += ":00"
    with store._write() as conn:
        existing = conn.execute(select(fills).where(fills.c.request_key == key)).mappings().first()
        if existing:
            if any(existing["payload"].get(field) != value for field, value in data.items()):
                raise HTTPException(409, "此提交标识已用于另一笔成交。")
            return public_fill(existing)
        research_date, completed_at = check_observation(conn, fill)
        execution = datetime.fromisoformat(f"{data['date']}T{data['time']}+08:00")
        if execution > datetime.now(timezone.utc):
            raise HTTPException(422, "人工成交时间不得晚于当前时间。")
        timing = research_timing(completed_at, execution) if fill.taskId else "unlinked"
        data.update(researchAvailableAt=completed_at, researchTiming=timing)
        row = dict(id=str(uuid4()), request_key=key, mode=fill.mode, symbol=fill.symbol, date=data["date"],
                   time=data["time"], task=fill.taskId, research_date=research_date, payload=data)
        conn.execute(insert(fills).values(**row))
        # Recheck every later sale too. The existing write transaction serializes concurrent fills.
        holdings(conn.execute(ledger_query(fill.mode).where(fills.c.symbol == fill.symbol)).mappings())
        return public_fill(row)


def mark_candidates(conn, mode, as_of, symbols):
    if not symbols:
        return
    query = (select(price_series.c.task, price_series.c.snapshot, tasks.c.input)
             .join(tasks, tasks.c.id == price_series.c.task)
             .where(tasks.c.status == "succeeded", tasks.c.input["mode"].as_string() == mode,
                    tasks.c.input["date"].as_string() <= as_of,
                    price_series.c.snapshot["symbol"].as_string().in_(symbols))
             .order_by(tasks.c.input["date"].as_string(), tasks.c.created_at, tasks.c.id, price_series.c.seq))
    for task, series, task_input in conn.execute(query):
        if series.get("currency") == "CNY" and series.get("priceBasis") == "unadjusted":
            yield task, series, task_input["date"]


def marks(conn, mode, as_of, symbols):
    selected = {}
    for task, series, cutoff in mark_candidates(conn, mode, as_of, symbols):
        symbol = series["symbol"]
        for bar in series["bars"]:
            price, day = bar.get("close"), bar["date"]
            if price is None or price <= 0 or day > cutoff:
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
            "unrealized": rounded(profit), "value": rounded(value), "mark": mark,
            "weightPct": rounded(weight, "0.0001")}


def report_positions(book, quotes):
    values = {s: marked_value(h, quotes.get(s)) for s, h in book.items()}
    market_value = None if None in values.values() else sum(values.values(), Decimal(0))
    result = [position(s, book[s], quotes.get(s), values[s], market_value) for s in sorted(book)]
    totals = {label: sum((getattr(h, field) for h in book.values()), Decimal(0))
              for label, field in (("cost", "cost"), ("realized", "realized"), ("fees", "fees"), ("netCashFlow", "net_cash"))}
    unrealized = None if market_value is None else market_value - totals["cost"]
    totals.update(value=market_value, unrealized=unrealized,
                  pnl=None if unrealized is None else totals["realized"] + unrealized)
    return result, {key: rounded(n) for key, n in totals.items()}


def portfolio(store, mode, day):
    check_day(day)
    as_of = day.isoformat()
    with store._write() as conn:
        rows = conn.execute(ledger_query(mode).where(fills.c.date <= as_of)).mappings().all()
        book = holdings(rows)
        quotes = marks(conn, mode, as_of, [symbol for symbol, h in book.items() if h.quantity])
        positions, totals = report_positions(book, quotes)
        payload = {"version": "1.0.0", "mode": mode, "asOf": as_of, "trades": [public_fill(r) for r in rows],
            "positions": positions, "totals": totals, "notes": [
                "人民币现货账本按逐笔移动平均成本计算。买入实际费用计入成本，卖出实际费用扣减回款；同一时间的成交按录入先后处理。",
                "估值采用研究截止日内已保存的未复权人民币日线，显示报价日和自然日滞后。缺少任何在仓标的报价时，组合总市值、未实现盈亏和权重均未知。",
                "净现金流仅累计成交收支。分红、送转、税务调整和资金划拨尚未计入，涉及公司行为时需按交割记录另行核对。",
                "成交来自人工录入的交割记录，停牌、节假日和成交明细请按交割单核实。研究实际在成交后才完成时，绑定的报告仅供事后复盘。",
                "日线快照按研究截止日筛选，历史数据可能经供应商修订。快照编号固定本次账本、估值和所用证据。"]}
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
def get_portfolio(request: Request, mode: Mode, asOf: Date):
    return portfolio(request.app.state.store, mode, asOf)


@router.get("/snapshots/{ref}")
def get_snapshot(ref: str, request: Request):
    return stored_snapshot(request.app.state.store, ref)
