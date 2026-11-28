import unittest
from datetime import date, timedelta

from server.rotation_watch import build_rotation_watch


SECTORS = [
    {"code": f"{801000 + index:06d}.SI", "name": f"行业{index}"}
    for index in range(31)
]
CODE = SECTORS[4]["code"]


def trading_dates(size, start=date(2026, 1, 5)):
    dates = []
    while len(dates) < size:
        if start.weekday() < 5:
            dates.append(start.isoformat())
        start += timedelta(days=1)
    return dates


def quotes(pattern, dates):
    # The fifth place alternates between sectors 4 and 5.
    return [
        {
            "date": day,
            "pct": [10, 9, 8, 7, (6 if included else 2), 5] + [0] * 25,
        }
        for day, included in zip(dates, pattern)
    ]


def industry(watch, code=CODE):
    return next(row for row in watch["industries"] if row["code"] == code)


class RotationWatchTests(unittest.TestCase):
    def setUp(self):
        self.dates = trading_dates(25)
        # Five complete, observable intervals of 3, 4, 3, 4 and 3 sessions.
        entries = {1, 4, 8, 11, 15, 18}
        on = entries | {2, 9}
        self.days = quotes([i in on for i in range(24)], self.dates)

    def watch(self, index, days=None, **kwargs):
        return build_rotation_watch(
            SECTORS,
            self.days if days is None else days,
            as_of=self.dates[index],
            next_session=self.dates[index + 1],
            **kwargs,
        )

    def test_next_session_clock_and_completed_cycle_statistics(self):
        for index, status, elapsed, remaining in [
            (19, "upcoming", 2, 2),
            (20, "upcoming", 3, 1),
            (21, "due", 4, 0),
            (22, "overdue", 5, -1),
        ]:
            with self.subTest(status=status, elapsed=elapsed):
                row = industry(self.watch(index))
                self.assertEqual(row["status"], status)
                self.assertEqual(row["samples"], 5)
                self.assertAlmostEqual(row["meanCycle"], 3.4)
                self.assertEqual(row["medianCycle"], 3)
                self.assertAlmostEqual(row["meanOn"], 1.4)
                self.assertAlmostEqual(row["meanOff"], 2)
                self.assertEqual(row["threshold"], 4)
                self.assertEqual(row["lastEntry"], self.dates[18])
                self.assertEqual(row["lastExit"], self.dates[19])
                self.assertEqual(row["offSessions"], index - 18)
                self.assertEqual(row["elapsedNext"], elapsed)
                self.assertEqual(row["remainingSessions"], remaining)

    def test_current_leaders_do_not_alert_and_four_cycles_are_insufficient(self):
        self.assertEqual(industry(self.watch(18))["status"], "in_rank")
        row = industry(self.watch(16))
        self.assertEqual((row["samples"], row["status"]), (4, "insufficient"))

    def test_unsorted_data_and_future_quotes_do_not_change_replay(self):
        expected = self.watch(21, self.days[:22])
        future = dict(self.days[22], pct=[float("nan")] * 31)
        actual = self.watch(21, [future, *reversed(self.days[:22])])
        self.assertEqual(actual, expected)

    def test_missing_session_breaks_current_observation_with_or_without_quote_row(self):
        missing_day = self.dates[19]
        calendar = self.dates[:22]
        for replacement in (
            [],
            [dict(self.days[19], pct=[None, *self.days[19]["pct"][1:]])],
            [dict(self.days[19], pct=self.days[19]["pct"][:-1])],
        ):
            with self.subTest(replacement=len(replacement)):
                days = [day for day in self.days if day["date"] != missing_day] + replacement
                watch = self.watch(21, days, expected_sessions=calendar)
                row = industry(watch)
                self.assertEqual(watch["completeSessions"], 21)
                self.assertEqual(watch["totalSessions"], 22)
                self.assertEqual(row["samples"], 5)
                self.assertEqual(row["status"], "unavailable")
                self.assertIsNone(row["elapsedNext"])

    def test_gap_between_entries_censors_interval_and_left_edge_streak(self):
        days = self.days.copy()
        days[5] = dict(days[5], pct=[None] * 31)
        watch = self.watch(19, days)
        # The 4 -> 8 interval is broken by the gap, but 1 -> 4 is retained.
        self.assertEqual(industry(watch)["samples"], 4)
        self.assertEqual(industry(watch)["status"], "insufficient")
        watch = self.watch(19, self.days[1:])
        # On the first observed day sector 4 was already on the list.
        self.assertEqual(industry(watch)["samples"], 4)

    def test_window_has_365_calendar_days_and_censors_its_left_edge(self):
        as_of = date(2024, 12, 31)
        first = as_of - timedelta(days=364)
        dates = [
            (first + timedelta(days=offset)).isoformat() for offset in (-1, 0, 1, 2, 3)
        ] + [as_of.isoformat()]
        days = quotes([0, 1, 0, 1, 0, 0], dates)
        watch = build_rotation_watch(
            SECTORS, days, as_of=as_of.isoformat(), next_session="2025-01-02",
            expected_sessions=dates,
        )
        self.assertEqual(watch["windowStart"], "2024-01-02")
        self.assertEqual(watch["totalSessions"], 5)
        self.assertEqual(industry(watch)["samples"], 0)

    def test_code_breaks_ties_independently_of_column_order(self):
        sectors = list(reversed(SECTORS))
        day = {"date": self.dates[0], "pct": [1] * 31, "top": [0, 1, 2, 3, 4]}
        watch = build_rotation_watch(
            sectors, [day], as_of=day["date"], next_session=self.dates[1],
        )
        leaders = [row["code"] for row in watch["industries"] if row["status"] == "in_rank"]
        self.assertCountEqual(leaders, [sector["code"] for sector in SECTORS[:5]])

    def test_missing_latest_session_never_generates_alert_for_stale_day(self):
        watch = self.watch(22, self.days[:22], expected_sessions=self.dates[:23])
        self.assertTrue(all(row["status"] == "unavailable" for row in watch["industries"]))
        self.assertEqual(industry(watch)["samples"], 5)

    def test_next_session_must_follow_as_of(self):
        with self.assertRaises(ValueError):
            build_rotation_watch(
                SECTORS, self.days, as_of=self.dates[3], next_session=self.dates[3],
            )
