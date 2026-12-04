"""Editable chart presentation stored separately from immutable research evidence."""
from datetime import date
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import JSON, Column, ForeignKeyConstraint, Integer, String, Table, select, update
from sqlalchemy.dialects import postgresql, sqlite

from .store import price_series, schema

Period = Literal["day", "week", "month"]
Basis = Literal["raw", "qfq", "hfq"]
views = Table("research_chart_views", schema,
    Column("task", String(36), primary_key=True), Column("seq", Integer, primary_key=True),
    Column("period", String(5), primary_key=True), Column("adjustment", String(3), primary_key=True),
    Column("revision", Integer, nullable=False), Column("settings", JSON, nullable=False),
    ForeignKeyConstraint(["task", "seq"], ["research_price_series.task", "research_price_series.seq"]))
router = APIRouter()
PATH = "/api/research/tasks/{task}/evidence/{evidence}/chart/{period}"


class ChartModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Point(ChartModel):
    date: date
    price: float = Field(gt=0, allow_inf_nan=False)


class Layer(ChartModel):
    id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
    type: Literal["note", "segment", "rectangle"]
    label: str = Field(min_length=1, max_length=80)
    visible: bool = True
    points: list[Point] = Field(min_length=1, max_length=2)

    @model_validator(mode="after")
    def check_points(self):
        if len(self.points) != (1 if self.type == "note" else 2):
            raise ValueError("标注锚点数不正确")
        return self


class ChartSettings(ChartModel):
    revision: int = Field(default=0, ge=0)
    main: Literal["none", "MA", "BOLL"] = "none"
    oscillator: Literal["none", "MACD", "RSI"] = "none"
    volume: bool = True
    layers: list[Layer] = Field(default_factory=list, max_length=40)


def find_price_series(conn, task, evidence):
    # Evidence IDs are local to a research task. Keep the immutable event sequence as the foreign key.
    row = conn.execute(select(price_series.c.seq, price_series.c.snapshot).where(
        price_series.c.task == task, price_series.c.snapshot["evidence"].as_string() == evidence
    )).first()
    if row is None:
        raise HTTPException(404, "找不到这份行情证据。")
    return row


def _days(bars, period, adjustment):
    """Match the candle renderer. The first open, last close and all highs/lows must be observable."""
    groups = {}
    for bar in bars:
        day = date.fromisoformat(bar["date"])
        key = day
        if period == "week":
            key = day.isocalendar()[:2]
        elif period == "month":
            key = (day.year, day.month)
        groups.setdefault(key, []).append(bar)

    def has_prices(bar, *fields):
        return (adjustment == "raw" or bool(bar.get("adjFactor"))) and all(bar.get(f) is not None for f in fields)

    return {rows[-1]["date"] for rows in groups.values()
            if has_prices(rows[0], "open") and has_prices(rows[-1], "close")
            and all(has_prices(row, "high", "low") for row in rows)}


def _scope(conn, task, evidence, period, adjustment):
    seq, snapshot = find_price_series(conn, task, evidence)
    bars = snapshot["bars"]
    if adjustment != "raw":
        if snapshot.get("priceBasis") != "unadjusted" or not any(b.get("adjFactor") for b in bars):
            raise HTTPException(422, "快照缺少复权因子。")
        if adjustment == "qfq" and not bars[-1].get("adjFactor"):
            raise HTTPException(422, "期末复权因子缺失。")
    key = dict(task=task, seq=seq, period=period, adjustment=adjustment)
    meta = dict(researchId=task, evidence=evidence, symbol=snapshot["symbol"], period=period,
                adjustment=adjustment, source="manual", version=1)
    return key, meta, bars


def read_view(store, task, evidence, period, adjustment):
    with store.db.connect() as conn:
        key, meta, _ = _scope(conn, task, evidence, period, adjustment)
        row = conn.execute(select(views.c.revision, views.c.settings).filter_by(**key)).first()
    if row is None:
        return {**meta, **ChartSettings().model_dump()}
    return {**meta, **row.settings, "revision": row.revision}


def write_view(store, task, evidence, period, adjustment, settings):
    with store.db.begin() as conn:
        key, meta, bars = _scope(conn, task, evidence, period, adjustment)
        days = _days(bars, period, adjustment)
        if len({layer.id for layer in settings.layers}) != len(settings.layers):
            raise HTTPException(422, "标注编号重复。")
        if any(point.date.isoformat() not in days for layer in settings.layers for point in layer.points):
            raise HTTPException(422, "锚点日期不在本周期的证据中。")
        payload = settings.model_dump(mode="json", exclude={"revision"})
        values = dict(settings=payload, revision=settings.revision + 1)
        if settings.revision == 0:
            insert = postgresql.insert if conn.dialect.name == "postgresql" else sqlite.insert
            statement = insert(views).values(**key, **values).on_conflict_do_nothing()
        else:
            statement = update(views).filter_by(**key, revision=settings.revision).values(**values)
        if conn.execute(statement).rowcount != 1:
            raise HTTPException(409, "另一窗口已保存修改，请重新载入图层。")
    return {**meta, **payload, "revision": values["revision"]}


@router.get(PATH)
def get_chart(task: str, evidence: str, period: Period, request: Request, adjustment: Basis = "raw"):
    return read_view(request.app.state.store, task, evidence, period, adjustment)


@router.put(PATH)
def put_chart(task: str, evidence: str, period: Period, settings: ChartSettings, request: Request, adjustment: Basis = "raw"):
    return write_view(request.app.state.store, task, evidence, period, adjustment, settings)
