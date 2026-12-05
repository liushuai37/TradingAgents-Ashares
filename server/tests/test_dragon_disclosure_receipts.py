"""Exercise frozen disclosure versions and their trade-date versus knowledge-time boundaries."""

import json
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path
from threading import Barrier

from server import dragon_disclosures as dragon
from server.store import Store
from server.tests.test_research_search import private_pg


class DragonReceiptTest(unittest.TestCase):
    stock = "601398.SH"
    days = ["2026-11-27", "2026-11-30", "2026-12-01"]

    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.store = Store("sqlite:///" + (self.folder / "store.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.start = datetime.fromisoformat("2026-12-01T18:00:00+08:00")
        self.inst = dragon.definition(self.stock)

    def listing(self, d, reason="价格偏离", net=200):
        return {
            "ts_code": self.stock,
            "trade_date": d.replace("-", ""),
            "reason": reason,
            "l_buy": 400,
            "l_sell": 200,
            "net_amount": net,
        }

    def packet(self, listings, seats=(), missing=(), days=None):
        return {
            "symbol": self.stock,
            "asOf": self.days[-1],
            "source": "源A",
            "tradingDays": self.days if days is None else days,
            "disclosures": listings,
            "seats": list(seats),
            "missingSeatDays": list(missing),
        }

    def ingest(self, packet, minutes=0, key="x", *, delay=0, mode="tushare"):
        at = self.start + timedelta(minutes=minutes)
        with self.store._write() as conn:
            return dragon.ingest(
                conn,
                packet,
                retrieved_at=at,
                recorded_at=at + timedelta(minutes=delay),
                mode=mode,
                source_ref={"kind": "market", "receiptId": key},
            )

    def test_per_reason_amounts_seats_and_exact_or_left_censored_streak(self):
        d0, d1, d2 = self.days
        a, b = self.listing(d2), self.listing(d2, "涨幅", 500)

        def seat(name, side, buy, sell, reason=a["reason"]):
            return {
                "ts_code": self.stock,
                "trade_date": "20261201",
                "reason": reason,
                "side": side,
                "exalter": name,
                "buy": buy,
                "sell": sell,
                "net_buy": buy - sell,
            }

        s = seat("甲营业部", "0", 60, 5)
        p = self.packet(
            [self.listing(d0), a, a, b],
            [
                s,
                seat("乙营业部", 0, 40, 7),
                seat("甲营业部", "1", 60, 100),
                seat("甲营业部", 0, 65, 0, b["reason"]),
            ],
            missing=[d0],
        )
        snapshot = self.ingest(p)
        first, skipped, last = snapshot["snapshot"]["rows"]
        self.assertEqual(
            (first["streak"], first["streakAtLeast"], first["seatCoverage"]),
            (None, 1, "unavailable"),
        )
        self.assertEqual(
            (skipped["listed"], skipped["streak"], skipped["seatCoverage"]),
            (False, 0, "not_applicable"),
        )
        self.assertEqual(
            (last["streak"], last["seatCoverage"], len(last["reasons"])), (1, "available", 2)
        )
        by_reason = {r["reason"]: r for r in last["reasons"]}
        r = by_reason[a["reason"]]
        self.assertEqual(
            (r["net"], r["buyLeader"], r["seatBuyPct"], r["seatSellPct"], len(r["seats"])),
            ("200", "甲营业部", 60, 100, 3),
        )
        self.assertEqual(by_reason[b["reason"]]["net"], "500")
        self.assertEqual(len(snapshot["snapshot"]["raw"]["seats"]), 4)
        with self.store.db.connect() as conn:
            early = dragon.get_snapshot(conn, snapshot["stateId"], d1)
            self.assertFalse(early["snapshot"]["raw"]["seats"])
            self.assertEqual(early["summary"]["lastListedDay"], d0)
            self.assertEqual(early["summary"]["coverage"], "not_listed")

    def test_indistinguishable_published_seats_leave_concentration_unknown(self):
        d = self.days[-1]
        listing = self.listing(d)
        seat = {
            "ts_code": self.stock,
            "trade_date": d,
            "reason": listing["reason"],
            "side": "0",
            "exalter": "机构专用",
            "buy": "60",
            "sell": 5,
        }
        raw = self.packet(
            [listing], [seat, {**seat, "buy": 60.0}, {**seat, "exalter": "另一席位", "buy": 40}]
        )
        current = self.ingest(raw)
        facts = current["snapshot"]["rows"][-1]["reasons"][0]
        self.assertEqual(len(facts["seats"]), 3)
        self.assertEqual((facts["buyLeader"], facts["seatBuyPct"]), (None, None))

    def check_lineage(self):
        d0, d1, d2 = self.days
        old = self.ingest(self.packet([self.listing(d2)]), delay=2)
        self.assertEqual(
            self.ingest(self.packet([self.listing(d2)]), delay=10)["stateId"], old["stateId"]
        )
        with self.store.db.connect() as conn, self.assertRaises(KeyError):
            dragon.get_snapshot(
                conn, old["stateId"], d2, known_at=self.start + timedelta(minutes=1)
            )
        self.ingest(self.packet([self.listing(d2)]), 3, "duplicate")
        updated = self.ingest(self.packet([self.listing(d2, net=-100)]), 4, "revised")
        self.ingest(self.packet([self.listing(d2, net=-100)], missing=[d2]), 5, "no-permission")
        self.ingest(self.packet([], days=[d0, d1]), 6, "shorter")
        self.ingest(self.packet([]), 7, "empty")
        self.ingest(self.packet([self.listing(d2)]), 1, "late-old", delay=7)
        self.ingest(self.packet([self.listing(d2)]), 9, "relists")
        end = self.start + timedelta(minutes=10)
        changes = list(dragon.publications_on(self.store, self.inst, d2, self.start, end))
        self.assertEqual(
            [c["operation"] for _, c, _ in changes],
            ["confirmed", "revised", "withdrawn", "confirmed"],
        )
        point, ch, ref = changes[1]
        self.assertEqual(ch["after"]["direction"], "bearish")
        self.assertEqual(
            dragon.observation_at(self.store, self.inst, d2, end, ref)["stateId"],
            updated["stateId"],
        )
        self.assertEqual(
            dragon.observation_at(self.store, self.inst, d2, point)["stateId"], updated["stateId"]
        )
        with self.assertRaises(KeyError):
            dragon.observation_at(self.store, self.inst, d2, point, dict(ref, runId="wrong"))
        with self.store.db.connect() as conn:
            frozen = dragon.get_events(conn, old["stateId"], d2)
            self.assertEqual(frozen["events"][0]["changes"][0]["after"]["direction"], "bullish")

    def test_publication_lineage(self):
        self.check_lineage()

    def check_concurrent_publications(self):
        symbol, d = "000001.SZ", self.days[-1]
        start = Barrier(2)

        def write(kind):
            p = self.packet([{**self.listing(d), "ts_code": symbol}])
            p.update(
                symbol=symbol, source="Tushare" if kind == "research" else "tushare-compatible"
            )
            ref = (
                {"kind": "research", "runId": "parallel", "evidence": "r1"}
                if kind == "research"
                else {"kind": "market", "receiptId": "m1"}
            )
            start.wait(timeout=10)
            with self.store._write() as conn:
                return dragon.ingest(
                    conn,
                    p,
                    mode="tushare",
                    source_ref=ref,
                    retrieved_at=self.start,
                    recorded_at=self.start,
                )["stateId"]

        with ThreadPoolExecutor(max_workers=2) as pool:
            states = list(pool.map(write, ("research", "market")))
        self.assertEqual(len(set(states)), 2)
        publications = list(
            dragon.publications_on(
                self.store,
                dragon.definition(symbol),
                d,
                self.start - timedelta(seconds=1),
                self.start,
            )
        )
        self.assertEqual(len(publications), 1)
        self.assertEqual(publications[0][1]["operation"], "confirmed")
        self.assertIn(publications[0][2]["stateId"], states)

    def test_two_concurrent_sources_can_only_open_one_listing(self):
        self.check_concurrent_publications()

    def test_research_and_market_sources_share_one_automatic_listing(self):
        d = self.days[-1]

        def publish(kind, minute, net, key):
            at = self.start + timedelta(minutes=minute)
            ref = (
                {"kind": "research", "runId": "a", "evidence": key}
                if kind == "research"
                else {"kind": "market", "receiptId": key}
            )
            p = self.packet([] if net is None else [self.listing(d, net=net)])
            p["source"] = "Tushare" if kind == "research" else "tushare-compatible"
            with self.store._write() as conn:
                return dragon.ingest(
                    conn, p, mode="tushare", source_ref=ref, retrieved_at=at, recorded_at=at
                )

        first = publish("research", 1, 100, "e1")
        corroborated = publish("market", 2, 100, "m1")
        publish("research", 3, -500, "e2")
        correction = publish("market", 4, 200, "m2")
        publish("research", 5, None, "e3")
        removed = publish("market", 6, None, "m3")
        publish("research", 7, 200, "e4")
        latest = publish("market", 8, 100, "m4")
        end = self.start + timedelta(minutes=9)
        events = list(dragon.publications_on(self.store, self.inst, d, self.start, end))
        self.assertEqual(
            [(x[1]["operation"], x[2]["stateId"]) for x in events],
            [
                ("confirmed", first["stateId"]),
                ("revised", correction["stateId"]),
                ("withdrawn", removed["stateId"]),
                ("confirmed", latest["stateId"]),
            ],
        )
        with self.store.db.connect() as conn:
            self.assertEqual(
                dragon.get_events(conn, corroborated["stateId"])["events"][0]["changes"][0][
                    "operation"
                ],
                "confirmed",
            )
        self.assertEqual(
            dragon.observation_at(self.store, self.inst, d, self.start + timedelta(minutes=3))[
                "stateId"
            ],
            corroborated["stateId"],
        )

    def test_installed_icbc_archives_have_a_real_listing_and_a_verified_empty_window(self):
        folder = Path(__file__).resolve().parents[2] / ".research/cockpit-validation"
        paths = [folder / ("icbc-dragon-" + end + ".json") for end in ("2007-01-05", "2026-12-02")]
        if not all(p.is_file() for p in paths):
            self.skipTest("本机未安装工行真实龙虎榜逐日回执。")
        from market_research.frameworks.dragon import digest

        for p in paths:
            sample = json.loads(p.read_text("utf-8"))
            stamp = datetime.fromisoformat(sample["retrieved"])
            with self.store._write() as conn:
                view = dragon.ingest(
                    conn,
                    sample["payload"],
                    mode="tushare",
                    retrieved_at=stamp,
                    recorded_at=stamp + timedelta(seconds=2),
                    source_ref=sample["sourceRef"],
                )
                self.assertEqual(view["symbol"], self.stock)
                summary = view["summary"]
                self.assertEqual(summary["sessionCount"], 10)
                raw = view["snapshot"]["raw"]
                for ref in view["snapshot"]["sourceRef"]["receipts"]:
                    group = "disclosures" if ref["dataset"] == "top_list" else "seats"
                    rows = [
                        v for v in raw[group] if v["trade_date"] == ref["date"].replace("-", "")
                    ]
                    self.assertEqual(ref["dataVersion"], digest(rows))
                if view["asOf"] == "2007-01-05":
                    last = summary["lastListedObservation"]
                    self.assertEqual(
                        (last["date"], last["streak"], last["reasons"][0]["net"]),
                        (view["asOf"], 1, "-235386184.92"),
                    )
                    self.assertEqual(last["seatCoverage"], "empty")
                    self.assertIsNone(last["reasons"][0]["seatBuyPct"])
                else:
                    self.assertEqual(
                        (summary["coverage"], summary["listedDays"]), ("not_listed", 0)
                    )
                with self.assertRaises(KeyError):
                    dragon.get_snapshot(conn, view["stateId"], known_at=stamp)

    def test_mixed_age_market_packets_cannot_erase_newer_day_or_disclose_future_receipts_on_replay(
        self,
    ):
        middle, last = self.days[1:]
        at = self.start

        def save(key, raw, offsets, recorded):
            refs = [
                {
                    "date": d,
                    "dataset": "top_list",
                    "availableAt": (at + timedelta(minutes=n)).isoformat(),
                }
                for d, n in zip(self.days, offsets, strict=True)
            ]
            with self.store._write() as conn:
                return dragon.ingest(
                    conn,
                    raw,
                    retrieved_at=at + timedelta(minutes=max(offsets)),
                    recorded_at=at + timedelta(minutes=recorded),
                    mode="tushare",
                    source_ref={"kind": "market", "receiptId": key, "receipts": refs},
                )

        newer = save("first", self.packet([self.listing(middle)]), [0, 4, 1], 4)
        mixed = save("second", self.packet([self.listing(last)]), [0, 2, 5], 5)
        with self.store.db.connect() as conn:
            self.assertEqual(
                [e["day"] for e in dragon.get_events(conn, mixed["stateId"])["events"]], [last]
            )
            clipped = dragon.get_snapshot(conn, mixed["stateId"], middle)
            self.assertTrue(
                all(x["date"] <= middle for x in clipped["snapshot"]["sourceRef"]["receipts"])
            )
            self.assertNotIn("receipts", clipped["summary"]["sourceRef"])
        known = dragon.observation_at(self.store, self.inst, middle, at + timedelta(minutes=6))
        self.assertEqual(known["stateId"], newer["stateId"])

    @unittest.skipUnless(os.getenv("RESEARCH_TEST_PG_BIN"), "需要临时 PostgreSQL")
    def test_private_postgres(self):
        url = self.enterContext(private_pg(self.folder))
        self.store = Store(url)
        self.addCleanup(self.store.db.dispose)
        self.check_lineage()
        self.check_concurrent_publications()

    def test_invalid_scope_and_conflicting_receipts_do_not_publish(self):
        d = self.days[-1]
        initial = self.ingest(self.packet([self.listing(d)]))
        for args in [
            (self.packet([dict(self.listing(d), ts_code="600519.SH")]), "wrong-stock", "tushare"),
            (self.packet([self.listing(d)], days=[self.days[0]]), "wrong-day", "tushare"),
            (self.packet([], missing=[d]), "false-coverage", "tushare"),
            (self.packet([]), "x", "tushare"),
            (self.packet([]), "same-time", "tushare"),
            (self.packet([]), "offline", "offline"),
        ]:
            with self.subTest(args=args[1:]), self.assertRaises(ValueError):
                self.ingest(args[0], key=args[1], mode=args[2])
        with self.store.db.connect() as conn:
            self.assertEqual(
                [s["stateId"] for s in dragon.states(conn, self.stock)["states"]],
                [initial["stateId"]],
            )
