"""Held-stock company announcement index, with conservative headline-only review flags."""

import re
import unicodedata
from datetime import date, datetime, time
from functools import partial
from hashlib import sha256
from urllib.parse import urlsplit

from . import position_disclosures as ledger, position_risk as risk
from .held_disclosure_tables import DisclosureSource, ledger_tables
from .market_collection import SHANGHAI

LABELS = {
    "risk_warning": "风险警示实施公告待复核",
    "delisting": "终止上市或进入退市整理期公告待复核",
    "investigation": "发行人立案调查公告待复核",
    "risk_warning_removed": "风险警示撤销公告",
    "possible": "可能、拟议或申请事项",
    "progress": "相关事项进展或说明",
    "negated": "否定或澄清表述",
    "other": "其他公告",
}
MATERIAL = frozenset({"risk_warning", "delisting", "investigation"})
FIELDS = {"ann_date", "ts_code", "name", "title", "url", "rec_time"}
RISK_WARNING = r"(?:退市|其他|交易)?风险警示"
STOCK = r"(?:(?:本?公司|上市公司)?(?:A股)?股票(?:交易)?)"
REGULATOR = r"(?:中国证监会|(?:中国)?证券监督管理委员会|证监会)"
OTHERS = re.compile(
    r"董事|监事|经理|高管|高级管理人员|董秘|法定代表人|负责人|原任|前任|控制人|股东"
    r"|子公司|参股公司|关联[方人]|关联公司|担保[方人]|被担保|担保对象|担保公司|交易对[手方]|重组对方"
    r"|债券|可转债|基金|受托人|合作方|债务人|客户|供应商"
)


def classify(title, name=None):
    """Classify the issuer's own explicit headline, without inferring facts from its document."""
    text = unicodedata.normalize("NFKC", title)
    text = re.sub(r"[\s《》〈〉“”]", "", text).strip()
    if name:
        issuer = re.sub(r"\s", "", unicodedata.normalize("NFKC", name))
        text = text.removeprefix(issuer + ":")
        if text.startswith(issuer + "关于"):
            text = text[len(issuer) :]
    text = text.removeprefix("关于")
    if not re.search(r"风险警示|退市整理|终止上市|终止.*股票上市|立案", text):
        return "other"
    if OTHERS.search(text):
        return "other"
    if re.search(
        r"未(?:被|能|获|批准|撤销|收到|实施|予以|进入|触及|涉及|立案|对.*立案)|不(?:会|予|同意|符合|撤销|存在|涉及|触及|实施|进入)|无.{0,6}(?:风险|情形)|否认|澄清",
        text,
    ):
        return "negated"
    if re.search(
        r"可能|或将|或被|拟|申请|尚待|提请|提议|预计|如被|若被|是否|传闻|终止上市(?:的)?风险|风险警示(?:的)?风险",
        text,
    ):
        return "possible"
    if re.search(
        r"进展|后续|回复|答复|复核|复议|诉讼|听证|事先告知|预告|解除立案|终[止结]调查|结案|整改|补充|更正|修订|持续督导|决定被撤销|情形已消除",
        text,
    ):
        return "progress"
    if re.search(
        r"撤销(?:公司股票交易|公司股票|股票交易|股票)?(?:的)?(?:退市|其他|交易)?风险警示", text
    ):
        if re.search(r"(?:继续|同时|并|暨|及)实施", text):
            return "progress"
        return "risk_warning_removed"
    if re.match(rf"(?:{STOCK}(?:将被|将|被|已被|已|继续)?实施|对{STOCK}实施){RISK_WARNING}", text):
        return "risk_warning"
    if re.match(
        rf"(?:{STOCK}(?:已被|将被|被|已|将)?终止上市|{STOCK}(?:将|已|正式)?进入退市整理期|(?:本?公司)?收到(?:上海|深圳|北京)?(?:证券交易所|上交所|深交所|北交所)?(?:出具的|作出的|下发的)?(?:关于)?终止(?:{STOCK})?上市(?:的)?决定|(?:上海|深圳|北京)证券交易所决定终止{STOCK}上市)",
        text,
    ):
        return "delisting"
    if re.fullmatch(
        rf"(?:(?:本?公司)?收到{REGULATOR}(?:出具|下发|送达)?(?:的)?立案(?:调查)?(?:告知|通知)书|(?:本?公司)(?:因涉嫌信息披露违法违规)?被{REGULATOR}(?:决定)?立案(?:调查)?|{REGULATOR}对(?:本?公司)(?:决定)?立案调查)"
        r"(?:(?:暨|并|及)风险提示)?(?:的)?(?:提示性)?(?:公告)?[。.]?",
        text,
    ):
        return "investigation"
    return "other"


def _rows(raw_rows, symbol, start, end, available):
    by_url = {}
    for row in raw_rows:
        if (
            not isinstance(row, dict)
            or set(row) != FIELDS
            or any(value is not None and not isinstance(value, str) for value in row.values())
            or row["ts_code"] != symbol
            or not (row["title"] or "").strip()
            or not re.fullmatch(r"\d{8}", row["ann_date"] or "")
        ):
            raise ValueError("invalid company announcement row")
        ann = ledger._day(row["ann_date"])
        if not start <= ann <= min(end, available.astimezone(SHANGHAI).date().isoformat()):
            raise ValueError("invalid announcement date")
        url = row["url"]
        if not url or re.search(r"[\s\\\x00-\x1f\x7f]", url):
            raise ValueError("invalid announcement URL")
        uri = urlsplit(url)
        if uri.scheme not in ("https", "http") or not uri.hostname or uri.username is not None:
            raise ValueError("invalid announcement URL")
        if row["rec_time"]:
            # rec_time is optional source metadata. A recognized timestamp cannot be
            # later than the archive which claims to have obtained the row.
            try:
                recorded = datetime.fromisoformat(row["rec_time"])
            except ValueError:
                recorded = None
            if (
                recorded
                and (recorded if recorded.tzinfo else recorded.replace(tzinfo=SHANGHAI)) > available
            ):
                raise ValueError("future announcement source timestamp")
        if url in by_url and by_url[url] != row:
            raise ValueError("conflicting rows for the same announcement URL")
        by_url[url] = row
    return sorted(by_url.values(), key=lambda r: (r["ann_date"], r["url"]))


def _document(row):
    return sha256(row["url"].encode("utf-8")).hexdigest()


def _fields(row):
    category = classify(row["title"], row["name"])
    return {
        "name": row["name"],
        "title": row["title"],
        "url": row["url"],
        "sourceRef": row["url"],
        "recTime": row["rec_time"],
        "classification": category,
        "classificationLabel": LABELS[category],
        "severity": "review" if category in MATERIAL else "reference",
    }


def _message(value):
    label = value["classificationLabel"]
    if value["absent"]:
        label = "本次来源缺少此前公告，待复核"
    elif value["status"] == "withdrawn":
        label = "同一来源链接的标题已订正，前次分类待复核"
    elif value["status"] == "baseline":
        label = "持仓基线 · " + label
    elif value["status"] == "restored":
        label = "此前标题再次出现在来源中 · " + label
    elif value["status"] == "revised":
        label = "来源订正 · " + label
    return f"{value['annDate']} {label}《{value['title']}》"


ANNOUNCEMENTS = DisclosureSource(
    topic="announcement",
    dataset="anns_d",
    window=31,
    reasons={
        **ledger.REASONS,
        "offline": "离线账户不采集真实公司公告。",
        "waiting": "等待该股公司公告索引查询完成。",
        "failed": "此次公司公告查询未成功或回执未通过完整性核验。",
        "empty": "本次查询成功，所查公告日范围内返回零条公司公告。",
        "observed": "已核对所查公告日范围内的公司公告索引。",
    },
    tables=ledger_tables("announcement", 64),
    normalize_rows=_rows,
    document_key=_document,
    project=_fields,
    material_classes=MATERIAL,
    message=_message,
    read=partial(ledger._read, endpoint="company-announcements"),
    receipt_missing="此持仓周期没有留存在当时的公司公告采集回执。",
    new_evidence_alerts_only=True,
)

poll_symbol = partial(ledger.poll_symbol, feed=ANNOUNCEMENTS)
read_announcements = partial(ledger.read_disclosures, feed=ANNOUNCEMENTS)
announcement_overview = partial(ledger.disclosure_overview, feed=ANNOUNCEMENTS)
run_announcements = partial(ledger.run_disclosures, feed=ANNOUNCEMENTS)


def session_announcement_coverage(conn, session, rows, as_of, now):
    cycles = ledger.session_disclosure_coverage(conn, session, rows, as_of, now, feed=ANNOUNCEMENTS)
    until = min(now, datetime.combine(date.fromisoformat(as_of), time.max, SHANGHAI))
    for cycle in cycles:
        cov = cycle["coverage"]
        checked = risk._instant(cov["checkedAt"])
        end = min(until, risk._instant(cycle["closedAt"]) or until)
        if checked and end - checked > ledger.FRESH:
            cycle["coverage"] = {
                **cov,
                "lastState": cov["state"],
                "state": "stale",
                "reason": ANNOUNCEMENTS.reasons["stale"],
            }
    return cycles


def session_announcements(conn, session, rows, as_of, now, *, coverage=None):
    if coverage is None:
        coverage = session_announcement_coverage(conn, session, rows, as_of, now)
    return ledger.session_disclosures(
        conn, session, rows, as_of, now, coverage=coverage, feed=ANNOUNCEMENTS
    )
