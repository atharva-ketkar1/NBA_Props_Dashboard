"""A Questionable subject must not count their own usage as a missing teammate's.

`_build_live_injury_vacancy_stats` builds one team_vacancy_stats aggregate per
(team, date) and every player on that team reads the same cached dict
(ml_inference.py:1292-1293). Training-time (`build_regression_dataset.py`)
never has this problem because "missing" there means "box score shows MIN==0
that day," which can never include the row's own subject. Live inference
instead sources "missing" from the pregame injury report, so a Questionable
subject appears in their own team's missing-player list and, if they clear
`is_key_teammate`, their own usage/minutes land in the aggregate every
player on the team reads back -- including themselves.

build_regression_dataset.py:1372-1379 shows the fix pattern the minutes-model
feature builder already uses: filter `current_missing_player_priors` to drop
`pid == target_player_id` before re-aggregating with
`_aggregate_vacancy_stats_from_player_priors`, rather than reusing a cache that
was built across the whole team.
"""
import json
import tempfile
import unittest
from datetime import date, datetime
from pathlib import Path
from unittest.mock import patch

import sys

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(BACKEND_DIR / "prop_modeling"))

from utils.ml_inference import MLPredictor  # noqa: E402

GAME_DATE = "2026-11-14"


class _FakeLoader:
    """Just enough of MLPredictor to run the real injury loader."""

    def __init__(self):
        self.live_injury_report_meta = {}
        self.live_position_resolution_summary = {}
        self.live_player_name_lookup = {}
        self.live_team_player_ids = {}
        self.live_team_vacancy_stats = {}
        self.live_same_pos_vacancy_stats = {}
        self.live_missing_player_priors = {}
        self.live_active_player_priors = {}
        self.live_player_injury_statuses = {}
        self.live_team_game_dates = {}
        self.live_team_game_dates_all = {}
        self.live_team_matchup_dates = {}
        self.enrichment = object()
        self.priors = {}

    def _get_live_player_priors(self, player_id, game_date, team_abbr=None):
        return dict(self.priors[str(player_id)])

    @staticmethod
    def _get_et_now():
        return datetime(2026, 11, 14, 12, 0, 0)

    def run(self, payload, tmpdir):
        path = Path(tmpdir) / "nba_injury_report.json"
        path.write_text(json.dumps(payload))
        with patch("utils.ml_inference.CURRENT_DATA_DIR", Path(tmpdir)):
            MLPredictor._load_live_injury_report_context(self)


def _payload(subject_status):
    return {
        "query_date": GAME_DATE,
        "games": [{
            "game_date": GAME_DATE,
            "home_team_tricode": "DET",
            "away_team_tricode": "PHI",
            "teams": {"DET": {"players": [{
                "player_name": "Subject Star",
                "current_status": subject_status,
                "reason": "Injury/Illness - Left Ankle Sprain",
            }]}},
        }],
    }


SUBJECT_PRIORS = {
    "within_active_roster_window": True,
    "usage_pct": 30.0,
    "minutes": 34.0,
    "ast_pct": 25.0,
    "potential_ast_pg": 8.0,
    "drives_pg": 10.0,
    "pos_group": "G",
    "position_resolution_tier": "live",
}


class QuestionableSubjectOwnVacancy(unittest.TestCase):
    """The player being scored must not inherit their own missing-usage."""

    def _loader(self, status, tmpdir):
        loader = _FakeLoader()
        loader.live_player_name_lookup[("DET", "subject star")] = "99"
        loader.live_team_player_ids["DET"] = {"99"}
        loader.priors["99"] = SUBJECT_PRIORS
        loader.run(_payload(status), tmpdir)
        return loader

    def test_team_vacancy_cache_includes_the_questionable_subject(self):
        """Sanity check: confirms the shared aggregate itself is as built --
        the bug is in using it unmodified for the subject's own feature row."""
        with tempfile.TemporaryDirectory() as tmp:
            loader = self._loader("Questionable", tmp)
            stats = loader.live_team_vacancy_stats[("DET", date(2026, 11, 14))]
            self.assertGreater(stats["missing_team_usage_pct"], 0.0)
            self.assertIn("99", loader.live_missing_player_priors[("DET", date(2026, 11, 14))])

    def test_subject_s_own_missing_team_usage_excludes_themselves(self):
        with tempfile.TemporaryDirectory() as tmp:
            loader = self._loader("Questionable", tmp)
            team_stats, same_pos_stats = MLPredictor._get_live_team_vacancy_features_for_player(
                loader,
                team_abbr="DET",
                target_date=date(2026, 11, 14),
                player_id="99",
                target_pos_group="G",
            )
            self.assertAlmostEqual(team_stats["missing_team_usage_pct"], 0.0)
            self.assertAlmostEqual(team_stats["missing_team_minutes"], 0.0)
            self.assertAlmostEqual(same_pos_stats["missing_same_pos_usage_pct"], 0.0)

    def test_an_uninvolved_teammate_still_sees_the_full_vacancy(self):
        """Any other player on the team did not cause this vacancy, so they
        must still see the subject's full weighted usage as a missing
        teammate -- only the subject's own row is special-cased."""
        with tempfile.TemporaryDirectory() as tmp:
            loader = self._loader("Questionable", tmp)
            team_stats, _ = MLPredictor._get_live_team_vacancy_features_for_player(
                loader,
                team_abbr="DET",
                target_date=date(2026, 11, 14),
                player_id="other_player_not_on_report",
                target_pos_group="G",
            )
            self.assertAlmostEqual(team_stats["missing_team_usage_pct"], 30.0 * 0.419, places=3)


if __name__ == "__main__":
    unittest.main()
