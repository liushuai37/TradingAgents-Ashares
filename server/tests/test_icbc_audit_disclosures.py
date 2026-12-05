"""Replay the captured ICBC fina_audit receipt without contacting a provider or using a real account."""

import json
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from market_research.data import load_snapshot
from server import cockpit_archive, position_disclosures, position_risk
from server.market_collection import SHANGHAI
from server.portfolio import Fill, record_fill
from server.store import Store

ROOT = Path(__file__).resolve().parents[2]
RECEIPT = ROOT / ".research/cockpit-validation/icbc-audit-disclosures.json"
PRICES = ROOT / ".research/market-research/icbc-20261202/snapshot.json"


@unittest.skipUnless(
    RECEIPT.is_file() and PRICES.is_file(),
    "requires the captured ICBC audit receipt and daily prices",
)
class IcbcAuditDisclosures(unittest.TestCase):
    def test_original_opinion_enters_two_positions_once_and_only_after_reception(self):
        packet = json.loads(RECEIPT.read_bytes())
        self.assertEqual(
            packet["dataVersion"],
            "f1452306104449fa084731faaff006857230945cf0d2a521b7efc72d04b538f9",
        )
        symbol = packet["symbol"]
        source_at = datetime.fromisoformat(packet["availableAt"])
        now = source_at - timedelta(minutes=2)
        day = now.astimezone(SHANGHAI).date()
        close = load_snapshot(PRICES).bars[-1]
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = Store("sqlite:///" + (folder / "account.db").as_posix())
        self.addCleanup(store.db.dispose)
        self.enterContext(patch.object(position_risk, "_now", side_effect=lambda: now))
        self.enterContext(
            patch(
                "server.portfolio_sessions.utc_stamp", side_effect=lambda: position_risk._stamp(now)
            )
        )
        self.enterContext(
            patch("server.cockpit_market.market_view", return_value={"indices": [], "venues": []})
        )
        sessions = {}
        for name, size in (("价值", 100), ("低波", 200)):
            trade = Fill(
                symbol=symbol,
                mode="tushare",
                strategy=name,
                side="buy",
                quantity=size,
                price=close.raw_close,
                fees="0",
                date=close.date,
                time="15:00",
            )
            sessions[name] = record_fill(store, "open-" + name, trade)["sessionId"]

        def capture():
            return cockpit_archive.capture(
                store, cockpit_archive.Capture(mode="tushare", asOf=day, knownAt=now)
            )

        def read(strategy, at):
            with store.db.connect() as conn:
                return position_disclosures.read_disclosures(
                    conn,
                    "tushare",
                    symbol,
                    strategy,
                    as_of=day,
                    known_at=at,
                    session_id=sessions[strategy],
                )

        before = capture()
        self.assertCountEqual(
            [
                a["strategy"]
                for a in before["portfolio"]["alerts"]
                if a["kind"] == "disclosure_waiting"
            ],
            sessions.keys(),
        )
        now = source_at + timedelta(seconds=2)
        submissions = []

        def cached_receipt(method, stock, start, end, request_id):
            submissions.append((method, stock, start, end, request_id))
            return packet

        coverage = position_disclosures.poll_symbol(store, symbol, at=now, read=cached_receipt)
        self.assertEqual((coverage["state"], coverage["count"]), ("observed", 1))
        position_disclosures.poll_symbol(store, symbol, at=now, read=cached_receipt)
        self.assertEqual(submissions, [("POST", symbol, packet["from"], packet["to"], None)])
        for name in sessions:
            self.assertEqual(read(name, source_at)["records"], [])
            (event,) = read(name, now)["records"]
            self.assertEqual(event["raw"], packet["rows"][0])
            self.assertEqual(
                (event["annDate"], event["endDate"], event["annPrecision"]),
                ("2026-03-28", "2025-12-31", "day"),
            )
            self.assertEqual(
                (event["opinion"], event["classification"], event["alertId"]),
                ("标准无保留意见", None, None),
            )
            self.assertEqual(position_risk._instant(event["firstSeenAt"]), now)
            self.assertEqual(position_risk._instant(event["availableAt"]), source_at)
            self.assertEqual(event["sessionId"], sessions[name])
        after = capture()
        self.assertFalse(
            any(a["kind"].startswith("disclosure_") for a in after["portfolio"]["alerts"])
        )
        self.assertNotEqual(before["id"], after["id"])
