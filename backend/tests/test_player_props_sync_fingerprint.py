import unittest

from utils import upsert_props


BASE_ROW = {
    "line": 24.5,
    "over_odds": -110,
    "under_odds": -110,
    "implied": 0.5238,
}


class PlayerPropsFingerprintTests(unittest.TestCase):
    def test_sub_threshold_odds_jitter_does_not_change_fingerprint(self):
        jittered = dict(BASE_ROW, over_odds=-108, implied=0.5219)
        self.assertEqual(
            upsert_props._row_fingerprint(BASE_ROW),
            upsert_props._row_fingerprint(jittered),
        )

    def test_line_move_changes_fingerprint_even_with_same_odds(self):
        moved = dict(BASE_ROW, line=25.5)
        self.assertNotEqual(
            upsert_props._row_fingerprint(BASE_ROW),
            upsert_props._row_fingerprint(moved),
        )

    def test_odds_move_past_threshold_changes_fingerprint(self):
        moved = dict(BASE_ROW, over_odds=-130, implied=0.565)
        self.assertNotEqual(
            upsert_props._row_fingerprint(BASE_ROW),
            upsert_props._row_fingerprint(moved),
        )


if __name__ == "__main__":
    unittest.main()
