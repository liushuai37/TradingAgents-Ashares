import unittest
from datetime import date, datetime
from unittest.mock import patch

from fastapi import HTTPException
from server.cockpit_market import market_view


class MarketViewTest(unittest.TestCase):
    known = datetime.fromisoformat("2026-12-04T10:02:00+08:00")
    day = date(2026, 12, 4)

    def data(self):
        return {"tradeDate": str(self.day), "knownAt": self.known.isoformat(),
                "availableAt": self.known.isoformat(), "dataVersion": "test:4",
                "indices": [{"index_code":"000001.SH", "today":False, "close_px":100}],
                "indexMinutes": [{"symbol":"000001.SH", "hm":"10:01", "close_px":102}],
                "calendar": [{"venue":v,"prior":"2026-12-03","is_open":True} for v in ("SH","SZ","BJ")],
                "daily": [{"venue":"SH","today":True, "listed":4,"quoted":0,"suspended":0}],
                "minutes": [{"venue":"SH","today":True,"hm":"09:31","observed":1,"volume":2,"amount":14},
                            {"venue":"SH","today":True,"hm":"09:32","observed":1,"volume":3,"amount":18},
                            {"venue":"SH","today":False,"hm":"09:31","observed":2,"volume":5,"amount":42}],
                "latest":[{"venue":"SH","quoted":1,"up":1,"flat":0,"down":0,"classified":1,
                           "hicount":1,"locount":0,"uplim":1,"downlim":0}]}

    def view(self, data):
        with patch("server.cockpit_market._read_monitor", return_value=data):
            return market_view(self.day,self.known)

    def test_intraday_units_same_minute_and_unknowns(self):
        view=self.view(self.data())
        self.assertEqual(len(view["indices"]),6)
        self.assertAlmostEqual(view["indices"][0]["changePct"],2)
        self.assertEqual(view["indices"][1]["points"],[])
        self.assertEqual(view["basis"],"minute")
        all_market,sh,sz,bj=view["venues"]
        self.assertEqual(all_market["points"],sh["points"])
        self.assertEqual(sh["amountYuan"],32)
        self.assertEqual(sh["volumeHands"],5)
        self.assertEqual(sh["points"][0]["previousVolumeHands"],5)
        self.assertIsNone(sh["points"][1]["previousVolumeHands"])
        self.assertEqual(sh["coveragePct"],25)
        self.assertEqual(sh["upLimit"],1)
        self.assertIsNone(sh["downLimit"])
        self.assertIsNone(sz["volumeHands"])
        self.assertIsNone(bj["flat"])

    def test_daily_close_is_distinct_from_intraday_partial(self):
        data=self.data()
        self.known=self.known.replace(hour=15)
        data["knownAt"]=self.known.isoformat()
        data["daily"][0].update(quoted=2, up=0,down=1,flat=0,classified=1,hicount=2,locount=2,
                                uplim=0,downlim=1,suspended=1,volume=None,amount=200)
        view=self.view(data)
        self.assertEqual(view["basis"],"daily")
        sh=view["venues"][1]
        self.assertEqual((sh["quoted"],sh["suspended"],sh["missing"],sh["unknownDirection"]),(2,1,1,1))
        self.assertEqual(sh["amountYuan"],200)
        self.assertIsNone(sh["volumeHands"])

    def test_future_publication_and_cross_date_are_rejected(self):
        for changes in ({"availableAt":"2026-12-05T02:00:00Z"},{"tradeDate":"2026-12-03"},
                        {"indexMinutes":[{"symbol":"000001.SH","hm":"10:03","close_px":102}]},
                        {"indices":[{"index_code":"000001.SH","today":True,"close_px":110}]}):
            with self.assertRaises(HTTPException) as raised:
                self.view({**self.data(),**changes})
            self.assertEqual(raised.exception.status_code,503)

    def test_sample_totals_and_holes_do_not_become_full_market_comparisons(self):
        data=self.data()
        data["daily"][0]["listed"]=5582
        data["minutes"][1]["hm"]="09:33"
        data["minutes"].extend([
            {"venue":"SH","today":False,"hm":"09:32","observed":1,"volume":2,"amount":20},
            {"venue":"SH","today":False,"hm":"09:33","observed":1,"volume":3,"amount":21},
        ])
        row=self.view(data)["venues"][0]
        self.assertEqual((row["listed"],row["quoted"],row["amountYuan"]),(5582,1,32))
        self.assertEqual(row["points"][-1]["missingVenueSlots"],1)
        self.assertIsNone(row["previousAmountYuan"])
        data["daily"][0]["listed"]=None
        self.assertIsNone(self.view(data)["venues"][0]["coveragePct"])

    def test_one_exchange_daily_release_preserves_other_exchange_minute_snapshot(self):
        self.known=self.known.replace(hour=16)
        data=self.data()
        current={"venue":"SZ","today":True,"quoted":1,"listed":2,"suspended":0,"up":1,"flat":0,
                 "down":0,"classified":1,"hicount":1,"uplim":0,"locount":1,"downlim":0,"amount":100,"volume":10}
        data["daily"].extend([current,dict(current,today=False,venue="SH",amount=800)])
        all_market,sh,sz,_ = self.view(data)["venues"]
        self.assertEqual((all_market["basis"],all_market["amountYuan"]),("daily",100))
        self.assertIsNone(all_market["previousAmountYuan"])
        self.assertEqual((sh["basis"],sh["amountYuan"]),("minute",32))
        self.assertEqual((sz["basis"],sz["amountYuan"]),("daily",100))

    def test_two_market_closes_require_verified_receipts_and_full_venue_coverage(self):
        self.known = self.known.replace(hour=18)
        data = self.data()
        data["daily"], data["closeReceipts"] = [], []
        for venue in ("SH", "SZ", "BJ"):
            for today, day in ((True, str(self.day)), (False, "2026-12-03")):
                data["daily"].append(dict(venue=venue,today=today,listed=3,quoted=2,suspended=1,up=2,flat=0,
                    down=0,classified=2,hicount=2,locount=2,uplim=1,downlim=0,volume=20,amount=500 if today else 400))
                data["closeReceipts"].append(dict(venue=venue,today=today,trade_date=day,listed=3,included=2,
                    unmatched=0,catalog_verified=True,available_at=self.known.isoformat()))
        data["calendar"][2]["prior_source"]="consecutive_traded_dates"
        all_market, sh, sz, bj = self.view(data)["venues"]
        self.assertEqual((all_market["amountYuan"], all_market["previousAmountYuan"]), (1500,1200))
        self.assertTrue(all(v["previousComparable"] and v["closeCoverage"]=="complete" for v in (all_market,sh,sz,bj)))
        self.assertEqual(bj["previousDateSource"], "consecutive_traded_dates")

        # A comparable day in Shanghai and Shenzhen must not mask an unmatched Beijing quote.
        data["closeReceipts"][-1]["unmatched"]=1
        all_market, sh, sz, bj = self.view(data)["venues"]
        self.assertTrue(sh["previousComparable"] and sz["previousComparable"])
        self.assertFalse(all_market["previousComparable"] or bj["previousComparable"])
        data["daily"][0]["suspension_conflicts"]=1
        self.assertEqual(self.view(data)["venues"][1]["closeCoverage"],"partial")
        data["closeReceipts"][0]["available_at"]=self.known.replace(hour=19).isoformat()
        with self.assertRaises(HTTPException) as exc:
            self.view(data)
        self.assertEqual(exc.exception.status_code,503)
