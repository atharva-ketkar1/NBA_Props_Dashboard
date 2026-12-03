"""Price-based closing-line value: `_closing_price_value` and its summary.

`_closing_line_value` compares lines only, and prop lines almost never move
(~3,500 of ~106,000 stored line values differ from the one before them, per
CLAUDE.md). Odds move ~6.5x as often, so a price-based CLV is the metric that
actually varies. This covers the sign convention for both sides of a pick, the
de-vigged vs one-sided fallback, and the `available: false` / `devigged`
population-mixing guard.
"""

import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from prop_modeling.market_prices import american_to_implied, no_vig_from_american
from utils import edge_score as es


class ClosingPriceValueSignConvention(unittest.TestCase):
    """price_clv = published fair prob - closing fair prob, de-vigged both sides."""

    def test_over_pick_price_clv_matches_devigged_formula(self):
        recommendation = {
            "pick": "over",
            "odds": -110,
            "opposite_odds": -110,
            "current_odds": -130,
            "current_opposite_odds": +110,
        }
        result = es._closing_price_value(recommendation)

        published = no_vig_from_american(-110, -110)
        closing = no_vig_from_american(-130, 110)
        expected_clv = round(published - closing, 4)

        self.assertTrue(result["available"])
        self.assertTrue(result["devigged"])
        self.assertAlmostEqual(result["price_clv"], expected_clv, places=4)
        self.assertEqual(result["beat_close"], expected_clv > 0)

    def test_under_pick_uses_under_side_as_published_and_closing(self):
        """The under side's own odds anchor the formula, not the over side's."""
        recommendation = {
            "pick": "under",
            "odds": +120,
            "opposite_odds": -140,
            "current_odds": +100,
            "current_opposite_odds": -120,
        }
        result = es._closing_price_value(recommendation)

        published = no_vig_from_american(120, -140)
        closing = no_vig_from_american(100, -120)
        expected_clv = round(published - closing, 4)

        self.assertTrue(result["available"])
        self.assertAlmostEqual(result["price_clv"], expected_clv, places=4)

    def test_price_unchanged_at_close_yields_zero_clv_and_not_beat(self):
        recommendation = {
            "pick": "over",
            "odds": -115,
            "opposite_odds": -105,
            "current_odds": -115,
            "current_opposite_odds": -105,
        }
        result = es._closing_price_value(recommendation)

        self.assertTrue(result["available"])
        self.assertEqual(result["price_clv"], 0.0)
        self.assertFalse(result["beat_close"])

    def test_closing_shape_uses_closing_odds_keys_not_current(self):
        """A frozen recap entry carries closing_odds/closing_opposite_odds, not current_*."""
        recommendation = {
            "pick": "over",
            "odds": -110,
            "opposite_odds": -110,
            "closing_odds": -130,
            "closing_opposite_odds": +110,
        }
        result = es._closing_price_value(recommendation)

        published = no_vig_from_american(-110, -110)
        closing = no_vig_from_american(-130, 110)
        expected_clv = round(published - closing, 4)

        self.assertTrue(result["available"])
        self.assertTrue(result["devigged"])
        self.assertAlmostEqual(result["price_clv"], expected_clv, places=4)


class ClosingPriceValueOneSidedFallback(unittest.TestCase):
    def test_missing_published_opposite_odds_falls_back_one_sided_and_flags_devigged_false(self):
        recommendation = {
            "pick": "over",
            "odds": -110,
            "opposite_odds": None,
            "current_odds": -130,
            "current_opposite_odds": +110,
        }
        result = es._closing_price_value(recommendation)

        published = american_to_implied(-110)
        closing = american_to_implied(-130)
        expected_clv = round(published - closing, 4)

        self.assertTrue(result["available"])
        self.assertFalse(result["devigged"])
        self.assertAlmostEqual(result["price_clv"], expected_clv, places=4)

    def test_missing_closing_opposite_odds_falls_back_one_sided_for_both_sides(self):
        """Published side is two-sided but closing is not: never mix populations."""
        recommendation = {
            "pick": "over",
            "odds": -110,
            "opposite_odds": -110,
            "current_odds": -130,
            "current_opposite_odds": None,
        }
        result = es._closing_price_value(recommendation)

        published = american_to_implied(-110)
        closing = american_to_implied(-130)
        expected_clv = round(published - closing, 4)

        self.assertTrue(result["available"])
        self.assertFalse(result["devigged"])
        self.assertAlmostEqual(result["price_clv"], expected_clv, places=4)

    def test_fully_one_sided_recommendation_is_devigged_false(self):
        recommendation = {
            "pick": "under",
            "odds": -105,
            "current_odds": -115,
        }
        result = es._closing_price_value(recommendation)

        self.assertTrue(result["available"])
        self.assertFalse(result["devigged"])


class ClosingPriceValueAvailability(unittest.TestCase):
    def test_not_a_dict_is_unavailable(self):
        self.assertFalse(es._closing_price_value(None)["available"])
        self.assertFalse(es._closing_price_value("nope")["available"])

    def test_no_price_tracking_fields_at_all_is_unavailable(self):
        """Published before price tracking was recorded; not the same as a pulled prop."""
        recommendation = {"pick": "over", "odds": -110, "opposite_odds": -110}
        result = es._closing_price_value(recommendation)
        self.assertFalse(result["available"])

    def test_missing_published_odds_is_unavailable(self):
        recommendation = {
            "pick": "over",
            "odds": None,
            "opposite_odds": -110,
            "current_odds": -130,
            "current_opposite_odds": 110,
        }
        self.assertFalse(es._closing_price_value(recommendation)["available"])

    def test_missing_closing_odds_is_unavailable(self):
        """The book pulled the prop: no current/closing odds at all."""
        recommendation = {
            "pick": "over",
            "odds": -110,
            "opposite_odds": -110,
            "current_odds": None,
            "current_opposite_odds": None,
        }
        self.assertFalse(es._closing_price_value(recommendation)["available"])

    def test_unrecognized_pick_side_is_unavailable(self):
        recommendation = {
            "pick": "push",
            "odds": -110,
            "opposite_odds": -110,
            "current_odds": -130,
            "current_opposite_odds": 110,
        }
        self.assertFalse(es._closing_price_value(recommendation)["available"])


class ClosingPriceValueSummary(unittest.TestCase):
    def test_summary_aggregates_only_available_rows(self):
        recommendations = [
            {
                "pick": "over",
                "odds": -110,
                "opposite_odds": -110,
                "current_odds": -130,
                "current_opposite_odds": 110,
            },
            {
                "pick": "under",
                "odds": -105,
                "current_odds": -115,
            },
            {"pick": "over", "odds": -110, "opposite_odds": -110},  # untracked, excluded
        ]
        summary = es._closing_price_value_summary(recommendations)

        self.assertEqual(summary["measured"], 2)
        self.assertEqual(summary["devigged_count"], 1)
        self.assertIsNotNone(summary["average_price_clv"])
        self.assertIsNotNone(summary["beat_close_rate"])
        self.assertEqual(summary["beat_close"], sum(
            1
            for rec in recommendations[:2]
            if es._closing_price_value(rec)["beat_close"]
        ))

    def test_summary_with_no_measurable_rows_reports_zero(self):
        summary = es._closing_price_value_summary([{"pick": "over", "odds": -110}])
        self.assertEqual(summary["measured"], 0)
        self.assertEqual(summary["beat_close"], 0)
        self.assertIsNone(summary["beat_close_rate"])
        self.assertIsNone(summary["average_price_clv"])
        self.assertEqual(summary["devigged_count"], 0)


if __name__ == "__main__":
    unittest.main()
