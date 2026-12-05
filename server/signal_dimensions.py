"""Collect attributable stock evidence that had actually reached the desk by the trigger time."""
from datetime import date, datetime, timedelta, timezone

from sqlalchemy import select

from .market_collection import SHANGHAI
from .store import dataset_tables, events, extension_evidence, run_checkpoints, task_states, tasks


DIMENSIONS = {"news": "新闻", "announcements": "公告", "policy": "政策", "sentiment": "情绪",
              "fundamentals": "基本面", "funds": "资金"}
# Only these stock-level facts have a defined interpretation in the collector.
# Each sample must contain at least one of the listed values, not merely a stock and date.
TABLES = {
    "anns_d": ("announcements", "ann_date", {"title": "标题"}),
    "limit_list_d": ("sentiment", "trade_date", {"limit": "涨跌停或炸板状态"}),
    "fina_indicator": ("fundamentals", "ann_date", {"roe": "ROE（%）", "eps": "每股收益（元）", "bps": "每股净资产（元）"}),
    "income": ("fundamentals", "ann_date", {"revenue": "营业收入（元）", "total_revenue": "营业总收入（元）",
                                           "n_income": "净利润（元）"}),
    "balancesheet": ("fundamentals", "ann_date", {"total_assets": "总资产（元）", "total_liab": "总负债（元）"}),
    "cashflow": ("fundamentals", "ann_date", {"n_cashflow_act": "经营现金净流量（元）"}),
    "forecast": ("fundamentals", "ann_date", {"type": "预告类型", "net_profit_min": "净利润下限（万元）"}),
    "express": ("fundamentals", "ann_date", {"revenue": "营业收入（元）", "n_income": "净利润（元）"}),
    "fina_audit": ("fundamentals", "ann_date", {"audit_result": "审计意见"}),
    "daily_basic": ("fundamentals", "trade_date", {"pe_ttm": "滚动市盈率", "pb": "市净率"}),
    "moneyflow": ("funds", "trade_date", {"net_mf_amount": "个股资金净流入（万元）", "buy_lg_amount": "大单买入（万元）"}),
    "margin_detail": ("funds", "trade_date", {"rzye": "融资余额（元）", "rzmre": "融资买入额（元）"}),
    "top_list": ("funds", "trade_date", {"net_amount": "龙虎榜净买入（元）", "l_buy": "榜单买入（元）"}),
}
TOOLS = ("news", "article", "dragon_disclosures")


def _day(value):
    if not isinstance(value, str):
        return None
    try:
        return date.fromisoformat(value).isoformat()
    except ValueError:
        return None


def _instant(value, local=False):
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value)
        if stamp.tzinfo is None and local:
            return stamp.replace(tzinfo=SHANGHAI)
        return stamp if stamp.tzinfo else None
    except ValueError:
        return None


def _table_reading(dataset, row, symbol, day, at):
    dimension, date_field, values = TABLES[dataset]
    observation = _day(row.get(date_field))
    if not observation or row.get("ts_code") != symbol:
        return None
    if dataset in ("income", "balancesheet", "cashflow") and row.get("f_ann_date"):
        actual = _day(row["f_ann_date"])
        if not actual:
            return None
        observation = max(observation, actual)
    if observation > day:
        return None
    if dataset == "anns_d" and row.get("rec_time"):
        recorded = _instant(row["rec_time"], local=True)
        if not recorded or recorded > at or recorded.astimezone(SHANGHAI).date().isoformat() > day:
            return None
    details = [f"{label} {row[k]}" for k, label in values.items() if row.get(k) not in ("", None)]
    if details:
        return dimension, observation, dataset + " · " + "，".join(details)
    return None


def _table_observations(snap, symbol, day, at):
    dataset, fields = snap.get("dataset"), snap.get("fields")
    if dataset not in TABLES or snap.get("symbol") != symbol or not isinstance(fields, list):
        return
    for row in snap.get("rows") or []:
        if isinstance(row, list) and len(row) == len(fields):
            found = _table_reading(dataset, dict(zip(fields, row)), symbol, day, at)
            if found:
                yield found


def _tool_observations(snap, symbol, day, at):
    tool = snap.get("tool")
    data = snap.get("payload")
    if not isinstance(data, dict):
        return
    if tool == "dragon_disclosures" and data.get("symbol") == symbol:
        for row in data.get("disclosures") or []:
            if isinstance(row, dict):
                found = _table_reading("top_list", row, symbol, day, at)
                if found:
                    yield found
        return
    if tool == "news" and data.get("symbol") == symbol:
        articles = data.get("articles") or []
    elif tool == "article" and symbol in (data.get("instruments") or []):
        articles = [data]
    else:
        return
    for article in articles:
        if not isinstance(article, dict):
            continue
        published = _instant(article.get("published_at"))
        available = _instant(article.get("available_at")) if article.get("available_at") else published
        if not published or not available or max(published, available) > at:
            continue
        observation = max(published, available).astimezone(SHANGHAI).date().isoformat()
        title = article.get("title")
        if observation > day or not title:
            continue
        yield "news", observation, " · ".join(filter(None, (article.get("publisher"), title)))
        if article.get("sentiment"):
            yield "sentiment", observation, f"新闻标注情绪 {article['sentiment']} · {title}"
    # News about a policy does not establish a retained primary policy document.


def _visible(conn, table, mode, symbol, day, boundary):
    success = select(task_states.c.seq).where(task_states.c.task == tasks.c.id, task_states.c.status == "succeeded",
                                             task_states.c.recorded_at <= boundary).exists()
    checkpoint = select(run_checkpoints.c.task).where(run_checkpoints.c.task == tasks.c.id,
                                                      run_checkpoints.c.created_at <= boundary).exists()
    e = events.c.envelope["event"]
    category = (table.c.snapshot["dataset"].as_string().in_(TABLES) if table is dataset_tables else
                table.c.snapshot["tool"].as_string().in_(TOOLS))
    query = (select(table.c.task, table.c.snapshot, events.c.envelope["ts"].as_string(), tasks.c.input["date"].as_string())
             .select_from(table.join(tasks, tasks.c.id == table.c.task)
                          .join(events, (events.c.task == table.c.task) & (events.c.seq == table.c.seq)))
             .where(category, tasks.c.status == "succeeded", tasks.c.input["mode"].as_string() == mode,
                    tasks.c.input["symbol"].as_string() == symbol, tasks.c.input["date"].as_string() <= day,
                    tasks.c.created_at.is_(None) | (tasks.c.created_at <= boundary), success | checkpoint,
                    e["type"].as_string() == "tool.completed", e["evidence"].as_string() == table.c.snapshot["evidence"].as_string()))
    return conn.execute(query)


def dimensions_at(conn, mode, symbol, day, known_at, *, captures=()):
    day = date.fromisoformat(day) if isinstance(day, str) else day
    if known_at.tzinfo is None:
        raise ValueError("触发知识时点须含时区")
    cutoff = min(day, known_at.astimezone(SHANGHAI).date()).isoformat()
    boundary = known_at.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
    sources = {key: [] for key in DIMENSIONS}
    for table, read in ((dataset_tables, _table_observations), (extension_evidence, _tool_observations)):
        for run, snap, event_time, run_day in _visible(conn, table, mode, symbol, cutoff, boundary):
            stamp = _instant(event_time)
            if not stamp or stamp > known_at or not snap.get("source") or not snap.get("evidence"):
                continue
            view_day = _day(snap.get("asOf") or run_day)
            if not view_day or view_day > min(run_day, cutoff):
                continue
            newest = {}
            for dim, as_of, summary in read(snap, symbol, view_day, known_at):
                if dim not in newest or as_of > newest[dim][0]:
                    newest[dim] = (as_of, summary)
            for dim, (as_of, summary) in newest.items():
                ref = {"runId": run, "evidence": snap["evidence"], "source": snap["source"],
                       "asOf": as_of, "summary": summary[:320]}
                entries = sources[dim]
                entries.append(((as_of, stamp, run, snap["evidence"]), ref))
                entries.sort(key=lambda pair: pair[0], reverse=True)
                del entries[3:]
    if mode == "tushare":
        notices = sources["announcements"]
        notices.extend(_public_notices(conn, symbol, cutoff, boundary, known_at))
        notices.sort(key=lambda pair: pair[0], reverse=True)
        del notices[3:]
    for instance, observation, _, header in captures:
        if header.get("frameworkId") != "dragon-tiger" or header.get("symbol") != symbol:
            continue
        at = _instant(header.get("availableAt"))
        last = (header.get("summary") or {}).get("lastListedObservation")
        if not at or at > known_at or not last or not (listed := _day(last.get("date"))) or listed > cutoff:
            continue
        for reason in last["reasons"]:
            facts = [f"{label} {reason[field]} 元" for field, label in (
                ("buy", "榜单买入"), ("sell", "榜单卖出"), ("net", "榜单净买入")
            ) if reason.get(field) is not None]
            if not facts:
                continue
            ref = {"sourceKind": "framework", "observationId": observation, "instanceId": instance,
                   "source": header.get("source") or "龙虎榜披露归档", "evidence": observation,
                   "asOf": listed, "summary": (reason["reason"] + " · " + "，".join(facts))[:320]}
            entries = sources["funds"]
            entries.append(((listed, at, instance, observation), ref))
            entries.sort(key=lambda pair: pair[0], reverse=True)
            del entries[3:]
            break
    return [{"dimension": key, "label": label, "status": "captured" if sources[key] else "missing",
             "sources": [ref for _, ref in sources[key]]} for key, label in DIMENSIONS.items()]


def _public_notices(conn, symbol, day, boundary, at):
    from .position_announcements import ANNOUNCEMENTS
    from .position_risk import _hash

    polls = ANNOUNCEMENTS.tables.polls
    earliest = (date.fromisoformat(day) - timedelta(days=ANNOUNCEMENTS.window - 1)).isoformat()
    # A successful empty or corrected packet supersedes older packets for this window.
    poll = conn.execute(select(polls.c.recorded, polls.c.coverage, polls.c.rows).where(
        polls.c.symbol == symbol, polls.c.recorded <= boundary,
        polls.c.coverage["state"].as_string().in_(("empty", "observed")),
        polls.c.coverage["from"].as_string() <= day, polls.c.coverage["to"].as_string() >= earliest,
    ).order_by(polls.c.recorded.desc(), polls.c.seq.desc()).limit(1)).first()
    if not poll:
        return
    available = _instant(poll.coverage.get("availableAt"))
    checked = _instant(poll.recorded)
    if not available or not checked or not available <= checked <= at:
        return
    for raw in poll.rows:
        fact = _table_reading("anns_d", raw, symbol, day, at)
        if not fact or fact[1] < earliest:
            continue
        _, ann, summary = fact
        digest = _hash(raw)
        ref = {"sourceKind": "announcement", "evidence": digest, "asOf": ann,
               "summary": summary[:320], "source": poll.coverage["sourceName"] + " · anns_d",
               "notice": {"raw": raw, "availableAt": poll.coverage["availableAt"],
                          "checkedAt": poll.recorded, "dataVersion": poll.coverage["dataVersion"]}}
        yield (ann, checked, "anns_d", digest), ref
