import unittest
from decimal import Decimal
from fractions import Fraction
from math import isclose

from server.chanlun.macd import area_ratio, histogram_area, macd


class ChanMacdTests(unittest.TestCase):
    def test_warmup_and_constant_closes(self):
        self.assertEqual(macd([]), [])
        rows = macd(Decimal("10.25") for _ in range(36))
        self.assertEqual(rows[:25], [{"dif": None, "dea": None, "hist": None}] * 25)
        self.assertEqual(rows[25:33], [{"dif": 0, "dea": None, "hist": None}] * 8)
        self.assertEqual(rows[33:], [{"dif": 0, "dea": 0, "hist": 0}] * 3)

    def test_independent_seed_and_double_histogram(self):
        # Linear closes 1..34 maintain DIF=7 at every warm observation.
        # Add 13 to the 35th close: the fast EMA rises by an extra 2,
        # the slow by 26/27, so DIF rises by 28/27 and DEA by one fifth of that.
        prices = list(map(Decimal, range(1, 35))) + [Decimal(48)]
        rows = macd(prices)
        self.assertEqual(rows[25], {"dif": 7, "dea": None, "hist": None})
        self.assertEqual(rows[33], {"dif": 7, "dea": 7, "hist": 0})
        expected = {"dif": 7 + Fraction(28, 27), "dea": 7 + Fraction(28, 135), "hist": Fraction(224, 135)}
        for key, value in expected.items():
            self.assertTrue(isclose(rows[34][key], float(value), rel_tol=1e-12, abs_tol=1e-12), key)
        for length in range(len(prices) + 1):
            self.assertEqual(macd(prices[:length]), rows[:length])

    def test_signal_seed_averages_first_nine_dif_values(self):
        prices = [Decimal(10)] * 33 + [Decimal(37)]
        rows = macd(prices)
        # One extra 27 on the ninth DIF observation; earlier DIFs are zero.
        dif = Fraction(54, 13) - 2
        for key, value in (("dif", dif), ("dea", dif / 9), ("hist", 2 * (dif - dif / 9))):
            self.assertTrue(isclose(rows[-1][key], float(value), rel_tol=1e-12, abs_tol=1e-12), key)

    def test_s04_directional_areas_and_e36_unknown_ratio(self):
        reference = histogram_area([0.8, 1.2, 1.0, 0.6], "up")
        current = histogram_area([0.5, 0.7, 0.4, 0.2], "up")
        self.assertAlmostEqual(reference, 3.6)
        self.assertAlmostEqual(current, 1.8)
        self.assertAlmostEqual(area_ratio(reference, current), 0.5)
        self.assertEqual(histogram_area([-3, 2, -1, 0], "down"), 4)
        self.assertEqual(histogram_area([-3, 2, -1, 0], "up"), 2)
        self.assertIsNone(histogram_area([], "down"))
        self.assertIsNone(histogram_area([1, None], "up"))
        self.assertIsNone(area_ratio(None, current))
        self.assertIsNone(area_ratio(reference, None))
        self.assertIsNone(area_ratio(0, current))
        self.assertEqual(area_ratio(reference, 0), 0)

    def test_rejects_nonfinite_close(self):
        with self.assertRaises(ValueError):
            macd([Decimal("NaN")])
