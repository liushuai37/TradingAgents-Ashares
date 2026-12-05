"""Daily SW2021 L1 strength in the stock's effective industry, measured against CSI 300."""

import json
import re
from datetime import date
from hashlib import sha256
from math import isfinite

from .contract import Capabilities

ID = "sector-rotation"
SAMPLING = "1d"
RULE = "sw2021-l1-top5/1"
KINDS = ("sectorTopEntry", "sectorTopExit")
BENCHMARK = "000300.SH"
OPERATIONS = ("getSnapshot", "getEvents", "replay")
CAPABILITIES = Capabilities(
    ID,
    "板块轮动",
    "按历史行业归属核对申万一级行业强弱、前五进出和相对沪深300表现。",
    ID,
    (SAMPLING,),
    OPERATIONS,
    (ID,),
    ("query_framework_state", "query_framework_events"),
)


def definition(symbol):
    if not isinstance(symbol, str) or not re.fullmatch(r"[0-9]{6}\.(SH|SZ|BJ)", symbol):
        raise ValueError("板块轮动需要有效的 A 股证券代码。")
    return {
        "frameworkId": ID,
        "symbol": symbol,
        "samplingPeriod": SAMPLING,
        "ruleVersion": RULE,
        "parameters": {
            "classification": "SW2021",
            "level": "L1",
            "benchmark": BENCHMARK,
            "topN": 5,
        },
        "operations": list(OPERATIONS),
    }


def digest(value):
    raw = json.dumps(
        value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    )
    return sha256(raw.encode()).hexdigest()


def iso(value):
    if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
        raise ValueError("行业轮动交易日期格式无效。")
    return value


def number(value, field):
    if value is None:
        return None
    if type(value) not in (int, float) or not isfinite(value):
        raise ValueError("行业行情必须为有效数字或缺失值。")
    if (
        field == "pct"
        and value < -100
        or field == "close"
        and value <= 0
        or field == "amount"
        and value < 0
    ):
        raise ValueError("行业涨跌幅、成交额或收盘价超出有效范围。")
    return value


def normalize(payload):
    """Keep only contemporaneous inputs. In particular, omit full-window forward outcome columns."""
    definition(payload["symbol"])
    source = payload["source"]
    if payload.get("benchmark") != BENCHMARK or not isinstance(source, str) or not source.strip():
        raise ValueError("板块轮动需要明确的行情源和沪深300基准。")
    end = iso(payload["asOf"])
    catalog = payload["sectors"]
    if not isinstance(catalog, list) or len(catalog) != 31:
        raise ValueError("需要申万2021版全部31个一级行业目录。")
    codes = []
    for s in catalog:
        if (
            not isinstance(s, dict)
            or not isinstance(s.get("code"), str)
            or not re.fullmatch(r"\d{6}\.SI", s["code"])
            or s["code"] in codes
            or not isinstance(s.get("name"), str)
            or not s["name"].strip()
        ):
            raise ValueError("行业目录存在缺字段或重复代码。")
        codes.append(s["code"])
    order = sorted(range(len(codes)), key=codes.__getitem__)
    sectors = [{"code": codes[i], "name": catalog[i]["name"]} for i in order]
    days, memberships = [], []
    for row in payload["days"]:
        d = iso(row["date"])
        if d < "2021-12-13" or d > end or days and d <= days[-1]["date"]:
            raise ValueError("申万交易日期越界、重复或未排序。")
        raw = {"date": d, "benchmarkClose": number(row["benchmarkClose"], "close")}
        for field in ("pct", "close", "amount"):
            values = row[field]
            if not isinstance(values, list) or len(values) != len(codes):
                raise ValueError("行业行情列与目录不匹配。")
            raw[field] = [number(values[i], field) for i in order]
        industry = row["industryCodes"]
        if (
            not isinstance(industry, list)
            or any(c not in codes for c in industry)
            or len(set(industry)) != len(industry)
        ):
            raise ValueError("归属行业必须来自同版一级行业目录且唯一列出。")
        memberships.append(sorted(industry))
        days.append(raw)
    if not days or not any(p is not None for r in days for p in r["pct"]):
        raise ValueError("所选区间缺少行业行情。")
    return {"sectors": sectors, "days": days, "benchmark": BENCHMARK}, memberships


def rows_for(market, memberships):
    sectors = market["sectors"]
    by_code = {s["code"]: i for i, s in enumerate(sectors)}
    previous_close = None
    for raw, industry in zip(market["days"], memberships, strict=True):
        i = by_code[industry[0]] if len(industry) == 1 else None
        pct = raw["pct"]
        order = sorted(
            (j for j in range(len(pct)) if pct[j] is not None), key=lambda j: (-pct[j], j)
        )
        complete = len(order) == len(sectors)
        rank = order.index(i) + 1 if i is not None and complete else None
        top = order[:5] if complete else []
        sector_pct = pct[i] if i is not None else None
        close = raw["benchmarkClose"]
        benchmark_pct = (close / previous_close - 1) * 100 if previous_close and close else None
        previous_close = close
        coverage = "complete" if complete else "partial"
        if i is None:
            coverage = "membership_ambiguous" if industry else "membership_missing"
        yield {
            **raw,
            "industryCodes": industry,
            "industryCode": sectors[i]["code"] if i is not None else None,
            "industryName": sectors[i]["name"] if i is not None else None,
            "coverage": coverage,
            "top": top,
            "rankedCount": len(order),
            "rank": rank,
            "inTopFive": rank <= 5 if rank else None,
            "industryPct": sector_pct,
            "industryClose": raw["close"][i] if i is not None else None,
            "benchmarkPct": benchmark_pct,
            "relativePp": sector_pct - benchmark_pct
            if sector_pct is not None and benchmark_pct is not None
            else None,
        }


def transition(previous, current):
    """Return (determinate, event). A single day, a missing industry or a partial ranking is indeterminate."""
    if not previous or previous["coverage"] != "complete" or current["coverage"] != "complete":
        return False, None
    if (
        previous["industryCode"] != current["industryCode"]
        or previous["inTopFive"] == current["inTopFive"]
    ):
        return True, None
    entering = current["inTopFive"]
    kind = KINDS[0 if entering else 1]
    return True, {
        "id": f"{kind}-{current['industryCode']}-{current['date']}",
        "kind": kind,
        "date": current["date"],
        "direction": "bullish" if entering else "bearish",
        "industryCode": current["industryCode"],
        "industryName": current["industryName"],
        "previousRank": previous["rank"],
        "rank": current["rank"],
        "industryPct": current["industryPct"],
    }


class SectorRotation:
    def get_capabilities(self):
        return CAPABILITIES

    def states(self, conn, symbol=None, **kwargs):
        from server.sector_rotation import states

        return states(conn, symbol, **kwargs)

    def get_snapshot(self, conn, state_id, as_of=None, **kwargs):
        from server.sector_rotation import get_snapshot

        return get_snapshot(conn, state_id, as_of, **kwargs)

    replay = get_snapshot

    def get_events(self, conn, state_id, as_of=None, **kwargs):
        from server.sector_rotation import get_events

        return get_events(conn, state_id, as_of, **kwargs)
