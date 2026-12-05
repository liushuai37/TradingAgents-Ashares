"""Immutable historical minute packets, outside the market publication and live cursor journal."""
import hashlib
import json
import os
import sqlite3
import zlib
from contextlib import closing
from datetime import UTC, datetime, timedelta
from decimal import Decimal, InvalidOperation
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, build_opener

from . import minute_feed, minute_structure
from .frameworks.contract import state_identity
from .tushare import _NoRedirect

SCHEMA = """
CREATE TABLE IF NOT EXISTS recovery_observation (
    service TEXT NOT NULL, symbol TEXT NOT NULL, day TEXT NOT NULL, data_version TEXT NOT NULL,
    packet_version INTEGER NOT NULL, source TEXT NOT NULL, acquired_at TEXT NOT NULL, consumed_at TEXT NOT NULL,
    expires_at TEXT NOT NULL, rule TEXT NOT NULL, summary TEXT NOT NULL,
    packet BLOB NOT NULL, observation BLOB NOT NULL, checksum TEXT NOT NULL,
    PRIMARY KEY(service,symbol,day,data_version,rule),
    UNIQUE(service,symbol,day,source,packet_version,acquired_at,rule)
);
"""
EXPIRY_SCHEMA = """CREATE TABLE IF NOT EXISTS recovery_expiry (
    service TEXT NOT NULL, data_version TEXT NOT NULL, observed_at TEXT NOT NULL,
    PRIMARY KEY(service, data_version)
)"""


class Unavailable(Exception):
    def __init__(self, state, reason=None):
        self.state, self.reason = state, reason
        super().__init__(state)


def _fetch(service, symbol, day):
    headers = {"Accept": "application/json"}
    if token := os.getenv("MARKET_READ_TOKEN", "").strip():
        headers["Authorization"] = "Bearer " + token
    url = service.rstrip("/") + "/v1/market/intraday-minutes/recovery?" + urlencode({"symbol":symbol, "tradeDate":day})
    with build_opener(_NoRedirect()).open(Request(url, headers=headers), timeout=10) as response:
        return minute_feed._body(response)


def _stamp(dt):
    return dt.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _hash(data):
    return hashlib.sha256(data).hexdigest()


def _json(value):
    return minute_feed._dump(value).encode()


def _decode(packet, symbol, day):
    if packet.get("state") not in ("ready", "partial", "empty"):
        raise Unavailable(packet.get("state", "unknown"), packet.get("reason"))
    if (packet["symbol"] != symbol or packet["tradeDate"] != day or packet["api"] != "stk_mins"
            or type(packet["version"]) is not int or packet["version"] <= 0
            or packet["minuteLabel"] not in ("start", "end") or not isinstance(packet["source"], str) or not packet["source"]):
        raise ValueError("历史分钟包的来源、时间标签或标的与请求不符。")
    acquired = minute_feed._instant(packet["acquiredAt"])
    expires = minute_feed._instant(packet["expiresAt"])
    if expires <= acquired:
        raise ValueError("历史分钟包时间范围无效。")
    rows = packet["rows"]
    if (not isinstance(rows,list) or type(packet["count"]) is not int or packet["count"] != len(rows)
            or len(rows) > 240 or packet["state"] != ("ready" if len(rows)==240 else "partial" if rows else "empty")):
        raise ValueError("历史包覆盖状态与实际行数不符。")
    # Java hashes the compact string array before storing the JSON text, preserving wire key order.
    if _hash(_json(rows)) != packet["sha256"]:
        raise ValueError("历史分钟包摘要不符。")
    minutes = []
    for row in rows:
        if not isinstance(row, dict) or row.get("ts_code") != symbol:
            raise ValueError("历史分钟行不属于所选证券。")
        end = minute_feed._instant(row["minute_end_at"])
        local = end.astimezone(minute_structure.SHANGHAI)
        label = datetime.fromisoformat(row["trade_time"])
        if label.tzinfo is None:
            label = label.replace(tzinfo=minute_structure.SHANGHAI)
        expected = label + timedelta(minutes=packet["minuteLabel"] == "start")
        stamp = minute_structure._instant(row["minute_end_at"])
        minute_structure._slot(stamp)
        if (end != expected or local.date().isoformat() != day or end > acquired
                or minutes and stamp <= minutes[-1]["minuteEndAt"]):
            raise ValueError("分钟时点、次序或供应商时间标签无效。")
        try:
            prices = {key: Decimal(row[key]) for key in ("open", "high", "low", "close", "vol", "amount")}
            if (not all(val.is_finite() for val in prices.values())
                    or not (0 < prices["low"] <= min(prices["open"], prices["close"])
                            <= max(prices["open"], prices["close"]) <= prices["high"])
                    or min(prices["vol"], prices["amount"]) < 0):
                raise ValueError("历史分钟包 OHLC 或量额无效。")
        except InvalidOperation as exc:
            raise ValueError("历史分钟包包含无效数值。") from exc
        minutes.append({"minuteEndAt": stamp, "availableAt": packet["acquiredAt"], "source": packet["source"],
                        "high": row["high"], "low": row["low"], "bar": {k: row[k] for k in prices}})
    identity = [packet[k] for k in ("source", "api", "symbol", "tradeDate", "version", "acquiredAt", "minuteLabel", "sha256")]
    version = f'recovery:{packet["version"]}:{_hash(_json(identity))}'
    return minutes, version, acquired, expires


def _derive(packet, minutes, version, consumed, through=None):
    symbol, day = packet["symbol"], packet["tradeDate"]
    params = {**minute_structure.PARAMETERS, "evidenceKind":"historical-recovery", "minuteLabel":packet["minuteLabel"]}
    if through:
        moment = minute_feed._instant(through)
        if moment.astimezone(minute_structure.SHANGHAI).date().isoformat() != day:
            raise ValueError("回放分钟须属于所选交易日。")
        minute_structure._slot(through)
        through = minute_structure._instant(through)
        minutes = [r for r in minutes if r["minuteEndAt"] <= through]
        params["prefixThrough"] = through
    layers, issues, continuity = minute_structure._calculate(minutes, None)
    identity = state_identity(framework="chanlun", symbol=symbol, sampling="1m", t0=day, parameters=params,
                              rule_version=minute_structure.RULE_VERSION, data_version=version)
    state = minute_structure._headers({"symbol":symbol, "tradeDate":day, "stateId":identity, "ruleVersion":minute_structure.RULE_VERSION,
        "frameworkId":"chanlun", "dataVersion":version, "samplingPeriod":"1m", "evidenceKind":"historical-recovery",
        "packetDigest":packet["sha256"], "packetVersion":packet["version"], "packetState":packet["state"],
        "coverage":{"status":packet["state"],"packetRowCount":packet["count"]},
        "status":"observed" if minutes else "empty", "acquiredAt":packet["acquiredAt"], "availableAt":packet["acquiredAt"],
        "expiresAt":packet["expiresAt"], "consumedAt":consumed, "source":packet["source"], "sourceEndpoint":"stk_mins",
        "minuteLabel":packet["minuteLabel"], "through":through, "sourceMinutes":minutes, "barCount":len(minutes),
        "sourceAvailability":"archived_only",
        "timeBasis":"结构的首次出现与确认按行情分钟结束时刻回放。本地可知时间为补数包实际取得并读取后。",
        "continuity":continuity, "issues":issues, "layers":layers, "counts":{k:len(v) for k,v in layers.items()}})
    state["parameters"] = params
    return state


def _summary(state):
    return {k:v for k,v in state.items() if k not in ("layers", "sourceMinutes", "continuity", "issues")}


def _expired(state, at, observed_expiry=None):
    expires = minute_feed._instant(state["expiresAt"])
    verified = minute_feed._instant(observed_expiry) if observed_expiry else None
    expiry_known = bool(verified and verified <= at)
    return {**state, "packetExpired": expiry_known or expires <= datetime.now(UTC),
            "packetExpiredAtKnowledge": expiry_known or expires <= at}


def _note_expired(db_path, service, symbol, day, packet):
    """Remember a shortened source TTL without changing the retained evidence or inferring another version."""
    if not Path(db_path).is_file() or (symbol, day) != (packet.get("symbol"), packet.get("tradeDate")):
        return
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute(EXPIRY_SCHEMA)
        matches = db.execute("SELECT data_version,summary FROM recovery_observation WHERE service=? AND symbol=? "
                             "AND day=? AND packet_version=? AND source=?", (service, symbol, day,
                             packet.get("version"), packet.get("source"))).fetchall()
        for version, encoded in matches:
            header = json.loads(encoded)
            if (header["packetDigest"], header["acquiredAt"]) == (packet.get("sha256"), packet.get("acquiredAt")):
                db.execute("INSERT OR IGNORE INTO recovery_expiry VALUES(?,?,?)",
                           (service, version, _stamp(datetime.now(UTC))))


def sync(db_path, service, symbol, day):
    packet = _fetch(service,symbol,day)
    if packet.get("state") == "expired":
        _note_expired(db_path, service, symbol, day, packet)
    minutes, version, acquired, expires = _decode(packet,symbol,day)
    acquired_end = datetime.now(UTC)
    if acquired > acquired_end:
        raise ValueError("历史分钟包标示了未来的采集时刻。")
    if acquired_end >= expires:
        raise Unavailable("expired")
    consumed = _stamp(acquired_end)
    state = _derive(packet,minutes,version,consumed)
    raw, raw_packet = _json(state), _json(packet)
    with closing(sqlite3.connect(db_path)) as db:
        db.execute(SCHEMA)
        db.execute(EXPIRY_SCHEMA)
        with db:
            db.execute("""INSERT INTO recovery_observation
                (service,symbol,day,data_version,packet_version,source,acquired_at,consumed_at,expires_at,rule,summary,
                 packet,observation,checksum) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(service,symbol,day,data_version,rule) DO NOTHING""",
                (service,symbol,day,version,packet["version"],packet["source"],_stamp(acquired),consumed,_stamp(expires),
                 state["ruleVersion"],minute_feed._dump(_summary(state)),zlib.compress(raw_packet),zlib.compress(raw),_hash(raw)))
    return read(db_path,service,symbol,day,data_version=version,rule_version=state["ruleVersion"])


def _stored(db_path, service, symbol, day, known_at, *, versions=False, data_version=None, rule_version=None):
    now = datetime.now(UTC)
    at = minute_feed._instant(known_at) if known_at else now
    if at > now:
        raise ValueError("已知时点不能晚于当前时间。")
    if not Path(db_path).is_file():
        if versions:
            return [], at
        raise KeyError("尚无可见的本地历史分钟恢复包。")
    select = "summary" if versions else "packet, observation, checksum"
    conditions = ["service=?", "symbol=?", "day=?", "acquired_at<=?", "consumed_at<=?"]
    args = [service,symbol,day,_stamp(at),_stamp(at)]
    for field, value in (("data_version", data_version), ("rule", rule_version)):
        if value:
            conditions.append(f"{field}=?")
            args.append(value)
    with closing(sqlite3.connect(Path(db_path).resolve().as_uri()+"?mode=ro",uri=True)) as db:
        expiry = """(SELECT observed_at FROM recovery_expiry e
                     WHERE e.service=recovery_observation.service AND e.data_version=recovery_observation.data_version)"""
        has_expiry_table = db.execute("SELECT 1 FROM sqlite_master WHERE name='recovery_expiry'").fetchone()
        query = f"SELECT {select}, {expiry if has_expiry_table else 'NULL'} FROM recovery_observation WHERE " + " AND ".join(conditions)
        query += " ORDER BY acquired_at DESC, packet_version DESC, consumed_at DESC"
        if not versions:
            query += " LIMIT 1"
        return db.execute(query,args).fetchall(), at


def list_versions(db_path, service, symbol, day, *, known_at=None):
    rows, at = _stored(db_path,service,symbol,day,known_at,versions=True)
    return {"versions":[_expired(json.loads(summary),at,expired) for summary, expired in rows]}


def read(db_path, service, symbol, day, *, known_at=None, data_version=None, rule_version=None, through=None):
    rows, at = _stored(db_path,service,symbol,day,known_at,data_version=data_version,rule_version=rule_version)
    if not rows:
        raise KeyError("尚无可见的本地历史分钟恢复包。")
    original, observation, checksum, expiry = rows[0]
    raw = zlib.decompress(observation)
    if _hash(raw) != checksum:
        raise ValueError("归档分钟观察完整性校验失败。")
    state = json.loads(raw)
    if through:
        if state["ruleVersion"] != minute_structure.RULE_VERSION:
            raise ValueError("当前引擎无法按此历史规则重新执行前缀回放。")
        packet = json.loads(zlib.decompress(original))
        minutes, version, _, _ = _decode(packet,symbol,day)
        if version != state["dataVersion"]:
            raise ValueError("归档分钟输入与观察版本不一致。")
        state = _derive(packet,minutes,version,state["consumedAt"],through)
    return _expired(state,at,expiry)
