import json
import tempfile
import unittest
from pathlib import Path

from scrapers import fetch_nba_injury_report as injury


class LoadExistingPayloadTests(unittest.TestCase):
    """Parity with test_action_network_freshness.py's equivalent class --
    both scrapers now delegate to utils.scrape_payload_cache, and these
    pin the injury-report scraper's own call site still behaves the same.
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.path = Path(self._tmp.name) / "current.json"

    def tearDown(self):
        self._tmp.cleanup()

    def test_returns_none_when_the_file_does_not_exist(self):
        self.assertIsNone(injury._load_existing_payload(self.path))

    def test_returns_none_for_malformed_json(self):
        self.path.write_text("{not valid json")
        self.assertIsNone(injury._load_existing_payload(self.path))

    def test_returns_none_when_the_payload_is_not_a_dict(self):
        self.path.write_text(json.dumps([1, 2, 3]))
        self.assertIsNone(injury._load_existing_payload(self.path))

    def test_returns_the_payload_dict_when_valid(self):
        self.path.write_text(json.dumps({"query_date": "2026-10-28"}))
        self.assertEqual(injury._load_existing_payload(self.path), {"query_date": "2026-10-28"})


class GamesFingerprintTests(unittest.TestCase):
    def test_identical_game_lists_produce_the_same_fingerprint(self):
        games = [{"game_id": "g1", "line": 24.5}]
        self.assertEqual(injury._games_fingerprint(games), injury._games_fingerprint(list(games)))

    def test_different_game_lists_produce_different_fingerprints(self):
        self.assertNotEqual(
            injury._games_fingerprint([{"game_id": "g1"}]),
            injury._games_fingerprint([{"game_id": "g2"}]),
        )


if __name__ == "__main__":
    unittest.main()
