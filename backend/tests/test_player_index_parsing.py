import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from utils import player_index


SEASON = "2026-27"

VALID_PAYLOAD = {
    "resultSets": [{
        "headers": ["PERSON_ID", "DISPLAY_FIRST_LAST", "TEAM_ABBREVIATION"],
        "rowSet": [
            [1629027, "Trae Young", "ATL"],
            [1628369, "Jayson Tatum", "bos"],
        ],
    }]
}


def _payload(rows, headers=("PERSON_ID", "DISPLAY_FIRST_LAST", "TEAM_ABBREVIATION")):
    return {"resultSets": [{"headers": list(headers), "rowSet": rows}]}


class FetchRosterParsingTests(unittest.TestCase):
    """Pins `_fetch_roster`'s parsing contract (utils/player_index.py:45-86) so
    extracting it into a shared helper is provably behaviour-preserving.
    """

    def _fetch(self, payload):
        with patch("utils.http_client.proxied_get_json", return_value=payload):
            return player_index._fetch_roster(SEASON)

    def test_parses_into_the_shape_playermatcher_documents(self):
        records = self._fetch(VALID_PAYLOAD)
        self.assertEqual(records, [
            {"PLAYER_ID": 1629027, "PLAYER_NAME": "Trae Young", "TEAM_ABBREVIATION": "ATL"},
            {"PLAYER_ID": 1628369, "PLAYER_NAME": "Jayson Tatum", "TEAM_ABBREVIATION": "BOS"},
        ])

    def test_player_id_is_coerced_to_int(self):
        records = self._fetch(_payload([["1629027", "Trae Young", "ATL"]]))
        self.assertIsInstance(records[0]["PLAYER_ID"], int)

    def test_blank_team_defaults_to_unk(self):
        records = self._fetch(_payload([[1629027, "Trae Young", ""]]))
        self.assertEqual(records[0]["TEAM_ABBREVIATION"], "UNK")

    def test_rows_with_falsy_pid_are_skipped(self):
        records = self._fetch(_payload([
            [0, "No Id", "ATL"],
            [None, "Null Id", "ATL"],
            [1629027, "Trae Young", "ATL"],
        ]))
        self.assertEqual([r["PLAYER_NAME"] for r in records], ["Trae Young"])

    def test_rows_with_blank_name_are_skipped(self):
        records = self._fetch(_payload([
            [1111, "   ", "ATL"],
            [1629027, "Trae Young", "ATL"],
        ]))
        self.assertEqual([r["PLAYER_NAME"] for r in records], ["Trae Young"])

    def test_raises_when_payload_has_no_result_sets(self):
        with self.assertRaises(ValueError):
            self._fetch({"resultSets": []})

    def test_raises_when_a_required_column_is_missing(self):
        with self.assertRaises(ValueError):
            self._fetch(_payload(
                [[1629027, "Trae Young"]],
                headers=("PERSON_ID", "DISPLAY_FIRST_LAST"),
            ))


class FullPlayerHistoryParsingTests(unittest.TestCase):
    """Pins `get_full_player_history`'s parsing contract
    (utils/player_index.py:210-280), which duplicates `_fetch_roster`'s loop
    verbatim. These mirror the FetchRosterParsingTests cases one-for-one so a
    future `_parse_commonallplayers_payload` extraction can be checked against
    both call sites at once.

    `get_full_player_history` has its own fallback: on failure it returns the
    existing cache, or [] if there is none, rather than raising. A fresh tmp
    cache path with no file forces that "no cache" branch, which is what lets
    these tests see the parsing failure as a return value instead of needing
    to catch an exception that is deliberately swallowed one level up from
    `_fetch_roster`'s.
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.cache_path = Path(self._tmp.name) / "player_index_all_time.json"

    def tearDown(self):
        self._tmp.cleanup()

    def _history(self, payload):
        with patch("utils.http_client.proxied_get_json", return_value=payload):
            return player_index.get_full_player_history(
                cache_path=self.cache_path, force_refresh=True,
            )

    def test_parses_into_the_same_shape_as_fetch_roster(self):
        records = self._history(VALID_PAYLOAD)
        self.assertEqual(records, [
            {"PLAYER_ID": 1629027, "PLAYER_NAME": "Trae Young", "TEAM_ABBREVIATION": "ATL"},
            {"PLAYER_ID": 1628369, "PLAYER_NAME": "Jayson Tatum", "TEAM_ABBREVIATION": "BOS"},
        ])

    def test_player_id_is_coerced_to_int(self):
        records = self._history(_payload([["1629027", "Trae Young", "ATL"]]))
        self.assertIsInstance(records[0]["PLAYER_ID"], int)

    def test_blank_team_defaults_to_unk(self):
        records = self._history(_payload([[1629027, "Trae Young", ""]]))
        self.assertEqual(records[0]["TEAM_ABBREVIATION"], "UNK")

    def test_rows_with_falsy_pid_are_skipped(self):
        records = self._history(_payload([
            [0, "No Id", "ATL"],
            [None, "Null Id", "ATL"],
            [1629027, "Trae Young", "ATL"],
        ]))
        self.assertEqual([r["PLAYER_NAME"] for r in records], ["Trae Young"])

    def test_rows_with_blank_name_are_skipped(self):
        records = self._history(_payload([
            [1111, "   ", "ATL"],
            [1629027, "Trae Young", "ATL"],
        ]))
        self.assertEqual([r["PLAYER_NAME"] for r in records], ["Trae Young"])

    def test_degrades_to_empty_list_when_payload_has_no_result_sets(self):
        # No cache exists yet in this tmp dir, so there is nothing to fall
        # back to; the documented "non-fatal" contract means [] here, not a
        # raised exception reaching the caller.
        self.assertEqual(self._history({"resultSets": []}), [])

    def test_degrades_to_empty_list_when_a_required_column_is_missing(self):
        payload = _payload(
            [[1629027, "Trae Young"]],
            headers=("PERSON_ID", "DISPLAY_FIRST_LAST"),
        )
        self.assertEqual(self._history(payload), [])


if __name__ == "__main__":
    unittest.main()
