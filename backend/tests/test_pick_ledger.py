"""The durable pick ledger: `build_ledger_rows` and `sync_rows`.

Signal Score history today lives only in two rolling JSON files on a
disposable VM, capped at 120/60 entries, and nothing in Supabase. This module
is the fix: one narrow row per pick, upserted on (game_date,
recommendation_key), tolerant of a migration that has not landed yet, and
with the published price guarded from a later tick clobbering it once the
result/closing fields start changing.
"""

import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from utils import edge_score as es
from utils import health_ledger, pick_ledger


def _recommendation(**overrides):
    base = {
        "recommendation_key": "100|2026-12-02|PTS|over",
        "player_id": 100,
        "player_name": "Player 100",
        "team": "DET",
        "opponent": "PHI",
        "game_id": "G1",
        "stat_type": "PTS",
        "pick": "over",
        "sportsbook": "dk",
        "line": 20.5,
        "odds": -110.0,
        "opposite_odds": -110.0,
        "edge_score": 82.5,
        "confidence": 0.74,
        "model_prob_pick": 0.61,
        "market_prob_pick": 0.58,
        "first_logged_at": "2026-12-02T12:00:00-05:00",
        "closing_line": 21.0,
        "closing_odds": -120.0,
        "closing_opposite_odds": 100.0,
    }
    base.update(overrides)
    return base


class BuildLedgerRowsShapeTests(unittest.TestCase):
    def test_one_row_per_recommendation_with_mapped_columns(self):
        rows = pick_ledger.build_ledger_rows(
            [_recommendation()],
            game_date="2026-12-02",
            origin="tracker",
            refresh_label="intraday",
        )

        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["game_date"], "2026-12-02")
        self.assertEqual(row["recommendation_key"], "100|2026-12-02|PTS|over")
        self.assertEqual(row["player_id"], 100)
        self.assertEqual(row["player_name"], "Player 100")
        self.assertEqual(row["team"], "DET")
        self.assertEqual(row["opponent"], "PHI")
        self.assertEqual(row["game_id"], "G1")
        self.assertEqual(row["stat_type"], "PTS")
        self.assertEqual(row["pick"], "over")
        self.assertEqual(row["sportsbook"], "dk")
        self.assertEqual(row["line"], 20.5)
        self.assertEqual(row["odds"], -110.0)
        self.assertEqual(row["opposite_odds"], -110.0)
        self.assertEqual(row["edge_score"], 82.5)
        self.assertEqual(row["confidence"], 0.74)
        self.assertEqual(row["model_prob_pick"], 0.61)
        self.assertEqual(row["market_prob_pick"], 0.58)
        self.assertEqual(row["origin"], "tracker")
        self.assertEqual(row["first_logged_at"], "2026-12-02T12:00:00-05:00")
        self.assertEqual(row["refresh_label"], "intraday")
        self.assertEqual(row["closing_line"], 21.0)
        self.assertEqual(row["closing_odds"], -120.0)
        self.assertEqual(row["closing_opposite_odds"], 100.0)

    def test_result_status_defaults_to_pending_with_no_result_fields(self):
        rows = pick_ledger.build_ledger_rows(
            [_recommendation()],
            game_date="2026-12-02",
            origin="tracker",
            refresh_label="intraday",
        )
        row = rows[0]
        self.assertEqual(row["result_status"], "pending")
        self.assertIsNone(row["final_value"])
        self.assertIsNone(row["result_note"])
        self.assertIsNone(row["graded_at"])

    def test_a_graded_recommendation_carries_its_result_fields_and_stamps_graded_at(self):
        graded = _recommendation(result_status="cashed", final_value=25.0, result_note=None)
        rows = pick_ledger.build_ledger_rows(
            [graded],
            game_date="2026-12-02",
            origin="tracker",
            refresh_label="pre_game",
        )
        row = rows[0]
        self.assertEqual(row["result_status"], "cashed")
        self.assertEqual(row["final_value"], 25.0)
        self.assertIsNotNone(row["graded_at"])

    def test_multiple_recommendations_produce_one_row_each(self):
        rows = pick_ledger.build_ledger_rows(
            [
                _recommendation(recommendation_key="100|2026-12-02|PTS|over"),
                _recommendation(recommendation_key="200|2026-12-02|AST|under", player_id=200),
            ],
            game_date="2026-12-02",
            origin="tracker",
            refresh_label="intraday",
        )
        self.assertEqual(len(rows), 2)
        self.assertEqual(
            sorted(row["recommendation_key"] for row in rows),
            ["100|2026-12-02|PTS|over", "200|2026-12-02|AST|under"],
        )

    def test_a_recommendation_with_no_key_is_skipped(self):
        rows = pick_ledger.build_ledger_rows(
            [_recommendation(recommendation_key="")],
            game_date="2026-12-02",
            origin="tracker",
            refresh_label="intraday",
        )
        self.assertEqual(rows, [])

    def test_no_game_date_produces_no_rows(self):
        rows = pick_ledger.build_ledger_rows(
            [_recommendation()],
            game_date="",
            origin="tracker",
            refresh_label="intraday",
        )
        self.assertEqual(rows, [])


class SyncRowsFingerprintTests(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = Path(self.enterContext(
            __import__("tempfile").TemporaryDirectory()
        ))
        self.state_path = self.tmp_dir / "pick_ledger_sync_state.json"
        patcher = patch.object(pick_ledger, "SYNC_STATE_PATH", str(self.state_path))
        patcher.start()
        self.addCleanup(patcher.stop)

    def _mock_client(self):
        client = MagicMock()
        table = MagicMock()
        client.table.return_value = table
        table.upsert.return_value.execute.return_value = None
        return client, table

    def test_an_unchanged_row_is_not_resynced(self):
        client, table = self._mock_client()
        rows = pick_ledger.build_ledger_rows(
            [_recommendation()], game_date="2026-12-02", origin="tracker", refresh_label="intraday",
        )

        with patch.object(pick_ledger, "get_supabase_client", return_value=client):
            self.assertTrue(pick_ledger.sync_rows(rows))
            self.assertTrue(pick_ledger.sync_rows(rows))

        self.assertEqual(table.upsert.call_count, 1)

    def test_a_changed_row_is_resynced(self):
        client, table = self._mock_client()
        rows = pick_ledger.build_ledger_rows(
            [_recommendation()], game_date="2026-12-02", origin="tracker", refresh_label="intraday",
        )
        changed_rows = pick_ledger.build_ledger_rows(
            [_recommendation(closing_line=22.0)],
            game_date="2026-12-02", origin="tracker", refresh_label="intraday",
        )

        with patch.object(pick_ledger, "get_supabase_client", return_value=client):
            pick_ledger.sync_rows(rows)
            pick_ledger.sync_rows(changed_rows)

        self.assertEqual(table.upsert.call_count, 2)


class SyncRowsMissingRelationTests(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = Path(self.enterContext(
            __import__("tempfile").TemporaryDirectory()
        ))
        self.state_path = self.tmp_dir / "pick_ledger_sync_state.json"
        patcher = patch.object(pick_ledger, "SYNC_STATE_PATH", str(self.state_path))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_missing_table_is_tolerated_without_raising(self):
        client = MagicMock()
        table = MagicMock()
        client.table.return_value = table
        table.upsert.return_value.execute.side_effect = Exception(
            "Could not find the table 'public.pick_ledger' in the schema cache"
        )

        rows = pick_ledger.build_ledger_rows(
            [_recommendation()], game_date="2026-12-02", origin="tracker", refresh_label="intraday",
        )

        with patch.object(pick_ledger, "get_supabase_client", return_value=client):
            result = pick_ledger.sync_rows(rows)

        self.assertTrue(result)

    def test_a_genuine_upsert_failure_is_reported_not_raised(self):
        client = MagicMock()
        table = MagicMock()
        client.table.return_value = table
        table.upsert.return_value.execute.side_effect = Exception("connection reset")

        rows = pick_ledger.build_ledger_rows(
            [_recommendation()], game_date="2026-12-02", origin="tracker", refresh_label="intraday",
        )

        with patch.object(pick_ledger, "get_supabase_client", return_value=client):
            result = pick_ledger.sync_rows(rows)

        self.assertFalse(result)


class PublishedFieldsAreImmutableTests(unittest.TestCase):
    """A later tick may only ever change closing/result fields.

    Guards against a resync whose caller, for whatever reason, passes a
    different published value the second time around -- the published price
    is what the ledger is for, and it must never silently drift after the
    fact.
    """

    def setUp(self):
        self.tmp_dir = Path(self.enterContext(
            __import__("tempfile").TemporaryDirectory()
        ))
        self.state_path = self.tmp_dir / "pick_ledger_sync_state.json"
        patcher = patch.object(pick_ledger, "SYNC_STATE_PATH", str(self.state_path))
        patcher.start()
        self.addCleanup(patcher.stop)

    def _mock_client(self):
        client = MagicMock()
        table = MagicMock()
        client.table.return_value = table
        table.upsert.return_value.execute.return_value = None
        return client, table

    def test_a_later_sync_cannot_change_the_published_edge_score(self):
        client, table = self._mock_client()
        first_rows = pick_ledger.build_ledger_rows(
            [_recommendation(edge_score=82.5)],
            game_date="2026-12-02", origin="tracker", refresh_label="intraday",
        )
        # A later tick: closing price updated and the result graded, but the
        # caller (incorrectly, or via a different code path) also passes a
        # different published edge_score for the same pick.
        later_rows = pick_ledger.build_ledger_rows(
            [_recommendation(
                edge_score=99.9,
                closing_line=23.0,
                closing_odds=-140.0,
                result_status="cashed",
                final_value=25.0,
            )],
            game_date="2026-12-02", origin="tracker", refresh_label="pre_game",
        )

        with patch.object(pick_ledger, "get_supabase_client", return_value=client):
            pick_ledger.sync_rows(first_rows)
            pick_ledger.sync_rows(later_rows)

        self.assertEqual(table.upsert.call_count, 2)
        second_chunk = table.upsert.call_args_list[1].args[0]
        synced_row = second_chunk[0]

        self.assertEqual(synced_row["edge_score"], 82.5, "published field must not drift")
        self.assertEqual(synced_row["closing_line"], 23.0, "closing fields may still update")
        self.assertEqual(synced_row["result_status"], "cashed", "result fields may still update")

    def test_a_later_sync_cannot_change_the_published_line_or_odds(self):
        client, table = self._mock_client()
        first_rows = pick_ledger.build_ledger_rows(
            [_recommendation(line=20.5, odds=-110.0)],
            game_date="2026-12-02", origin="tracker", refresh_label="intraday",
        )
        later_rows = pick_ledger.build_ledger_rows(
            [_recommendation(line=21.5, odds=-105.0, closing_line=22.0, result_status="lost")],
            game_date="2026-12-02", origin="tracker", refresh_label="pre_game",
        )

        with patch.object(pick_ledger, "get_supabase_client", return_value=client):
            pick_ledger.sync_rows(first_rows)
            pick_ledger.sync_rows(later_rows)

        synced_row = table.upsert.call_args_list[1].args[0][0]
        self.assertEqual(synced_row["line"], 20.5)
        self.assertEqual(synced_row["odds"], -110.0)


class HealthLedgerRegistrationTests(unittest.TestCase):
    def test_pick_ledger_sync_is_registered_at_warn_severity(self):
        self.assertIn("sync:supabase_pick_ledger", health_ledger.UNITS)
        self.assertEqual(health_ledger.UNITS["sync:supabase_pick_ledger"]["severity"], "warn")


class PhaseOneAndTwoComposeAtTheSerializationSeamTests(unittest.TestCase):
    """Phase 1 (price CLV) and Phase 2 (the durable row builder) must agree on

    the shape of a serialized recommendation -- both are fed the same output
    of `edge_score._serialize_recommendation_for_results`, so a field renamed
    on one side and not the other would make one of them silently go blind
    rather than fail loudly. This pins the seam directly rather than trusting
    that each side's own tests imply agreement between them.
    """

    def _live_tracker_recommendation(self):
        # Shaped like a tracker running-recommendation: published price under
        # line/odds/opposite_odds, the market's current read under
        # current_odds/current_opposite_odds (added in Phase 1 at the same
        # call site that sets current_line).
        return {
            "recommendation_key": "100|2026-12-02|PTS|over",
            "player_id": 100,
            "player_name": "Player 100",
            "team": "DET",
            "opponent": "PHI",
            "game_id": "G1",
            "game_date": "2026-12-02",
            "game_started": False,
            "sportsbook": "dk",
            "sportsbook_label": "DraftKings",
            "stat_type": "PTS",
            "stat_label": "PTS",
            "pick": "over",
            "pick_label": "Over",
            "line": 20.5,
            "odds": -110.0,
            "opposite_odds": -110.0,
            "odds_display": "-110",
            "edge_score": 82.5,
            "display_edge_score": 82.5,
            "confidence": 0.74,
            "display_confidence": "High",
            "guardrail_active": False,
            "market_prob_pick": 0.58,
            "model_prob_pick": 0.61,
            "model_minus_market": 0.03,
            "first_logged_at": "2026-12-02T12:00:00-05:00",
            "rank": 1,
            "current_line": 21.0,
            "current_odds": -130.0,
            "current_opposite_odds": 110.0,
        }

    def test_serialized_recommendation_feeds_both_price_clv_and_ledger_rows_consistently(self):
        serialized = es._serialize_recommendation_for_results(self._live_tracker_recommendation())

        price_value = es._closing_price_value(serialized)
        self.assertTrue(price_value["available"])
        self.assertIsNotNone(price_value["price_clv"])

        rows = pick_ledger.build_ledger_rows(
            [serialized],
            game_date="2026-12-02",
            origin="tracker",
            refresh_label="intraday",
        )
        self.assertEqual(len(rows), 1)
        row = rows[0]

        # No field-name or shape mismatch at the seam: the same closing price
        # and confidence _closing_price_value just consumed are exactly what
        # landed in the ledger row.
        self.assertEqual(row["closing_odds"], serialized["closing_odds"])
        self.assertEqual(row["closing_opposite_odds"], serialized["closing_opposite_odds"])
        self.assertEqual(row["confidence"], serialized["confidence"])
        self.assertEqual(row["closing_odds"], -130.0)
        self.assertEqual(row["closing_opposite_odds"], 110.0)
        self.assertEqual(row["confidence"], 0.74)


if __name__ == "__main__":
    unittest.main()
