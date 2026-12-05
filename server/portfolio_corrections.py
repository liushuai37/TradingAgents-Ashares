"""Trade amendment receipts. Original executions and all superseded versions remain queryable."""
from contextlib import nullcontext

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import insert, select

from .portfolio import (UNASSIGNED_STRATEGY, Fill, checked_fill, fill_data, fills, ledger_query,
                        public_fill, strategy_holdings)
from .portfolio_ledger import corrections, cutoff_time, original_query
from .portfolio_distributions import distribution_movements, merge_movements, validate_distributions
from .portfolio_sessions import _change_monitor, balance, entry_instant, trade_links, utc_stamp, visible_trade_rows
from .store import request_hash, session_archives


class CorrectTrade(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    expectedRevision: int = Field(strict=True, ge=1)
    reason: str = Field(min_length=1, max_length=2000)
    replacement: Fill | None


def version_row(original, change):
    # A void retains the last effective terms so it remains discoverable by execution date.
    return {**original, **{k: change[k] for k in ("date", "time", "task", "research_date", "payload", "revision")},
            "corrected_at": change["recorded_at"], "correction_reason": change["reason"]}


def _changes(known_at):
    q = select(corrections)
    if known_at is not None:
        stamp = cutoff_time(known_at).isoformat(timespec="microseconds").replace("+00:00", "Z")
        q = q.where(corrections.c.recorded_at <= stamp)
    return q.order_by(corrections.c.trade, corrections.c.revision)


def trade_history(store, trade_id, *, known_at=None, connection=None):
    with (store.db.connect() if connection is None else nullcontext(connection)) as conn:
        original = conn.execute(original_query().where(fills.c.id == trade_id)).mappings().first()
        changes = conn.execute(_changes(known_at).where(corrections.c.trade == trade_id)).mappings().all()
        if not original or (known_at is not None and not changes and not visible_trade_rows([original], known_at)[0]):
            raise HTTPException(404, "找不到在此时点可见的成交。")
        first = previous = public_fill(original)
        receipts = []
        for change in changes:
            replacement = None if change["voided"] else public_fill(version_row(original, change))
            receipts.append({"tradeId": trade_id, "revision": change["revision"], "reason": change["reason"],
                             "recordedAt": change["recorded_at"], "previous": previous, "replacement": replacement})
            previous = replacement
        return {"tradeId": trade_id, "revision": receipts[-1]["revision"] if receipts else 1,
                "original": first, "corrections": receipts}


def session_trade_messages(conn, session_id, day, known_at):
    changed = {}
    q = _changes(known_at).join(trade_links, trade_links.c.trade == corrections.c.trade)
    for change in conn.execute(q.where(trade_links.c.session_id == session_id)).mappings():
        changed.setdefault(change["trade"], []).append(change)
    messages = []
    q = original_query().where(trade_links.c.session_id == session_id).order_by(fills.c.seq)
    for original in conn.execute(q).mappings():
        prior_day = None
        for change in [None, *changed.get(original["id"], [])]:
            row = version_row(original, change) if change else original
            inside = row["date"] <= day
            if (inside or (prior_day and prior_day <= day)) and visible_trade_rows([row], known_at)[0]:
                trade = public_fill(row)
                stamp = trade["correctedAt"] or trade["recordedAt"]
                kind = "recorded" if not change else "voided" if change["voided"] else "corrected"
                if kind == "voided":
                    description = "该笔成交已作废。"
                elif not inside:
                    description = "更正后的成交日期已移出所选区间。"
                else:
                    side = "买入" if trade["side"] == "buy" else "卖出"
                    description = (f'{trade["actualAt"]} {trade["symbol"]} {side} {trade["quantity"]} 股，'
                                   f'价格 {trade["price"]} 元。' + (trade.get("judgment") or ""))
                if change:
                    description += f' 更正依据：{change["reason"]}'
                messages.append({"type": "trade." + kind, "tradeId": trade["id"], "actualAt": trade["actualAt"],
                                 "recordedAt": stamp, "revision": trade["revision"], "text": description})
            prior_day = row["date"]
    # Stable ties follow original ledger sequence and then amendment revision.
    def message_time(message):
        instant = entry_instant(message["recordedAt"])
        return instant is None, instant
    return sorted(messages, key=message_time)


def _validate_inventory(conn, mode, symbol, strategy, change):
    rows = merge_movements(conn.execute(ledger_query(mode).where(fills.c.symbol == symbol)).mappings(),
                           distribution_movements(conn, mode, symbol=symbol))
    sleeve = [r for r in rows if r["payload"].get("strategy", UNASSIGNED_STRATEGY) == strategy]
    strategy_holdings(sleeve)  # Replay all subsequent sales, including same-day T+1 availability.
    owner, quantity = None, 0
    for row in sleeve:
        if quantity and owner != row["session_id"]:
            raise HTTPException(409, "更正后的连续持仓涉及两个研究会话，请核对成交日期、数量和后续交易。")
        owner = row["session_id"]
        quantity += balance(row)
    if quantity and conn.scalar(select(session_archives.c.session_id).where(session_archives.c.session_id == owner)):
        raise HTTPException(409, "此次更正会在已归档会话中留下未平仓股数，请核对后续成交。")
    validate_distributions(conn, mode, symbol)
    if sum(balance(r) for r in rows) > 0:
        _change_monitor(conn, mode, symbol, True, "correction", change["date"], change["trade"],
                        recorded_at=change["recorded_at"])


def correct_trade(store, trade_id, key, data, *, connection=None):
    proposed = fill_data(data.replacement) if data.replacement else None
    fingerprint = request_hash([trade_id, data.expectedRevision, data.reason, proposed], None)
    with (store._write() if connection is None else nullcontext(connection)) as conn:
        prior = conn.execute(select(corrections.c.fingerprint, corrections.c.revision)
                             .where(corrections.c.request_key == key)).first()
        if prior:
            if prior.fingerprint != fingerprint:
                raise HTTPException(409, "该提交标识已用于其他成交更正。")
            history = trade_history(store, trade_id, connection=conn)
            return history["corrections"][prior.revision - 2]
        row = conn.execute(ledger_query().where(fills.c.id == trade_id)).mappings().first()
        if row is None:
            if conn.scalar(select(fills.c.id).where(fills.c.id == trade_id)):
                raise HTTPException(409, "这笔成交已作废。")
            raise HTTPException(404, "找不到这笔成交。")
        if row["revision"] != data.expectedRevision:
            raise HTTPException(409, "该成交版本已变化，请刷新后核对。")
        previous = public_fill(row)
        if proposed is None:
            terms = {k: row[k] for k in ("date", "time", "task", "research_date", "payload")}
        else:
            if (data.replacement.mode, data.replacement.symbol, data.replacement.strategy) != (
                    row["mode"], row["symbol"], previous["strategy"]) or (
                    data.replacement.sessionId and data.replacement.sessionId != row["session_id"]):
                raise HTTPException(422, "替换成交须属于原数据模式、股票、策略和会话。归属录错可作废后重新录入。")
            # Session ownership is carried by trade_links, including auto-assigned and legacy fills.
            proposed["sessionId"] = row["session_id"]
            terms = checked_fill(conn, data.replacement, proposed)
            fields = {k: terms["payload"][k] for k in Fill.model_fields}
            if fields == {**{k: row["payload"].get(k) for k in Fill.model_fields},
                          "strategy": previous["strategy"], "sessionId": row["session_id"]}:
                raise HTTPException(422, "替换内容与当前成交相同。")
        change = dict(trade=trade_id, revision=row["revision"] + 1, request_key=key, fingerprint=fingerprint,
                      recorded_at=utc_stamp(), reason=data.reason, voided=proposed is None, **terms)
        # Caller may be inside a proposal transaction and handle a rejection without rolling back its own work.
        with conn.begin_nested():
            conn.execute(insert(corrections).values(**change))
            _validate_inventory(conn, row["mode"], row["symbol"], previous["strategy"], change)
        return {"tradeId": trade_id, "revision": change["revision"], "recordedAt": change["recorded_at"],
                "reason": change["reason"], "previous": previous,
                "replacement": public_fill(version_row(row, change)) if proposed is not None else None}
