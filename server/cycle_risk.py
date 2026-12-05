"""Evidence of alerts that actually occurred during the reviewed session's strategy positions."""

from datetime import UTC, date, datetime, time

from sqlalchemy import select

from . import position_exit, position_risk
from .market_collection import SHANGHAI
from .portfolio import UNASSIGNED_STRATEGY
from .portfolio_sessions import balance


def position_alerts(conn, session, rows, as_of, now):
    """Use the original alert and rule, including after a sale, reconfiguration or withdrawal."""
    end = min(now, datetime.combine(date.fromisoformat(as_of), time.max, SHANGHAI))
    intervals, open_cycles, quantities = {}, {}, {}
    for row in rows:
        at = datetime.fromisoformat(f"{row['date']}T{row['time']}+08:00")
        strategy = row["payload"].get("strategy", UNASSIGNED_STRATEGY)
        quantity = quantities.get(strategy, 0)
        if quantity == 0:
            open_cycles[strategy] = row["id"]
            intervals[row["id"]] = [at, end]
        quantities[strategy] = quantity + balance(row)
        if quantities[strategy] == 0:
            intervals[open_cycles.pop(strategy)][1] = min(at, end)
    if not intervals:
        return []

    alerts = []
    for module, source in ((position_risk, "fixed_price"), (position_exit, "dynamic_exit")):
        rules, events = module.rules, module.evaluations
        include = events.c.alert_id.is_not(None)
        if source == "dynamic_exit":
            include |= events.c.entry_key.startswith("event/") & events.c.payload[
                "relatedAlertId"
            ].as_string().is_not(None)
        query = (
            select(
                rules.c.payload.label("rule"),
                rules.c.cycle,
                events.c.recorded,
                events.c.payload.label("evaluation"),
            )
            .select_from(events.join(rules, events.c.revision == rules.c.revision))
            .where(
                rules.c.mode == session["mode"],
                rules.c.symbol == session["symbol"],
                rules.c.session == session["id"],
                rules.c.cycle.in_(intervals),
                events.c.recorded
                <= end.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z"),
                include,
            )
            .order_by(events.c.recorded, events.c.seq)
        )
        for row in conn.execute(query):
            instant = datetime.fromisoformat(row.recorded)
            left, right = intervals[row.cycle]
            if not left <= instant <= right:
                continue
            rule, ev = row.rule, row.evaluation
            if source == "fixed_price":
                label = "止损" if ev["state"] == "stop_loss" else "止盈"
                message = f"{label}阈值 {ev['threshold']} 元，核实报价 {ev['quote']['price']} 元。"
            else:
                event = ev["event"]
                target = event["before"] if ev["state"] == "withdrawn" else event["after"]
                label = {"channel_exit": "通道退出", "protective_stop": "保护性退出"}[
                    target["reason"]
                ]
                message = f"{event['tradeDate']} 海龟 {rule['variant']} {label}，后复权收盘 {target['price']}。{ev['reason']}"
            alerts.append(
                {
                    "source": source,
                    "kind": ev["state"],
                    "day": instant.astimezone(SHANGHAI).date().isoformat(),
                    "message": message,
                    "firstAt": row.recorded,
                    "lastAt": row.recorded,
                    "strategy": rule["strategy"],
                    "alertId": ev.get("alertId"),
                    "relatedAlertId": ev.get("relatedAlertId"),
                    "riskEvidence": {"rule": rule, "evaluation": ev},
                }
            )
    return sorted(alerts, key=lambda alert: alert["firstAt"])
