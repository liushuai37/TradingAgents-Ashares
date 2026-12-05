"""Replay a real ICBC exit through the portfolio monitor with two isolated strategy positions."""

import hashlib
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from market_research.data import load_snapshot
from market_research.frameworks import registry
from market_research.frameworks.turtle import Turtle
from server import (
    cockpit_archive,
    framework_instances,
    position_exit,
    position_monitor,
    position_risk,
    research_cycles,
)
from server.portfolio import Fill, record_fill
from server.store import Store

ARCHIVE = (
    Path(__file__).resolve().parents[2] / ".research/market-research/icbc-20261202/snapshot.json"
)
SYMBOL = "601398.SH"


@unittest.skipUnless(ARCHIVE.is_file(), "install the original ICBC 2026-12-02 daily archive")
class IcbcPositionExitTests(unittest.TestCase):
    def test_real_protective_exit_known_time_and_session_review(self):
        frozen = load_snapshot(ARCHIVE)
        self.assertEqual(
            frozen.metadata["data_version"],
            "63a51c05a5efc8672d99f6bfa219b545934cfaa6ae85dc94c38b5e8c22685a27",
        )
        raw = json.loads(ARCHIVE.read_bytes())["payload"]
        self.assertEqual(raw["source"], "tushare-compatible")
        original_market = Turtle(lambda: [ARCHIVE])
        day = "2026-06-16"
        original = next(
            s
            for s in original_market.states(SYMBOL)["states"]
            if s["variant"] == "20-10" and s["dataVersion"] == frozen.metadata["data_version"]
        )
        close = datetime.fromisoformat(day + "T15:00:00+08:00")
        with self.assertRaises(KeyError):
            original_market.known_observation(original["stateId"], day, close)
        expected = original_market.replay(original["stateId"], day)["summary"]
        self.assertEqual((expected["rawClose"], expected["adjustedClose"]), (7.42, 18.95439))
        (event,) = expected["events"]
        self.assertEqual(
            (event["reason"], event["unitsBefore"], event["unitsAfter"]), ("protective_stop", 4, 0)
        )

        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(
            patch.dict(os.environ, {"RESEARCH_MARKET_EXPERIMENT_DIR": str(tmp / "archive")})
        )
        store = Store("sqlite:///" + (tmp / "research.db").as_posix())
        self.addCleanup(store.db.dispose)
        request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=store)))
        prior = "2026-06-15"
        now = datetime.fromisoformat(prior + "T15:04:00+08:00")
        release_time = None
        visible = None

        def publish(end):
            nonlocal release_time, visible
            tables = {}
            for name, items in raw["tables"].items():
                date_key = "cal_date" if name == "trade_cal" else "trade_date"
                tables[name] = [row for row in items if row[date_key] <= end.replace("-", "")]
            payload = {**raw, "end": end, "tables": tables}
            version = hashlib.sha256(
                json.dumps(
                    payload,
                    sort_keys=True,
                    ensure_ascii=False,
                    separators=(",", ":"),
                    allow_nan=False,
                ).encode()
            ).hexdigest()
            release_time = end + "T15:02:00+08:00"
            projected = {"data_version": version, "retrieved_at": release_time, "payload": payload}
            path = tmp / "archive" / end / "snapshot.json"
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps(projected, ensure_ascii=False), encoding="utf-8")
            visible = projected
            return version

        def prices(endpoint, response, params):
            if endpoint == "intraday-minutes":
                return {"rows": [], "dataVersion": visible["data_version"]}
            self.assertEqual(endpoint, "daily-bars")
            part = params["part"]
            key = "cal_date" if part == "trade_cal" else "trade_date"
            source = raw["tables"] if part == "trade_cal" else visible["payload"]["tables"]
            rows = [
                r
                for r in source[part]
                if params["from"].replace("-", "") <= r[key] <= params["to"].replace("-", "")
            ]
            return {
                "rows": rows,
                "dataVersion": visible["data_version"],
                "source": raw["source"],
                "part": part,
                "availableAt": release_time,
                "nextCursor": None,
            }

        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return now.astimezone(tz)

        self.enterContext(patch.object(framework_instances, "datetime", Clock))
        self.enterContext(patch.object(position_risk, "_now", side_effect=lambda: now))
        self.enterContext(
            patch(
                "server.portfolio_sessions.utc_stamp", side_effect=lambda: position_risk._stamp(now)
            )
        )
        self.enterContext(patch.object(position_monitor, "_read_monitor", side_effect=prices))

        def read(strategy):
            with store.db.connect() as conn:
                return position_exit.read_exit(conn, "tushare", SYMBOL, strategy, known_at=now)

        def trade(strategy, side, when, sid=None):
            date = when[:10]
            bar = next(b for b in frozen.bars if b.date == date)
            return record_fill(
                store,
                strategy + side,
                Fill(
                    mode="tushare",
                    symbol=SYMBOL,
                    strategy=strategy,
                    sessionId=sid,
                    side=side,
                    date=date,
                    time=when[11:],
                    price=bar.raw_close,
                    fees="0",
                    quantity=100,
                ),
            )

        publish(prior)
        first = next(
            s for s in registry.get("turtle").states(SYMBOL)["states"] if s["variant"] == "20-10"
        )
        instance = framework_instances.configure(
            SYMBOL,
            framework_instances.InstanceInput(
                samplingPeriod="1d", frameworkId="turtle", stateId=first["stateId"]
            ),
            request,
        )
        sessions = {}
        for strategy, condition in (("保护退出", "protective_stop"), ("通道退出", "channel_exit")):
            sessions[strategy] = trade(strategy, "buy", prior + "T15:00")["sessionId"]
            revision = read(strategy)["revision"]
            with store._write() as conn:
                position_exit.set_exit(
                    conn,
                    "tushare",
                    SYMBOL,
                    strategy,
                    position_exit.ExitInput(
                        expectedRevision=revision,
                        instanceId=instance["instanceId"],
                        condition=condition,
                        reason="按已发布海龟框架的收盘条件验收",
                    ),
                    strategy,
                )
        now = close + timedelta(minutes=1)
        position_monitor.evaluate(store, "tushare", SYMBOL, now)
        for strategy in sessions:
            before_release = read(strategy)
            self.assertEqual(before_release["state"], "stale_evidence")
            self.assertFalse(any(row["type"] == "alert" for row in before_release["history"]))

        version = publish(day)
        now = close + timedelta(minutes=3)
        position_monitor.evaluate(store, "tushare", SYMBOL, now)
        first_read = read("保护退出")
        self.assertEqual(first_read["state"], "matched", first_read.get("reason"))
        signal = first_read["lastEvaluation"]["event"]
        self.assertEqual(signal["sourceRef"]["dataVersion"], version)
        self.assertEqual(signal["after"]["id"], event["id"])
        self.assertEqual(signal["after"]["price"], 18.95439)
        self.assertEqual(read("通道退出")["state"], "no_match")
        with patch("server.cockpit_market.market_view", return_value={"indices": [], "venues": []}):
            snapshot = cockpit_archive.capture(
                store, cockpit_archive.Capture(mode="tushare", asOf=now.date(), knownAt=now)
            )
        original_alert = first_read["lastEvaluation"]["activeAlertId"]
        self.assertIsNotNone(original_alert)
        self.assertIn(original_alert, [a.get("alertId") for a in snapshot["portfolio"]["alerts"]])
        for minutes in (3, 4, 5):
            now = close + timedelta(minutes=minutes)
            position_monitor.evaluate(store, "tushare", SYMBOL, now)
        history = read("保护退出")["history"]
        self.assertEqual([h["alertId"] for h in history if h["type"] == "alert"], [original_alert])
        self.assertFalse(any(h["type"] == "alert" for h in read("通道退出")["history"]))

        now = close + timedelta(days=1, minutes=5)
        for strategy, sid in sessions.items():
            trade(strategy, "sell", now.date().isoformat() + "T15:00", sid)
            self.assertEqual(read(strategy)["state"], "no_position")
            with store._write() as conn:
                decision = research_cycles.save_decision(
                    conn,
                    sid,
                    research_cycles.DecisionInput(
                        action="trade", reason="隔离账户中按原始收盘价模拟成交"
                    ),
                    "decision",
                )
                body = research_cycles.ReviewInput(
                    decisionId=decision["id"],
                    asOf=now.date(),
                    summary="核对触发归属和留存证据",
                    issues=dict.fromkeys(
                        ("algorithm", "rule", "analysis", "execution"), "人工复核"
                    ),
                )
                with patch(
                    "server.cycle_prices.collect_cycle_prices", return_value=({}, None, None)
                ):
                    review = research_cycles.save_review(conn, sid, body, "review")
            alerts = [
                a for a in review["evidence"]["monitorAlerts"] if a.get("source") == "dynamic_exit"
            ]
            self.assertEqual(
                [a["alertId"] for a in alerts], [original_alert] if strategy == "保护退出" else []
            )
            if alerts:
                self.assertEqual(alerts[0]["riskEvidence"]["evaluation"]["event"], signal)
