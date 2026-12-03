import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

from cron_jobs import cron_closing_lines as ccl


ET = ZoneInfo("America/New_York")
NOW = datetime(2026, 10, 28, 12, 0, tzinfo=ET)
D0 = "2026-10-28"


def _schedule_game(game_id, game_date, home, away, hour=19):
    tip = datetime.strptime(f"{game_date} {hour:02d}:00", "%Y-%m-%d %H:%M").replace(tzinfo=ET)
    return {
        "game_id": game_id,
        "game_date": game_date,
        "home_team_tricode": home,
        "away_team_tricode": away,
        "matchup": f"{away} @ {home}",
        "game_time_utc": tip.astimezone(ZoneInfo("UTC")).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "game_time_et": tip.strftime("%I:%M %p ET"),
        "closing_scrape_deadline": tip.isoformat(),
        "game_status": 1,
        "is_live": False,
        "is_final": False,
    }


def _row(player, team, game_date, line, *, prop="PTS", game="", in_play=False):
    return {
        "player": player,
        "team": team,
        "prop_type": prop,
        "line": line,
        "over_odds": -110,
        "under_odds": -110,
        "game": game,
        "game_date": game_date,
        "inPlay": in_play,
    }


class _UnresolvableMatcher:
    """Resolves nothing, so every row takes the name-keyed path.

    That path is not hypothetical: cron_closing_lines documents it at the
    `unresolved_player_names` counter, and it is the case where a row arrives
    with no usable team, which is what opens an entry with no game context.
    """

    def match_player(self, name, team="UNK", team_options=None):
        return None


class EntryBackfillAcrossBooksTests(unittest.TestCase):
    """A player's first row opens their entry; later rows must still fill it in.

    `players_dict` stamps `team`/`game_id`/`game_date` onto an entry when the
    FIRST row for that player creates it. A row that arrives with no team
    resolves no schedule game, so the entry opens with `game_id=None` and an
    empty `game_date`. Every player has several props, so a later row for the
    same player routinely carries the context the first one lacked -- and an
    entry left holding `game_id=None` is a prop that cannot be attributed to a
    game downstream.

    DraftKings back-fills that context (cron_closing_lines.py:453-460).
    FanDuel has no equivalent branch, and these tests pin that difference.
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        schedule_path = Path(self._tmp.name) / "today_schedule.json"
        schedule_path.write_text(json.dumps({"games": [
            _schedule_game("g_phx", D0, "PHX", "BOS", hour=19),
        ]}))
        self.schedule_path = str(schedule_path)
        # No player resolves, and no id maps to a team, so `canonical_team`
        # falls back to whatever the row itself carries.
        self.matcher = _UnresolvableMatcher()
        self.id_to_team = {}
        self.key = ccl.normalize_lookup_name("Devin Booker")

    def tearDown(self):
        self._tmp.cleanup()

    def _shape(self, fd_rows=(), dk_rows=()):
        with patch.object(ccl, "SCHEDULE_PATH", self.schedule_path), \
             patch.object(ccl, "load_master_feed_maps",
                          return_value=(self.matcher, self.id_to_team)), \
             patch.object(ccl, "get_et_now", return_value=NOW), \
             patch.object(ccl.fanduel, "fetch_odds", return_value=list(fd_rows)), \
             patch.object(ccl.draftkings, "fetch_dk_odds", return_value=list(dk_rows)):
            return ccl.scrape_and_shape_odds(is_closing=False)

    def _teamless_then_teamed(self, prop_first="PTS", prop_second="AST"):
        """Row one carries no team; row two names PHX and so resolves a game."""
        return [
            _row("Devin Booker", "", "", 25.5, prop=prop_first),
            _row("Devin Booker", "PHX", "", 6.5, prop=prop_second),
        ]

    def test_the_first_row_really_does_open_the_entry_with_no_game_context(self):
        """The premise. Without this the other tests could pass for the wrong reason."""
        entry = self._shape(fd_rows=self._teamless_then_teamed()[:1])[self.key]
        self.assertEqual(entry["team"], "")
        self.assertIsNone(entry["game_id"])
        self.assertEqual(entry["game_date"], "")

    def test_the_second_row_resolves_a_game_on_its_own(self):
        """The other half of the premise: row two is not itself contextless."""
        entry = self._shape(fd_rows=self._teamless_then_teamed()[1:])[self.key]
        self.assertEqual(entry["team"], "PHX")
        self.assertEqual(entry["game_id"], "g_phx")
        self.assertEqual(entry["game_date"], D0)

    def test_draftkings_backfills_game_context_from_a_later_row(self):
        entry = self._shape(dk_rows=self._teamless_then_teamed())[self.key]
        self.assertEqual(entry["team"], "PHX")
        self.assertEqual(entry["game_id"], "g_phx")
        self.assertEqual(entry["game_date"], D0)

    def test_the_second_fanduel_row_is_not_skipped_by_the_back_to_back_guard(self):
        """Isolates the cause.

        The guard at cron_closing_lines.py:360-365 drops a row whose date
        disagrees with the entry's. Here the entry's date is empty, so the
        guard passes and the row is processed -- its prop attaches. So a null
        `game_id` afterwards is the missing back-fill, not a skipped row.
        """
        entry = self._shape(fd_rows=self._teamless_then_teamed())[self.key]
        self.assertIn("AST", entry["props"], "the second row must reach the entry")
        self.assertEqual(entry["props"]["AST"]["fanduel"]["line"], 6.5)

    def test_fanduel_backfills_game_context_from_a_later_row(self):
        """The asymmetry, stated as the behaviour we want.

        FanDuel now back-fills team/game_id/game_date the same way
        DraftKings does (cron_closing_lines.py:367-376) -- this was
        previously an expectedFailure pending the fix.
        """
        entry = self._shape(fd_rows=self._teamless_then_teamed())[self.key]
        self.assertEqual(entry["team"], "PHX")
        self.assertEqual(entry["game_id"], "g_phx")
        self.assertEqual(entry["game_date"], D0)

    def test_fanduel_inplay_goes_sticky_true_from_a_later_row(self):
        """fanduel_inPlay must not stay stuck at the first row's value.

        snapshot_manager.py's Gate 2 reads this flag to decide whether a
        closing-line capture is actually a live price in disguise
        (skip_reason="gate_2_inplay_detected_fd"). The entry is opened by
        row one with inPlay=False (the game hasn't gone live yet); row two,
        for a different prop on the same player, arrives after the game has
        gone live and reports inPlay=True. That True must win and stick --
        an entry stuck at False would let Gate 2 wrongly treat a live price
        as a trustworthy closing line.
        """
        rows = [
            _row("Devin Booker", "PHX", D0, 25.5, prop="PTS", in_play=False),
            _row("Devin Booker", "PHX", D0, 6.5, prop="AST", in_play=True),
        ]
        entry = self._shape(fd_rows=rows)[self.key]
        self.assertTrue(entry["fanduel_inPlay"])

    def test_fanduel_inplay_stays_false_when_no_row_reports_live(self):
        """The control: nothing should flip inPlay True on its own."""
        rows = [
            _row("Devin Booker", "PHX", D0, 25.5, prop="PTS", in_play=False),
            _row("Devin Booker", "PHX", D0, 6.5, prop="AST", in_play=False),
        ]
        entry = self._shape(fd_rows=rows)[self.key]
        self.assertFalse(entry["fanduel_inPlay"])


if __name__ == "__main__":
    unittest.main()
