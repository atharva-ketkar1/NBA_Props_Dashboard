import json
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from scrapers import fetch_action_network_odds as ano


ET = ZoneInfo("America/New_York")
NOW = datetime(2026, 10, 28, 12, 0, tzinfo=ET)


def _payload(*, query_date="2026-10-28", query_dates=None, game_id="g1",
             generated_at=None, games=None):
    if games is None:
        games = [{"game_id": game_id}] if game_id is not None else []
    payload = {
        "query_date": query_date,
        "generated_at": (generated_at or NOW).isoformat(),
        "games": games,
    }
    if query_dates is not None:
        payload["query_dates"] = query_dates
    return payload


class IsExistingPayloadFreshTests(unittest.TestCase):
    """Pins the two guards this module has and fetch_nba_injury_report.py's
    `_is_existing_payload_fresh` does not (scrapers/fetch_action_network_odds.py:
    729-790), so a future consolidation attempt fails loudly instead of
    silently dropping either one.
    """

    def test_a_fresh_recent_payload_with_a_real_game_id_is_fresh(self):
        self.assertTrue(ano._is_existing_payload_fresh(
            _payload(), query_date="20261028",
            min_refresh_interval_seconds=600, now=NOW,
        ))

    def test_zero_or_negative_interval_is_never_fresh(self):
        self.assertFalse(ano._is_existing_payload_fresh(
            _payload(), query_date="20261028",
            min_refresh_interval_seconds=0, now=NOW,
        ))

    def test_a_mismatched_scalar_query_date_is_not_fresh(self):
        self.assertFalse(ano._is_existing_payload_fresh(
            _payload(query_date="2026-10-27"), query_date="20261028",
            min_refresh_interval_seconds=600, now=NOW,
        ))

    def test_query_dates_covering_the_expected_date_is_fresh_even_if_the_scalar_field_names_a_different_offset(self):
        # The documented reason query_dates exists at all: the payload's
        # scalar query_date only names the first offset it fetched.
        payload = _payload(query_date="2026-10-27", query_dates=["2026-10-27", "2026-10-28"])
        self.assertTrue(ano._is_existing_payload_fresh(
            payload, query_date="20261028",
            min_refresh_interval_seconds=600, now=NOW,
        ))

    def test_query_dates_not_covering_the_expected_date_is_not_fresh(self):
        payload = _payload(query_date="2026-10-27", query_dates=["2026-10-27"])
        self.assertFalse(ano._is_existing_payload_fresh(
            payload, query_date="20261028",
            min_refresh_interval_seconds=600, now=NOW,
        ))

    def test_a_payload_with_no_games_at_all_is_not_fresh(self):
        self.assertFalse(ano._is_existing_payload_fresh(
            _payload(games=[]), query_date="20261028",
            min_refresh_interval_seconds=600, now=NOW,
        ))

    def test_a_payload_whose_games_all_lack_a_real_game_id_is_not_fresh(self):
        # The documented bug this guard fixes: a payload built before the
        # ~6am ET schedule refresh has games with no real game_id, which
        # makes every row un-upsertable downstream. Treating it as fresh
        # would silently leave the day with no odds for a full interval.
        payload = _payload(games=[{"game_id": ""}, {"game_id": None}])
        self.assertFalse(ano._is_existing_payload_fresh(
            payload, query_date="20261028",
            min_refresh_interval_seconds=600, now=NOW,
        ))

    def test_a_payload_where_at_least_one_game_has_a_real_game_id_is_fresh(self):
        payload = _payload(games=[{"game_id": ""}, {"game_id": "g2"}])
        self.assertTrue(ano._is_existing_payload_fresh(
            payload, query_date="20261028",
            min_refresh_interval_seconds=600, now=NOW,
        ))

    def test_a_stale_generated_at_is_not_fresh(self):
        old = NOW - timedelta(seconds=700)
        self.assertFalse(ano._is_existing_payload_fresh(
            _payload(generated_at=old), query_date="20261028",
            min_refresh_interval_seconds=600, now=NOW,
        ))

    def test_a_missing_generated_at_is_not_fresh(self):
        payload = _payload()
        payload["generated_at"] = ""
        self.assertFalse(ano._is_existing_payload_fresh(
            payload, query_date="20261028",
            min_refresh_interval_seconds=600, now=NOW,
        ))


class GamesFingerprintTests(unittest.TestCase):
    """_games_fingerprint is the one function genuinely identical to its
    fetch_nba_injury_report.py counterpart (List vs Sequence hint only) --
    a clean shared-extraction candidate, pinned here as a control.
    """

    def test_identical_game_lists_produce_the_same_fingerprint(self):
        games = [{"game_id": "g1", "line": 24.5}]
        self.assertEqual(ano._games_fingerprint(games), ano._games_fingerprint(list(games)))

    def test_key_order_does_not_affect_the_fingerprint(self):
        a = [{"game_id": "g1", "line": 24.5}]
        b = [{"line": 24.5, "game_id": "g1"}]
        self.assertEqual(ano._games_fingerprint(a), ano._games_fingerprint(b))

    def test_different_game_lists_produce_different_fingerprints(self):
        self.assertNotEqual(
            ano._games_fingerprint([{"game_id": "g1", "line": 24.5}]),
            ano._games_fingerprint([{"game_id": "g1", "line": 25.5}]),
        )

    def test_none_is_treated_as_an_empty_list(self):
        self.assertEqual(ano._games_fingerprint(None), ano._games_fingerprint([]))


class LoadExistingPayloadTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.path = Path(self._tmp.name) / "current.json"

    def tearDown(self):
        self._tmp.cleanup()

    def test_returns_none_when_the_file_does_not_exist(self):
        self.assertIsNone(ano._load_existing_payload(self.path))

    def test_returns_none_for_malformed_json(self):
        self.path.write_text("{not valid json")
        self.assertIsNone(ano._load_existing_payload(self.path))

    def test_returns_none_when_the_payload_is_not_a_dict(self):
        self.path.write_text(json.dumps([1, 2, 3]))
        self.assertIsNone(ano._load_existing_payload(self.path))

    def test_returns_the_payload_dict_when_valid(self):
        self.path.write_text(json.dumps({"query_date": "20261028"}))
        self.assertEqual(ano._load_existing_payload(self.path), {"query_date": "20261028"})


class WriteCurrentAndArchiveDedupTests(unittest.TestCase):
    """The fingerprint dedup in write_current_and_archive (lines 797-840):
    a snapshot is appended only when games actually changed.
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.output_path = Path(self._tmp.name) / "current.json"
        self.archive_dir = Path(self._tmp.name) / "archive"

    def tearDown(self):
        self._tmp.cleanup()

    def _write(self, games):
        payload = {
            "query_date": "2026-10-28",
            "generated_at": NOW.isoformat(),
            "games": games,
            "source": "action_network",
            "book_ids": ["dk"],
        }
        return ano.write_current_and_archive(
            payload, output_path=self.output_path, archive_dir=self.archive_dir,
        )

    def _archived_snapshots(self):
        archive_path = self.archive_dir / "2026-10-28.json"
        with archive_path.open() as fh:
            return json.load(fh)["snapshots"]

    def test_the_first_write_creates_one_snapshot(self):
        updated = self._write([{"game_id": "g1", "line": 24.5}])
        self.assertTrue(updated)
        self.assertEqual(len(self._archived_snapshots()), 1)

    def test_writing_the_same_games_again_does_not_append_a_snapshot(self):
        self._write([{"game_id": "g1", "line": 24.5}])
        updated = self._write([{"game_id": "g1", "line": 24.5}])
        self.assertFalse(updated)
        self.assertEqual(len(self._archived_snapshots()), 1)

    def test_a_changed_line_appends_a_new_snapshot(self):
        self._write([{"game_id": "g1", "line": 24.5}])
        updated = self._write([{"game_id": "g1", "line": 25.5}])
        self.assertTrue(updated)
        self.assertEqual(len(self._archived_snapshots()), 2)


if __name__ == "__main__":
    unittest.main()
